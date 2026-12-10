// Spec bms/0078: completion's newer features: Daily Sales transactions and report versions, trip
// distances and monthly utilization. Utilization is written as already delivered, so none is sent.
import { isDemoBooking, datePlus, manilaTime, seedId, random, pesos, insertOwned, COLLECTION_METHOD, NO_BOOKING } from './demo-common.mjs';

const cents = (value) => Math.round(Number(value) * 100);

/** One report row, as the app builds it from a transaction. */
function reportRow(t) {
  const method = (name) => pesos(((t.bookingMethod === name ? cents(t.bookingAmount) : 0) + (t.addOnMethod === name ? cents(t.addOnAmount) : 0)) / 100);
  const total = pesos(t.totalAmount);
  return {
    id: t.id, bookingId: t.bookingId, bookingNo: t.bookingNo, clientName: t.clientName, date: t.reportDate, garage: t.garage,
    type: t.deliveryType, plateNumber: t.plateNumber, assignedTeam: t.assignedTeam, amount: total, sourceType: 'post-service',
    bookingAmount: pesos(t.bookingAmount), addOnAmount: pesos(t.addOnAmount),
    cashPayment: method('Cash'), bdoPayment: method('BDO'), gcashPayment: method('GCash'), xenditPayment: method('Xendit'),
    totalDailySales: total, dateOfPayment: t.reportDate, traceNo: t.bookingNo, checkedBy: '', notedBy: '', approvedBy: '',
    status: 'Submitted', reportStatus: 'Submitted',
  };
}
function summaryOf(date, items) {
  const sum = (field) => pesos(items.reduce((total, item) => total + cents(String(item[field]).replace(/[^0-9.-]/g, '')), 0) / 100);
  return {
    date, transactionCount: items.length, totalInHouse: items.filter((i) => i.type === 'Inhouse').length,
    totalSubcontracted: items.filter((i) => i.type === 'Subcon').length, totalCash: sum('cashPayment'), totalBdo: sum('bdoPayment'),
    totalGcash: sum('gcashPayment'), totalXendit: sum('xenditPayment'), totalSales: sum('totalDailySales'),
  };
}

export async function seedCompletionFeatures(db, owned, { bookings, assignments, people, today }) {
  const demo = new Map(bookings.filter(isDemoBooking).map((b) => [b.id, b]));
  const { rows: outcomes } = await db.query(`SELECT booking_uuid AS id, add_on_total AS "addOnTotal", reported_payment_method AS method,
    finalized_at AS "finalizedAt", issue_reported AS issue, reported_vmms_vehicle_id AS vehicle, submitted_at AS "submittedAt"
    FROM work_outcomes WHERE finalized ORDER BY service_date, booking_uuid`);
  const { rows: trips } = await db.query('SELECT booking_uuid AS id, garage, plate_number AS plate, assigned_team AS team, delivery_type AS type FROM collections');
  const fleetOf = new Map(trips.map((row) => [row.id, row]));
  const byDate = new Map();
  const months = new Map();
  for (const outcome of outcomes) {
    const booking = demo.get(outcome.id);
    if (!booking) continue;
    const fleet = fleetOf.get(outcome.id), assignment = assignments.get(outcome.id);
    const method = outcome.method ?? COLLECTION_METHOD[booking.requestedPaymentMethod];
    const addOn = Number(outcome.addOnTotal);
    const t = {
      id: seedId('daily-sale', booking.id), bookingId: booking.bookingId, bookingNo: booking.bookingNo, clientName: booking.client,
      reportDate: booking.date, bookingAmount: Number(booking.amount), addOnAmount: addOn,
      totalAmount: (cents(booking.amount) + cents(addOn)) / 100, bookingMethod: method, addOnMethod: addOn > 0 ? method : null,
      garage: fleet?.garage ?? assignment?.garage ?? 'Unassigned', deliveryType: fleet?.type ?? 'Inhouse',
      plateNumber: fleet?.plate ?? 'N/A', assignedTeam: fleet?.team ?? 'Unassigned',
    };
    await insertOwned(db, owned, 'daily_sales_transactions', {
      id: t.id, booking_uuid: booking.id, booking_id: t.bookingId, booking_no: t.bookingNo, client_name: t.clientName,
      report_date: t.reportDate, finalized_at: outcome.finalizedAt, finalized_by: people.cs, booking_amount: t.bookingAmount,
      add_on_amount: t.addOnAmount, total_amount: t.totalAmount, booking_method: t.bookingMethod, add_on_method: t.addOnMethod,
      garage: t.garage, delivery_type: t.deliveryType, plate_number: t.plateNumber, assigned_team: t.assignedTeam,
      issue_reported: outcome.issue, created_at: outcome.finalizedAt,
    }, booking.id);
    byDate.set(t.reportDate, [...(byDate.get(t.reportDate) ?? []), reportRow(t)]);

    if (!outcome.vehicle) continue;
    const km = Math.round((4 + random(`distance:${booking.id}`)() * 76) * 1000) / 1000;
    await db.query(`INSERT INTO bms_flow_e_trip_distance_snapshots(booking_uuid,vmms_vehicle_id,completed_at,distance_km)
      VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [booking.id, outcome.vehicle, outcome.submittedAt, km]);
    const month = new Date(outcome.submittedAt).toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' }).slice(0, 7);
    if (month >= today.slice(0, 7)) continue; // only finished months are summarised
    const key = `${outcome.vehicle}|${month}`;
    const group = months.get(key) ?? { vehicle: outcome.vehicle, month, trips: 0, km: 0 };
    group.trips++;
    group.km += km;
    months.set(key, group);
  }

  // A report for every day Customer Service submitted; now and then it was submitted again.
  const { rows: submitted } = await db.query('SELECT date, submitted_at AS at, submitted_by AS by FROM daily_submissions ORDER BY date');
  for (const [index, day] of submitted.entries()) {
    const items = byDate.get(day.date);
    if (!items) continue;
    for (let version = 1; version <= (index % 25 === 7 ? 2 : 1); version++) {
      await insertOwned(db, owned, 'daily_sales_reports', {
        id: seedId(`sales-report-${version}`, day.date), date: day.date, version,
        submitted_at: new Date(new Date(day.at).getTime() + (version - 1) * 3600000).toISOString(), submitted_by: day.by,
        summary: JSON.stringify(summaryOf(day.date, items)), items: JSON.stringify(items),
      }, NO_BOOKING);
    }
  }

  for (const [key, group] of months) {
    const eventId = seedId('utilization-event', key), summaryId = seedId('utilization', key);
    const start = `${group.month}-01`;
    const end = datePlus(`${datePlus(start, 31).slice(0, 7)}-01`, -1);
    const at = manilaTime(datePlus(end, 1), 3);
    const total = Math.round(group.km * 1000) / 1000;
    await insertOwned(db, owned, 'bms_utilization_vmms_outbox', {
      event_id: eventId, summary_id: summaryId, revision: 1, vmms_vehicle_id: group.vehicle, period_start: start, period_end: end,
      completed_trip_count: group.trips, total_distance_km: total, status: 'DELIVERED', attempts: 1, delivered_at: at,
      next_attempt_at: at, created_at: at,
      payload: JSON.stringify({ eventId, summaryId, revision: 1, vmmsVehicleId: group.vehicle, periodStart: start, periodEnd: end,
        completedTripCount: group.trips, totalDistanceKm: total, generatedAt: at }),
    }, NO_BOOKING);
  }
}
