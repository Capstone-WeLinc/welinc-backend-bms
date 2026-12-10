// Dispatch's part of the demo (spec bms/0030): give each demo booking that booking marked Assigned or
// Completed a truck of its type, a driver and helpers, mostly from one garage, and its job order.
// Runs after the crew seed in `npm run seed`; reads the bookings from booking's internal API.
import { assertSeedAllowed } from './seed-guard.mjs';
import {
  DATASET, TRUCK_TYPES, isDemoBooking, helpersFor, garageRoutes, dispatchTime, manilaToday, manilaTime, seedId, random,
  serviceAuth, internal, queries, ownedRecords, insertOwned, removeStale, transaction, seedError, reportSeedFailure,
} from './demo-common.mjs';
import { seedDispatchFeatures } from './seed-features.mjs';
import { readFile } from 'node:fs/promises';
import pg from 'pg';

/** Split people over the garages by how many trucks each has, so every garage gets a crew. */
function homeGarages(people, trucks) {
  const garages = [...new Set(trucks.map((t) => t.garage))].sort();
  const weight = Object.fromEntries(garages.map((g) => [g, trucks.filter((t) => t.garage === g).length]));
  const total = trucks.length, home = new Map(), filled = Object.fromEntries(garages.map((g) => [g, 0]));
  people.forEach((person, index) => {
    // The garage furthest below its share takes the next person.
    const garage = garages.reduce((best, g) => ((index + 1) * weight[g] / total - filled[g] > (index + 1) * weight[best] / total - filled[best] ? g : best), garages[0]);
    filled[garage]++;
    home.set(person.id, garage);
  });
  return home;
}

async function main() {
  assertSeedAllowed();
  const bookings = await internal(process.env.BOOKING_API_URL, '/internal/booking');
  const known = new Set(bookings.map((b) => b.id));
  const demo = bookings.filter(isDemoBooking);
  const auth = serviceAuth();
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  try {
    const result = await transaction(db, async () => {
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [DATASET]);
      // Rows of bookings booking removed (an old demo or plan) go too, unless someone edited them.
      const stale = await removeStale(db, (bookingUuid) => known.has(bookingUuid), ['bms_pre_trip_starts', 'bms_pre_trip_hold_reviews', 'bms_pre_trip_vmms_outbox', 'bms_pre_trip_inspections', 'dispatch_job_orders', 'dispatch_assignments']);
      const owned = await ownedRecords(db);
      const todo = demo
        .filter((b) => ['Assigned', 'Completed'].includes(b.status) && !owned.has(`dispatch_assignments:${b.id}`))
        .sort((a, b) => `${a.date} ${dispatchTime(a.preferredTime)}`.localeCompare(`${b.date} ${dispatchTime(b.preferredTime)}`));
      const trucks = (await auth.fleet()).filter((t) => t.truckType);
      const [driversResult, helpersResult, assignmentsResult] = await queries(db, [
        ['SELECT id, user_id FROM drivers WHERE is_active AND deleted_at IS NULL AND user_id IS NOT NULL ORDER BY user_id'],
        ['SELECT id, user_id FROM helpers WHERE is_active AND user_id IS NOT NULL ORDER BY user_id'],
        ["SELECT service_date, vehicle_id, driver_id, helper_ids FROM dispatch_assignments WHERE state IN ('PENDING','CONFIRMED','RELEASING')"],
      ]);
      // Only people whose account is active with the role, as the scheduling screen allows.
      const identities = await (await auth.directory()).lookup([...driversResult.rows, ...helpersResult.rows].map((r) => r.user_id));
      const eligible = (row, role) => { const p = identities.get(row.user_id); return p && p.isActive && !p.deleted && !p.erased && p.roles.includes(role) && !(p.temporaryRoles ?? []).includes(role); };
      const named = (row) => ({ ...row, name: identities.get(row.user_id).name });
      const drivers = driversResult.rows.filter((r) => eligible(r, 'DRIVER')).map(named);
      const helpers = helpersResult.rows.filter((r) => eligible(r, 'HELPER')).map(named);
      if (!drivers.length || !helpers.length) throw seedError('LINKED_SUITE_CREW_REQUIRED_RUN_CREW_SEED');
      const driverHome = homeGarages(drivers, trucks), helperHome = homeGarages(helpers, trucks);

      // What is already busy each day, including demo rows from an earlier run.
      const busy = new Map();
      const day = (date) => { if (!busy.has(date)) busy.set(date, { vehicles: new Set(), crew: new Set() }); return busy.get(date); };
      for (const row of assignmentsResult.rows) {
        const slot = day(row.service_date);
        if (row.vehicle_id) slot.vehicles.add(row.vehicle_id);
        if (row.driver_id) slot.crew.add(row.driver_id);
        for (const id of row.helper_ids ?? []) slot.crew.add(id);
      }
      const trips = new Map();
      const leastUsed = (list) => list.sort((a, b) => (trips.get(a.id) ?? 0) - (trips.get(b.id) ?? 0) || a.id.localeCompare(b.id));
      const today = manilaToday();
      const [{ value: firstNumber }] = (await db.query("SELECT last_value + CASE WHEN is_called THEN 1 ELSE 0 END AS value FROM dispatch_job_order_no_seq")).rows;
      let inserted = 0, skipped = 0, number = Number(firstNumber);

      for (const booking of todo) {
        const r = random(`dispatch:${booking.id}`), slot = day(booking.date);
        const type = booking.selectedTruck?.truckTypeId, code = booking.deliveryCategory;
        const sameType = trucks.filter((t) => t.truckType === type && !slot.vehicles.has(t.id));
        // Today and later: an available truck if there is one. Garage: one that serves the route.
        const usable = booking.date >= today && sameType.some((t) => t.status === 'AVAILABLE') ? sameType.filter((t) => t.status === 'AVAILABLE') : sameType;
        const local = usable.filter((t) => garageRoutes(t.garage).includes(code));
        const truck = leastUsed(local.length ? local : usable)[0];
        if (!truck) { skipped++; continue; }
        const free = (list, home) => list.filter((p) => !slot.crew.has(p.id) && (home === undefined || home.get(p.id) === truck.garage));
        // Mostly the truck's own garage; now and then someone covers from another one.
        const driver = leastUsed(r() < 0.1 ? free(drivers) : free(drivers, driverHome))[0] ?? leastUsed(free(drivers))[0];
        const count = helpersFor(booking.selectedTruck?.name, type ?? TRUCK_TYPES.van);
        let crew = leastUsed(free(helpers, helperHome)).slice(0, count);
        if (crew.length < count) crew = [...crew, ...leastUsed(free(helpers).filter((h) => !crew.includes(h))).slice(0, count - crew.length)];
        if (!driver || crew.length < count) { skipped++; continue; }

        const time = dispatchTime(booking.preferredTime);
        const assignedAt = new Date(Math.min(Date.parse(booking.createdAt) + 3 * 3600000, Date.parse(manilaTime(booking.date, 6)))).toISOString();
        const added = await insertOwned(db, owned, 'dispatch_assignments', {
          id: booking.id, booking_uuid: booking.id, service_date: booking.date, dispatch_time: time, garage: truck.garage,
          delivery_type: 'Inhouse', vehicle_id: truck.id, driver_id: driver.id, helper_ids: crew.map((h) => h.id), state: 'CONFIRMED',
          confirm_command_id: seedId('assignment-command', booking.id), booking_version: 1, created_at: assignedAt, updated_at: assignedAt,
        }, booking.id);
        if (!added) { skipped++; continue; }
        slot.vehicles.add(truck.id); slot.crew.add(driver.id); crew.forEach((h) => slot.crew.add(h.id));
        for (const id of [truck.id, driver.id, ...crew.map((h) => h.id)]) trips.set(id, (trips.get(id) ?? 0) + 1);
        // Job order numbers come from the app's own sequence, in service date order, so they never clash.
        await insertOwned(db, owned, 'dispatch_job_orders', {
          id: booking.id, job_order_no: `JO-${booking.date.slice(0, 4)}-${String(number).padStart(4, '0')}`, booking_uuid: booking.id,
          booking_id_alias: booking.bookingId, client: booking.client, service_date: booking.date, truck: truck.plate,
          team: [driver.name, ...crew.map((h) => h.name)].join(', ').slice(0, 100), total_amount: booking.amount,
          status: booking.date <= today ? 'Distributed' : 'Pending', state: 'ACTIVE', needs_update: false,
          generated_at: assignedAt, created_at: assignedAt, updated_at: assignedAt,
        }, booking.id);
        number++;
        inserted++;
      }
      if (number > Number(firstNumber)) await db.query("SELECT setval('dispatch_job_order_no_seq', $1)", [number - 1]);
      const { people } = JSON.parse(await readFile(new URL('../prisma/seeds/people.json', import.meta.url), 'utf8'));
      const repairs = await seedDispatchFeatures(db, owned, { demo: new Set(demo.map((b) => b.id)), trucks, drivers, helpers, people, today, auth });
      return { inserted, skipped, repairs, ...stale };
    });
    console.log(`Dispatch demo: ${result.inserted} trips assigned${result.skipped ? `, ${result.skipped} left without a free truck or crew` : ''}; ${result.removed} old demo trips removed, ${result.kept} edited ones kept; ${result.repairs} open VRMS repairs.`);
  } finally { await db.end(); }
}
main().catch(reportSeedFailure);
