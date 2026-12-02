/**
 * The projection's two kinds of run (spec bms/0037).
 *
 * - Full: reads every booking, confirmed assignment, work outcome, verified collection and synced
 *   refund, rewrites them all and removes bookings that are gone. On start and once an hour, as a
 *   safety net.
 * - Changes: asks each service only for what changed since the last run (a minute of overlap), then
 *   reads the whole picture of just those bookings and rewrites them. Every 10 seconds.
 *
 * `source(service, path, body?)` calls a BMS service's internal API (GET, or POST with a body).
 */
import { replaceSales, salesRows, writeSales } from './sales.mjs';

/** Each "changes" run looks this much further back than the last run started, for clock and commit gaps. */
export const OVERLAP_MS = 60_000;
/** The internal by-id lookups take at most 1000 ids; ask 500 at a time. */
const BATCH = 500;

function moneyCents(value) { return Math.round(Number(value ?? 0) * 100); }

async function inBatches(ids, ask) {
  const answers = [];
  for (let start = 0; start < ids.length; start += BATCH) answers.push(await ask(ids.slice(start, start + BATCH)));
  return answers;
}

/** Writes the given bookings with their confirmed assignment, work outcome and payments (the full run's loop, unchanged). */
export async function writeBookings(client, { bookings, assignments, completion }) {
  const assignmentByBooking = new Map(assignments.map((row) => [row.bookingUuid, row]));
  const workByBooking = new Map(completion.work.map((row) => [row.bookingUuid, row]));
  const refundsByCollection = new Map();
  for (const refund of completion.refunds) refundsByCollection.set(refund.collectionId, (refundsByCollection.get(refund.collectionId) || 0) + moneyCents(refund.amount));
  const collectionsByBooking = new Map();
  for (const collection of completion.collections) {
    const list = collectionsByBooking.get(collection.bookingUuid) || [];
    list.push(collection);
    collectionsByBooking.set(collection.bookingUuid, list);
  }
  for (const booking of bookings) {
    const assignment = assignmentByBooking.get(booking.id);
    const work = workByBooking.get(booking.id);
    const collections = collectionsByBooking.get(booking.id) || [];
    const paidCents = collections.reduce((sum, row) => sum + moneyCents(row.amount) - (refundsByCollection.get(row.id) || 0), 0);
    const amountCents = booking.amount == null ? null : moneyCents(booking.amount);
    const paymentStatus = paidCents <= 0 ? 'Pending' : amountCents !== null && paidCents >= amountCents ? 'Paid' : 'Partial';
    const lastCollection = collections.at(-1);
    await client.query(`INSERT INTO bookings (
      id, booking_id, booking_no, client, service, date, pickup_address, delivery_address,
      status, amount, created_at, updated_at, service_type, address, payment_status,
      payment_method, full_name, contact, email, notes, services_availed, protective_materials,
      post_service_status, amount_paid, arrival_time, additional_materials, completion_notes,
      issue_reported, issue_details, finalized_at, finalized_by, time)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32)
      ON CONFLICT (id) DO UPDATE SET
        booking_id=EXCLUDED.booking_id, booking_no=EXCLUDED.booking_no, client=EXCLUDED.client,
        service=EXCLUDED.service, date=EXCLUDED.date, pickup_address=EXCLUDED.pickup_address,
        delivery_address=EXCLUDED.delivery_address, status=EXCLUDED.status, amount=EXCLUDED.amount,
        updated_at=EXCLUDED.updated_at, service_type=EXCLUDED.service_type, address=EXCLUDED.address,
        payment_status=EXCLUDED.payment_status, payment_method=EXCLUDED.payment_method,
        full_name=EXCLUDED.full_name, contact=EXCLUDED.contact, email=EXCLUDED.email, notes=EXCLUDED.notes,
        services_availed=EXCLUDED.services_availed, protective_materials=EXCLUDED.protective_materials,
        post_service_status=EXCLUDED.post_service_status, amount_paid=EXCLUDED.amount_paid,
        arrival_time=EXCLUDED.arrival_time, additional_materials=EXCLUDED.additional_materials,
        completion_notes=EXCLUDED.completion_notes, issue_reported=EXCLUDED.issue_reported,
        issue_details=EXCLUDED.issue_details, finalized_at=EXCLUDED.finalized_at, finalized_by=EXCLUDED.finalized_by,
        time=EXCLUDED.time`,
      [booking.id, booking.bookingId, booking.bookingNo, booking.client, booking.service,
        booking.date, booking.pickupAddress, booking.deliveryAddress,
        booking.status, booking.amount, booking.createdAt, booking.updatedAt,
        booking.serviceType, booking.address, paymentStatus, lastCollection?.method ?? null,
        booking.fullName, booking.contact, booking.email, booking.notes,
        booking.servicesAvailed ?? [], booking.protectiveMaterials ?? [],
        work?.postServiceStatus ?? 'Pending Review', paidCents / 100,
        work?.arrivalTime ?? null, work?.additionalMaterials ?? [], work?.completionNotes ?? null,
        work?.issueReported ?? false, work?.issueDetails ?? null, work?.finalizedAt ?? null,
        work?.finalizedBy ?? null, booking.preferredTime ?? null]);
    await client.query(`INSERT INTO bms_projection_rows (booking_uuid, projected_at) VALUES ($1, now())
      ON CONFLICT (booking_uuid) DO UPDATE SET projected_at=now()`, [booking.id]);
    if (assignment) {
      await client.query(`INSERT INTO scheduled_bookings
        (id, booking_id, dispatch_time, garage, delivery_type, vehicle_id, driver_id, helper_ids, created_at, updated_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
        ON CONFLICT (booking_id) DO UPDATE SET dispatch_time=EXCLUDED.dispatch_time,
        garage=EXCLUDED.garage, delivery_type=EXCLUDED.delivery_type, vehicle_id=EXCLUDED.vehicle_id,
        driver_id=EXCLUDED.driver_id, helper_ids=EXCLUDED.helper_ids, updated_at=EXCLUDED.updated_at`,
        [assignment.id, booking.id, assignment.dispatchTime, assignment.garage,
          assignment.deliveryType, assignment.vehicleId, assignment.driverId, assignment.helperIds,
          assignment.createdAt, assignment.updatedAt]);
    } else {
      await client.query('DELETE FROM scheduled_bookings WHERE booking_id=$1', [booking.id]);
    }
  }
}

async function inTransaction(pool, work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}

/** Every booking, as the projection always did; also removes bookings that are gone. */
export async function fullSync(source, pool) {
  const [bookings, assignments, completion] = await Promise.all([
    source('booking', '/internal/booking'),
    source('dispatch', '/internal/dispatch/assignments'),
    source('completion', '/internal/completion/read-model'),
  ]);
  return inTransaction(pool, async (client) => {
    await writeBookings(client, { bookings, assignments, completion });
    const ids = bookings.map((booking) => booking.id);
    const stale = await client.query('SELECT booking_uuid FROM bms_projection_rows WHERE NOT (booking_uuid = ANY($1::uuid[]))', [ids]);
    for (const row of stale.rows) await client.query('DELETE FROM bookings WHERE id=$1', [row.booking_uuid]);
    await client.query('DELETE FROM bms_projection_rows WHERE NOT (booking_uuid = ANY($1::uuid[]))', [ids]);
    // Spec bms/0036: the Daily Sales rows, for the Admin Reports page's Daily and Monthly reports
    const sales = salesRows(completion.collections, completion.refunds);
    const salesWritten = await writeSales(client, sales);
    return { mode: 'full', bookings: bookings.length, assignments: assignments.length, sales: salesWritten ? sales.length : 'skipped' };
  });
}

/** Only the bookings that changed in any service since `since` (a Date), each rewritten from all three. */
export async function changesSync(source, pool, since) {
  const query = `?since=${encodeURIComponent(since.toISOString())}`;
  const [changedBookings, changedAssignments, changedCompletion] = await Promise.all([
    source('booking', `/internal/booking${query}`),
    source('dispatch', `/internal/dispatch/assignments${query}`),
    source('completion', `/internal/completion/read-model/changes${query}`),
  ]);
  const ids = [...new Set([
    ...changedBookings.map((booking) => booking.id),
    ...changedAssignments.map((assignment) => assignment.bookingUuid),
    ...changedCompletion.bookingUuids,
  ])];
  if (!ids.length) return { mode: 'changes', bookings: 0 };

  const known = new Set(changedBookings.map((booking) => booking.id));
  const missing = ids.filter((id) => !known.has(id));
  const [moreBookings, assignments, completions] = await Promise.all([
    inBatches(missing, (batch) => source('booking', '/internal/booking/by-ids', { ids: batch })),
    inBatches(ids, (batch) => source('dispatch', '/internal/dispatch/assignments/by-bookings', { bookingUuids: batch })),
    inBatches(ids, (batch) => source('completion', '/internal/completion/read-model/by-bookings', { bookingUuids: batch })),
  ]);
  // Only bookings that exist are projected, as in the full run
  const bookings = [...changedBookings, ...moreBookings.flat()];
  const completion = {
    work: completions.flatMap((answer) => answer.work),
    collections: completions.flatMap((answer) => answer.collections),
    refunds: completions.flatMap((answer) => answer.refunds),
  };
  return inTransaction(pool, async (client) => {
    await writeBookings(client, { bookings, assignments: assignments.flat(), completion });
    const projected = bookings.map((booking) => booking.id);
    const sales = salesRows(completion.collections, completion.refunds).filter((row) => projected.includes(row.bookingUuid));
    const salesWritten = await replaceSales(client, projected, sales);
    return { mode: 'changes', bookings: bookings.length, sales: salesWritten ? sales.length : 'skipped' };
  });
}
