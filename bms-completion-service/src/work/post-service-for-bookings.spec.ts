import { BadRequestException } from '@nestjs/common';
import { WorkService } from './work.service';

// covers: spec bms/0042 (post-service rows of the Job Order page's shown bookings only)
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe('post-service rows for some bookings', () => {
  it('keeps the full list\'s rules: ready, report submitted, not cancelled', async () => {
    const work = [1, 2, 3, 4].map((n) => ({ bookingUuid: uuid(n), arrivalTime: n === 3 ? ' ' : '8:00 AM', issueReported: false, issueDetails: null, finalized: false, updatedAt: new Date(0) }));
    const prisma = {
      workOutcome: { findMany: jest.fn(async () => work) },
      flowDOdometerOutbox: { findMany: jest.fn(async () => []) },
      collection: { findMany: jest.fn(async () => []) },
      refund: { findMany: jest.fn(async () => []) },
    };
    const bookings = {
      byIds: jest.fn(async (ids: string[]) => ids.map((id) => ({
        id, bookingId: `WL-${Number(id.slice(-12))}`, bookingNo: 'BN', client: 'C', service: 'S', date: '2026-11-01',
        status: id === uuid(4) ? 'Cancelled' : 'Completed', amount: '1000', downpayment: null, protectiveMaterials: [],
      }))),
      list: jest.fn(async () => { throw new Error('must not read every booking'); }),
    };
    const dispatch = { postServiceReadyBookingUuids: jest.fn(async (ids: string[]) => ids.filter((id) => id !== uuid(2))) };
    const service = new WorkService(prisma as never, bookings as never, dispatch as never, {} as never);
    const rows = await service.forBookings([uuid(1), uuid(2), uuid(3), uuid(4)]);
    // 2 isn't ready, 3 has no arrival time, 4 is cancelled
    expect(rows.map((row) => row.bookingId)).toEqual(['WL-1']);
    expect(dispatch.postServiceReadyBookingUuids).toHaveBeenCalledWith([uuid(1), uuid(2), uuid(3), uuid(4)]);
    expect(bookings.list).not.toHaveBeenCalled();
    expect(await service.forBookings([])).toEqual([]);
    await expect(service.forBookings(['nope'])).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.forBookings(Array(1001).fill(uuid(1)))).rejects.toBeInstanceOf(BadRequestException);
  });
});
