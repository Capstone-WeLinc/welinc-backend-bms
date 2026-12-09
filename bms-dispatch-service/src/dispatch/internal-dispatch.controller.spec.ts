import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException } from '@nestjs/common';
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

  describe('InternalDispatchController.tripContext', () => {
    const key = 'k'.repeat(32);
    const originalKey = process.env.BMS_INTERNAL_SERVICE_KEY;
    const bookingUuid = randomUUID();
    const inspectionId = randomUUID();
    const vehicleId = randomUUID();
    const tripId = randomUUID();
    const startedAt = new Date('2026-12-01T06:00:00.000Z');

    beforeEach(() => {
      process.env.BMS_INTERNAL_SERVICE_KEY = key;
    });

    afterAll(() => {
      if (originalKey === undefined) delete process.env.BMS_INTERNAL_SERVICE_KEY;
      else process.env.BMS_INTERNAL_SERVICE_KEY = originalKey;
    });

    it('returns the linked inspection trip ID and vehicle snapshot from the trip start', async () => {
      const prisma = {
        preTripStart: { findUnique: jest.fn().mockResolvedValue({ bookingUuid, inspectionId, vehicleId, startedAt }) },
        preTripInspection: { findUnique: jest.fn().mockResolvedValue({ id: inspectionId, bookingUuid, vehicleId, tripId }) },
      };
      const controller = new InternalDispatchController(prisma as never, {} as never, {} as never);

      await expect(controller.tripContext(bookingUuid, key)).resolves.toEqual({
        item: { bookingUuid, tripId, vmmsVehicleId: vehicleId, startedAt },
      });
      expect(prisma.preTripInspection.findUnique).toHaveBeenCalledWith({ where: { id: inspectionId } });
    });

    it('returns no context when a trip was never started', async () => {
      const controller = new InternalDispatchController({
        preTripStart: { findUnique: jest.fn().mockResolvedValue(null) },
        preTripInspection: { findUnique: jest.fn() },
      } as never, {} as never, {} as never);

      await expect(controller.tripContext(bookingUuid, key)).resolves.toEqual({ item: null });
    });

    it('rejects a linked inspection with a mismatched vehicle snapshot', async () => {
      const controller = new InternalDispatchController({
        preTripStart: { findUnique: jest.fn().mockResolvedValue({ bookingUuid, inspectionId, vehicleId, startedAt }) },
        preTripInspection: { findUnique: jest.fn().mockResolvedValue({ id: inspectionId, bookingUuid, vehicleId: randomUUID(), tripId }) },
      } as never, {} as never, {} as never);

      await expect(controller.tripContext(bookingUuid, key)).rejects.toThrow(ConflictException);
    });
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
