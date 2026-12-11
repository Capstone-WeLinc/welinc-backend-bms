import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { bookingArchivePage, bookingArchivePageQuery } from './booking-archive-page';

function fakePrisma(total: number, ids: string[]) {
  const queries: Prisma.Sql[] = [];
  const prisma = {
    $queryRaw: jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const query = Prisma.sql(strings, ...values);
      queries.push(query);
      return query.sql.includes('count(*)') ? [{ total }] : ids.map((id) => ({ id }));
    }),
    booking: {
      findMany: jest.fn(async ({ where }: { where: { id: { in: string[] } } }) => where.id.in.map((id) => ({ id, archivedAt: new Date() }))),
    },
  };
  return { prisma, queries };
}

describe('booking archive page', () => {
  it('searches only archived bookings and returns the requested page in archive order', async () => {
    const { prisma, queries } = fakePrisma(2, ['first', 'second']);
    const answer = await bookingArchivePage(prisma as never, {
      search: ' Acme', dateFrom: '2026-12-01', dateTo: '2026-12-11', page: 1, pageSize: 8,
    });

    expect(queries[0].sql).toContain('archived_at IS NOT NULL');
    expect(queries[0].values).toEqual([' acme', ' acme', '2026-12-01', '2026-12-11']);
    expect(answer.items.map((row) => row.id)).toEqual(['first', 'second']);
    expect(answer.total).toBe(2);
  });

  it('validates date and pagination filters', () => {
    expect(bookingArchivePageQuery({})).toMatchObject({ search: '', page: 1, pageSize: 8 });
    for (const bad of [{ dateFrom: '2026/12/01' }, { page: '0' }, { pageSize: '1001' }, { search: 'x'.repeat(201) }]) {
      expect(() => bookingArchivePageQuery(bad)).toThrow(BadRequestException);
    }
  });
});
