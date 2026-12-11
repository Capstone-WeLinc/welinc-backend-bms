import { BadRequestException } from '@nestjs/common';
import type { PrismaService } from '../prisma.service';

/**
 * Spec bms/0033: what the Admin and Customer Service dashboards show about bookings, counted in
 * the database instead of sending every booking to the browser. Service dates are `YYYY-MM-DD`
 * text, so ranges compare as text. "Today" is Manila's, as on the dashboards.
 */

/** Bookings a dashboard leaves out everywhere ("Cancelled", and any archived booking). */
const CANCELLED = 'Cancelled';
/** The statuses the dashboards read as "For Plotting" (web `normalizeBookingStatus`). */
export const FOR_PLOTTING = ['For Plotting', 'Discrepancy', 'For Correction'];
/** CS "Next 7 days" (web `UPCOMING_DAYS`). */
export const UPCOMING_DAYS = 7;
/** CS "Latest bookings" (web `VISIBLE_LATEST`). */
export const LATEST = 5;

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Spec bms/0046: the Customer Service status chart covers this many months, the current one included. */
export const STATUS_MONTHS = 12;

export const manilaDate = (now = new Date()) => now.toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' });

export function addDays(dateKey: string, days: number) {
  const [year, month, day] = dateKey.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

/**
 * The service dates the Admin "Booking Trends" chart can show for `today`: its week (Monday to
 * Sunday), month and year. The week can cross into the next or last year, so the range covers both.
 */
export function trendRange(today: string) {
  const date = new Date(`${today}T00:00:00Z`);
  const monday = addDays(today, -((date.getUTCDay() + 6) % 7));
  const sunday = addDays(monday, 6);
  const year = today.slice(0, 4);
  return { from: monday < `${year}-01-01` ? monday : `${year}-01-01`, to: sunday > `${year}-12-31` ? sunday : `${year}-12-31` };
}

/** A Manila calendar week, Monday through Sunday, containing today. */
export function weekRange(today: string) {
  const weekday = new Date(`${today}T00:00:00Z`).getUTCDay();
  const monday = addDays(today, -((weekday + 6) % 7));
  return { from: monday, to: addDays(monday, 6) };
}

/** The service dates of the Monthly report's default period: whole months, ending with today's. */
export function statusRange(today: string) {
  const year = Number(today.slice(0, 4)), month = Number(today.slice(5, 7)) - 1;
  const first = new Date(Date.UTC(year, month - (STATUS_MONTHS - 1), 1)).toISOString().slice(0, 10);
  return { from: first, to: new Date(Date.UTC(year, month + 1, 0)).toISOString().slice(0, 10) };
}

export async function bookingDashboard(prisma: PrismaService, now = new Date()) {
  const today = manilaDate(now);
  const range = trendRange(today);
  const week = weekRange(today);
  const period = statusRange(today);
  const startOfToday = new Date(`${today}T00:00:00+08:00`);
  const startOfTomorrow = new Date(`${addDays(today, 1)}T00:00:00+08:00`);
  const active = { status: { not: CANCELLED }, archivedAt: null };
  const [byDate, todays, receivedToday, nextDays, latest, pastDueBeforeToday, byStatus, byWeek] = await Promise.all([
    prisma.booking.groupBy({ by: ['date'], where: { ...active, date: { gte: range.from, lte: range.to } }, _count: { _all: true } }),
    // Spec bms/0046: only what the CS cards need to know which of today's are past pickup unplotted
    prisma.booking.findMany({ where: { ...active, date: today }, select: { date: true, status: true, preferredTime: true } }),
    // Every active booking made today, cancelled or not, as the CS card counted it
    prisma.booking.count({ where: { archivedAt: null, createdAt: { gte: startOfToday, lt: startOfTomorrow } } }),
    prisma.booking.count({ where: { ...active, date: { gt: today, lte: addDays(today, UPCOMING_DAYS) } } }),
    prisma.booking.findMany({ where: active, orderBy: { createdAt: 'desc' }, take: LATEST }),
    // Still to plot and its date has gone by; today's are decided by pickup time on the page
    prisma.booking.count({ where: { archivedAt: null, status: { in: FOR_PLOTTING }, date: { lt: today } } }),
    // Spec bms/0046: every active status in the period, cancelled included, as the Monthly report counts them.
    // "Before the next day" keeps a date saved with a time on the period's last day.
    prisma.booking.groupBy({ by: ['status'], where: { archivedAt: null, date: { gte: period.from, lt: addDays(period.to, 1) } }, _count: { _all: true } }),
    // Spec bms/0046: active bookings by service date across the current Manila week.
    prisma.booking.groupBy({ by: ['date'], where: { ...active, date: { gte: week.from, lt: addDays(week.to, 1) } }, _count: { _all: true } }),
  ]);
  return {
    today,
    trend: { from: range.from, to: range.to, counts: Object.fromEntries(byDate.map((row) => [row.date, row._count._all])) },
    todaysSchedule: todays,
    receivedToday,
    nextDays,
    latest,
    pastDueBeforeToday,
    statuses: { ...period, counts: byStatus.map((row) => ({ status: row.status, count: row._count._all })) },
    week: { ...week, counts: byWeek.map((row) => ({ date: row.date, count: row._count._all })) },
  };
}

/**
 * Spec bms/0033: bookings by status within a service date range, for another BMS service. A range
 * end is required, so the answer can never be every booking ever.
 */
/** Statuses a booking can still leave (not Completed or Cancelled): too few to need a date range (spec bms/0042). */
const OPEN_STATUSES = ['For Plotting', 'For Verification', 'Assigned', 'Needs Reschedule', 'Rescheduled', 'Discrepancy', 'For Correction', 'Confirmed', 'Scheduled'];

/**
 * Bookings with these statuses, within a date range. Spec bms/0042: the range may be left out when every
 * status asked for is an open one (OPEN_STATUSES), as those don't grow with the history; and
 * `newestFirst` lists them as GET /booking does (dispatch's schedule list), instead of by date.
 */
export function searchBookings(prisma: PrismaService, input: { statuses?: unknown; dateFrom?: unknown; dateTo?: unknown; newestFirst?: unknown }) {
  const { statuses, dateFrom, dateTo, newestFirst } = input ?? {};
  if (!Array.isArray(statuses) || !statuses.length || statuses.length > 20 || !statuses.every((status) => typeof status === 'string' && status.length <= 40)) {
    throw new BadRequestException('statuses must be 1 to 20 booking statuses');
  }
  for (const value of [dateFrom, dateTo]) {
    if (value !== undefined && (typeof value !== 'string' || !DATE.test(value))) throw new BadRequestException('Dates must be YYYY-MM-DD');
  }
  if (dateTo === undefined && (dateFrom !== undefined || !(statuses as string[]).every((status) => OPEN_STATUSES.includes(status)))) {
    throw new BadRequestException('dateTo is required unless only open statuses are asked for');
  }
  return prisma.booking.findMany({
    where: {
      status: { in: statuses as string[] },
      ...(dateTo !== undefined && { date: { ...(dateFrom !== undefined && { gte: dateFrom as string }), lte: dateTo as string } }),
    },
    orderBy: newestFirst === true ? { createdAt: 'desc' } : { date: 'asc' },
  });
}
