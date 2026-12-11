import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../prisma.service';

/**
 * Spec bms/0041: one page of the Admin and CS Bookings lists, filtered and counted in the database.
 * The rules are the pages' own (BookingModule.tsx and CsBookings.tsx before 0041):
 * - Status is the displayed one (normalizeBookingStatus): Confirmed and Scheduled show as Assigned,
 *   Discrepancy and For Correction as For Plotting.
 * - The search matches the booking number or the client, ignoring case, as typed (not trimmed).
 * - The dates compare the booking date's first 10 characters (every booking date is YYYY-MM-DD).
 * - Newest booking first, as GET /booking.
 * - The status counts are over every booking, whatever the filters.
 */
export const BOOKING_STATUS_FILTERS = ['All', 'For Plotting', 'For Verification', 'Assigned', 'Needs Reschedule', 'Rescheduled', 'Completed', 'Cancelled'] as const;
export type BookingStatusFilter = (typeof BOOKING_STATUS_FILTERS)[number];

/** The raw statuses each displayed status stands for. */
const RAW_STATUSES: Record<Exclude<BookingStatusFilter, 'All'>, string[]> = {
  'For Plotting': ['For Plotting', 'Discrepancy', 'For Correction'],
  'For Verification': ['For Verification'],
  Assigned: ['Assigned', 'Confirmed', 'Scheduled'],
  'Needs Reschedule': ['Needs Reschedule'],
  Rescheduled: ['Rescheduled'],
  Completed: ['Completed'],
  Cancelled: ['Cancelled'],
};

export interface BookingPageQuery {
  status: BookingStatusFilter;
  search: string;
  dateFrom?: string;
  dateTo?: string;
  page: number;
  pageSize: number | 'all';
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Reads and checks GET /booking/page's query. */
export function bookingPageQuery(raw: Record<string, string | undefined>): BookingPageQuery {
  const status = (raw.status ?? 'All') as BookingStatusFilter;
  if (!BOOKING_STATUS_FILTERS.includes(status)) throw new BadRequestException(`status must be one of ${BOOKING_STATUS_FILTERS.join(', ')}`);
  const search = raw.search ?? '';
  if (search.length > 200) throw new BadRequestException('search is too long');
  for (const name of ['dateFrom', 'dateTo'] as const) {
    if (raw[name] && !DAY.test(raw[name]!)) throw new BadRequestException(`${name} must be a date like 2026-11-10`);
  }
  const page = Number(raw.page ?? 1);
  if (!Number.isInteger(page) || page < 1) throw new BadRequestException('page must be 1 or more');
  const pageSize = raw.pageSize === 'all' ? 'all' : Number(raw.pageSize ?? 8);
  if (pageSize !== 'all' && (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 1000)) {
    throw new BadRequestException('pageSize must be all or 1 to 1000');
  }
  return { status, search, dateFrom: raw.dateFrom || undefined, dateTo: raw.dateTo || undefined, page, pageSize };
}

export async function bookingPage(prisma: PrismaService, query: BookingPageQuery) {
  const term = query.search.toLowerCase();
  const filters = Prisma.sql`
    WHERE archived_at IS NULL
      AND (position(${term} in lower(coalesce(booking_no, ''))) > 0 OR position(${term} in lower(client)) > 0)
    ${query.status === 'All' ? Prisma.empty : Prisma.sql`AND status IN (${Prisma.join(RAW_STATUSES[query.status])})`}
    ${query.dateFrom || query.dateTo ? Prisma.sql`AND date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}'` : Prisma.empty}
    ${query.dateFrom ? Prisma.sql`AND left(date, 10) >= ${query.dateFrom}` : Prisma.empty}
    ${query.dateTo ? Prisma.sql`AND left(date, 10) <= ${query.dateTo}` : Prisma.empty}`;

  const [[{ total }], byStatus] = await Promise.all([
    prisma.$queryRaw<Array<{ total: number }>>`SELECT count(*)::int AS total FROM bookings ${filters}`,
    prisma.booking.groupBy({ by: ['status'], where: { archivedAt: null }, _count: { _all: true } }),
  ]);
  const size = query.pageSize === 'all' ? Math.max(1, total) : query.pageSize;
  const totalPages = Math.max(1, Math.ceil(total / size));
  const page = Math.min(query.page, totalPages);
  const ids = total
    ? await prisma.$queryRaw<Array<{ id: string }>>`
        SELECT id::text AS id FROM bookings ${filters} ORDER BY created_at DESC LIMIT ${size} OFFSET ${(page - 1) * size}`
    : [];
  const rows = ids.length ? await prisma.booking.findMany({ where: { id: { in: ids.map((row) => row.id) } } }) : [];
  const byId = new Map(rows.map((row) => [row.id, row]));

  const count = (status: Exclude<BookingStatusFilter, 'All'>) => byStatus
    .filter((row) => RAW_STATUSES[status].includes(row.status))
    .reduce((sum, row) => sum + row._count._all, 0);
  return {
    items: ids.map((row) => byId.get(row.id)).filter(Boolean),
    total,
    page,
    pageSize: query.pageSize,
    counts: {
      forPlotting: count('For Plotting'), assigned: count('Assigned'), forVerification: count('For Verification'),
      needsReschedule: count('Needs Reschedule'),
      rescheduled: count('Rescheduled'), completed: count('Completed'), cancelled: count('Cancelled'),
    },
  };
}
