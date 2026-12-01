import { BadRequestException } from '@nestjs/common';
import { WorkService } from './work.service';
import { postServicePageQuery } from './work.controller';

// covers: spec bms/0038 (the Post-Service pages' list, one page at a time, with each page's rules)

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
type Row = { n: number; status?: string; pss?: string; issue?: boolean; client?: string; date?: string; ready?: boolean; arrival?: string | null; details?: string | null };

function setup(rows: Row[]) {
  const summaries = rows.map((r) => ({
    id: uuid(r.n), bookingId: `WL-${r.n}`, bookingNo: `BN-${r.n}`, client: r.client ?? `Client ${r.n}`, date: r.date ?? '2026-11-01',
    status: r.status ?? 'Completed', createdAt: new Date(Date.UTC(2026, 0, 1, 0, r.n)).toISOString(),
  })).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const work = rows.map((r) => ({
    bookingUuid: uuid(r.n), arrivalTime: r.arrival === undefined ? '8:00 AM' : r.arrival, issueReported: r.issue ?? false,
    issueDetails: r.details === undefined ? (r.issue ? 'Scratched sofa' : null) : r.details, postServiceStatus: r.pss ?? 'Pending Review',
    additionalMaterials: [], completionNotes: null, finalizedAt: null, finalizedBy: null,
  }));
  const prisma = {
    workOutcome: { findMany: jest.fn(async (args: { where: { bookingUuid?: { in: string[] } } }) => (args.where.bookingUuid ? work.filter((w) => args.where.bookingUuid!.in.includes(w.bookingUuid)) : work)) },
    collection: { findMany: jest.fn(async () => []) },
    refund: { findMany: jest.fn(async () => []) },
  };
  const bookings = {
    summaries: jest.fn(async (ids: string[]) => summaries.filter((s) => ids.includes(s.id))),
    byIds: jest.fn(async (ids: string[]) => summaries.filter((s) => ids.includes(s.id)).map((s) => ({ ...s, service: 'Moving', amount: '1000', downpayment: null, protectiveMaterials: [] }))),
    list: jest.fn(async () => { throw new Error('the page must not read every booking'); }),
  };
  const dispatch = { postServiceReadyBookingUuids: jest.fn(async (ids: string[]) => ids.filter((id) => rows.find((r) => uuid(r.n) === id)?.ready !== false)) };
  return { service: new WorkService(prisma as never, bookings as never, dispatch as never), bookings, dispatch };
}

const query = (over: Partial<Parameters<WorkService['page']>[0]> = {}) => ({ rules: 'admin' as const, tab: 'All' as const, search: '', page: 1, pageSize: 8 as number | 'all', ...over });
const nos = (answer: { items: { bookingNo: string }[] }) => answer.items.map((item) => item.bookingNo);

describe('post-service list, one page at a time', () => {
  const rows: Row[] = [
    { n: 1, pss: 'Finalized' },
    { n: 2, status: 'Assigned', pss: 'Pending Review' },
    { n: 3, status: 'Completed', pss: 'Pending Review' },
    { n: 4, issue: true, pss: 'Issue Reported', client: 'Laguna Merchandising' },
    { n: 5, status: 'Cancelled' },
    { n: 6, ready: false },
    { n: 7, arrival: '  ' },
    { n: 8, issue: true, details: ' ' },
    { n: 9, status: 'Assigned', pss: '', date: '2026-12-05' },
  ];

  it('lists what the old list did: ready, report submitted, not cancelled, newest booking first', async () => {
    const { service, bookings } = setup(rows);
    const answer = await service.page(query());
    // 5 cancelled, 6 not ready, 7 no arrival time, 8 an issue without details
    expect(nos(answer)).toEqual(['BN-9', 'BN-4', 'BN-3', 'BN-2', 'BN-1']);
    expect(bookings.list).not.toHaveBeenCalled();
  });

  it('counts with the Admin rules: pending is a blank or "Pending Review" work status', async () => {
    const { service } = setup(rows);
    expect((await service.page(query())).counts).toEqual({ total: 5, pendingReview: 3, finalized: 1, issues: 1 });
    expect(nos(await service.page(query({ tab: 'Pending Review' })))).toEqual(['BN-3', 'BN-2']);
  });

  it('counts with the CS rules: an issue, then Finalized, then a completed booking, else the work status', async () => {
    const { service } = setup(rows);
    expect((await service.page(query({ rules: 'cs' }))).counts).toEqual({ total: 5, pendingReview: 2, finalized: 1, issues: 1 });
    expect(nos(await service.page(query({ rules: 'cs', tab: 'Pending Review' })))).toEqual(['BN-9', 'BN-2']);
    expect(nos(await service.page(query({ rules: 'cs', tab: 'Completed' })))).toEqual(['BN-4', 'BN-3', 'BN-1']);
    expect(nos(await service.page(query({ rules: 'cs', tab: 'Issue Reported' })))).toEqual(['BN-4']);
  });

  it('searches the booking number or client: Admin as typed, CS trimmed', async () => {
    const { service } = setup(rows);
    expect(nos(await service.page(query({ search: 'laguna' })))).toEqual(['BN-4']);
    expect(nos(await service.page(query({ search: ' laguna' })))).toEqual([]);
    expect(nos(await service.page(query({ rules: 'cs', search: ' LAGUNA ' })))).toEqual(['BN-4']);
  });

  it('filters by the booking date and pages, building full rows only for the page shown', async () => {
    const { service, bookings } = setup(rows);
    expect(nos(await service.page(query({ dateFrom: '2026-12-01' })))).toEqual(['BN-9']);
    const second = await service.page(query({ page: 2, pageSize: 2 }));
    expect([nos(second), second.total, second.page]).toEqual([['BN-3', 'BN-2'], 5, 2]);
    expect(bookings.byIds).toHaveBeenLastCalledWith([uuid(3), uuid(2)]);
    // A page past the end shows the last one; "all" shows every match
    expect((await service.page(query({ page: 99, pageSize: 2 }))).page).toBe(3);
    expect(nos(await service.page(query({ pageSize: 'all' })))).toHaveLength(5);
  });
});

describe('the page query', () => {
  it('takes the page\'s filters and refuses anything else', () => {
    expect(postServicePageQuery({ rules: 'cs', tab: 'Finalized', search: 'x', page: '2', pageSize: 'all', dateFrom: '2026-01-01' }))
      .toEqual({ rules: 'cs', tab: 'Finalized', search: 'x', page: 2, pageSize: 'all', dateFrom: '2026-01-01', dateTo: undefined });
    expect(postServicePageQuery({})).toMatchObject({ rules: 'admin', tab: 'All', page: 1, pageSize: 8 });
    for (const bad of [{ rules: 'ops' }, { tab: 'Done' }, { page: '0' }, { pageSize: '5000' }, { dateTo: '01/02/2026' }]) {
      expect(() => postServicePageQuery(bad)).toThrow(BadRequestException);
    }
  });
});
