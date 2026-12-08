import type { Prisma } from '@prisma/client';
import { isDuplicate, type DuplicateFacts } from './duplicates';

const select = {
  id: true, bookingNo: true, client: true, date: true, preferredTime: true, pickupAddress: true, contact: true, email: true, status: true,
} satisfies Prisma.BookingSelect;

/** Open bookings from today (Manila) on; past, cancelled and completed ones are never flagged. */
export const duplicateCandidates = (day?: string) => ({
  where: {
    status: { notIn: ['Cancelled', 'Completed'] },
    date: day ? { startsWith: day } : { gte: new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' }) },
  },
  select,
});

export async function findDuplicates(tx: Prisma.TransactionClient, booking: DuplicateFacts) {
  const sameDay = await tx.booking.findMany(duplicateCandidates(booking.date.slice(0, 10)));
  return sameDay.filter((other) => isDuplicate(booking, other));
}
