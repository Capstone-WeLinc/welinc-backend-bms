import { ConflictException } from '@nestjs/common';
import {
  isFlowEUtilizationEvent,
  manilaPeriodBounds,
  validMonthlyPeriod,
  UtilizationVmmsOutboxService,
} from './utilization-vmms-outbox.service';

const VEHICLE = '00000000-0000-4000-8000-000000000001';
const SUMMARY = '00000000-0000-4000-8000-000000000002';
const EVENT = '00000000-0000-4000-8000-000000000003';

const event = (overrides: Record<string, unknown> = {}) => ({
  eventId: EVENT,
  summaryId: SUMMARY,
  revision: 1,
  vmmsVehicleId: VEHICLE,
  periodStart: '2026-12-01',
  periodEnd: '2026-12-31',
  completedTripCount: 2,
  totalDistanceKm: 123.456,
  generatedAt: '2026-12-09T03:00:00.000Z',
  ...overrides,
});

it('rejects a period that exceeds the trip-count bound instead of truncating it', async () => {
  const prisma = {
    workOutcome: {
      findMany: jest.fn().mockResolvedValue(Array.from({ length: 1_001 }, (_, index) => ({
        bookingUuid: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
        reportedVmmsVehicleId: VEHICLE,
        submittedAt: new Date('2026-12-10T02:00:00.000Z'),
      }))),
    },
  };
  const service = new UtilizationVmmsOutboxService(
    prisma as never,
    {} as never,
    {} as never,
    { get: () => false } as never,
  );

  await expect(service.generate(VEHICLE, '2026-12-01', '2026-12-31'))
    .rejects.toThrow('cannot exceed 1000 completed trips');
});

describe('Flow E utilization outbox', () => {
  it('uses Manila calendar month boundaries as UTC instants', () => {
    const { start, endExclusive } = manilaPeriodBounds('2026-12-01', '2026-12-31');
    expect(start.toISOString()).toBe('2026-11-30T16:00:00.000Z');
    expect(endExclusive.toISOString()).toBe('2026-12-31T16:00:00.000Z');
  });

  it('accepts complete calendar months and rejects partial periods', () => {
    expect(validMonthlyPeriod('2026-12-01', '2026-12-31')).toBe(true);
    expect(validMonthlyPeriod('2026-12-01', '2026-12-30')).toBe(false);
    expect(validMonthlyPeriod('2026-12-02', '2026-12-31')).toBe(false);
    expect(validMonthlyPeriod('2026-12-01', '2027-01-31')).toBe(false);
  });

  it('validates the minimal bounded payload', () => {
    expect(isFlowEUtilizationEvent(event(), EVENT)).toBe(true);
    expect(isFlowEUtilizationEvent(event({ totalDistanceKm: -1 }), EVENT)).toBe(false);
    expect(isFlowEUtilizationEvent(event({ totalDistanceKm: 2_147_483_647 }), EVENT)).toBe(true);
    expect(isFlowEUtilizationEvent(event({ totalDistanceKm: 2_147_483_647.001 }), EVENT)).toBe(false);
    expect(isFlowEUtilizationEvent(event({ totalDistanceKm: 10_000_000_000 }), EVENT)).toBe(false);
    expect(isFlowEUtilizationEvent(event({ completedTripCount: 1.5 }), EVENT)).toBe(false);
    expect(isFlowEUtilizationEvent(event({ unexpected: 'value' }), EVENT)).toBe(false);
  });

  it('blocks a valid summary while delivery is disabled', async () => {
    const tx = {
      flowEUtilizationOutbox: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => data),
      },
    };
    const prisma = {
      workOutcome: {
        findMany: jest.fn().mockResolvedValue([
          {
            bookingUuid: '00000000-0000-4000-8000-000000000004',
            reportedVmmsVehicleId: VEHICLE,
            submittedAt: new Date('2026-12-10T02:00:00.000Z'),
          },
        ]),
      },
      flowETripDistanceSnapshot: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({
          ...data,
          distanceKm: { toString: () => String(data.distanceKm) },
        })),
      },
      $transaction: jest.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
    };
    const bookings = {
      resolve: jest.fn().mockResolvedValue({
        pickupAddress: 'Valenzuela',
        deliveryAddress: 'Makati',
      }),
      route: jest.fn().mockResolvedValue({ distanceKm: 30.25 }),
    };
    const service = new UtilizationVmmsOutboxService(
      prisma as never,
      bookings as never,
      {} as never,
      { get: () => false } as never,
    );

    const result = await service.generate(VEHICLE, '2026-12-01', '2026-12-31');
    expect(prisma.workOutcome.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        status: 'COMPLETED',
        finalized: true,
        reportedVmmsVehicleId: VEHICLE,
        submittedAt: {
          gte: new Date('2026-11-30T16:00:00.000Z'),
          lt: new Date('2026-12-31T16:00:00.000Z'),
        },
      }),
    }));
    expect(prisma.flowETripDistanceSnapshot.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        bookingUuid: '00000000-0000-4000-8000-000000000004',
        vmmsVehicleId: VEHICLE,
        completedAt: new Date('2026-12-10T02:00:00.000Z'),
        distanceKm: 30.25,
      }),
    }));
    expect(result).toEqual(expect.objectContaining({
      status: 'BLOCKED',
      blockReason: 'FLOW_E_DELIVERY_DISABLED',
      completedTripCount: 1,
    }));
  });

  it('blocks missing route distance instead of guessing utilization', async () => {
    const tx = {
      flowEUtilizationOutbox: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => data),
      },
    };
    const prisma = {
      workOutcome: {
        findMany: jest.fn().mockResolvedValue([
          {
            bookingUuid: '00000000-0000-4000-8000-000000000004',
            reportedVmmsVehicleId: VEHICLE,
            submittedAt: new Date('2026-12-10T02:00:00.000Z'),
          },
        ]),
      },
      flowETripDistanceSnapshot: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({
          ...data,
          distanceKm: { toString: () => String(data.distanceKm) },
        })),
      },
      $transaction: jest.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
    };
    const bookings = {
      resolve: jest.fn().mockResolvedValue({
        pickupAddress: null,
        deliveryAddress: null,
      }),
      route: jest.fn(),
    };
    const service = new UtilizationVmmsOutboxService(
      prisma as never,
      bookings as never,
      {} as never,
      { get: () => false } as never,
    );

    await expect(service.generate(VEHICLE, '2026-12-01', '2026-12-31')).resolves.toEqual(
      expect.objectContaining({ status: 'BLOCKED', blockReason: 'DISTANCE_SOURCE_MISSING' }),
    );
  });

  it('returns an unchanged revision instead of creating a duplicate', async () => {
    const latest = {
      eventId: EVENT,
      summaryId: SUMMARY,
      revision: 1,
      vmmsVehicleId: VEHICLE,
      periodStart: '2026-12-01',
      periodEnd: '2026-12-31',
      completedTripCount: 1,
      totalDistanceKm: { toString: () => '30.250' },
    };
    const tx = {
      flowEUtilizationOutbox: {
        findFirst: jest.fn().mockResolvedValue(latest),
        create: jest.fn(),
      },
    };
    const prisma = {
      workOutcome: {
        findMany: jest.fn().mockResolvedValue([
          {
            bookingUuid: '00000000-0000-4000-8000-000000000004',
            reportedVmmsVehicleId: VEHICLE,
            submittedAt: new Date('2026-12-10T02:00:00.000Z'),
          },
        ]),
      },
      flowETripDistanceSnapshot: {
        findUnique: jest.fn().mockResolvedValue({
          distanceKm: { toString: () => '30.250' },
        }),
        create: jest.fn(),
      },
      $transaction: jest.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
    };
    const bookings = {
      resolve: jest.fn().mockResolvedValue({
        pickupAddress: 'Valenzuela',
        deliveryAddress: 'Makati',
      }),
      route: jest.fn().mockResolvedValue({ distanceKm: 30.25 }),
    };
    const service = new UtilizationVmmsOutboxService(
      prisma as never,
      bookings as never,
      {} as never,
      { get: () => true } as never,
    );

    await expect(service.generate(VEHICLE, '2026-12-01', '2026-12-31')).resolves.toBe(latest);
    expect(tx.flowEUtilizationOutbox.create).not.toHaveBeenCalled();
    expect(bookings.route).not.toHaveBeenCalled();
  });

  it('lists summaries with delivery state for the Admin UI', async () => {
    const item = { summaryId: SUMMARY, status: 'BLOCKED' };
    const prisma = {
      flowEUtilizationOutbox: {
        findMany: jest.fn().mockResolvedValue([item]),
      },
    };
    const service = new UtilizationVmmsOutboxService(
      prisma as never,
      {} as never,
      {} as never,
      { get: () => false } as never,
    );

    await expect(service.list()).resolves.toEqual({ items: [item], deliveryEnabled: false });
  });

  it('allows Admin retry only for a failed event while enabled', async () => {
    const prisma = {
      flowEUtilizationOutbox: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn().mockResolvedValue({ eventId: EVENT, status: 'PENDING' }),
      },
      $queryRaw: jest.fn().mockResolvedValue([]),
    };
    const service = new UtilizationVmmsOutboxService(
      prisma as never,
      {} as never,
      {} as never,
      { get: () => true } as never,
    );

    await expect(service.retryFailed(EVENT)).resolves.toEqual({ eventId: EVENT, status: 'PENDING' });
    expect(prisma.flowEUtilizationOutbox.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { eventId: EVENT, status: 'FAILED' },
      data: expect.objectContaining({ status: 'PENDING', blockReason: null }),
    }));

    const disabled = new UtilizationVmmsOutboxService(
      {} as never,
      {} as never,
      {} as never,
      { get: () => false } as never,
    );
    await expect(disabled.retryFailed(EVENT)).rejects.toThrow(ConflictException);
  });
});
