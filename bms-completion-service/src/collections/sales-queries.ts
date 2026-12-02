import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

/**
 * Spec bms/0043: the Daily Sales rows counted and paged in the database. A row is a verified
 * collection on its business date, or a synced refund of a verified collection on the refund's own
 * business date (the collection can be from any date). With completedOnly, the booking's work must
 * be completed with its arrival time, and its issue details when an issue was reported.
 */
export type SalesRange = { from?: string; to?: string };

const DATE = /^\d{4}-\d{2}-\d{2}$/;

export function salesDate(value: unknown, name: string) {
  if (typeof value !== 'string' || !DATE.test(value)) throw new BadRequestException(`${name} must be a date (YYYY-MM-DD)`);
  return value;
}

export function salesPageQuery(raw: { offset?: string; limit?: string }) {
  const offset = Number(raw.offset ?? 0);
  if (!Number.isInteger(offset) || offset < 0) throw new BadRequestException('offset must be 0 or more');
  const limit = raw.limit === 'all' ? 'all' as const : Number(raw.limit ?? 8);
  if (limit !== 'all' && (!Number.isInteger(limit) || limit < 1 || limit > 1000)) throw new BadRequestException('limit must be all or 1 to 1000');
  return { offset, limit };
}

const completed = (completedOnly: boolean) => completedOnly ? Prisma.sql`AND EXISTS (
  SELECT 1 FROM work_outcomes w WHERE w.booking_uuid = c.booking_uuid AND w.status = 'COMPLETED'
    AND w.arrival_time ~ '\\S' AND (NOT w.issue_reported OR coalesce(w.issue_details, '') ~ '\\S'))` : Prisma.empty;

const dated = (column: string, range: SalesRange) => Prisma.sql`${range.from ? Prisma.sql`AND ${Prisma.raw(column)} >= ${range.from}` : Prisma.empty}
  ${range.to ? Prisma.sql`AND ${Prisma.raw(column)} <= ${range.to}` : Prisma.empty}`;

/** Every sales row's keys, in the whole list's order: newest date first, collections then refunds, newest first. */
export function salesRowsSql(completedOnly: boolean, range: SalesRange = {}) {
  return Prisma.sql`
    SELECT c.id AS collection_id, NULL::uuid AS refund_id, c.business_date AS date, c.delivery_type AS type, c.method,
      round(c.amount * 100)::bigint AS cents, 0 AS kind, c.collected_at AS at
    FROM collections c WHERE c.status = 'VERIFIED' ${dated('c.business_date', range)} ${completed(completedOnly)}
    UNION ALL
    SELECT c.id, r.id, r.business_date, c.delivery_type, c.method, -round(r.amount * 100)::bigint, 1, r.refunded_at
    FROM refunds r JOIN collections c ON c.id = r.collection_id AND c.status = 'VERIFIED' ${completed(completedOnly)}
    WHERE r.projection_state = 'SYNCED' ${dated('r.business_date', range)}`;
}

export type SalesKey = { collection_id: string; refund_id: string | null };

export const salesPageSql = (completedOnly: boolean, offset: number, limit: number | 'all') => Prisma.sql`
  SELECT collection_id, refund_id FROM (${salesRowsSql(completedOnly)}) rows
  ORDER BY date DESC, kind, at DESC, coalesce(refund_id, collection_id)
  OFFSET ${offset} ${limit === 'all' ? Prisma.empty : Prisma.sql`LIMIT ${limit}`}`;

export const salesCountSql = (completedOnly: boolean) => Prisma.sql`SELECT count(*)::int AS total FROM (${salesRowsSql(completedOnly)}) rows`;

export type SalesMonth = { month: string; in_house: number; subcontract: number; cash: bigint; bdo: bigint; gcash: bigint; xendit: bigint; total: bigint };

/** Each month's trips (refund rows count too, as on the page) and money in cents, for one year. */
export const salesYearSql = (year: string) => Prisma.sql`
  SELECT substr(date, 6, 2) AS month,
    count(*) FILTER (WHERE lower(type) = 'inhouse')::int AS in_house,
    count(*) FILTER (WHERE lower(type) = 'subcon')::int AS subcontract,
    coalesce(sum(cents) FILTER (WHERE method = 'Cash'), 0)::bigint AS cash,
    coalesce(sum(cents) FILTER (WHERE method = 'BDO'), 0)::bigint AS bdo,
    coalesce(sum(cents) FILTER (WHERE method = 'GCash'), 0)::bigint AS gcash,
    coalesce(sum(cents) FILTER (WHERE method = 'Xendit'), 0)::bigint AS xendit,
    coalesce(sum(cents), 0)::bigint AS total
  FROM (${salesRowsSql(false, { from: `${year}-01-01`, to: `${year}-12-31` })}) rows
  GROUP BY 1`;
