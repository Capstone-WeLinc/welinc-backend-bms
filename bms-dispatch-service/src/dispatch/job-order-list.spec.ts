import { ServiceUnavailableException } from '@nestjs/common';
import { DispatchService } from './dispatch.service';

// covers: spec bms/0035 (the job order list reads its bookings in one batched lookup)

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const order = (n: number) => ({
  id: `jo-${n}`, jobOrderNo: `JO-${n}`, bookingUuid: uuid(n), bookingIdAlias: `WL-${n}`, client: `Client ${n}`, serviceDate: '2026-12-01',
  truck: null, team: null, totalAmount: null, status: 'Pending', state: 'ACTIVE', needsUpdate: false,
  generatedAt: new Date(n), createdAt: new Date(n), updatedAt: new Date(n),
});

function setup(count: number, options: { missing?: number[]; incomplete?: number[]; needsReschedule?: number[] } = {}) {
  const orders = Array.from({ length: count }, (_, i) => order(i + 1));
  const bookings = {
    byIds: jest.fn(async (ids: string[]) => ids
      .filter((id) => !(options.missing ?? []).some((n) => uuid(n) === id))
      .map((id) => ({ id, bookingNo: `BN-${Number(id.slice(-12))}`, amount: 1500 * Number(id.slice(-12)),
        status: (options.needsReschedule ?? []).some((n) => uuid(n) === id) ? 'Needs Reschedule' : 'Assigned' }))),
    get: jest.fn(async () => { throw new Error('the list must not look bookings up one by one'); }),
  };
  const prisma = {
    dispatchJobOrder: { findMany: jest.fn(async () => orders) },
    dispatchAssignment: {
      findMany: jest.fn(async () => orders
        .filter((_, i) => !(options.incomplete ?? []).includes(i + 1))
        .map((item) => ({ bookingUuid: item.bookingUuid, serviceDate: item.serviceDate }))),
    },
  };
  return { service: new DispatchService(prisma as never, bookings as never, {} as never), bookings };
}

describe('job order list', () => {
  it('reads every listed job order\'s booking in one batched call, never one call per job order', async () => {
    const { service, bookings } = setup(1200, { incomplete: [2] });
    const list = await service.legacyJobOrders();
    expect(bookings.get).not.toHaveBeenCalled();
    expect(bookings.byIds).toHaveBeenCalledTimes(1);
    expect(bookings.byIds.mock.calls[0][0]).toHaveLength(1199);
    expect(list).toHaveLength(1199);
  });

  it('keeps the order and the fields the web shows', async () => {
    const { service } = setup(3, { incomplete: [2] });
    const list = await service.legacyJobOrders();
    expect(list.map((item) => [item.jobOrderNo, item.bookingId, item.bookingNo, item.totalAmount, item.paymentStatus])).toEqual([
      ['JO-1', 'WL-1', 'BN-1', '₱1,500.00', 'Unknown'],
      ['JO-3', 'WL-3', 'BN-3', '₱4,500.00', 'Unknown'],
    ]);
  });

  it('still fails the list when a job order\'s booking is gone, as before', async () => {
    const { service } = setup(3, { missing: [3] });
    await expect(service.legacyJobOrders()).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('keeps stored Job Orders out of the list while their Booking needs rescheduling', async () => {
    const { service } = setup(3, { needsReschedule: [2] });
    const list = await service.legacyJobOrders();
    expect(list.map((item) => item.jobOrderNo)).toEqual(['JO-1', 'JO-3']);
  });

  it('filters Needs Reschedule bookings from the direct Job Order list API', async () => {
    const orders = [order(1), order(2)];
    const prisma = {
      dispatchJobOrder: { findMany: jest.fn(async () => orders) },
      dispatchAssignment: { findMany: jest.fn(async () => orders.map((item) => ({ bookingUuid: item.bookingUuid, serviceDate: item.serviceDate }))) },
    };
    const bookings = { byIds: jest.fn(async () => [
      { id: uuid(1), status: 'Assigned' }, { id: uuid(2), status: 'Needs Reschedule' },
    ]) };
    const service = new DispatchService(prisma as never, bookings as never, {} as never);
    expect((await service.jobOrdersForDisplay()).map((item) => item.bookingUuid)).toEqual([uuid(1)]);
  });
});
