import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { BookingClient } from '../booking-client.service';
import type { PrismaService } from '../prisma.service';
import type { TeamJobOrdersService } from './team-job-orders';
import { PRE_TRIP_CHECKLIST } from './pre-trip-checklist';
import { PreTripService } from './pre-trip.service';

const BOOKING = '2b4953c5-7385-46bd-b06c-73390d6f186c';
const DRIVER_USER = '7457c052-5219-472f-a9f1-0ef64f44535d';
const DRIVER_ID = '56e2dc63-fd16-4e31-aea5-1cc7d0719280';
const VEHICLE_ID = '93214a25-ced2-47a2-9c08-63dd273028e8';
const INSPECTION_ID = 'e75a8264-51d5-48ac-b370-8d9ae9bbda61';
const FAILED_ID = '8a7915e6-5628-4c45-8bda-8a45ce33310f';
const PASS_ID = '9c531132-3665-4613-b61c-6e9a1f339f53';
const TRIP_ID = '7cbb7e88-019c-49dd-a9d1-551fc7257275';

function serviceDateOffset(offset: number): string {
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Manila',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
  const [year, month, day] = today.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + offset)).toISOString().slice(0, 10);
}

function answers(passed = true) {
  return PRE_TRIP_CHECKLIST.items.map((item, index) => ({
    itemCode: item.code,
    passed: passed || index !== 0,
    ...(index === 0 && !passed ? { note: 'Tire appears flat' } : {}),
  }));
}

function setup(options: {
  openHold?: boolean;
  vehicleHold?: boolean;
  clearCount?: number;
  serviceDate?: string;
} = {}) {
  const tx = {
    preTripStart: {
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockImplementation(({ data }) => Promise.resolve({ ...data })),
    },
    preTripInspection: {
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockImplementation(({ data }) => Promise.resolve({ ...data })),
    },
    preTripVmmsOutbox: { create: jest.fn().mockResolvedValue({}) },
    preTripHoldReview: {
      create: jest.fn().mockImplementation(({ data }) => Promise.resolve({ ...data, status: 'OPEN' })),
      findFirst: jest.fn().mockResolvedValue(options.openHold ? { id: 'ce846da2-538c-42d7-aa2f-87fd9e8300a9' } : null),
      updateMany: jest.fn().mockResolvedValue({ count: options.clearCount ?? 1 }),
    },
    postTripVehicleHold: { findFirst: jest.fn().mockResolvedValue(options.vehicleHold ? { id: '5a1f0d36-5d6f-4a8c-8d6b-0c3f5b2d9e11' } : null) },
    dispatchAssignment: { findUnique: jest.fn().mockResolvedValue({ state: 'CONFIRMED', driverId: DRIVER_ID, vehicleId: VEHICLE_ID }) },
    dispatchJobOrder: { findUnique: jest.fn().mockResolvedValue({ state: 'ACTIVE' }) },
    notificationOutbox: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
  };
  const prisma = {
    dispatchAssignment: { findUnique: jest.fn().mockResolvedValue({ state: 'CONFIRMED', driverId: DRIVER_ID, vehicleId: VEHICLE_ID }) },
    dispatchJobOrder: { findUnique: jest.fn().mockResolvedValue({ state: 'ACTIVE' }) },
    preTripStart: { findUnique: jest.fn().mockResolvedValue(null) },
    preTripInspection: {
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn(),
    },
    postTripVehicleHold: { findFirst: jest.fn().mockResolvedValue(options.vehicleHold ? { id: '5a1f0d36-5d6f-4a8c-8d6b-0c3f5b2d9e11' } : null) },
    preTripVmmsOutbox: { findMany: jest.fn().mockResolvedValue([]) },
    preTripHoldReview: {
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: options.clearCount ?? 1 }),
    },
    $transaction: jest.fn().mockImplementation((callback: (client: typeof tx) => unknown) => callback(tx)),
  };
  const team = {
    teamMember: jest.fn().mockResolvedValue({ driverId: DRIVER_ID, helperId: null }),
    vehicleLabel: jest.fn().mockResolvedValue('NDG 5821'),
  };
  const bookings = {
    list: jest.fn().mockResolvedValue([{ id: BOOKING, status: 'Confirmed' }]),
    get: jest.fn().mockResolvedValue({
      id: BOOKING,
      bookingNo: 'BK-0070',
      status: 'Assigned',
      date: options.serviceDate ?? serviceDateOffset(0),
    }),
    markPreTripNeedsReschedule: jest.fn().mockResolvedValue({ updated: true, bookingNo: 'BK-0070', status: 'Needs Reschedule' }),
  };
  const service = new PreTripService(
    prisma as unknown as PrismaService,
    team as unknown as TeamJobOrdersService,
    bookings as unknown as BookingClient,
  );
  return { service, prisma, tx, team, bookings };
}

describe('PreTripService', () => {
  afterEach(() => {
    PRE_TRIP_CHECKLIST.status = 'ACTIVE';
  });

  it('serves the approved checklist as active for the assigned vehicle', async () => {
    PRE_TRIP_CHECKLIST.status = 'ACTIVE';
    const { service } = setup();
    await expect(service.checklist(BOOKING, { userId: DRIVER_USER, role: 'DRIVER' })).resolves.toMatchObject({
      status: 'ACTIVE',
      vehicleId: VEHICLE_ID,
      vehicleLabel: 'NDG 5821',
    });
  });

  it('returns the latest saved inspection when the assigned driver reopens the checklist', async () => {
    PRE_TRIP_CHECKLIST.status = 'ACTIVE';
    const { service, prisma } = setup();
    const savedInspection = {
      id: INSPECTION_ID,
      revision: 1,
      outcome: 'PASS',
      answers: answers(),
      attested: true,
      completedAt: new Date('2026-12-08T06:46:45Z'),
    };
    prisma.preTripInspection.findFirst.mockResolvedValue(savedInspection);

    await expect(service.checklist(BOOKING, { userId: DRIVER_USER, role: 'DRIVER' })).resolves.toMatchObject({
      latestInspection: savedInspection,
      tripStarted: false,
    });
    expect(prisma.preTripInspection.findFirst).toHaveBeenCalledWith({
      where: { bookingUuid: BOOKING, driverUserId: DRIVER_USER, driverId: DRIVER_ID, vehicleId: VEHICLE_ID },
      orderBy: { revision: 'desc' },
      select: { id: true, revision: true, outcome: true, answers: true, attested: true, completedAt: true },
    });
  });

  it('does not accept an inspection while the checklist is a draft', async () => {
    PRE_TRIP_CHECKLIST.status = 'DRAFT';
    const { service, team } = setup();
    await expect(service.submit(BOOKING, { userId: DRIVER_USER, role: 'DRIVER' }, {
      inspectionId: INSPECTION_ID,
      checklistVersion: PRE_TRIP_CHECKLIST.version,
      answers: answers(),
      attested: true,
    })).rejects.toMatchObject({ response: { code: 'CHECKLIST_INACTIVE' } });
    expect(team.teamMember).not.toHaveBeenCalled();
  });

  it('does not start a trip while the checklist is a draft', async () => {
    PRE_TRIP_CHECKLIST.status = 'DRAFT';
    const { service, tx } = setup();
    await expect(service.start(BOOKING, { userId: DRIVER_USER, role: 'DRIVER' }, { inspectionId: PASS_ID }))
      .rejects.toMatchObject({ response: { code: 'CHECKLIST_INACTIVE' } });
    expect(tx.preTripStart.create).not.toHaveBeenCalled();
  });

  it('stores a passing inspection without creating a hold', async () => {
    PRE_TRIP_CHECKLIST.status = 'ACTIVE';
    const { service, tx } = setup();
    const result = await service.submit(BOOKING, { userId: DRIVER_USER, role: 'DRIVER' }, {
      inspectionId: INSPECTION_ID,
      checklistVersion: PRE_TRIP_CHECKLIST.version,
      answers: answers(),
      attested: true,
    });
    expect(result.inspection.outcome).toBe('PASS');
    expect(result.inspection.checklistSnapshot).toEqual(PRE_TRIP_CHECKLIST.items);
    expect(result.hold).toBeNull();
    expect(tx.preTripHoldReview.create).not.toHaveBeenCalled();
    expect(tx.preTripVmmsOutbox.create).not.toHaveBeenCalled();
  });

  it('stores a failed inspection with an open, separate trip-readiness hold', async () => {
    PRE_TRIP_CHECKLIST.status = 'ACTIVE';
    const { service, tx } = setup();
    const result = await service.submit(BOOKING, { userId: DRIVER_USER, role: 'DRIVER' }, {
      inspectionId: INSPECTION_ID,
      checklistVersion: PRE_TRIP_CHECKLIST.version,
      answers: answers(false),
      attested: true,
    });
    expect(result.inspection.outcome).toBe('FAIL');
    expect(result.hold?.status).toBe('OPEN');
    expect(tx.preTripHoldReview.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ bookingUuid: BOOKING, failedInspectionId: INSPECTION_ID }),
    }));
    expect(tx.preTripVmmsOutbox.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        inspectionId: INSPECTION_ID,
        status: 'BLOCKED',
        blockReason: 'FLOW_F_DELIVERY_DISABLED',
        payload: expect.objectContaining({
          eventId: expect.any(String),
          tripId: expect.any(String),
          vmmsVehicleId: VEHICLE_ID,
          failedItems: [{ itemCode: PRE_TRIP_CHECKLIST.items[0].code, severity: 'CRITICAL', note: 'Tire appears flat' }],
        }),
      }),
    });
  });

  it('reuses one opaque trip ID across failed inspection attempts without sending booking or driver IDs', async () => {
    PRE_TRIP_CHECKLIST.status = 'ACTIVE';
    const { service, tx } = setup();
    tx.preTripInspection.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ revision: 1, tripId: TRIP_ID });

    await service.submit(BOOKING, { userId: DRIVER_USER, role: 'DRIVER' }, {
      inspectionId: INSPECTION_ID,
      checklistVersion: PRE_TRIP_CHECKLIST.version,
      answers: answers(false).map((answer, index) => index === 4
        ? { itemCode: answer.itemCode, passed: false, note: 'Engine warning displayed' }
        : answer),
      attested: true,
    });
    await service.submit(BOOKING, { userId: DRIVER_USER, role: 'DRIVER' }, {
      inspectionId: FAILED_ID,
      checklistVersion: PRE_TRIP_CHECKLIST.version,
      answers: answers(false).map((answer, index) => index === 4
        ? { itemCode: answer.itemCode, passed: false, note: 'Engine warning displayed' }
        : answer),
      attested: true,
    });

    const payloads = tx.preTripVmmsOutbox.create.mock.calls.map(([{ data }]) => data.payload);
    expect(payloads).toHaveLength(2);
    expect(payloads.map((payload) => payload.tripId)).toEqual([expect.any(String), TRIP_ID]);
    expect(payloads[0].failedItems).toEqual([
      { itemCode: PRE_TRIP_CHECKLIST.items[0].code, severity: 'CRITICAL', note: 'Tire appears flat' },
      { itemCode: PRE_TRIP_CHECKLIST.items[4].code, severity: 'HIGH', note: 'Engine warning displayed' },
    ]);
    expect(payloads[0].tripId).not.toBe(BOOKING);
    expect(payloads[0]).not.toHaveProperty('bookingUuid');
    expect(payloads[0]).not.toHaveProperty('driverUserId');
  });

  it('surfaces the blocked VMMMS handoff state in the Operations review response', async () => {
    PRE_TRIP_CHECKLIST.status = 'ACTIVE';
    const { service, prisma } = setup();
    const blockedHandoff = {
      inspectionId: FAILED_ID,
      status: 'BLOCKED',
      blockReason: 'SEVERITY_MAPPING_PENDING',
      createdAt: new Date('2026-12-08T06:46:45Z'),
    };
    prisma.preTripInspection.findMany.mockResolvedValue([{
      id: FAILED_ID,
      revision: 1,
      driverUserId: DRIVER_USER,
      driverId: DRIVER_ID,
      vehicleId: VEHICLE_ID,
      checklistVersion: PRE_TRIP_CHECKLIST.version,
      checklistSnapshot: PRE_TRIP_CHECKLIST.items,
      answers: answers(false),
      attested: true,
      outcome: 'FAIL',
      completedAt: blockedHandoff.createdAt,
    }]);
    prisma.preTripVmmsOutbox.findMany.mockResolvedValue([blockedHandoff]);

    await expect(service.review(BOOKING)).resolves.toMatchObject({
      inspections: [{ id: FAILED_ID, vmmsHandoff: blockedHandoff }],
    });
  });

  it.each([undefined, '   '])('rejects a failed item without a non-empty defect note (%s)', async (note) => {
    PRE_TRIP_CHECKLIST.status = 'ACTIVE';
    const { service } = setup();
    const failedAnswers = answers(false).map((answer, index) => index === 0
      ? { itemCode: answer.itemCode, passed: false, ...(note === undefined ? {} : { note }) }
      : answer);
    await expect(service.submit(BOOKING, { userId: DRIVER_USER, role: 'DRIVER' }, {
      inspectionId: INSPECTION_ID,
      checklistVersion: PRE_TRIP_CHECKLIST.version,
      answers: failedAnswers,
      attested: true,
    })).rejects.toThrow('A defect note is required for every failed checklist item');
  });

  it('blocks trip start while an open hold exists', async () => {
    PRE_TRIP_CHECKLIST.status = 'ACTIVE';
    const { service, tx } = setup({ openHold: true });
    const passing = { id: PASS_ID, bookingUuid: BOOKING, driverUserId: DRIVER_USER, driverId: DRIVER_ID, vehicleId: VEHICLE_ID, outcome: 'PASS' };
    tx.preTripInspection.findFirst.mockResolvedValue(passing);
    await expect(service.start(BOOKING, { userId: DRIVER_USER, role: 'DRIVER' }, { inspectionId: PASS_ID }))
      .rejects.toMatchObject({ response: { code: 'TRIP_ON_HOLD' } });
    expect(tx.preTripStart.create).not.toHaveBeenCalled();
  });

  it('records an explicit trip start only from the latest passing inspection', async () => {
    PRE_TRIP_CHECKLIST.status = 'ACTIVE';
    const { service, tx } = setup();
    const passing = {
      id: PASS_ID,
      bookingUuid: BOOKING,
      driverUserId: DRIVER_USER,
      driverId: DRIVER_ID,
      vehicleId: VEHICLE_ID,
      outcome: 'PASS',
    };
    tx.preTripInspection.findFirst.mockResolvedValue(passing);
    const result = await service.start(BOOKING, { userId: DRIVER_USER, role: 'DRIVER' }, { inspectionId: PASS_ID });
    expect(result.duplicate).toBe(false);
    expect(result.trip).toMatchObject({ bookingUuid: BOOKING, inspectionId: PASS_ID, driverUserId: DRIVER_USER, vehicleId: VEHICLE_ID });
    expect(tx.preTripStart.create).toHaveBeenCalledTimes(1);
  });

  it('blocks a trip start while the assigned vehicle has an open post-trip hold (spec 0085)', async () => {
    PRE_TRIP_CHECKLIST.status = 'ACTIVE';
    const { service, tx } = setup({ vehicleHold: true });
    tx.preTripInspection.findFirst.mockResolvedValue({
      id: PASS_ID, bookingUuid: BOOKING, driverUserId: DRIVER_USER, driverId: DRIVER_ID, vehicleId: VEHICLE_ID, outcome: 'PASS',
    });
    await expect(service.start(BOOKING, { userId: DRIVER_USER, role: 'DRIVER' }, { inspectionId: PASS_ID })).rejects.toMatchObject({
      response: { code: 'VEHICLE_ON_HOLD' },
    });
    expect(tx.postTripVehicleHold.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { vehicleId: VEHICLE_ID, status: 'OPEN' } }));
    expect(tx.preTripStart.create).not.toHaveBeenCalled();
  });

  it('still accepts a pre-trip inspection while the vehicle has an open post-trip hold and reports the hold', async () => {
    PRE_TRIP_CHECKLIST.status = 'ACTIVE';
    const { service } = setup({ vehicleHold: true });
    await expect(service.checklist(BOOKING, { userId: DRIVER_USER, role: 'DRIVER' })).resolves.toMatchObject({ vehicleHold: true });
    await expect(
      service.submit(BOOKING, { userId: DRIVER_USER, role: 'DRIVER' }, { inspectionId: INSPECTION_ID, checklistVersion: PRE_TRIP_CHECKLIST.version, attested: true, answers: answers(true) }),
    ).resolves.toMatchObject({ duplicate: false });
  });

  it.each([-1, 1])('blocks a new trip start when the service date is not today (%s days)', async (offset) => {
    PRE_TRIP_CHECKLIST.status = 'ACTIVE';
    const { service, tx, bookings } = setup({ serviceDate: serviceDateOffset(offset) });
    const passing = {
      id: PASS_ID,
      bookingUuid: BOOKING,
      driverUserId: DRIVER_USER,
      driverId: DRIVER_ID,
      vehicleId: VEHICLE_ID,
      outcome: 'PASS',
    };
    tx.preTripInspection.findFirst.mockResolvedValue(passing);

    await expect(service.start(BOOKING, { userId: DRIVER_USER, role: 'DRIVER' }, { inspectionId: PASS_ID }))
      .rejects.toMatchObject({ response: { code: 'TRIP_START_OUTSIDE_SERVICE_DATE' } });

    expect(bookings.get).toHaveBeenCalledWith(BOOKING);
    expect(tx.preTripStart.create).not.toHaveBeenCalled();
  });

  it('does not show a pass for a previously assigned vehicle as current readiness', async () => {
    PRE_TRIP_CHECKLIST.status = 'ACTIVE';
    const { service, prisma } = setup();
    prisma.preTripInspection.findMany.mockResolvedValue([{
      id: PASS_ID,
      revision: 1,
      driverUserId: DRIVER_USER,
      driverId: DRIVER_ID,
      vehicleId: '4dd26c2a-a272-4698-bd61-78f2fb0a4b77',
      checklistVersion: PRE_TRIP_CHECKLIST.version,
      checklistSnapshot: PRE_TRIP_CHECKLIST.items,
      answers: answers(),
      attested: true,
      outcome: 'PASS',
      completedAt: new Date('2026-01-01T11:00:00Z'),
    }]);
    const result = await service.review(BOOKING);
    expect(result.readiness).toBe('INSPECTION_REQUIRED');
  });

  it('requires an explicit reason before a reviewer can clear a hold', async () => {
    const { service } = setup();
    await expect(service.clearHold(BOOKING, FAILED_ID, { userId: DRIVER_USER, role: 'OPERATIONS' }, {
      passingInspectionId: PASS_ID,
      reason: '   ',
    })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('requires Operations to confirm no replacement vehicle before changing the booking', async () => {
    const { service, bookings, tx } = setup({ openHold: true });
    await expect(service.requestCsFollowUp(BOOKING, FAILED_ID, { userId: DRIVER_USER, role: 'OPERATIONS' }, {}))
      .rejects.toBeInstanceOf(BadRequestException);
    expect(bookings.markPreTripNeedsReschedule).not.toHaveBeenCalled();
    expect(tx.notificationOutbox.createMany).not.toHaveBeenCalled();
  });

  it('marks the booking Needs Reschedule through Booking Service for an open failed-inspection hold', async () => {
    const { service, bookings, tx } = setup({ openHold: true });
    tx.preTripInspection.findUnique.mockResolvedValue({
      id: FAILED_ID,
      bookingUuid: BOOKING,
      outcome: 'FAIL',
    });
    await expect(service.requestCsFollowUp(BOOKING, FAILED_ID, { userId: DRIVER_USER, role: 'OPERATIONS' }, {
      noReplacementAvailableConfirmed: true,
    })).resolves.toMatchObject({ requested: true, bookingNo: 'BK-0070', status: 'Needs Reschedule' });
    expect(bookings.markPreTripNeedsReschedule).toHaveBeenCalledWith(BOOKING, FAILED_ID, DRIVER_USER);
    expect(tx.notificationOutbox.createMany).not.toHaveBeenCalled();
    expect(tx.preTripHoldReview.updateMany).not.toHaveBeenCalled();
  });

  it('does not change the booking when the hold is no longer open', async () => {
    const { service, bookings, tx } = setup();
    await expect(service.requestCsFollowUp(BOOKING, FAILED_ID, { userId: DRIVER_USER, role: 'OPERATIONS' }, {
      noReplacementAvailableConfirmed: true,
    })).rejects.toBeInstanceOf(NotFoundException);
    expect(bookings.markPreTripNeedsReschedule).not.toHaveBeenCalled();
    expect(tx.notificationOutbox.createMany).not.toHaveBeenCalled();
  });

  it('records the reviewer, passing reinspection, and reason when clearing a hold', async () => {
    const { service, tx } = setup({ openHold: true });
    const failed = { id: FAILED_ID, bookingUuid: BOOKING, completedAt: new Date('2026-01-01T10:00:00Z') };
    const passing = { id: PASS_ID, bookingUuid: BOOKING, vehicleId: VEHICLE_ID, outcome: 'PASS', completedAt: new Date('2026-01-01T11:00:00Z') };
    tx.preTripInspection.findUnique.mockResolvedValue(failed);
    tx.preTripInspection.findFirst
      .mockResolvedValueOnce(passing)
      .mockResolvedValueOnce(passing)
      .mockResolvedValueOnce(null);
    await service.clearHold(BOOKING, FAILED_ID, { userId: DRIVER_USER, role: 'OPERATIONS' }, {
      passingInspectionId: PASS_ID,
      reason: 'Repaired tire and passed reinspection',
    });
    expect(tx.preTripHoldReview.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ status: 'OPEN' }),
      data: expect.objectContaining({
        status: 'CLEARED',
        clearedBy: DRIVER_USER,
        clearReason: 'Repaired tire and passed reinspection',
        passingInspectionId: PASS_ID,
      }),
    }));
  });
});
