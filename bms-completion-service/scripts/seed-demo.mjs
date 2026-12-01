// Completion's part of the demo (spec bms/0030): the work outcome, payment, refund and daily
// submission of every completed demo booking. Runs in `npm run seed` after booking and dispatch;
// reads bookings and trips from their internal APIs.
import { assertSeedAllowed } from './seed-guard.mjs';
import {
  DATASET, isDemoBooking, paymentFor, balanceDue, COLLECTION_METHOD, dispatchTime, manilaToday, manilaTime, seedId, random, pick, weighted,
  internal, ownedRecords, insertOwned, removeStale, transaction, seedError, reportSeedFailure,
} from './demo-common.mjs';
import { readFile } from 'node:fs/promises';
import pg from 'pg';

const NOTES = ['All items delivered; customer signed the job order.', 'Delivered complete, no damage reported.', 'Customer checked the items on arrival; no issues.', 'Delivered; customer asked for the cabinets on the 2nd floor.', 'Job done ahead of schedule.'];

async function actors() {
  const { people } = JSON.parse(await readFile(new URL('../prisma/seeds/people.json', import.meta.url), 'utf8'));
  const actor = (role) => people.find((p) => p.state === 'active' && p.roles.some((r) => r.system === 'BMS' && r.role === role))?.id;
  const result = { admin: actor('ADMIN'), cs: actor('CUSTOMER_SUPPORT') };
  if (!result.admin || !result.cs) throw seedError('SUITE_ACTORS_REQUIRED');
  return result;
}
/** Run work over items, a few at a time. */
async function inBatches(items, size, work) {
  const results = [];
  for (let i = 0; i < items.length; i += size) results.push(...await Promise.all(items.slice(i, i + size).map(work)));
  return results;
}

async function main() {
  assertSeedAllowed();
  const people = await actors();
  const bookings = await internal(process.env.BOOKING_API_URL, '/internal/booking');
  const known = new Set(bookings.map((b) => b.id));
  const assignments = new Map((await internal(process.env.DISPATCH_API_URL, '/internal/dispatch/assignments')).map((a) => [a.bookingUuid, a]));
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  try {
    const owned = await ownedRecords(db);
    const today = manilaToday();
    const completed = bookings.filter((b) => isDemoBooking(b) && b.status === 'Completed' && b.date < today && !owned.has(`work_outcomes:${b.id}`));
    // The truck and team on each trip, from its job order (only for the jobs still to seed).
    const orders = new Map(await inBatches(completed.filter((b) => assignments.has(b.id)), 8, async (b) =>
      [b.id, (await internal(process.env.DISPATCH_API_URL, `/internal/dispatch/job-orders/${b.id}`)).item]));
    const result = await transaction(db, async () => {
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [DATASET]);
      const stale = await removeStale(db, (bookingUuid) => known.has(bookingUuid), ['refund_requests', 'refunds', 'approval_audit_events', 'collections', 'daily_submissions', 'work_outcomes']);
      let inserted = 0;
      const days = new Map();
      for (const booking of completed) {
        const assignment = assignments.get(booking.id), order = orders.get(booking.id);
        if (!assignment || !order) continue; // no trip on record: nothing to complete
        const r = random(`completion:${booking.id}`), start = Number(dispatchTime(booking.preferredTime).slice(0, 2));
        const finishedAt = manilaTime(booking.date, Math.min(start + 5 + Math.floor(r() * 3), 21), Math.floor(r() * 60));
        const amount = Number(booking.amount);
        const added = await insertOwned(db, owned, 'work_outcomes', {
          booking_uuid: booking.id, booking_id_alias: booking.bookingId, booking_no: booking.bookingNo, client: booking.client,
          service: booking.service, service_date: booking.date, amount_due: amount, status: 'COMPLETED', post_service_status: 'Finalized',
          arrival_time: dispatchTime(booking.preferredTime), completion_notes: pick(r, NOTES), finalized_by: people.cs, finalized_at: finishedAt,
          confirm_command_id: seedId('work-command', booking.id), booking_version: 2, created_at: finishedAt, updated_at: finishedAt,
        }, booking.id);
        if (!added) continue;
        inserted++;
        const payment = paymentFor(booking);
        const day = days.get(booking.date) ?? { pending: false, paid: false, first: booking.id };
        days.set(booking.date, day);
        if (payment === 'unpaid') continue;
        if (payment === 'pending') { day.pending = true; }
        else day.paid = true;
        const collectionId = seedId('collection', booking.id), verified = payment !== 'pending';
        // Paid the way the client booked; COD is collected as cash (spec bms/0040).
        const method = COLLECTION_METHOD[booking.requestedPaymentMethod] ?? weighted(r, [['Cash', 40], ['GCash', 35], ['BDO', 15], ['Xendit', 10]]);
        // The collection is what the client still owed after the down payment.
        const due = balanceDue(booking);
        const collected = payment === 'partial' ? Math.round(due / 2) : due;
        const reference = method === 'Cash' ? `OR-${String(10000 + Math.floor(r() * 89999))}` : method === 'GCash' ? String(1000000000000 + Math.floor(r() * 8999999999999)) : `${method}-${String(100000 + Math.floor(r() * 899999))}`;
        await insertOwned(db, owned, 'collections', {
          id: collectionId, idempotency_key: seedId('collection-request', booking.id), booking_uuid: booking.id, booking_id_alias: booking.bookingId,
          booking_no: booking.bookingNo, client_name: booking.client, garage: assignment.garage, delivery_type: assignment.deliveryType ?? 'Inhouse',
          plate_number: order.truck, assigned_team: order.team, amount: collected,
          method, reference, collected_at: finishedAt, business_date: booking.date, status: verified ? 'VERIFIED' : 'PENDING', recorded_by: people.cs,
          verified_by: verified ? people.admin : null, verified_at: verified ? finishedAt : null,
          payment_command_id: verified ? seedId('payment-command', booking.id) : null, payment_expected_version: verified ? 3 : null,
          submitted_at: finishedAt, created_at: finishedAt,
        }, booking.id);
        await insertOwned(db, owned, 'approval_audit_events', {
          id: seedId('collection-audit', booking.id), item_type: 'collection', item_id: collectionId, actor_id: verified ? people.admin : people.cs,
          action: verified ? 'verified' : 'submitted', reason: verified ? 'Payment matched the deposit' : 'Awaiting verification', created_at: finishedAt,
        }, booking.id);
        if (payment === 'refunded') {
          const refundId = seedId('refund', booking.id), reason = pick(r, ['Delivery ran late; partial refund agreed with the customer', 'One item arrived scratched; partial refund', 'Shorter trip than quoted']);
          const refundAmount = Math.round(collected / 4);
          await insertOwned(db, owned, 'refunds', {
            id: refundId, idempotency_key: seedId('refund-payment', booking.id), collection_id: collectionId, amount: refundAmount, reason,
            refunded_at: finishedAt, business_date: booking.date, approved_by: people.admin, payment_command_id: seedId('refund-command', booking.id),
            payment_expected_version: 4, desired_payment_hold: true, projection_state: 'SYNCED', created_at: finishedAt,
          }, booking.id);
          await insertOwned(db, owned, 'refund_requests', {
            id: seedId('refund-request', booking.id), collection_id: collectionId, booking_uuid: booking.id, booking_no: booking.bookingNo,
            client_name: booking.client, amount: refundAmount, reason, status: 'Refunded', requested_by: people.cs, requested_at: finishedAt,
            decided_by: people.admin, decided_at: finishedAt, decision_reason: 'Approved', refund_id: refundId,
          }, booking.id);
        }
      }
      // A day is submitted once its collections are all verified; a real submission always wins.
      for (const [date, day] of days) {
        if (day.pending || !day.paid) continue;
        await insertOwned(db, owned, 'daily_submissions', { date, submitted_at: manilaTime(date, 21), submitted_by: people.cs }, day.first);
      }
      return { inserted, ...stale };
    });
    console.log(`Completion demo: ${result.inserted} completed jobs with their payments; ${result.removed} old demo jobs removed, ${result.kept} edited ones kept.`);
  } finally { await db.end(); }
}
main().catch(reportSeedFailure);
