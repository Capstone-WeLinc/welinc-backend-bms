// Spec bms/0078: booking's newer features: a dismissed duplicate pair and a month of notifications.
import { isDemoBooking, datePlus, manilaTime, seedId, insertOwned, random } from './demo-common.mjs';

const STAFF = ['ADMIN', 'CUSTOMER_SUPPORT', 'OPERATIONS'];
const NOTICES = [
  ['booking.needs_assignment', 'OPERATIONS', 'Booking needs team assignment', '/operations/scheduling'],
  ['joborder.ready', 'OPERATIONS', 'Job order ready', '/operations/job-order'],
  ['booking.cancelled', 'OPERATIONS', 'Booking cancelled', '/operations/scheduling'],
  ['postservice.ready', 'CUSTOMER_SUPPORT', 'Post-Service details ready', '/cs/post-service'],
  ['booking.possible_duplicate', 'CUSTOMER_SUPPORT', 'Possible duplicate booking', '/cs/bookings'],
  ['approval.submitted', 'ADMIN', 'Request needs review', '/admin/approvals'],
  ['booking.received', 'ADMIN', 'New booking received from WeLinc', '/admin/booking'],
];

export async function seedBookingFeatures(db, owned, plan, people) {
  const staff = Object.fromEntries(STAFF.map((role) => [role,
    people.find((p) => p.state === 'active' && p.roles.some((r) => r.system === 'BMS' && r.role === role))?.id]));
  const { rows } = await db.query('SELECT id, booking_no AS "bookingNo", client, date, status, email, pickup_address AS pickup, created_at AS "createdAt" FROM bookings');
  const demo = rows.filter((b) => isDemoBooking(b));

  // The planted pairs: the first stays flagged, the second was checked and kept as two bookings.
  const pairs = new Map();
  for (const b of demo.filter((x) => x.date > plan.anchor && x.status !== 'Cancelled' && x.status !== 'Completed')) {
    const key = `${b.date}|${b.email}|${b.pickup}`;
    pairs.set(key, [...(pairs.get(key) ?? []), b]);
  }
  const twins = [...pairs.values()].filter((list) => list.length > 1).sort((a, b) => a[0].date.localeCompare(b[0].date));
  if (twins[1] && staff.CUSTOMER_SUPPORT) {
    const [a, b] = [twins[1][0].id, twins[1][1].id].sort();
    await db.query('INSERT INTO booking_duplicate_dismissals(booking_a,booking_b,dismissed_by) VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [a, b, staff.CUSTOMER_SUPPORT]);
  }

  const recent = demo.filter((b) => b.date >= datePlus(plan.anchor, -30) && b.date <= datePlus(plan.anchor, 7))
    .sort((a, b) => a.bookingNo.localeCompare(b.bookingNo));
  for (const [index, booking] of recent.filter((_, i) => i % 4 === 0).entries()) {
    const [kind, role, title, href] = NOTICES[index % NOTICES.length];
    const id = seedId('notification', booking.id);
    const day = booking.date < plan.anchor ? booking.date : datePlus(plan.anchor, -1);
    const at = manilaTime(day, 8 + Math.floor(random(`notice:${booking.id}`)() * 10));
    const added = await insertOwned(db, owned, 'notifications', {
      id, dedupe_key: `demo:${id}`, recipient_role: role, kind, title, message: `${booking.bookingNo} · ${booking.client}`,
      href, booking_uuid: booking.id, created_at: at,
    }, booking.id);
    // Older ones have been read
    if (added && day < datePlus(plan.anchor, -3) && staff[role]) {
      await db.query('INSERT INTO notification_reads(notification_id,user_id,read_at) VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [id, staff[role], at]);
    }
  }
  // One optional category turned off, so Notification settings shows both states
  if (staff.OPERATIONS) await db.query("INSERT INTO notification_mutes(user_id,category) VALUES($1,'job_orders') ON CONFLICT DO NOTHING", [staff.OPERATIONS]);
}
