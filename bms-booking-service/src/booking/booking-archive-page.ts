import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../prisma.service';

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export interface BookingArchivePageQuery {
  search: string;
  dateFrom?: string;
  dateTo?: string;
  page: number;
  pageSize: number | 'all';
}

export function bookingArchivePageQuery(raw: Record<string, string | undefined>): BookingArchivePageQuery {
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
  return { search, dateFrom: raw.dateFrom || undefined, dateTo: raw.dateTo || undefined, page, pageSize };
}

export async function bookingArchivePage(prisma: PrismaService, query: BookingArchivePageQuery) {
  const term = query.search.toLowerCase();
  const filters = Prisma.sql`
    WHERE archived_at IS NOT NULL
      AND (position(${term} in lower(coalesce(booking_no, ''))) > 0 OR position(${term} in lower(client)) > 0)
      ${query.dateFrom || query.dateTo ? Prisma.sql`AND date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}'` : Prisma.empty}
      ${query.dateFrom ? Prisma.sql`AND left(date, 10) >= ${query.dateFrom}` : Prisma.empty}
      ${query.dateTo ? Prisma.sql`AND left(date, 10) <= ${query.dateTo}` : Prisma.empty}`;
  const [{ total }] = await prisma.$queryRaw<Array<{ total: number }>>`SELECT count(*)::int AS total FROM bookings ${filters}`;
  const size = query.pageSize === 'all' ? Math.max(1, total) : query.pageSize;
  const totalPages = Math.max(1, Math.ceil(total / size));
  const page = Math.min(query.page, totalPages);
  const ids = total
    ? await prisma.$queryRaw<Array<{ id: string }>>`
        SELECT id::text AS id FROM bookings ${filters} ORDER BY archived_at DESC, created_at DESC, id DESC LIMIT ${size} OFFSET ${(page - 1) * size}`
    : [];
  const rows = ids.length ? await prisma.booking.findMany({ where: { id: { in: ids.map((row) => row.id) } } }) : [];
  const byId = new Map(rows.map((row) => [row.id, row]));
  return { items: ids.map((row) => byId.get(row.id)).filter(Boolean), total, page, pageSize: query.pageSize, counts: {} };
}
