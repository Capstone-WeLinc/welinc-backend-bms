// Spec bms/0078: dispatch's newer features: pre-trip inspections and holds, maintenance holds, crew
// leave, licence expiries and renewals, and the open repairs VRMS holds. Outbox rows are written as
// already delivered, so no worker sends demo data to another system.
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { datePlus, manilaTime, seedId, random, insertOwned, NO_BOOKING } from './demo-common.mjs';

const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function staffIds(people) {
  const find = (role) => people.find((p) => p.state === 'active' && p.roles.some((r) => r.system === 'BMS' && r.role === role))?.id;
  return { admin: find('ADMIN'), ops: find('OPERATIONS') };
}

async function preTrips(db, owned, demo, today, staff) {
  const require = createRequire(import.meta.url);
  const { PRE_TRIP_CHECKLIST, PRE_TRIP_SEVERITY_BY_VERSION } = require('../dist/src/dispatch/pre-trip-checklist');
  const version = PRE_TRIP_CHECKLIST.version;
  const { rows } = await db.query(`SELECT a.booking_uuid AS "bookingUuid", a.service_date AS date, a.driver_id AS "driverId",
    a.vehicle_id AS "vehicleId", d.user_id AS "userId" FROM dispatch_assignments a JOIN drivers d ON d.id = a.driver_id
    WHERE a.state='CONFIRMED' AND a.vehicle_id IS NOT NULL AND d.user_id IS NOT NULL AND a.service_date <= $1
    ORDER BY a.service_date, a.booking_uuid`, [today]);
  const trips = rows.filter((row) => demo.has(row.bookingUuid));
  const inspect = async (trip, revision, failedCode, hour) => {
    const id = seedId(`inspection-${revision}`, trip.bookingUuid), at = manilaTime(trip.date, hour);
    const answers = PRE_TRIP_CHECKLIST.items.map(({ code }) => code === failedCode
      ? { itemCode: code, passed: false, note: 'Found during the walk-around check.' } : { itemCode: code, passed: true });
    await insertOwned(db, owned, 'bms_pre_trip_inspections', {
      id, booking_uuid: trip.bookingUuid, trip_id: seedId('trip', trip.bookingUuid), revision,
      driver_user_id: trip.userId, driver_id: trip.driverId, vehicle_id: trip.vehicleId, checklist_version: version,
      checklist_snapshot: JSON.stringify(PRE_TRIP_CHECKLIST.items), answers: JSON.stringify(answers), attested: true,
      outcome: failedCode ? 'FAIL' : 'PASS', body_hash: hash({ checklistVersion: version, answers, attested: true }),
      completed_at: at, created_at: at,
    }, trip.bookingUuid);
    return { id, at };
  };
  const start = (trip, inspection) => insertOwned(db, owned, 'bms_pre_trip_starts', {
    id: seedId('trip-start', trip.bookingUuid), booking_uuid: trip.bookingUuid, inspection_id: inspection.id,
    driver_user_id: trip.userId, driver_id: trip.driverId, vehicle_id: trip.vehicleId, started_at: inspection.at, created_at: inspection.at,
  }, trip.bookingUuid);
  const fail = async (trip, code, cleared) => {
    const failed = await inspect(trip, 1, code, 5);
    const passed = cleared ? await inspect(trip, 2, null, 6) : null;
    await insertOwned(db, owned, 'bms_pre_trip_hold_reviews', {
      id: seedId('hold-review', trip.bookingUuid), booking_uuid: trip.bookingUuid, failed_inspection_id: failed.id,
      status: cleared ? 'CLEARED' : 'OPEN', raised_at: failed.at, cleared_by: cleared ? staff.ops : null,
      cleared_at: passed?.at ?? null, clear_reason: cleared ? 'Defect fixed at the garage; the truck passed again.' : null,
      passing_inspection_id: passed?.id ?? null,
    }, trip.bookingUuid);
    const eventId = seedId('pre-trip-event', trip.bookingUuid);
    await insertOwned(db, owned, 'bms_pre_trip_vmms_outbox', {
      event_id: eventId, inspection_id: failed.id, status: 'DELIVERED', attempts: 1, delivered_at: failed.at,
      next_attempt_at: failed.at, created_at: failed.at,
      payload: JSON.stringify({ eventId, inspectionId: failed.id, tripId: seedId('trip', trip.bookingUuid), vmmsVehicleId: trip.vehicleId,
        checklistVersion: version, completedAt: failed.at, failedItems: [{ itemCode: code, severity: PRE_TRIP_SEVERITY_BY_VERSION[version][code] }] }),
    }, trip.bookingUuid);
    if (passed) await start(trip, passed);
  };
  const codes = PRE_TRIP_CHECKLIST.items.map((item) => item.code);
  for (const [index, trip] of trips.filter((t) => t.date < today).filter((_, i) => i % 8 === 0).entries()) {
    if (index % 12 === 5) await fail(trip, codes[index % codes.length], true);
    else await start(trip, await inspect(trip, 1, null, 6));
  }
  // Today: one truck still held back, one passed and waiting to start
  const [held, ready] = trips.filter((t) => t.date === today);
  if (held) await fail(held, 'LIGHTS_HORN_ELECTRICAL', false);
  if (ready) await inspect(ready, 1, null, 6);
}

/** Blocks in every state, on days the truck has no trip, so nothing booked is disturbed. */
async function maintenanceHolds(db, owned, trucks, today, staff) {
  const { rows } = await db.query("SELECT vehicle_id AS id, service_date AS date FROM dispatch_assignments WHERE state IN ('PENDING','CONFIRMED','RELEASING') AND vehicle_id IS NOT NULL");
  const taken = new Set(rows.map((row) => `${row.id}|${row.date}`));
  const free = (from) => {
    const step = from < 0 ? -1 : 1;
    for (let offset = from; Math.abs(offset) < 400; offset += step) {
      const day = datePlus(today, offset);
      for (const truck of trucks) {
        const key = `${truck.id}|${day}`;
        if (!taken.has(key)) { taken.add(key); return { truck, day }; }
      }
    }
    return null;
  };
  const specs = [
    ...[-330, -270, -210, -150, -90, -30].map((from) => ({ state: 'CONFIRMED', from })),
    { state: 'CANCELLED', from: -200 }, { state: 'RELEASED', from: -120 }, { state: 'HELD', from: -60 },
    { state: 'REPLACED', from: -45 }, { state: 'CONFIRMED', from: 4 }, { state: 'PENDING', from: 9 },
    { state: 'PENDING', from: 12, reason: 'Truck is needed that week; please move it.' },
  ];
  for (const [index, spec] of specs.entries()) {
    const slot = free(spec.from);
    if (!slot) continue;
    const planned = datePlus(slot.day, -5);
    const when = manilaTime(planned < today ? planned : datePlus(today, -1), 9);
    const reviewed = ['CONFIRMED', 'REPLACED'].includes(spec.state) || Boolean(spec.reason);
    await insertOwned(db, owned, 'vmms_maintenance_holds', {
      id: seedId('maintenance-hold', index), hold_request_id: seedId('maintenance-hold-request', index), body_hash: hash([index, slot.day]),
      vehicle_id: slot.truck.id, plate_number: slot.truck.plate, maintenance_schedule_id: `DEMO-MS-${index + 1}`,
      work_order_number: `WO-DEMO-${String(index + 1).padStart(3, '0')}`, start_date: slot.day, end_date: slot.day, state: spec.state,
      expires_at: when, schedule_version: 1, reviewed_by: reviewed ? staff.ops : null, reviewed_at: reviewed ? when : null,
      review_reason: spec.reason ?? null, created_at: when, updated_at: when,
    }, NO_BOOKING);
  }
}

/** Leave in every state, only on days that person has no trip. */
async function crewLeave(db, owned, crew, today, staff) {
  const { rows } = await db.query("SELECT driver_id, helper_ids, service_date AS date FROM dispatch_assignments WHERE state IN ('PENDING','CONFIRMED','RELEASING')");
  const busy = new Set(rows.flatMap((row) => [row.driver_id, ...(row.helper_ids ?? [])].map((id) => `${id}|${row.date}`)));
  const specs = [
    ...Array.from({ length: 18 }, (_, i) => ({ from: -350 + i * 18, status: i % 7 === 3 ? 'Rejected' : i % 9 === 4 ? 'Withdrawn' : 'Approved', kind: i % 6 === 5 ? 'EMERGENCY' : 'LEAVE' })),
    { from: 16, status: 'Approved', kind: 'LEAVE' }, { from: 20, status: 'Requested', kind: 'LEAVE' },
    { from: 23, status: 'Requested', kind: 'LEAVE' }, { from: 0, status: 'Requested', kind: 'EMERGENCY' },
  ];
  const reasons = { LEAVE: ['Family event in the province', 'Medical check-up', 'Personal errand', 'Vacation'], EMERGENCY: ['Family member in hospital', 'Flooding at home'] };
  for (const [index, spec] of specs.entries()) {
    const days = spec.kind === 'EMERGENCY' ? 1 : 1 + Math.floor(random(`leave:${index}`)() * 3);
    const start = datePlus(today, spec.from), dates = Array.from({ length: days }, (_, i) => datePlus(start, i));
    const person = crew.map((_, i) => crew[(index * 5 + i) % crew.length]).find((p) => dates.every((d) => !busy.has(`${p.id}|${d}`)));
    if (!person) continue;
    const id = seedId('leave', index), reason = reasons[spec.kind][index % reasons[spec.kind].length];
    const askedOn = datePlus(start, spec.kind === 'EMERGENCY' ? 0 : -7);
    const filed = manilaTime(askedOn < today ? askedOn : datePlus(today, -1), 7);
    const decided = spec.status === 'Requested' ? null : filed;
    const decider = spec.status === 'Withdrawn' ? person.userId : staff.admin;
    const added = await insertOwned(db, owned, 'crew_leave_requests', {
      id, crew_type: person.type, crew_id: person.id, crew_name: person.name, kind: spec.kind, start_date: start, end_date: dates.at(-1),
      reason, status: spec.status, requested_by: person.userId, requested_at: filed, decided_by: decided ? decider : null, decided_at: decided,
      decision_reason: spec.status === 'Rejected' ? 'The team is already short that week.' : null, updated_at: filed,
    }, NO_BOOKING);
    if (!added) continue;
    const event = (action, actor) => insertOwned(db, owned, 'crew_leave_events', { id: seedId(`leave-${action}`, index), request_id: id, actor_id: actor, action, created_at: filed }, NO_BOOKING);
    await event('filed', person.userId);
    if (decided) await event(spec.status === 'Withdrawn' ? 'withdrawn' : spec.status === 'Rejected' ? 'rejected' : spec.kind === 'EMERGENCY' ? 'confirmed' : 'approved', decider);
  }
}

/**
 * Most licences are good for a year or more; a few are close to expiry or past it, with renewals in
 * every state. Only drivers with no expiry yet are touched.
 */
async function licences(db, owned, drivers, today, staff) {
  const { rows } = await db.query('SELECT id FROM drivers WHERE license_expiry IS NULL');
  const blank = new Set(rows.map((row) => row.id));
  const ahead = await db.query("SELECT driver_id FROM dispatch_assignments WHERE service_date >= $1 AND state IN ('PENDING','CONFIRMED','RELEASING')", [today]);
  const trips = new Map();
  for (const row of ahead.rows) trips.set(row.driver_id, (trips.get(row.driver_id) ?? 0) + 1);
  // The driver with the fewest trips ahead is the one shown as expired
  const ordered = [...drivers].sort((a, b) => (trips.get(a.id) ?? 0) - (trips.get(b.id) ?? 0) || a.id.localeCompare(b.id));
  for (const [index, driver] of ordered.entries()) {
    if (!blank.has(driver.id)) continue;
    const offset = index === 0 ? -12 : index === 1 ? 18 : index === 2 ? 27 : 200 + ((index * 53) % 900);
    const expiry = datePlus(today, offset);
    await db.query('UPDATE drivers SET license_expiry=$1 WHERE id=$2', [expiry, driver.id]);
    const now = manilaTime(today, 6);
    if (offset <= 30) {
      await insertOwned(db, owned, 'driver_license_reminders', {
        id: seedId('licence-reminder', driver.id), driver_id: driver.id, license_expiry: expiry,
        next_reminder_at: offset < 0 ? null : manilaTime(datePlus(today, 7), 6), expired_notice_sent_at: offset < 0 ? now : null,
        created_at: now, updated_at: now,
      }, NO_BOOKING);
    }
    // Waiting, rejected, and approved (an approved one already moved the expiry)
    const status = index === 1 ? 'Requested' : index === 2 ? 'Rejected' : index === 3 || index === 4 ? 'Approved' : null;
    if (!status) continue;
    const asked = manilaTime(datePlus(today, status === 'Requested' ? -2 : -40 - index), 10);
    await insertOwned(db, owned, 'driver_license_renewal_requests', {
      id: seedId('licence-renewal', driver.id), driver_id: driver.id, proposed_expiry: status === 'Approved' ? expiry : datePlus(expiry, 1825),
      status, requested_by: driver.userId, requested_at: asked, decided_by: status === 'Requested' ? null : staff.admin,
      decided_at: status === 'Requested' ? null : asked, decision_reason: status === 'Rejected' ? 'The photo of the new licence is unreadable.' : null,
      updated_at: asked,
    }, NO_BOOKING);
  }
}

/** Open repairs as VRMS has them now (route C5): VRMS does not send them again after a reset. */
async function repairs(db, owned, trucks, auth) {
  let found = 0;
  try {
    for (const truck of trucks) {
      const { repair } = await auth.activeRepair(truck.id);
      if (!repair) continue;
      found++;
      // Version 0, so any update VRMS sends later wins
      await insertOwned(db, owned, 'vrms_repairs', {
        repair_ticket_id: repair.repairTicketId, repair_ticket_number: repair.repairTicketNumber, vehicle_id: truck.id, plate_number: truck.plate,
        repair_status: repair.repairStatus, repair_status_label: repair.repairStatusLabel, reason: repair.reason ?? '',
        expected_return_at: repair.expectedReturnAt, change_reason: 'Read at reseed', event_version: 0, occurred_at: repair.openedAt,
      }, NO_BOOKING);
      await db.query(`INSERT INTO vehicle_dispatch_profiles(vehicle_id, status_reason, status_since, expected_back_at, updated_at)
        VALUES($1,$2,$3,$4,now()) ON CONFLICT(vehicle_id) DO NOTHING`, [truck.id, repair.reason, repair.openedAt, repair.expectedReturnAt]);
    }
  } catch {
    console.log('VRMS repairs could not be read and were skipped; run the seed again with VRMS up.');
  }
  return found;
}

export async function seedDispatchFeatures(db, owned, { demo, trucks, drivers, helpers, people, today, auth }) {
  const staff = staffIds(people);
  const crew = [...drivers.map((p) => ({ ...p, type: 'DRIVER', userId: p.user_id })), ...helpers.map((p) => ({ ...p, type: 'HELPER', userId: p.user_id }))];
  await preTrips(db, owned, demo, today, staff);
  await maintenanceHolds(db, owned, trucks, today, staff);
  await crewLeave(db, owned, crew, today, staff);
  await licences(db, owned, crew.filter((p) => p.type === 'DRIVER'), today, staff);
  return repairs(db, owned, trucks, auth);
}
