import { WorkService } from './work.service';
import { CollectionsService } from '../collections/collections.service';

// covers: spec bms/0033 (the dashboards' post-service counts and the Admin revenue, without every booking)
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const bookingClient = (statuses: Record<number, string>) => ({
  byIds: jest.fn(async (ids: string[]) => Object.entries(statuses).map(([n, status]) => ({ id: uuid(Number(n)), status })).filter((item) => ids.includes(item.id))),
  list: jest.fn(async () => { throw new Error('the dashboard must not load every booking'); }),
});

describe('post-service dashboard', () => {
  const outcome = (n: number, extra = {}) => ({ bookingUuid: uuid(n), arrivalTime: '10:00', issueReported: false, issueDetails: null, postServiceStatus: 'Pending Review', ...extra });

  it('counts open issues and work to verify from work not yet finalized', async () => {
    const findMany = jest.fn(async () => [
      outcome(1),                                                   // to verify
      outcome(2, { issueReported: true, issueDetails: 'Dent' }),    // open issue
      outcome(3, { issueReported: true, issueDetails: '' }),        // issue without details: not on the list yet
      outcome(4),                                                   // booking already Completed: not "to verify"
      outcome(5),                                                   // cancelled booking
      outcome(6),                                                   // not ready in dispatch
      outcome(7, { arrivalTime: ' ' }),                             // no arrival time recorded
      outcome(8, { postServiceStatus: 'Completed' }),               // another status
    ]);
    const bookings = bookingClient({ 1: 'Assigned', 2: 'Assigned', 3: 'Assigned', 4: 'Completed', 5: 'Cancelled', 6: 'Assigned', 7: 'Assigned', 8: 'Assigned' });
    const dispatch = { postServiceReadyBookingUuids: jest.fn(async (ids: string[]) => ids.filter((id) => id !== uuid(6))) };
    const work = new WorkService({ workOutcome: { findMany } } as never, bookings as never, dispatch as never);
    await expect(work.dashboard()).resolves.toEqual({ issues: 1, toVerify: 1 });
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { status: 'COMPLETED', arrivalTime: { not: null }, postServiceStatus: { not: 'Finalized' } } }));
    // Only the open work is checked, never the whole history
    expect(dispatch.postServiceReadyBookingUuids).toHaveBeenCalledWith([1, 2, 4, 5, 6, 8].map(uuid));
    expect(bookings.list).not.toHaveBeenCalled();
  });

  it('answers zero without asking anyone when nothing is open', async () => {
    const dispatch = { postServiceReadyBookingUuids: jest.fn() };
    const work = new WorkService({ workOutcome: { findMany: async () => [] } } as never, bookingClient({}) as never, dispatch as never);
    await expect(work.dashboard()).resolves.toEqual({ issues: 0, toVerify: 0 });
    expect(dispatch.postServiceReadyBookingUuids).not.toHaveBeenCalled();
  });
});

describe('Admin revenue', () => {
  it('sums this month\'s verified collections less refunds, leaving out cancelled bookings', async () => {
    const collections = [
      { id: 'c1', bookingUuid: uuid(1), businessDate: '2026-12-01', amount: '1500.50', status: 'VERIFIED' },
      { id: 'c2', bookingUuid: uuid(2), businessDate: '2026-12-02', amount: '2000', status: 'VERIFIED' },
      { id: 'c3', bookingUuid: uuid(3), businessDate: '2026-12-01', amount: '999', status: 'VERIFIED' },   // cancelled booking
      { id: 'old', bookingUuid: uuid(4), businessDate: '2026-11-20', amount: '800', status: 'VERIFIED' }, // last month
    ];
    const refunds = [
      { collectionId: 'old', businessDate: '2026-12-01', amount: '300' },   // refund today of last month's sale
      { collectionId: 'gone', businessDate: '2026-12-01', amount: '50' },   // its collection isn't verified
    ];
    const prisma = {
      collection: {
        findMany: jest.fn(async ({ where }: { where: { businessDate?: { gte: string; lte: string }; id?: { in: string[] } } }) => (where.id
          ? collections.filter((item) => where.id!.in.includes(item.id))
          : collections.filter((item) => item.businessDate >= where.businessDate!.gte && item.businessDate <= where.businessDate!.lte))),
      },
      refund: { findMany: jest.fn(async () => refunds) },
    };
    const bookings = bookingClient({ 1: 'Completed', 2: 'Completed', 3: 'Cancelled', 4: 'Completed' });
    const service = new CollectionsService(prisma as never, bookings as never, {} as never);
    // 2026-12-01 10:00 in Manila
    await expect(service.revenue(new Date('2026-12-01T02:00:00Z'))).resolves.toEqual({ date: '2026-12-01', today: 1200.5, month: 3200.5 });
    expect(prisma.collection.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { status: 'VERIFIED', businessDate: { gte: '2026-12-01', lte: '2026-12-31' } } }));
    expect(bookings.list).not.toHaveBeenCalled();
  });
});
