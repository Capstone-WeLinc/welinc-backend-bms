import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { DispatchService } from './dispatch.service';
import { jobOrderPageQuery } from './job-order.controller';

// covers: spec bms/0042 (the Job Order list, one page at a time)

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
type Row = { n: number; status?: string; client?: string; bookingStatus?: string; serviceDate?: string };

function setup(rows: Row[], options: { missingBooking?: number } = {}) {
  // Newest first, as the SQL orders them
  const listed = rows.map((r) => ({
    id: `jo-${r.n}`, jobOrderNo: `JO-2026-${String(r.n).padStart(4, '0')}`, bookingUuid: uuid(r.n), bookingIdAlias: `WL-${r.n}`,
    serviceDate: r.serviceDate ?? '2026-12-08',
    client: r.client ?? `Client ${r.n}`, status: r.status ?? 'Pending',
  }));
  const prisma = {
    $queryRaw: jest.fn(async () => listed),
    dispatchJobOrder: { findMany: jest.fn(async ({ where }: { where: { id: { in: string[] } } }) => listed.filter((row) => where.id.in.includes(row.id))) },
  };
  const bookings = {
    summaries: jest.fn(async (ids: string[]) => rows
      .filter((r) => r.n !== options.missingBooking && ids.includes(uuid(r.n)))
      .map((r) => ({ id: uuid(r.n), bookingId: `WL-${r.n}`, bookingNo: `BN-${r.n}`, client: '', date: '', status: r.bookingStatus ?? 'Completed', createdAt: '' }))),
    byIds: jest.fn(async (ids: string[]) => ids.map((id) => ({ id, bookingNo: `BN-${Number(id.slice(-12))}`, amount: '1500' }))),
    list: jest.fn(async () => { throw new Error('the page must not read every booking'); }),
  };
  return { service: new DispatchService(prisma as never, bookings as never, {} as never), bookings };
}
const query = (over = {}) => ({ search: '', status: 'All' as const, date: '', page: 1, pageSize: 8 as number | 'all', ...over });

describe('job order list, one page at a time', () => {
  const rows: Row[] = [
    { n: 9, status: 'Pending', client: 'Laguna Merchandising', bookingStatus: 'Assigned' },
    { n: 8, status: 'DISTRIBUTED' },
    { n: 7, status: 'Distributed' },
    { n: 6, status: 'Assigned', bookingStatus: 'Rescheduled' },
    { n: 5, status: 'Pending', bookingStatus: 'Cancelled' },
  ];

  it('counts Distributed in any case and everything else as Pending', async () => {
    const { service } = setup(rows);
    expect((await service.jobOrderPage(query())).counts).toEqual({ total: 5, pending: 3, distributed: 2 });
  });

  it('omits Needs Reschedule bookings from rows, counts, and distribution dialog blockers', async () => {
    const { service } = setup([...rows, { n: 4, status: 'Distributed', bookingStatus: 'Needs Reschedule' }]);
    const answer = await service.jobOrderPage(query());
    expect(answer.items.map((item) => item.jobOrderNo)).not.toContain('JO-2026-0004');
    expect(answer.counts).toEqual({ total: 5, pending: 3, distributed: 2 });
    expect(answer.openWithJobOrder).not.toContain('WL-4');
  });

  it('searches the job order number, client or booking number as typed, and filters by status', async () => {
    const { service } = setup(rows);
    const nos = async (over: object) => (await service.jobOrderPage(query(over))).items.map((item) => item.jobOrderNo);
    expect(await nos({ search: 'laguna' })).toEqual(['JO-2026-0009']);
    expect(await nos({ search: 'bn-7' })).toEqual(['JO-2026-0007']);
    expect(await nos({ search: 'jo-2026-0006' })).toEqual(['JO-2026-0006']);
    expect(await nos({ search: ' laguna' })).toEqual([]);
    expect(await nos({ status: 'Distributed' })).toEqual(['JO-2026-0008', 'JO-2026-0007']);
    expect(await nos({ status: 'Pending' })).toEqual(['JO-2026-0009', 'JO-2026-0006', 'JO-2026-0005']);
  });

  it('filters rows and status counts by exact service date', async () => {
    const { service } = setup([
      { n: 9, serviceDate: '2026-12-08', status: 'Pending' },
      { n: 8, serviceDate: '2026-12-08', status: 'Distributed' },
      { n: 7, serviceDate: '2026-12-09', status: 'Distributed' },
    ]);
    const answer = await service.jobOrderPage(query({ date: '2026-12-08' }));
    expect(answer.items.map((item) => item.jobOrderNo)).toEqual(['JO-2026-0009', 'JO-2026-0008']);
    expect(answer.total).toBe(2);
    expect(answer.counts).toEqual({ total: 2, pending: 1, distributed: 1 });
  });

  it('serves one page, clamped, with each row\'s booking, its number and amount', async () => {
    const { service, bookings } = setup(rows);
    const answer = await service.jobOrderPage(query({ page: 9, pageSize: 2 }));
    expect([answer.page, answer.total, answer.items.map((item) => item.jobOrderNo)]).toEqual([3, 5, ['JO-2026-0005']]);
    expect(answer.items[0]).toMatchObject({ bookingId: 'WL-5', bookingNo: 'BN-5', totalAmount: '₱1,500.00', paymentStatus: 'Unknown', booking: { id: uuid(5) } });
    expect(bookings.byIds).toHaveBeenLastCalledWith([uuid(5)]);
    expect(bookings.list).not.toHaveBeenCalled();
  });

  it('names the open bookings that already have a job order, for the "Distribute job order" dialog', async () => {
    const { service } = setup(rows);
    // 9 is Assigned and 6 Rescheduled; Completed and Cancelled bookings never take a job order
    expect((await service.jobOrderPage(query())).openWithJobOrder).toEqual(['WL-9', 'WL-6']);
  });

  it('still fails when a job order\'s booking is gone, as the full list did', async () => {
    const { service } = setup(rows, { missingBooking: 7 });
    await expect(service.jobOrderPage(query())).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('reads and checks the query', () => {
    expect(jobOrderPageQuery({ status: 'Pending', search: ' x', date: '2026-12-08', page: '2', pageSize: 'all' })).toEqual({ status: 'Pending', search: ' x', date: '2026-12-08', page: 2, pageSize: 'all' });
    for (const bad of [{ status: 'Assigned' }, { date: '2026-02-30' }, { page: '0' }, { pageSize: '1001' }]) expect(() => jobOrderPageQuery(bad)).toThrow(BadRequestException);
  });
});
