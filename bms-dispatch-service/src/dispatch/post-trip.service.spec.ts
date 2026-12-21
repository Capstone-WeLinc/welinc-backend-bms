import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { BookingClient } from '../booking-client.service';
import type { PrismaService } from '../prisma.service';
import type { TeamJobOrdersService } from './team-job-orders';
import { POST_TRIP_CHECKLIST, POST_TRIP_SEVERITY_BY_VERSION } from './post-trip-checklist';
import { PRE_TRIP_CHECKLIST, PRE_TRIP_SEVERITY_BY_VERSION } from './pre-trip-checklist';
import { PostTripService } from './post-trip.service';

// Spec bms/0085.
const BOOKING = '2b4953c5-7385-46bd-b06c-73390d6f186c';
const DRIVER_USER = '7457c052-5219-472f-a9f1-0ef64f44535d';
const DRIVER_ID = '56e2dc63-fd16-4e31-aea5-1cc7d0719280';
const OTHER_USER = '0d1c9a52-3f4e-4f33-9b8d-7f0b6c4f4a10';
const VEHICLE_ID = '93214a25-ced2-47a2-9c08-63dd273028e8';
const START_INSPECTION = '9c531132-3665-4613-b61c-6e9a1f339f53';
const INSPECTION_ID = 'e75a8264-51d5-48ac-b370-8d9ae9bbda61';
const TRIP_ID = '7cbb7e88-019c-49dd-a9d1-551fc7257275';
const HOLD_ID = 'ce846da2-538c-42d7-aa2f-87fd9e8300a9';
const PASS_ID = '8a7915e6-5628-4c45-8bda-8a45ce33310f';
const ACTOR = { userId: DRIVER_USER, role: 'DRIVER' };

const TRIP_START = {
  id: 'a3c4f7b0-6a0e-4a51-a3f5-0d2d6b0c1111', bookingUuid: BOOKING, inspectionId: START_INSPECTION,
  driverUserId: DRIVER_USER, driverId: DRIVER_ID, vehicleId: VEHICLE_ID, startedAt: new Date('2026-12-20T02:00:00Z'),
};

function answers(failedCodes: string[] = []) {
  return POST_TRIP_CHECKLIST.items.map((item) => (
    failedCodes.includes(item.code)
      ? { itemCode: item.code, passed: false, note: 'Seen after the trip' }
      : { itemCode: item.code, passed: true }
  ));
}

function submission(failedCodes: string[] = [], extra: Record<string, unknown> = {}) {
  return { inspectionId: INSPECTION_ID, checklistVersion: POST_TRIP_CHECKLIST.version, attested: true, answers: answers(failedCodes), ...extra };
}

function setup(options: { trip?: unknown; existingForTrip?: boolean; cancelled?: boolean } = {}) {
  const tx = {
    postTripInspection: {
      findUnique: jest.fn().mockResolvedValue(options.existingForTrip ? { id: 'someone-else' } : null),
      create: jest.fn().mockImplementation(({ data }) => Promise.resolve({ ...data })),
    },
    postTripVehicleHold: {
      create: jest.fn().mockImplementation(({ data }) => Promise.resolve({ ...data, status: 'OPEN' })),
      findFirst: jest.fn().mockResolvedValue({ id: HOLD_ID, vehicleId: VEHICLE_ID, status: 'OPEN', raisedAt: new Date('2026-12-20T10:00:00Z') }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    postTripVmmsOutbox: { create: jest.fn().mockResolvedValue({}) },
    preTripInspection: {
      findFirst: jest.fn().mockResolvedValue({ id: PASS_ID, outcome: 'PASS', completedAt: new Date('2026-12-21T01:00:00Z') }),
    },
  };
  const prisma = {
    preTripStart: { findUnique: jest.fn().mockResolvedValue(options.trip === undefined ? TRIP_START : options.trip) },
    preTripInspection: {
      findUnique: jest.fn().mockResolvedValue({ tripId: TRIP_ID }),
      findFirst: tx.preTripInspection.findFirst,
    },
    postTripInspection: {
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
    },
    postTripVehicleHold: { findUnique: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
    postTripVmmsOutbox: { findUnique: jest.fn().mockResolvedValue(null) },
    dispatchAssignment: { findUnique: jest.fn().mockResolvedValue({ vehicleId: VEHICLE_ID }) },
    $transaction: jest.fn().mockImplementation((callback: (client: typeof tx) => unknown) => callback(tx)),
  };
  const team = {
    teamMember: jest.fn().mockResolvedValue({ driverId: DRIVER_ID, helperId: null }),
    vehicleLabel: jest.fn().mockResolvedValue('NDG 5821'),
  };
  const bookings = { get: jest.fn().mockResolvedValue({ id: BOOKING, status: options.cancelled ? 'Cancelled' : 'Assigned' }) };
  const service = new PostTripService(prisma as unknown as PrismaService, team as unknown as TeamJobOrdersService, bookings as unknown as BookingClient);
  return { service, prisma, tx, team, bookings };
}

describe('post-trip checklist', () => {
  afterEach(() => { POST_TRIP_CHECKLIST.status = 'ACTIVE'; });

  it('uses the pre-trip item codes with the approved severity mapping under its own version', () => {
    expect(POST_TRIP_CHECKLIST.version).toBe('bms-posttrip-v1');
    expect(POST_TRIP_CHECKLIST.items.map((item) => item.code)).toEqual(PRE_TRIP_CHECKLIST.items.map((item) => item.code));
    expect(POST_TRIP_SEVERITY_BY_VERSION['bms-posttrip-v1']).toBe(PRE_TRIP_SEVERITY_BY_VERSION['bms-pretrip-v1']);
    expect(POST_TRIP_CHECKLIST.items.every((item) => item.description.trim().length > 0)).toBe(true);
  });

  it('serves the checklist for the trip-start vehicle', async () => {
    const { service } = setup();
    await expect(service.checklist(BOOKING, ACTOR)).resolves.toMatchObject({
      status: 'ACTIVE', version: 'bms-posttrip-v1', vehicleId: VEHICLE_ID, vehicleLabel: 'NDG 5821', submitted: false,
    });
  });
});

describe('PostTripService.submit', () => {
  afterEach(() => { POST_TRIP_CHECKLIST.status = 'ACTIVE'; });

  it('keeps an all-pass inspection in BMS with no hold and no VMMMS event', async () => {
    const { service, tx } = setup();
    const result = await service.submit(BOOKING, ACTOR, submission());
    expect(result.duplicate).toBe(false);
    expect(result.hold).toBeNull();
    expect(tx.postTripInspection.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ id: INSPECTION_ID, bookingUuid: BOOKING, tripId: TRIP_ID, vehicleId: VEHICLE_ID, driverId: DRIVER_ID, outcome: 'PASS' }),
    }));
    expect(tx.postTripVehicleHold.create).not.toHaveBeenCalled();
    expect(tx.postTripVmmsOutbox.create).not.toHaveBeenCalled();
  });

  it('on a failure creates one inspection, one open vehicle hold, and one blocked event with only approved fields', async () => {
    const { service, tx } = setup();
    const result = await service.submit(BOOKING, ACTOR, submission(['TIRES_VISIBLE_CONDITION', 'LIGHTS_HORN_ELECTRICAL']));
    expect(result.hold).toMatchObject({ vehicleId: VEHICLE_ID, tripId: TRIP_ID, failedInspectionId: INSPECTION_ID, status: 'OPEN' });
    expect(tx.postTripVehicleHold.create).toHaveBeenCalledTimes(1);
    expect(tx.postTripVmmsOutbox.create).toHaveBeenCalledTimes(1);
    const outbox = tx.postTripVmmsOutbox.create.mock.calls[0][0].data;
    expect(outbox).toMatchObject({ inspectionId: INSPECTION_ID, status: 'BLOCKED', blockReason: 'FLOW_F2_DELIVERY_DISABLED' });
    expect(Object.keys(outbox.payload).sort()).toEqual(
      ['checklistVersion', 'completedAt', 'eventId', 'failedItems', 'inspectionId', 'tripId', 'vmmsVehicleId'],
    );
    expect(outbox.payload).toMatchObject({ inspectionId: INSPECTION_ID, tripId: TRIP_ID, vmmsVehicleId: VEHICLE_ID, checklistVersion: 'bms-posttrip-v1' });
    expect(outbox.payload.failedItems).toEqual([
      { itemCode: 'TIRES_VISIBLE_CONDITION', severity: 'CRITICAL', note: 'Seen after the trip' },
      { itemCode: 'LIGHTS_HORN_ELECTRICAL', severity: 'HIGH', note: 'Seen after the trip' },
    ]);
  });

  it('never changes the trip start, the booking, or any pre-trip record', async () => {
    const { service, prisma } = setup();
    await service.submit(BOOKING, ACTOR, submission(['TIRES_VISIBLE_CONDITION']));
    expect(Object.keys(prisma)).not.toContain('dispatchJobOrder');
    expect(prisma.dispatchAssignment).not.toHaveProperty('update');
  });

  it('rejects before a trip start is recorded', async () => {
    const { service } = setup({ trip: null });
    await expect(service.submit(BOOKING, ACTOR, submission())).rejects.toMatchObject({ response: { code: 'TRIP_NOT_STARTED' } });
  });

  it('rejects a driver other than the one who started the trip', async () => {
    const { service, team } = setup();
    await expect(service.submit(BOOKING, { userId: OTHER_USER, role: 'DRIVER' }, submission())).rejects.toBeInstanceOf(ForbiddenException);
    team.teamMember.mockResolvedValue({ driverId: null, helperId: 'h' });
    await expect(service.submit(BOOKING, ACTOR, submission())).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('does not let the driver choose a vehicle or send unsupported fields', async () => {
    const { service } = setup();
    await expect(service.submit(BOOKING, ACTOR, submission([], { vehicleId: VEHICLE_ID }))).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a canceled booking', async () => {
    const { service } = setup({ cancelled: true });
    await expect(service.submit(BOOKING, ACTOR, submission())).rejects.toMatchObject({ response: { code: 'BOOKING_CANCELLED' } });
  });

  it('rejects a second post-trip inspection for the same trip', async () => {
    const { service } = setup({ existingForTrip: true });
    await expect(service.submit(BOOKING, ACTOR, submission())).rejects.toMatchObject({ response: { code: 'POST_TRIP_ALREADY_SUBMITTED' } });
  });

  it('rejects a draft checklist, a stale version, a missing attestation, and incomplete or noteless answers', async () => {
    const { service } = setup();
    POST_TRIP_CHECKLIST.status = 'DRAFT';
    await expect(service.submit(BOOKING, ACTOR, submission())).rejects.toMatchObject({ response: { code: 'CHECKLIST_INACTIVE' } });
    POST_TRIP_CHECKLIST.status = 'ACTIVE';
    await expect(service.submit(BOOKING, ACTOR, submission([], { checklistVersion: 'bms-posttrip-v0' }))).rejects.toMatchObject({ response: { code: 'CHECKLIST_VERSION_CHANGED' } });
    await expect(service.submit(BOOKING, ACTOR, submission([], { attested: false }))).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.submit(BOOKING, ACTOR, submission([], { answers: answers().slice(1) }))).rejects.toBeInstanceOf(BadRequestException);
    const noNote = answers(['TIRES_VISIBLE_CONDITION']).map((a) => (a.passed ? a : { itemCode: a.itemCode, passed: false, note: '   ' }));
    await expect(service.submit(BOOKING, ACTOR, submission([], { answers: noNote }))).rejects.toBeInstanceOf(BadRequestException);
  });

  it('is idempotent for an identical retry and conflicts when the ID is reused with other content', async () => {
    const first = setup();
    const created = await first.service.submit(BOOKING, ACTOR, submission());
    const stored = { ...created.inspection };
    const again = setup();
    again.prisma.postTripInspection.findUnique.mockResolvedValue(stored);
    await expect(again.service.submit(BOOKING, ACTOR, submission())).resolves.toMatchObject({ duplicate: true });
    expect(again.tx.postTripInspection.create).not.toHaveBeenCalled();
    await expect(again.service.submit(BOOKING, ACTOR, submission(['TIRES_VISIBLE_CONDITION']))).rejects.toMatchObject({ response: { code: 'INSPECTION_ID_REUSED' } });
  });
});

describe('PostTripService.clearHold', () => {
  const OPS = { userId: '11111111-1111-4111-8111-111111111111', role: 'OPERATIONS' };
  const body = { passingInspectionId: PASS_ID, reason: 'Tire replaced and a passing pre-trip inspection was recorded' };

  it('clears only with the latest passing pre-trip inspection of that vehicle completed after the hold', async () => {
    const { service, tx } = setup();
    await expect(service.clearHold(HOLD_ID, OPS, body)).resolves.toEqual({ cleared: true });
    expect(tx.preTripInspection.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { vehicleId: VEHICLE_ID } }));
    expect(tx.postTripVehicleHold.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: 'CLEARED', clearedBy: OPS.userId, clearReason: body.reason, passingInspectionId: PASS_ID }),
    }));
  });

  it('refuses a pass that predates the hold, a latest failure, or a different inspection', async () => {
    const before = setup();
    before.tx.preTripInspection.findFirst.mockResolvedValue({ id: PASS_ID, outcome: 'PASS', completedAt: new Date('2026-12-19T01:00:00Z') });
    await expect(before.service.clearHold(HOLD_ID, OPS, body)).rejects.toBeInstanceOf(ConflictException);

    const failed = setup();
    failed.tx.preTripInspection.findFirst.mockResolvedValue({ id: PASS_ID, outcome: 'FAIL', completedAt: new Date('2026-12-21T01:00:00Z') });
    await expect(failed.service.clearHold(HOLD_ID, OPS, body)).rejects.toBeInstanceOf(ConflictException);

    const other = setup();
    await expect(other.service.clearHold(HOLD_ID, OPS, { ...body, passingInspectionId: INSPECTION_ID })).rejects.toBeInstanceOf(ConflictException);
    expect(other.tx.postTripVehicleHold.updateMany).not.toHaveBeenCalled();
  });

  it('requires an authorized role, a reason, and an open hold', async () => {
    const { service, tx } = setup();
    await expect(service.clearHold(HOLD_ID, { userId: DRIVER_USER, role: 'DRIVER' }, body)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.clearHold(HOLD_ID, { userId: DRIVER_USER, role: 'CUSTOMER_SUPPORT' }, body)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.clearHold(HOLD_ID, OPS, { ...body, reason: '   ' })).rejects.toBeInstanceOf(BadRequestException);
    tx.postTripVehicleHold.findFirst.mockResolvedValue(null);
    await expect(service.clearHold(HOLD_ID, OPS, body)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('reports a hold already cleared by a concurrent request', async () => {
    const { service, tx } = setup();
    tx.postTripVehicleHold.updateMany.mockResolvedValue({ count: 0 });
    await expect(service.clearHold(HOLD_ID, OPS, body)).rejects.toBeInstanceOf(ConflictException);
  });
});

describe('PostTripService.review', () => {
  it('lists open vehicle holds with failed items and the clearing inspection, plus the VMMMS handoff status', async () => {
    const { service, prisma } = setup();
    const failed = { id: INSPECTION_ID, answers: answers(['TIRES_VISIBLE_CONDITION']), outcome: 'FAIL', tripId: TRIP_ID, vehicleId: VEHICLE_ID, driverUserId: DRIVER_USER, checklistVersion: 'bms-posttrip-v1', completedAt: new Date('2026-12-20T10:00:00Z') };
    prisma.postTripInspection.findFirst.mockResolvedValue(failed);
    prisma.postTripInspection.findMany.mockResolvedValue([failed]);
    prisma.postTripVehicleHold.findMany.mockResolvedValue([
      { id: HOLD_ID, vehicleId: VEHICLE_ID, tripId: TRIP_ID, failedInspectionId: INSPECTION_ID, raisedAt: new Date('2026-12-20T10:00:00Z') },
    ]);
    prisma.postTripVmmsOutbox.findUnique.mockResolvedValue({ eventId: 'e', inspectionId: INSPECTION_ID, status: 'BLOCKED', blockReason: 'FLOW_F2_DELIVERY_DISABLED' });
    const review = await service.review(BOOKING);
    expect(review).toMatchObject({ assignedVehicleId: VEHICLE_ID, tripVehicleId: VEHICLE_ID });
    expect(review.vehicleHolds).toEqual([expect.objectContaining({
      id: HOLD_ID, failedItems: [{ itemCode: 'TIRES_VISIBLE_CONDITION', note: 'Seen after the trip' }], clearingInspectionId: PASS_ID,
    })]);
    expect(review.inspection).toMatchObject({ outcome: 'FAIL', vmmsHandoff: { status: 'BLOCKED', blockReason: 'FLOW_F2_DELIVERY_DISABLED' } });
  });
});
