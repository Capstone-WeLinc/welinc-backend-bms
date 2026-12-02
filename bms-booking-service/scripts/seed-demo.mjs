// Booking's part of the demo (spec bms/0030): plan a year of bookings on the VMMS fleet once, then
// insert what is missing. Runs as the second step of `npm run seed`; safe to run again.
import { assertSeedAllowed } from './seed-guard.mjs';
import {
  DATASET, planDemo, fleetFingerprint, manilaToday, manilaTime, datePlus, seedId, serviceAuth, seedError,
  ownedRecords, insertOwned, removeStale, transaction, reportSeedFailure,
} from './demo-common.mjs';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';

async function actors() {
  const { people } = JSON.parse(await readFile(new URL('../prisma/seeds/people.json', import.meta.url), 'utf8'));
  const ops = people.find((p) => p.state === 'active' && p.roles.some((r) => r.system === 'BMS' && r.role === 'OPERATIONS'))?.id;
  if (!ops) throw seedError('SUITE_ACTORS_REQUIRED');
  return { ops };
}

/** The stored plan, or a new one when there is none yet or the bookable fleet changed. */
async function currentPlan(db) {
  const saved = (await db.query('SELECT manifest FROM bms_demo_seed_runs WHERE dataset_key=$1', [DATASET])).rows[0]?.manifest;
  let trucks;
  try { trucks = (await serviceAuth().fleet()).filter((t) => t.truckType); }
  catch (error) {
    if (saved) { console.log('VMMS fleet unavailable; using the stored demo plan.'); return saved; }
    throw error;
  }
  if (!trucks.length) throw seedError('NO_BOOKABLE_VMMS_TRUCK');
  const fingerprint = fleetFingerprint(trucks);
  if (saved && saved.fleet === fingerprint && !process.env.BMS_SEED_REPLAN) return saved;
  const rates = (await db.query('SELECT id, truck_type_id AS "truckTypeId", location_code AS "locationCode", name, rate_6hr AS rate FROM truck_rates WHERE is_active ORDER BY id')).rows;
  // The add-ons a client can book, at the prices the web wizard charges (spec bms/0040).
  const materials = (await db.query('SELECT name, price FROM protective_materials_catalog ORDER BY name')).rows;
  // Real bookings keep their numbers: the demo numbers each day after the highest real one.
  const lastNumbers = Object.fromEntries((await db.query(
    `SELECT split_part(booking_no,'-',2) AS day, max(split_part(booking_no,'-',3)::int) AS n FROM bookings
     WHERE booking_no ~ '^BN-[0-9]{8}-[0-9]+$' AND id NOT IN (SELECT booking_uuid FROM bms_demo_seed_records) GROUP BY 1`)).rows.map((r) => [r.day, r.n]));
  const anchor = process.env.BMS_SEED_ANCHOR_DATE || manilaToday();
  const plan = { dataset: DATASET, anchor, fleet: fingerprint, trucks: trucks.length, bookings: planDemo({ anchor, trucks, rates, materials, lastNumbers }) };
  await db.query(`INSERT INTO bms_demo_seed_runs(dataset_key, manifest, phase) VALUES($1,$2,'planned')
    ON CONFLICT(dataset_key) DO UPDATE SET manifest=EXCLUDED.manifest, phase='planned', updated_at=now()`, [DATASET, plan]);
  console.log(`${saved ? 'Fleet changed; replanned' : 'Planned'} ${plan.bookings.length} demo bookings over ${trucks.length} bookable trucks from ${datePlus(anchor, -365)} to ${datePlus(anchor, 14)}.`);
  return plan;
}

async function main() {
  assertSeedAllowed();
  const { ops } = await actors();
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  try {
    const result = await transaction(db, async () => {
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [DATASET]);
      const plan = await currentPlan(db);
      const ids = new Set(plan.bookings.map((b) => b.id));
      const stale = await removeStale(db, (bookingUuid) => ids.has(bookingUuid), ['approval_audit_events', 'internal_booking_commands', 'bookings']);
      await db.query('DELETE FROM bms_demo_seed_runs WHERE dataset_key <> $1', [DATASET]);
      const owned = await ownedRecords(db);
      let inserted = 0;
      for (const item of plan.bookings) {
        const assigned = item.state === 'assigned' || item.state === 'completed', completed = item.state === 'completed';
        const version = completed ? 3 + Number(item.paid) + Number(item.refunded) : assigned ? 2 : 1;
        const added = await insertOwned(db, owned, 'bookings', {
          id: item.id, booking_id: `WL-${item.id}`, booking_no: item.bookingNo, client: item.client, full_name: item.fullName,
          contact: item.contact, email: item.email, service: item.service, service_type: item.service, delivery_category: item.code,
          selected_truck: JSON.stringify({ id: item.rateId, name: item.rateName, rate: item.rate, truckTypeId: item.truckType, locationCode: item.code }),
          date: item.date, preferred_time: item.time, pickup_address: item.pickup, delivery_address: item.delivery,
          delivery_location: item.deliveryCity, estimated_items: item.estimatedItems, item_details: item.itemDetails,
          special_instructions: item.instructions, notes: item.instructions,
          // What the web wizard saves with every booking (spec bms/0040).
          requested_payment_method: item.paymentMethod, protective_materials: item.materials, has_insurance: item.insurance,
          permit_required: item.permit, services_availed: item.specials, additional_services_availed: JSON.stringify([]),
          pickup_landmark: item.pickupLandmark, delivery_landmark: item.deliveryLandmark,
          amount: item.amount, total_amount: item.totalAmount, downpayment: item.downpayment,
          status: completed ? 'Completed' : item.state === 'cancelled' ? 'Cancelled' : assigned ? 'Assigned' : 'For Plotting',
          version, operational_hold: assigned, payment_hold: item.paid, assignment_reference: assigned ? item.id : null,
          created_at: item.createdAt, updated_at: item.createdAt,
        }, item.id);
        inserted += Number(added);
        if (!added) continue; // seeded before (kept as it is now) or a real booking holds the number
        const at = (hour) => manilaTime(item.date, hour);
        const assignedAt = new Date(Math.min(Date.parse(item.createdAt) + 3 * 3600000, Date.parse(at(6)))).toISOString();
        const command = (kind, key, expectedVersion, extra, status, createdAt) => {
          const commandId = seedId(key, item.id), input = { commandId, kind, expectedVersion, ...extra };
          return insertOwned(db, owned, 'internal_booking_commands', {
            command_id: commandId, booking_uuid: item.id, kind,
            payload_hash: createHash('sha256').update(JSON.stringify({ id: item.id, input })).digest('hex'),
            result: { applied: true, duplicate: false, bookingId: item.id, version: expectedVersion + 1, status }, created_at: createdAt,
          }, item.id);
        };
        if (assigned) {
          await command('ConfirmAssignment', 'assignment-command', 1, { reference: item.id, actor: ops }, 'Assigned', assignedAt);
          await insertOwned(db, owned, 'approval_audit_events', { id: seedId('booking-audit', item.id), item_type: 'booking', item_id: item.id, actor_id: ops, action: 'assigned', reason: 'Scheduled by operations', created_at: assignedAt }, item.id);
        }
        if (completed) await command('ConfirmWorkCompletion', 'work-command', 2, {}, 'Completed', at(15));
        if (item.paid) await command('SetPaymentHold', 'payment-command', 3, { paymentHold: true }, 'Completed', at(17));
        if (item.refunded) await command('SetPaymentHold', 'refund-command', 4, { paymentHold: true }, 'Completed', at(18));
      }
      await db.query("UPDATE bms_demo_seed_runs SET phase='booking', updated_at=now() WHERE dataset_key=$1", [DATASET]);
      return { planned: plan.bookings.length, inserted, removedOld: stale.removed, keptEdited: stale.kept };
    });
    console.log(`Booking demo: ${result.inserted} new of ${result.planned} planned bookings; ${result.removedOld} old demo bookings removed, ${result.keptEdited} edited ones kept.`);
  } finally { await db.end(); }
}
main().catch(reportSeedFailure);
