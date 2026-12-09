import { BadRequestException } from '@nestjs/common';
import { WorkService } from './work.service';
import { postServicePageQuery } from './work.controller';

// covers: spec bms/0038 (the Post-Service pages' list, one page at a time) and spec bms/0039 (one status for both pages)

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
type Row = { n: number; status?: string; fin?: boolean; issue?: boolean; returned?: boolean; client?: string; date?: string; ready?: boolean; arrival?: string | null; details?: string | null };

function setup(rows: Row[]) {
  const summaries = rows.map((r) => ({
    id: uuid(r.n), bookingId: `WL-${r.n}`, bookingNo: `BN-${r.n}`, client: r.client ?? `Client ${r.n}`, date: r.date ?? '2026-11-01',
    status: r.status ?? 'Completed', createdAt: new Date(Date.UTC(2026, 0, 1, 0, r.n)).toISOString(),
  })).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const work = rows.map((r) => ({
    bookingUuid: uuid(r.n), arrivalTime: r.arrival === undefined ? '8:00 AM' : r.arrival, issueReported: r.issue ?? false,
    issueDetails: r.details === undefined ? (r.issue ? 'Scratched sofa' : null) : r.details, finalized: r.fin ?? false,
    returnedAt: r.returned ? new Date('2026-12-01T01:00:00Z') : null,
    additionalMaterials: [], completionNotes: null, finalizedAt: null, finalizedBy: null,
    addOnItems: [], addOnTotal: '0', updatedAt: new Date('2026-12-01T00:00:00Z'),
  }));
  const prisma = {
    workOutcome: { findMany: jest.fn(async (args: { where: { bookingUuid?: { in: string[] } } }) => (args.where.bookingUuid ? work.filter((w) => args.where.bookingUuid!.in.includes(w.bookingUuid)) : work)) },
    flowDOdometerOutbox: { findMany: jest.fn(async () => []) },
    collection: { findMany: jest.fn(async () => []) },
    refund: { findMany: jest.fn(async () => []) },
  };
  const bookings = {
    summaries: jest.fn(async (ids: string[]) => summaries.filter((s) => ids.includes(s.id))),
    byIds: jest.fn(async (ids: string[]) => summaries.filter((s) => ids.includes(s.id)).map((s) => ({ ...s, service: 'Moving', amount: '1000', downpayment: null, protectiveMaterials: [] }))),
    list: jest.fn(async () => { throw new Error('the page must not read every booking'); }),
  };
  const dispatch = { postServiceReadyBookingUuids: jest.fn(async (ids: string[]) => ids.filter((id) => rows.find((r) => uuid(r.n) === id)?.ready !== false)) };
  return { service: new WorkService(prisma as never, bookings as never, dispatch as never, {} as never), bookings, dispatch };
}

const query = (over: Partial<Parameters<WorkService['page']>[0]> = {}) => ({ rules: 'admin' as const, tab: 'All' as const, search: '', page: 1, pageSize: 8 as number | 'all', ...over });
const nos = (answer: { items: { bookingNo: string }[] }) => answer.items.map((item) => item.bookingNo);

describe('post-service list, one page at a time', () => {
  const rows: Row[] = [
    { n: 1, fin: true },                                    // finalized: Completed
    { n: 2, status: 'Assigned' },                           // open: Pending Review
    { n: 3 },                                               // submitted by the driver (booking Completed): Pending Review
    { n: 4, issue: true, client: 'Laguna Merchandising' },  // open issue
    { n: 5, status: 'Cancelled' },
    { n: 6, ready: false },
    { n: 7, arrival: '  ' },
    { n: 8, issue: true, details: ' ' },
    { n: 9, status: 'Assigned', date: '2026-12-05' },
    { n: 10, issue: true, fin: true },                      // finalized with an issue: stays Issue Reported
  ];

  it('lists what the old list did: ready, report submitted, not cancelled, newest booking first', async () => {
    const { service, bookings } = setup(rows);
    const answer = await service.page(query());
    // 5 cancelled, 6 not ready, 7 no arrival time, 8 an issue without details
    expect(nos(answer)).toEqual(['BN-10', 'BN-9', 'BN-4', 'BN-3', 'BN-2', 'BN-1']);
    expect(answer.items.map((item) => [item.bookingNo, item.postServiceStatus, item.finalized])).toEqual([
      ['BN-10', 'Issue Reported', true], ['BN-9', 'Pending Review', false], ['BN-4', 'Issue Reported', false],
      ['BN-3', 'Pending Review', false], ['BN-2', 'Pending Review', false], ['BN-1', 'Completed', true],
    ]);
    expect(bookings.list).not.toHaveBeenCalled();
  });

  it('counts and filters by the status both pages share', async () => {
    const { service } = setup(rows);
    for (const rules of ['admin', 'cs'] as const) {
      expect((await service.page(query({ rules }))).counts).toEqual({ total: 6, pendingReview: 3, returned: 0, completed: 1, issues: 2 });
      expect(nos(await service.page(query({ rules, tab: 'Pending Review' })))).toEqual(['BN-9', 'BN-3', 'BN-2']);
      expect(nos(await service.page(query({ rules, tab: 'Completed' })))).toEqual(['BN-1']);
      expect(nos(await service.page(query({ rules, tab: 'Issue Reported' })))).toEqual(['BN-10', 'BN-4']);
    }
  });

  it('lists and filters returned records separately, including returned issues', async () => {
    const { service } = setup([{ n: 11, returned: true, issue: true }]);
    const answer = await service.page(query({ tab: 'Returned' }));
    expect(nos(answer)).toEqual(['BN-11']);
    expect(answer.items[0].postServiceStatus).toBe('Returned');
    expect(answer.counts.returned).toBe(1);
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
    expect([nos(second), second.total, second.page]).toEqual([['BN-4', 'BN-3'], 6, 2]);
    expect(bookings.byIds).toHaveBeenLastCalledWith([uuid(4), uuid(3)]);
    // A page past the end shows the last one; "all" shows every match
    expect((await service.page(query({ page: 99, pageSize: 2 }))).page).toBe(3);
    expect(nos(await service.page(query({ pageSize: 'all' })))).toHaveLength(6);
  });
});

describe('the page query', () => {
  it('takes the page\'s filters and refuses anything else', () => {
    expect(postServicePageQuery({ rules: 'cs', tab: 'Completed', search: 'x', page: '2', pageSize: 'all', dateFrom: '2026-01-01' }))
      .toEqual({ rules: 'cs', tab: 'Completed', search: 'x', page: 2, pageSize: 'all', dateFrom: '2026-01-01', dateTo: undefined });
    expect(postServicePageQuery({})).toMatchObject({ rules: 'admin', tab: 'All', page: 1, pageSize: 8 });
    for (const bad of [{ rules: 'ops' }, { tab: 'Done' }, { tab: 'Finalized' }, { page: '0' }, { pageSize: '5000' }, { dateTo: '01/02/2026' }]) {
      expect(() => postServicePageQuery(bad)).toThrow(BadRequestException);
    }
  });
});
