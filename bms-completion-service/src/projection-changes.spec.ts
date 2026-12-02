import { BadRequestException } from '@nestjs/common';
import { InternalCompletionController } from './internal-completion.controller';

// covers: spec bms/0037 (the analytics projection asks completion for what changed since its last run)
const KEY = 'k'.repeat(40);
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
describe('read model for the analytics projection', () => {
  const setup = () => {
    process.env.BMS_INTERNAL_SERVICE_KEY = KEY;
    const prisma = {
      workOutcome: { findMany: jest.fn(async (_args: unknown) => [{ bookingUuid: uuid(1) }]) },
      collection: { findMany: jest.fn(async (args: { where: { id?: unknown } }) => (args.where.id ? [{ bookingUuid: uuid(3) }] : [{ id: 'c2', bookingUuid: uuid(2) }, { bookingUuid: uuid(1) }])) },
      refund: { findMany: jest.fn(async (_args: unknown) => [{ collectionId: 'c9' }]) },
    };
    return { controller: new InternalCompletionController(prisma as never, {} as never), prisma };
  };

  it('names the bookings whose work outcome, collections or refunds changed since the time, once each', async () => {
    const { controller, prisma } = setup();
    const since = new Date('2026-12-01T00:00:00.000Z');
    const answer = await controller.readModelChanges(KEY, since.toISOString());
    expect(answer.bookingUuids.sort()).toEqual([uuid(1), uuid(2), uuid(3)]);
    expect(prisma.workOutcome.findMany).toHaveBeenCalledWith({ where: { updatedAt: { gte: since } }, select: { bookingUuid: true } });
    expect(prisma.collection.findMany).toHaveBeenCalledWith({ where: { changedAt: { gte: since } }, select: { bookingUuid: true } });
    expect(prisma.refund.findMany).toHaveBeenCalledWith({ where: { changedAt: { gte: since } }, select: { collectionId: true } });
    await expect(controller.readModelChanges(KEY, 'soon')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('gives the whole read model of some bookings: work, verified collections in creation order and their synced refunds', async () => {
    const { controller, prisma } = setup();
    await controller.readModelByBookings({ bookingUuids: [uuid(2)] }, KEY);
    expect(prisma.collection.findMany).toHaveBeenCalledWith({ where: { bookingUuid: { in: [uuid(2)] }, status: 'VERIFIED' }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
    expect(prisma.refund.findMany).toHaveBeenCalledWith({ where: { collectionId: { in: ['c2', undefined] }, projectionState: 'SYNCED' } });
    await expect(controller.readModelByBookings({ bookingUuids: Array(1001).fill(uuid(1)) }, KEY)).rejects.toBeInstanceOf(BadRequestException);
  });
});
