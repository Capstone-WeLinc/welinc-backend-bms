import { BadRequestException, ConflictException, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { WorkService } from './work.service';
import { reportedDraftMethod } from '../collections/collections.service';

/* ---------- In-memory stand-ins for the completion database, Booking and Dispatch ---------- */

type Row = Record<string, any>;
const DRIVER = randomUUID();
const OTHER_DRIVER = randomUUID();
const CS = randomUUID();
const OTHER_CS = randomUUID();
const BOOKING = randomUUID();
const NOT_MINE = randomUUID();
const VEHICLE_AT_SUBMISSION = '00000000-0000-4000-8000-000000000001';
const VEHICLE_AFTER_REASSIGNMENT = '00000000-0000-4000-8000-000000000002';

// The protective materials catalog as booking serves it (spec bms/0039).
let catalog: { name: string; price: number }[];
let catalogReads: number;
let outcomes: Row[];
let clock: number;
let bookingStatus: string;
let commands: Row[];

/** Each write moves updatedAt forward, like Prisma's @updatedAt. */
const stamp = () => new Date((clock += 1000));

function setup(options: { vehicleId?: string | null; tripContextVehicleId?: string | null } = {}) {
  outcomes = [];
  clock = Date.parse('2026-12-01T00:00:00Z');
  bookingStatus = 'Assigned';
  commands = [];
  catalogReads = 0;
  catalog = [{ name: 'Bubble Wrap', price: 1000 }, { name: 'Cling Wrap', price: 400 }, { name: '20x20x20 Box', price: 130 }];
  const find = (where: Row) => outcomes.find((row) => row.bookingUuid === where.bookingUuid) ?? null;
  const workOutcome = {
    findUnique: async ({ where }: any) => find(where),
    findUniqueOrThrow: async ({ where }: any) => find(where)!,
    findMany: async ({ where }: any) => outcomes.filter((row) => where.bookingUuid.in.includes(row.bookingUuid)),
    count: async ({ where }: any) => outcomes.filter((row) => row.bookingUuid === where.bookingUuid && row.status !== 'DRAFT').length,
    upsert: async ({ where, create, update }: any) => {
      const row = find(where);
      if (row) Object.assign(row, update, { updatedAt: stamp() });
      else outcomes.push({ lastEditedBy: null, submittedBy: null, lastError: null, finalized: false, finalizedBy: null, finalizedAt: null, ...create, updatedAt: stamp() });
      return find(where);
    },
    updateMany: async ({ where, data }: any) => {
      const row = find(where);
      if (!row || row.updatedAt.getTime() !== where.updatedAt.getTime()) return { count: 0 };
      if (where.finalized === false && row.finalized) return { count: 0 };
      Object.assign(row, data, { updatedAt: stamp() });
      return { count: 1 };
    },
    update: async ({ where, data }: any) => Object.assign(find(where)!, data, { updatedAt: stamp() }),
  };
  const prisma: any = {
    workOutcome,
    flowDOdometerOutbox: { findMany: jest.fn(async () => []) },
    collection: { findMany: async () => [], create: async ({ data }: any) => ({ id: randomUUID(), ...data }) },
    refund: { findMany: async () => [] },
    dailySalesTransaction: { create: async () => ({ id: randomUUID() }) },
    approvalAuditEvent: { create: async () => ({}) },
    $executeRaw: async () => 1,
    notificationOutbox: { createMany: async () => ({ count: 1 }) },
  };
  prisma.$transaction = async (fn: (tx: any) => any) => fn(prisma);
  const booking = () => ({
    id: BOOKING, bookingId: 'WL-1', bookingNo: 'BK-0001', client: 'Dela Cruz', service: 'House Moving',
    date: '2026-12-01', status: bookingStatus, version: 3, amount: '3000.00', downpayment: null, protectiveMaterials: [],
  });
  const bookings: any = {
    resolve: async (id: string) => ({ ...booking(), id }),
    get: async (id: string) => ({ ...booking(), id }),
    command: async (_id: string, body: Row) => { commands.push(body); bookingStatus = 'Completed'; return { applied: true }; },
    protectiveMaterials: async () => { catalogReads++; return catalog; },
  };
  const assignedVehicleId = jest.fn(async () =>
    options.vehicleId === undefined ? VEHICLE_AT_SUBMISSION : options.vehicleId,
  );
  const tripContextVehicleId = options.tripContextVehicleId === undefined
    ? options.vehicleId ?? VEHICLE_AT_SUBMISSION
    : options.tripContextVehicleId;
  const dispatch: any = {
    postServiceReadyBookingUuids: async () => [BOOKING, NOT_MINE],
    driverBookingUuids: async (userId: string) => (userId === DRIVER ? [BOOKING] : []),
    assignedVehicleId,
    tripContext: async () => ({ tripId: randomUUID(), vmmsVehicleId: tripContextVehicleId }),
    snapshot: async () => ({ garage: '', deliveryType: 'Inhouse', plateNumber: '', assignedTeam: '' }),
  };
  const flowDOutbox = {
    createForFinalization: jest.fn(async () => null),
    retryFailed: jest.fn(),
    isDeliveryEnabled: jest.fn(() => true),
  };
  const service = new WorkService(prisma, bookings, dispatch, flowDOutbox as never);
  return service;
}

const form = (extra: Row = {}) => ({
  serviceCompleted: true, arrivalTime: '14:30', addOns: ['Bubble wrap'], paymentMethod: 'BANK_TRANSFER', addOnPayment: 'COD',
  completionNotes: 'Client happy', issueReported: false, issueDetails: '', odometerKm: 12345.6,
  vmmsVehicleId: VEHICLE_AT_SUBMISSION,
  submittedAt: '2026-12-01T06:30:00.000Z', baseVersion: null, ...extra,
});

async function conflictCode(promise: Promise<unknown>) {
  try { await promise; } catch (error) {
    if (error instanceof ConflictException) return (error.getResponse() as Row).code ?? 'CONFLICT';
    throw error;
  }
  throw new Error('expected a conflict');
}

describe('WorkService.submitFromTeam', () => {
  it("saves the assigned driver's form as Pending Review, completes the booking and never finalizes", async () => {
    const service = setup();
    const answer = await service.submitFromTeam(BOOKING, form(), DRIVER);
    const saved = outcomes[0];
    expect(saved).toMatchObject({
      status: 'COMPLETED', postServiceStatus: 'Pending Review', arrivalTime: '14:30', additionalMaterials: ['Bubble Wrap'],
      addOnItems: [{ name: 'Bubble Wrap', price: 1000 }], addOnTotal: 1000,
      completionNotes: 'Client happy', issueDetails: null, submittedBy: DRIVER, lastEditedBy: DRIVER,
      finalized: false, finalizedBy: null, finalizedAt: null, reportedPaymentMethod: 'BDO', reportedAddOnPayment: 'Cash',
      reportedOdometerKm: 12345.6,
      reportedVmmsVehicleId: VEHICLE_AT_SUBMISSION,
    });
    expect(saved.reportedOdometerReceivedAt).toBeInstanceOf(Date);
    expect(saved.submittedAt.toISOString()).toBe('2026-12-01T06:30:00.000Z');
    expect(commands).toHaveLength(1);
    expect(answer).toMatchObject({
      bookingUuid: BOOKING, postServiceLocked: false, serviceCompleted: true, reportedPaymentMethod: 'BDO',
      reportedOdometerKm: 12345.6, postServiceStatus: 'Pending Review', amountDue: 4000, remainingBalance: 4000, version: saved.updatedAt.toISOString(),
    });
  });

  it('shows Issue Reported when the driver reports an issue, still not finalized', async () => {
    const service = setup();
    await service.submitFromTeam(BOOKING, form({ issueReported: true, issueDetails: 'Scratched cabinet' }), DRIVER);
    expect(outcomes[0]).toMatchObject({ status: 'COMPLETED', postServiceStatus: 'Issue Reported', finalized: false });
  });

  it('allows an omitted odometer with a VMMMS vehicle and validates readings when supplied', async () => {
    const service = setup();
    await service.submitFromTeam(BOOKING, form({ odometerKm: null }), DRIVER);
    expect(outcomes[0]).toMatchObject({
      reportedOdometerKm: null,
      reportedVmmsVehicleId: VEHICLE_AT_SUBMISSION,
      flowDEligible: true,
    });
    await expect(service.submitFromTeam(BOOKING, form({ odometerKm: -1 }), DRIVER)).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.submitFromTeam(BOOKING, form({ odometerKm: 123.456 }), DRIVER)).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.submitFromTeam(BOOKING, form({ odometerKm: 10000000000 }), DRIVER)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('finalizes a post-service submission without an odometer and passes no reading to Flow D', async () => {
    const service = setup();
    const submitted = await service.submitFromTeam(BOOKING, form({ odometerKm: null }), DRIVER);

    await service.finalize(BOOKING, { version: submitted.version }, CS);

    expect(outcomes[0]).toMatchObject({ finalized: true, reportedOdometerKm: null });
    expect((service as any).flowDOutbox.createForFinalization).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        expectedVmmsVehicleId: VEHICLE_AT_SUBMISSION,
        odometerKm: null,
      }),
    );
  });

  it('keeps decimal BMS readings and finalizes while handing Flow D the raw reading and trip context', async () => {
    const service = setup();
    const submitted = await service.submitFromTeam(BOOKING, form({ odometerKm: 12345.6 }), DRIVER);
    await service.finalize(BOOKING, { version: submitted.version }, CS);
    expect(outcomes[0]).toMatchObject({ finalized: true, reportedOdometerKm: 12345.6, flowDEligible: true });
    expect((service as any).flowDOutbox.createForFinalization).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        bookingUuid: BOOKING,
        expectedVmmsVehicleId: VEHICLE_AT_SUBMISSION,
        odometerKm: 12345.6,
        completedAt: new Date('2026-12-01T06:30:00.000Z'),
        tripContext: expect.objectContaining({ vmmsVehicleId: VEHICLE_AT_SUBMISSION }),
      }),
    );
  });

  it('uses the mobile vehicle snapshot when assignment changes before an offline submission syncs', async () => {
    const service = setup({
      vehicleId: VEHICLE_AFTER_REASSIGNMENT,
      tripContextVehicleId: VEHICLE_AT_SUBMISSION,
    });
    const submitted = await service.submitFromTeam(BOOKING, form({ vmmsVehicleId: VEHICLE_AT_SUBMISSION }), DRIVER);

    expect(outcomes[0].reportedVmmsVehicleId).toBe(VEHICLE_AT_SUBMISSION);
    expect((service as any).dispatch.assignedVehicleId).not.toHaveBeenCalled();

    await service.finalize(BOOKING, { version: submitted.version }, CS);

    expect((service as any).flowDOutbox.createForFinalization).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        expectedVmmsVehicleId: VEHICLE_AT_SUBMISSION,
        tripContext: expect.objectContaining({ vmmsVehicleId: VEHICLE_AT_SUBMISSION }),
      }),
    );
  });

  it('uses the current assignment for older mobile clients without a saved vehicle snapshot', async () => {
    const service = setup({ vehicleId: VEHICLE_AFTER_REASSIGNMENT });
    const legacyForm = form();
    delete legacyForm.vmmsVehicleId;

    await service.submitFromTeam(BOOKING, legacyForm, DRIVER);

    expect(outcomes[0].reportedVmmsVehicleId).toBe(VEHICLE_AFTER_REASSIGNMENT);
    expect((service as any).dispatch.assignedVehicleId).toHaveBeenCalledWith(BOOKING);
  });

  it('finalizes BMS post-service when Dispatch trip context is unavailable and records the block reason', async () => {
    const service = setup();
    (service as any).dispatch.tripContext = async () => { throw new ServiceUnavailableException(); };
    const submitted = await service.submitFromTeam(BOOKING, form({ odometerKm: 12345 }), DRIVER);

    await service.finalize(BOOKING, { version: submitted.version }, CS);

    expect(outcomes[0].finalized).toBe(true);
    expect((service as any).flowDOutbox.createForFinalization).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ tripContext: null, tripContextError: 'DISPATCH_CONTEXT_UNAVAILABLE' }),
    );
  });

  it('preserves the existing submission flow when no VMMMS vehicle is assigned', async () => {
    const service = setup({ vehicleId: null });
    await service.submitFromTeam(BOOKING, form({ vmmsVehicleId: null, odometerKm: null }), DRIVER);
    expect(outcomes[0].reportedOdometerKm).toBeNull();
    expect(outcomes[0].flowDEligible).toBe(false);
  });

  it('returns a submission with a reason and clears the return after the driver resubmits', async () => {
    const service = setup();
    await service.submitFromTeam(BOOKING, form(), DRIVER);
    const version = outcomes[0].updatedAt.toISOString();
    await service.returnForCorrection(BOOKING, { reason: 'Confirm the closing reading', version }, CS);
    expect(outcomes[0]).toMatchObject({ returnReason: 'Confirm the closing reading', postServiceStatus: 'Returned', returnedBy: CS });
    const returnedVersion = outcomes[0].updatedAt.toISOString();
    await expect(service.finalize(BOOKING, { version: returnedVersion }, CS)).rejects.toBeInstanceOf(ConflictException);
    await service.submitFromTeam(BOOKING, form({ baseVersion: returnedVersion, odometerKm: 12346 }), DRIVER);
    expect(outcomes[0]).toMatchObject({ returnReason: null, returnedAt: null, reportedOdometerKm: 12346, postServiceStatus: 'Pending Review' });
  });

  it('saves a draft when the service is not completed and no issue is reported', async () => {
    const service = setup();
    const answer = await service.submitFromTeam(BOOKING, form({ serviceCompleted: false }), DRIVER);
    expect(outcomes[0]).toMatchObject({ status: 'DRAFT', postServiceStatus: 'Pending Review' });
    expect(answer).toMatchObject({ serviceCompleted: false });
    expect(commands).toHaveLength(0);
  });

  it('refuses anyone who is not the assigned driver', async () => {
    const service = setup();
    await expect(service.submitFromTeam(BOOKING, form(), OTHER_DRIVER)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.submitFromTeam(NOT_MINE, form(), DRIVER)).rejects.toBeInstanceOf(ForbiddenException);
    expect(outcomes).toHaveLength(0);
  });

  it.each([
    [{ paymentMethod: 'CHEQUE' }], [{ addOnPayment: 'IOU' }], [{ addOns: 'Bubble wrap' }], [{ arrivalTime: '25:00' }],
    [{ submittedAt: 'yesterday' }], [{ issueReported: true, issueDetails: '' }], [{ serviceCompleted: 'yes' }],
    [{ addOns: ['Gold leaf'] }],
  ])('rejects invalid details %p', async (extra) => {
    await expect(setup().submitFromTeam(BOOKING, form(extra), DRIVER)).rejects.toBeInstanceOf(BadRequestException);
    expect(outcomes).toHaveLength(0);
  });

  it('accepts a resubmission with the version it was given', async () => {
    const service = setup();
    const first = await service.submitFromTeam(BOOKING, form(), DRIVER);
    await service.submitFromTeam(BOOKING, form({ completionNotes: 'Fixed typo', baseVersion: first.version }), DRIVER);
    expect(outcomes[0].completionNotes).toBe('Fixed typo');
  });

  it("accepts a retry of the driver's own save even with an old version (lost reply)", async () => {
    const service = setup();
    await service.submitFromTeam(BOOKING, form(), DRIVER);
    await service.submitFromTeam(BOOKING, form({ completionNotes: 'Sent again', baseVersion: null }), DRIVER);
    expect(outcomes[0].completionNotes).toBe('Sent again');
  });

  it('refuses a resubmission from a copy older than an office edit, and keeps the office edit', async () => {
    const service = setup();
    const first = await service.submitFromTeam(BOOKING, form(), DRIVER);
    await service.upsert(BOOKING, { status: 'Completed', arrivalTime: '14:00', additionalMaterials: ['Bubble wrap', 'Cling Wrap'], completionNotes: 'Client happy' }, CS);
    expect(outcomes[0]).toMatchObject({ lastEditedBy: CS, finalized: false, finalizedBy: null });
    let current: Row | undefined;
    try {
      await service.submitFromTeam(BOOKING, form({ completionNotes: 'Fixed typo', baseVersion: first.version }), DRIVER);
    } catch (error) {
      expect(error).toBeInstanceOf(ConflictException);
      const body = (error as ConflictException).getResponse() as Row;
      expect(body.code).toBe('POST_SERVICE_CHANGED');
      current = body.current;
    }
    expect(current).toMatchObject({ arrivalTime: '14:00', additionalMaterials: ['Bubble Wrap', 'Cling Wrap'], version: outcomes[0].updatedAt.toISOString() });
    expect(outcomes[0]).toMatchObject({ arrivalTime: '14:00', completionNotes: 'Client happy' });
    // Submitting again on top of the office's version is accepted.
    await service.submitFromTeam(BOOKING, form({ arrivalTime: '14:00', completionNotes: 'Fixed typo', baseVersion: current!.version }), DRIVER);
    expect(outcomes[0].completionNotes).toBe('Fixed typo');
  });

  it('refuses any submission once Customer Service has finalized', async () => {
    const service = setup();
    const first = await service.submitFromTeam(BOOKING, form(), DRIVER);
    await service.finalize(BOOKING, { version: first.version }, CS);
    expect(await conflictCode(service.submitFromTeam(BOOKING, form({ baseVersion: outcomes[0].updatedAt.toISOString() }), DRIVER))).toBe('POST_SERVICE_FINALIZED');
  });

  it('refuses when the record changes between the check and the write', async () => {
    const service = setup();
    const first = await service.submitFromTeam(BOOKING, form(), DRIVER);
    // Someone saves in between: the stored version moves after the check has read it.
    const realFind = (service as any).prisma.workOutcome.findUnique;
    (service as any).prisma.workOutcome.findUnique = async (args: any) => {
      const row = await realFind(args);
      const copy = row && { ...row };
      if (row && !args.select) row.updatedAt = stamp();
      return copy;
    };
    expect(await conflictCode(service.submitFromTeam(BOOKING, form({ baseVersion: first.version }), DRIVER))).toBe('POST_SERVICE_CHANGED');
  });
});

describe('WorkService Flow D visibility', () => {
  it('exposes operational handoff state to an explicit Admin read without returning internal identifiers', async () => {
    const service = setup();
    const handoff = {
      bookingUuid: BOOKING,
      eventId: randomUUID(),
      tripId: randomUUID(),
      vmmsVehicleId: randomUUID(),
      status: 'FAILED',
      blockReason: null,
      attempts: 2,
      lastStatusCode: 503,
      lastError: 'HTTP_503',
      createdAt: new Date('2026-12-01T07:00:00.000Z'),
      deliveredAt: null,
    };
    (service as any).prisma.flowDOdometerOutbox.findMany.mockResolvedValue([handoff]);

    const result = await service.get(BOOKING, true);
    expect(result.vmmsOdometerHandoff).toMatchObject({
      status: 'FAILED',
      attempts: 2,
      retryAvailable: true,
    });
    expect(result.vmmsOdometerHandoff).not.toHaveProperty('eventId');
    expect(result.vmmsOdometerHandoff).not.toHaveProperty('tripId');
    expect(result.vmmsOdometerHandoff).not.toHaveProperty('vmmsVehicleId');
    expect(result).not.toHaveProperty('reportedVmmsVehicleId');
  });

  it('omits handoff details from default post-service reads', async () => {
    const service = setup();
    const result = await service.get(BOOKING);
    expect(result).not.toHaveProperty('vmmsOdometerHandoff');
    expect((service as any).prisma.flowDOdometerOutbox.findMany).not.toHaveBeenCalled();
  });
});

describe('WorkService.teamStatus', () => {
  it("lists the driver's bookings with submission, return, finalization and version", async () => {
    const service = setup();
    expect(await service.teamStatus(DRIVER)).toEqual({ items: [{
      bookingUuid: BOOKING, submitted: false, finalized: false, returned: false, returnReason: null, version: null,
    }] });
    const first = await service.submitFromTeam(BOOKING, form(), DRIVER);
    await service.finalize(BOOKING, { version: first.version }, CS);
    expect(await service.teamStatus(DRIVER)).toEqual({ items: [{
      bookingUuid: BOOKING, submitted: true, finalized: true, returned: false, returnReason: null,
      version: outcomes[0].updatedAt.toISOString(),
    }] });
    expect(await service.teamStatus(OTHER_DRIVER)).toEqual({ items: [] });
  });
});

describe('WorkService.upsert (web)', () => {
  it('still rejects payment fields', async () => {
    await expect(setup().upsert(BOOKING, { status: 'Completed', paymentMethod: 'Cash' }, CS)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('records who saved last, never finalizes, and ignores a sent status', async () => {
    const service = setup();
    await service.upsert(BOOKING, { status: 'Completed', arrivalTime: '14:00', postServiceStatus: 'Finalized' }, CS);
    expect(outcomes[0]).toMatchObject({ lastEditedBy: CS, submittedBy: null, finalized: false, finalizedBy: null, postServiceStatus: 'Pending Review' });
    await service.upsert(BOOKING, { status: 'Completed', arrivalTime: '14:00', issueReported: true, issueDetails: 'Dent' }, CS);
    expect(outcomes[0]).toMatchObject({ postServiceStatus: 'Issue Reported', finalized: false });
  });
});

describe('WorkService.finalize (spec bms/0039)', () => {
  it('finalizes a submitted record as Completed and records who and when', async () => {
    const service = setup();
    const first = await service.submitFromTeam(BOOKING, form(), DRIVER);
    const answer = await service.finalize(BOOKING, { version: first.version }, CS);
    expect(outcomes[0]).toMatchObject({ finalized: true, finalizedBy: CS, postServiceStatus: 'Completed' });
    expect(outcomes[0].finalizedAt).toBeInstanceOf(Date);
    expect(answer).toMatchObject({ postServiceStatus: 'Completed', finalized: true, finalizedBy: CS });
  });

  it('keeps Issue Reported on a finalized record with an issue', async () => {
    const service = setup();
    const first = await service.submitFromTeam(BOOKING, form({ issueReported: true, issueDetails: 'Scratched cabinet' }), DRIVER);
    const answer = await service.finalize(BOOKING, { version: first.version }, CS);
    expect(outcomes[0]).toMatchObject({ finalized: true, finalizedBy: CS, postServiceStatus: 'Issue Reported' });
    expect(answer).toMatchObject({ postServiceStatus: 'Issue Reported', finalized: true, issueReported: true });
  });

  it('refuses a second finalize, a CS edit and anything else afterwards', async () => {
    const service = setup();
    const first = await service.submitFromTeam(BOOKING, form(), DRIVER);
    await service.finalize(BOOKING, { version: first.version }, CS);
    const version = outcomes[0].updatedAt.toISOString();
    expect(await conflictCode(service.finalize(BOOKING, { version }, OTHER_CS))).toBe('POST_SERVICE_FINALIZED');
    expect(await conflictCode(service.upsert(BOOKING, { status: 'Completed', arrivalTime: '15:00' }, CS))).toBe('POST_SERVICE_FINALIZED');
    expect(outcomes[0]).toMatchObject({ arrivalTime: '14:30', finalizedBy: CS });
  });

  it('refuses a finalize from an outdated view and sends the current record', async () => {
    const service = setup();
    const first = await service.submitFromTeam(BOOKING, form(), DRIVER);
    await service.submitFromTeam(BOOKING, form({ completionNotes: 'Changed', baseVersion: first.version }), DRIVER);
    try {
      await service.finalize(BOOKING, { version: first.version }, CS);
      throw new Error('expected a conflict');
    } catch (error) {
      const body = (error as ConflictException).getResponse() as Row;
      expect(body.code).toBe('POST_SERVICE_CHANGED');
      expect(body.current).toMatchObject({ completionNotes: 'Changed' });
    }
    expect(outcomes[0].finalized).toBe(false);
  });

  it('refuses a record that was never submitted or is only a draft', async () => {
    const service = setup();
    await expect(service.finalize(BOOKING, { version: 'x' }, CS)).rejects.toBeInstanceOf(ConflictException);
    await service.submitFromTeam(BOOKING, form({ serviceCompleted: false }), DRIVER);
    await expect(service.finalize(BOOKING, { version: outcomes[0].updatedAt.toISOString() }, CS)).rejects.toBeInstanceOf(ConflictException);
  });
});

describe('Add-on pricing (spec bms/0039)', () => {
  it('prices add-ons from the catalog, matching "20×20×20 Box" to "20x20x20 Box"', async () => {
    const service = setup();
    await service.submitFromTeam(BOOKING, form({ addOns: ['20×20×20 Box', '20x20x20 Box', 'cling wrap'] }), DRIVER);
    expect(outcomes[0]).toMatchObject({
      additionalMaterials: ['20x20x20 Box', 'Cling Wrap'],
      addOnItems: [
        { name: '20x20x20 Box', price: 130, quantity: 2 },
        { name: 'Cling Wrap', price: 400, quantity: 1 },
      ],
      addOnTotal: 660,
    });
  });

  it('lets Customer Service reduce a saved add-on quantity', async () => {
    const service = setup();
    await service.submitFromTeam(BOOKING, form({
      addOns: ['20x20x20 Box', '20x20x20 Box', '20x20x20 Box'],
    }), DRIVER);

    await service.upsert(BOOKING, {
      status: 'Completed',
      arrivalTime: '14:30',
      additionalMaterials: ['20x20x20 Box'],
    }, CS);

    expect(outcomes[0]).toMatchObject({
      addOnItems: [{ name: '20x20x20 Box', price: 130, quantity: 1 }],
      addOnTotal: 130,
    });
  });

  it('limits Customer Service add-ons to 50 total units', async () => {
    const service = setup();
    await expect(service.upsert(BOOKING, {
      status: 'Completed',
      arrivalTime: '14:30',
      additionalMaterials: Array(51).fill('20x20x20 Box'),
    }, CS)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('keeps the saved price of an add-on after the catalog price changes, and does not read the catalog for it', async () => {
    const service = setup();
    const first = await service.submitFromTeam(BOOKING, form({ addOns: ['Cling Wrap'] }), DRIVER);
    catalog = catalog.map((item) => (item.name === 'Cling Wrap' ? { ...item, price: 450 } : item));
    const reads = catalogReads;
    await service.submitFromTeam(BOOKING, form({ addOns: ['Cling Wrap'], baseVersion: first.version }), DRIVER);
    expect(catalogReads).toBe(reads);
    expect(outcomes[0]).toMatchObject({ addOnItems: [{ name: 'Cling Wrap', price: 400 }], addOnTotal: 400 });
  });
});

describe('reportedDraftMethod', () => {
  it('accepts only the methods Daily Sales knows', () => {
    expect(reportedDraftMethod('BDO')).toBe('BDO');
    expect(reportedDraftMethod('GCash')).toBe('GCash');
    expect(reportedDraftMethod('Unpaid')).toBeNull();
    expect(reportedDraftMethod(null)).toBeNull();
  });
});
