import { BadRequestException } from '@nestjs/common';
import { BookingService } from './booking.service';

const BOOKING = '00000000-0000-4000-8000-000000000001';
const BUSINESS_DATE = '2026-12-11';

function serviceFor(row: Record<string, unknown>) {
  const updateMany = jest.fn().mockResolvedValue({ count: 1 });
  const tx = {
    booking: {
      findMany: jest.fn().mockResolvedValue([{ id: BOOKING, status: 'Completed', date: BUSINESS_DATE, archivedAt: null, archiveBusinessDate: null, ...row }]),
      updateMany,
    },
  };
  const prisma = { $transaction: jest.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)) };
  const service = new BookingService(prisma as never, {} as never, {} as never);
  return { service, tx, updateMany };
}

describe('booking archive writes', () => {
  it('archives only completed bookings for their service date and is idempotent on retry', async () => {
    const { service, tx, updateMany } = serviceFor({});
    await expect(service.archiveCompleted([{ id: BOOKING, businessDate: BUSINESS_DATE }])).resolves.toEqual({
      archived: [BOOKING], alreadyArchived: [],
    });
    expect(tx.booking.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: [BOOKING] } } }));
    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: BOOKING, status: 'Completed', date: { startsWith: BUSINESS_DATE }, archivedAt: null },
      data: expect.objectContaining({ archiveBusinessDate: BUSINESS_DATE, archivedBy: 'SYSTEM' }),
    }));

    const retry = serviceFor({ archivedAt: new Date(), archiveBusinessDate: BUSINESS_DATE });
    await expect(retry.service.archiveCompleted([{ id: BOOKING, businessDate: BUSINESS_DATE }])).resolves.toEqual({
      archived: [], alreadyArchived: [BOOKING],
    });
    expect(retry.updateMany).not.toHaveBeenCalled();
  });

  it('refuses records that are not completed and rejects malformed batches', async () => {
    const { service } = serviceFor({ status: 'Assigned' });
    await expect(service.archiveCompleted([{ id: BOOKING, businessDate: BUSINESS_DATE }])).rejects.toThrow(BadRequestException);
    await expect(service.archiveCompleted([{ id: 'bad', businessDate: BUSINESS_DATE }])).rejects.toThrow(BadRequestException);
    await expect(service.archiveCompleted([])).rejects.toThrow(BadRequestException);
  });
});
