import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { bookingPage, bookingPageQuery } from './booking-page';

// covers: spec bms/0041 (the Admin and CS Bookings lists, one page at a time)

function fakePrisma(total: number, ids: string[]) {
  const queries: Prisma.Sql[] = [];
  const prisma = {
    $queryRaw: jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const query = Prisma.sql(strings, ...values);
      queries.push(query);
      return query.sql.includes('count(*)') ? [{ total }] : ids.map((id) => ({ id }));
    }),
    booking: {
      groupBy: jest.fn(async () => [
        { status: 'For Plotting', _count: { _all: 4 } }, { status: 'Discrepancy', _count: { _all: 1 } }, { status: 'For Correction', _count: { _all: 2 } },
        { status: 'Assigned', _count: { _all: 3 } }, { status: 'Confirmed', _count: { _all: 1 } }, { status: 'Scheduled', _count: { _all: 1 } },
        { status: 'Needs Reschedule', _count: { _all: 2 } },
        { status: 'Completed', _count: { _all: 9 } }, { status: 'Cancelled', _count: { _all: 2 } },
      ]),
      // Returned out of order: the page keeps the newest-first order of the ids
      findMany: jest.fn(async ({ where }: { where: { id: { in: string[] } } }) => [...where.id.in].reverse().map((id) => ({ id }))),
    },
  };
  return { prisma, queries };
}
const query = (over = {}) => ({ status: 'All' as const, search: '', page: 1, pageSize: 8 as number | 'all', ...over });

describe('bookings list, one page at a time', () => {
  it('counts every booking by its displayed status, whatever the filters', async () => {
    const { prisma } = fakePrisma(0, []);
    const answer = await bookingPage(prisma as never, query({ status: 'Cancelled', search: 'zzz' }));
    expect(answer.counts).toEqual({ forPlotting: 7, assigned: 5, forVerification: 0, needsReschedule: 2, rescheduled: 0, completed: 9, cancelled: 2 });
  });

  it('filters by the displayed status, the search as typed (any case) and the booking date', async () => {
    const { prisma, queries } = fakePrisma(3, ['a', 'b', 'c']);
    await bookingPage(prisma as never, query({ status: 'For Plotting', search: ' LaGuna', dateFrom: '2026-01-01', dateTo: '2026-01-31' }));
    const [count] = queries;
    expect(count.values).toEqual([' laguna', ' laguna', 'For Plotting', 'Discrepancy', 'For Correction', '2026-01-01', '2026-01-31']);
    expect(count.sql).toContain('position(? in lower(coalesce(booking_no');
    expect(count.sql).toContain('position(? in lower(client))');
    const assigned = fakePrisma(0, []);
    await bookingPage(assigned.prisma as never, query({ status: 'Assigned' }));
    expect(assigned.queries[0].values).toEqual(['', '', 'Assigned', 'Confirmed', 'Scheduled']);
  });

  it('serves the page asked for, newest first, clamped to the last page; "all" serves every match', async () => {
    const { prisma, queries } = fakePrisma(20, ['x', 'y', 'z']);
    const answer = await bookingPage(prisma as never, query({ page: 9, pageSize: 8 }));
    expect([answer.page, answer.total]).toEqual([3, 20]);
    expect(queries[1].sql).toContain('ORDER BY created_at DESC LIMIT ? OFFSET ?');
    expect(queries[1].values.slice(-2)).toEqual([8, 16]);
    expect(answer.items).toEqual([{ id: 'x' }, { id: 'y' }, { id: 'z' }]);
    const all = fakePrisma(20, []);
    await bookingPage(all.prisma as never, query({ pageSize: 'all' }));
    expect(all.queries[1].values.slice(-2)).toEqual([20, 0]);
  });

  it('reads and checks the query', () => {
    expect(bookingPageQuery({ status: 'Completed', search: ' x', page: '2', pageSize: 'all', dateTo: '2026-01-31' }))
      .toEqual({ status: 'Completed', search: ' x', page: 2, pageSize: 'all', dateFrom: undefined, dateTo: '2026-01-31' });
    expect(bookingPageQuery({})).toMatchObject({ status: 'All', search: '', page: 1, pageSize: 8 });
    for (const bad of [{ status: 'Confirmed' }, { page: '0' }, { pageSize: '1001' }, { dateFrom: '2026/01/01' }]) {
      expect(() => bookingPageQuery(bad)).toThrow(BadRequestException);
    }
  });
});
