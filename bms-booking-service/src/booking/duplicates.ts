/** Spec bms/0071: two open bookings by one client, on one date, at one pickup address. */

export type DuplicateFacts = {
  id: string; date: string; contact: string | null; email: string | null; pickupAddress: string | null;
};

// "0917 123 4567", "+63 917-123-4567" and "639171234567" are one number
const phone = (value: string | null) => {
  const digits = (value ?? '').replace(/\D/g, '');
  return digits.length >= 7 ? digits.slice(-10) : '';
};
const SHORT: Record<string, string> = { street: 'st', avenue: 'ave', road: 'rd', barangay: 'brgy', boulevard: 'blvd', subdivision: 'subd' };
const address = (value: string | null) =>
  (value ?? '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean).map((word) => SHORT[word] ?? word).join(' ');
const email = (value: string | null) => (value ?? '').trim().toLowerCase();

export const pairKey = (a: string, b: string): [string, string] => (a < b ? [a, b] : [b, a]);

export function isDuplicate(a: DuplicateFacts, b: DuplicateFacts) {
  if (a.id === b.id || a.date.slice(0, 10) !== b.date.slice(0, 10)) return false;
  const place = address(a.pickupAddress);
  if (!place || place !== address(b.pickupAddress)) return false;
  return Boolean((phone(a.contact) && phone(a.contact) === phone(b.contact)) || (email(a.email) && email(a.email) === email(b.email)));
}

/** Each booking's possible duplicates, leaving out the pairs already marked as not duplicates. */
export function duplicatesById<T extends DuplicateFacts>(bookings: T[], dismissed: Set<string>) {
  const days = new Map<string, T[]>();
  for (const booking of bookings) {
    const day = booking.date.slice(0, 10);
    days.set(day, [...(days.get(day) ?? []), booking]);
  }
  const found: Record<string, T[]> = {};
  for (const sameDay of days.values()) {
    for (const booking of sameDay) {
      const others = sameDay.filter((other) => isDuplicate(booking, other) && !dismissed.has(pairKey(booking.id, other.id).join(':')));
      if (others.length) found[booking.id] = others;
    }
  }
  return found;
}
