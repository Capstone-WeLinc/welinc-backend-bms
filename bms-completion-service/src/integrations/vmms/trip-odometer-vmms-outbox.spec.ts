import { ConflictException } from '@nestjs/common';
import { TripOdometerVmmsOutboxService, isFlowDOdometerEvent } from './trip-odometer-vmms-outbox.service';

const BOOKING = '00000000-0000-4000-8000-000000000001';
const TRIP = '00000000-0000-4000-8000-000000000002';
const VEHICLE = '00000000-0000-4000-8000-000000000003';

function createService(enabled: boolean) {
  const create = jest.fn(async ({ data }: { data: Record<string, unknown> }) => data);
  const prisma = {};
  const vmms = {};
  const config = { get: jest.fn(() => enabled) };
  const service = new TripOdometerVmmsOutboxService(prisma as never, vmms as never, config as never);
  return { service, create, tx: { flowDOdometerOutbox: { create } } };
}

const reading = (overrides: Record<string, unknown> = {}) => ({
  bookingUuid: BOOKING,
  expectedVmmsVehicleId: VEHICLE,
  tripContext: { tripId: TRIP, vmmsVehicleId: VEHICLE },
  tripContextError: null,
  odometerKm: 12345,
  completedAt: new Date('2026-12-01T06:30:00.000Z'),
  ...overrides,
});

describe('Flow D odometer outbox', () => {
  it('blocks a decimal BMS reading without changing the saved value or preventing finalization', async () => {
    const { service, create, tx } = createService(true);
    await service.createForFinalization(tx as never, reading({ odometerKm: 12345.6 }) as never);

    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        status: 'BLOCKED',
        blockReason: 'INVALID_ODOMETER_READING',
        payload: expect.objectContaining({ odometerKm: 12345.6 }),
      }),
    }));
  });

  it('blocks a missing BMS reading without preventing post-service finalization', async () => {
    const { service, create, tx } = createService(true);
    await service.createForFinalization(tx as never, reading({ odometerKm: null }) as never);

    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        status: 'BLOCKED',
        blockReason: 'INVALID_ODOMETER_READING',
        payload: expect.objectContaining({ odometerKm: null }),
      }),
    }));
  });

  it('keeps a valid candidate blocked while delivery is disabled', async () => {
    const { service, create, tx } = createService(false);
    await service.createForFinalization(tx as never, reading() as never);

    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: 'BLOCKED', blockReason: 'FLOW_D_DELIVERY_DISABLED' }),
    }));
  });

  it('creates a pending immutable event only for a valid enabled handoff', async () => {
    const { service, create, tx } = createService(true);
    await service.createForFinalization(tx as never, reading() as never);

    const { data } = create.mock.calls[0][0] as { data: Record<string, any> };
    expect(data).toMatchObject({
      status: 'PENDING',
      blockReason: null,
      bookingUuid: BOOKING,
      tripId: TRIP,
      vmmsVehicleId: VEHICLE,
      payload: {
        tripId: TRIP,
        vmmsVehicleId: VEHICLE,
        odometerKm: 12345,
        completedAt: '2026-12-01T06:30:00.000Z',
      },
    });
    expect(isFlowDOdometerEvent(data.payload, data.eventId)).toBe(true);
  });

  it('blocks a trip whose started vehicle does not match the Driver submission vehicle', async () => {
    const { service, create, tx } = createService(true);
    await service.createForFinalization(tx as never, reading({
      tripContext: { tripId: TRIP, vmmsVehicleId: '00000000-0000-4000-8000-000000000004' },
    }) as never);

    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: 'BLOCKED', blockReason: 'TRIP_VEHICLE_MISMATCH' }),
    }));
  });

  it('records explicit reasons for a missing linked trip and missing mobile submission time', async () => {
    const missingTrip = createService(true);
    await missingTrip.service.createForFinalization(missingTrip.tx as never, reading({ tripContext: null }) as never);
    expect(missingTrip.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: 'BLOCKED', blockReason: 'TRIP_CONTEXT_MISSING' }),
    }));

    const missingTime = createService(true);
    await missingTime.service.createForFinalization(missingTime.tx as never, reading({ completedAt: null }) as never);
    expect(missingTime.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: 'BLOCKED', blockReason: 'MISSING_DRIVER_SUBMIT_TIME' }),
    }));
  });

  it('lets Admin retry only a failed event while delivery is enabled, preserving its payload identity', async () => {
    const row = { eventId: '00000000-0000-4000-8000-000000000004', bookingUuid: BOOKING };
    const prisma = {
      workOutcome: { findUnique: jest.fn().mockResolvedValue({ flowDEligible: true }) },
      flowDOdometerOutbox: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn().mockResolvedValue(row),
      },
      $queryRaw: jest.fn().mockResolvedValue([]),
    };
    const service = new TripOdometerVmmsOutboxService(prisma as never, {} as never, { get: () => true } as never);

    await expect(service.retryFailed(BOOKING)).resolves.toEqual(row);
    expect(prisma.flowDOdometerOutbox.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { bookingUuid: BOOKING, status: 'FAILED' },
      data: expect.objectContaining({ status: 'PENDING', attempts: 0, blockReason: null }),
    }));

    const disabled = new TripOdometerVmmsOutboxService({} as never, {} as never, { get: () => false } as never);
    await expect(disabled.retryFailed(BOOKING)).rejects.toThrow(ConflictException);
  });

  it('accepts the VMMMS maximum odometer and blocks values above it', async () => {
    const atLimit = createService(true);
    await atLimit.service.createForFinalization(
      atLimit.tx as never,
      reading({ odometerKm: 2_147_483_647 }) as never,
    );
    expect(atLimit.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: 'PENDING', blockReason: null }),
    }));

    const overLimit = createService(true);
    await overLimit.service.createForFinalization(
      overLimit.tx as never,
      reading({ odometerKm: 2_147_483_648 }) as never,
    );
    expect(overLimit.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        status: 'BLOCKED',
        blockReason: 'INVALID_ODOMETER_READING',
      }),
    }));
  });
});
