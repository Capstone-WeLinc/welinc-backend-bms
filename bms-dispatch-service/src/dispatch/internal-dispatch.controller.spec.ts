import { randomUUID } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import { InternalDispatchController } from './internal-dispatch.controller';

describe('InternalDispatchController.assignedDriverAccounts', () => {
  const key = 'k'.repeat(32);
  const bookingUuid = randomUUID();
  const noDriverBookingUuid = randomUUID();
  const driverId = randomUUID();
  const userId = randomUUID();
  const originalKey = process.env.BMS_INTERNAL_SERVICE_KEY;

  beforeEach(() => {
    process.env.BMS_INTERNAL_SERVICE_KEY = key;
  });

  afterAll(() => {
    if (originalKey === undefined) delete process.env.BMS_INTERNAL_SERVICE_KEY;
    else process.env.BMS_INTERNAL_SERVICE_KEY = originalKey;
  });

  it('returns each confirmed trip with its actual driver account', async () => {
    const prisma = {
      dispatchAssignment: {
        findMany: jest.fn().mockResolvedValue([
          { bookingUuid, driverId },
          { bookingUuid: noDriverBookingUuid, driverId: null },
        ]),
      },
      driver: { findMany: jest.fn().mockResolvedValue([{ id: driverId, userId }]) },
    };
    const controller = new InternalDispatchController(prisma as never, {} as never, {} as never);

    await expect(controller.assignedDriverAccounts({ bookingUuids: [bookingUuid, noDriverBookingUuid] }, key))
      .resolves.toEqual([
        { bookingUuid, userId },
        { bookingUuid: noDriverBookingUuid, userId: null },
      ]);
    expect(prisma.dispatchAssignment.findMany).toHaveBeenCalledWith({
      where: { bookingUuid: { in: [bookingUuid, noDriverBookingUuid] }, state: 'CONFIRMED' },
      select: { bookingUuid: true, driverId: true },
    });
    expect(prisma.driver.findMany).toHaveBeenCalledWith({
      where: { id: { in: [driverId] } },
      select: { id: true, userId: true },
    });
  });

  it('rejects invalid booking UUIDs', async () => {
    const controller = new InternalDispatchController({
      dispatchAssignment: { findMany: jest.fn() },
      driver: { findMany: jest.fn() },
    } as never, {} as never, {} as never);

    await expect(controller.assignedDriverAccounts({ bookingUuids: ['not-a-uuid'] }, key)).rejects.toThrow(BadRequestException);
  });
});
