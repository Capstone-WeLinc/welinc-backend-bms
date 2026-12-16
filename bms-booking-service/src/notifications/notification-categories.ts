/**
 * What Notification settings lists (spec bms/0077). A `required` category is work waiting on the
 * person, so it can't be turned off. `kinds` are the notification kinds it covers.
 */
export type NotificationCategory = {
  key: string;
  group: string;
  label: string;
  description: string;
  roles: readonly string[];
  kinds: readonly string[];
  required: boolean;
};

const ADMIN = 'ADMIN';
const OPS = 'OPERATIONS';
const CS = 'CUSTOMER_SUPPORT';

export const CATEGORIES: readonly NotificationCategory[] = [
  { key: 'approval_requests', group: 'Approvals', label: 'Requests to review', description: 'Cancellations, reschedules, leave, collections and refunds waiting for you.', roles: [ADMIN], kinds: ['approval.submitted'], required: true },
  { key: 'approval_results', group: 'Approvals', label: 'Decisions on your requests', description: 'Your request was approved, verified or rejected.', roles: [CS], kinds: ['approval.decided'], required: false },
  { key: 'welinc_blocked', group: 'Bookings', label: 'WeLinc changes to review', description: 'A WeLinc change arrived for a booking that is already dispatched, paid or closed.', roles: [ADMIN], kinds: ['welinc.change_blocked'], required: true },
  { key: 'booking_received', group: 'Bookings', label: 'New bookings from WeLinc', description: 'A booking arrived from the WeLinc site.', roles: [ADMIN, CS], kinds: ['booking.received'], required: false },
  { key: 'duplicate_bookings', group: 'Bookings', label: 'Possible duplicate bookings', description: 'A booking matches another one.', roles: [CS], kinds: ['booking.possible_duplicate'], required: true },
  { key: 'needs_reschedule', group: 'Bookings', label: 'Bookings that need a new date', description: 'A pre-trip problem means the booking has to move.', roles: [CS], kinds: ['booking.pre_trip.needs_reschedule'], required: true },
  { key: 'needs_assignment', group: 'Dispatch', label: 'Bookings that need a team', description: 'New and rescheduled bookings waiting for assignment.', roles: [OPS], kinds: ['booking.needs_assignment'], required: true },
  { key: 'maintenance_reviews', group: 'Trucks', label: 'Maintenance schedules to review', description: 'VMMS scheduled maintenance that is waiting for your approval.', roles: [OPS], kinds: ['vmms.maintenance_review'], required: true },
  { key: 'crew_conflicts', group: 'Dispatch', label: 'Crew conflicts', description: 'Someone on leave still holds a trip.', roles: [OPS], kinds: ['crew.conflict'], required: true },
  { key: 'job_orders', group: 'Dispatch', label: 'Job orders', description: 'A job order is ready after a team is confirmed.', roles: [OPS], kinds: ['joborder.ready'], required: false },
  { key: 'booking_cancelled', group: 'Dispatch', label: 'Cancelled bookings', description: 'A booking was cancelled.', roles: [OPS], kinds: ['booking.cancelled'], required: false },
  { key: 'post_service', group: 'Post-Service', label: 'Post-Service details ready', description: 'A finished job is ready to verify.', roles: [CS], kinds: ['postservice.ready'], required: false },
  { key: 'trips_affected', group: 'Trucks', label: 'Trips affected by repair or maintenance', description: 'A booked truck is out of service on a trip date.', roles: [OPS, CS], kinds: ['vrms.trip_affected', 'vmms.work_needs_update'], required: true },
  { key: 'repair_updates', group: 'Trucks', label: 'Repair updates', description: 'A repair finished, or a request to hurry one was answered.', roles: [OPS, CS], kinds: ['vrms.repair_finished', 'vrms.expedite_answered'], required: false },
];

export const categoriesFor = (roles: readonly string[]) =>
  CATEGORIES.filter((category) => category.roles.some((role) => roles.includes(role)));

/** The kinds to hide: those of the optional categories this person turned off. */
export const mutedKinds = (mutedKeys: readonly string[]) =>
  CATEGORIES.filter((category) => !category.required && mutedKeys.includes(category.key)).flatMap((category) => category.kinds);
