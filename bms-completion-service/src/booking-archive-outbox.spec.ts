import { BookingArchiveOutbox, archiveCutoffDate } from './booking-archive-outbox';

const BOOKING = '00000000-0000-4000-8000-000000000001';

describe('end-of-day booking archive', () => {
  it('uses the Manila business date and advances the cutoff at 23:59', () => {
    expect(archiveCutoffDate(new Date('2026-12-11T15:58:00.000Z'))).toBe('2026-12-10');
    expect(archiveCutoffDate(new Date('2026-12-11T15:59:00.000Z'))).toBe('2026-12-11');
    expect(archiveCutoffDate(new Date('2026-12-11T16:01:00.000Z'))).toBe('2026-12-11');
  });

  it('queues only completed, finalized outcomes through the cutoff date', async () => {
    const candidate = { bookingUuid: BOOKING, serviceDate: '2026-12-11T00:00:00.000Z' };
    const tx = {
      workOutcome: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      bookingArchiveOutbox: { create: jest.fn().mockResolvedValue({}) },
    };
    const prisma = {
      workOutcome: { findMany: jest.fn().mockResolvedValue([candidate]) },
      $transaction: jest.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
      $queryRaw: jest.fn().mockResolvedValue([]),
    };
    const service = new BookingArchiveOutbox(prisma as never);
    await service.sweep(new Date('2026-12-11T15:59:00.000Z'));

    expect(prisma.workOutcome.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { status: 'COMPLETED', finalized: true, archiveQueued: false, serviceDate: { lt: '2026-12-12' } },
    }));
    expect(tx.bookingArchiveOutbox.create).toHaveBeenCalledWith({ data: { bookingUuid: BOOKING, businessDate: '2026-12-11' } });
  });

  it('marks a delivered batch complete only after the booking service confirms every ID', async () => {
    const row = { id: 'archive-outbox-id', bookingUuid: BOOKING, businessDate: '2026-12-11', attempts: 0 };
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const prisma = {
      $queryRaw: jest.fn().mockResolvedValue([row]),
      bookingArchiveOutbox: { updateMany },
    };
    const service = new BookingArchiveOutbox(prisma as never);
    const oldKey = process.env.BMS_INTERNAL_SERVICE_KEY;
    process.env.BMS_INTERNAL_SERVICE_KEY = 'k'.repeat(40);
    const fetch = jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true, status: 200, json: async () => ({ archived: [BOOKING], alreadyArchived: [] }),
    } as Response);

    try {
      await service.flush(new Date('2026-12-11T16:00:00.000Z'));
      expect(fetch).toHaveBeenCalledWith(expect.any(URL), expect.objectContaining({ method: 'POST' }));
      expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: { in: [row.id] }, status: 'PENDING' },
        data: expect.objectContaining({ status: 'DELIVERED', archivedAt: new Date('2026-12-11T16:00:00.000Z') }),
      }));
    } finally {
      fetch.mockRestore();
      if (oldKey === undefined) delete process.env.BMS_INTERNAL_SERVICE_KEY;
      else process.env.BMS_INTERNAL_SERVICE_KEY = oldKey;
    }
  });
});
