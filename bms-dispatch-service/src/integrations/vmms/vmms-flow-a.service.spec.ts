import { randomUUID } from 'node:crypto';
import { VmmsFlowAService } from './vmms-flow-a.service';

type Assignment = { bookingUuid: string; vehicleId: string; serviceDate: string };
type Status = { vehicleId: string; plateNumber: string; status: string; eventVersion: number; occurredAt: Date; updatedAt?: Date };

function todayInManila() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Manila',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function addDays(date: string, days: number) {
  const [year, month, day] = date.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

function harness(input: {
  assignments?: Assignment[];
  statuses?: Status[];
  lifecycles?: Array<{ vehicleId: string; changeType: string; occurredAt: Date }>;
  profiles?: Array<{ vehicleId: string; expectedBackAt: Date | null }>;
  impacts?: Array<Record<string, unknown> & { bookingUuid: string }>;
  jobOrders?: Array<{ bookingUuid: string; status: string }>;
  snapshot?: Array<{ id: string; plateNumber: string; status: 'AVAILABLE' | 'UNDER_REPAIR' | 'UNDER_MAINTENANCE'; availabilityVersion: number; updatedAt: string }>;
} = {}) {
  const assignments = input.assignments ?? [];
  const statuses = new Map((input.statuses ?? []).map((row) => [row.vehicleId, row]));
  const lifecycles = new Map((input.lifecycles ?? []).map((row) => [row.vehicleId, row]));
  const impacts = new Map((input.impacts ?? []).map((row) => [row.bookingUuid, row]));
  const notices: unknown[] = [];
  const jobOrders = new Map((input.jobOrders ?? []).map((row) => [row.bookingUuid, row]));
  const state = new Map<string, Record<string, unknown>>();
  const blocks: Array<Record<string, string>> = [];
  const tx = {
    vmmsMaintenanceConflict: { createMany: jest.fn() },
    vmmsMaintenanceHold: { findMany: jest.fn(async () => blocks) },
    $queryRaw: jest.fn(async () => [{ locked: true }]),
    $executeRaw: jest.fn(async (sql: TemplateStringsArray, ...values: unknown[]) => {
      const [vehicleId, plateNumber, status, eventVersion, occurredAt] = values as [string, string, string, number, Date];
      const previous = statuses.get(vehicleId);
      const row = { vehicleId, plateNumber, status, eventVersion, occurredAt };
      // The catch-up statement is guarded by time and keeps the version; A2's is guarded by version.
      const readStartedAt = sql.join('').includes('"updated_at" <') ? (values[5] as Date) : undefined;
      if (!previous) statuses.set(vehicleId, row);
      else if (readStartedAt) {
        if (!previous.updatedAt || previous.updatedAt < readStartedAt) {
          statuses.set(vehicleId, { ...row, eventVersion: previous.eventVersion });
        }
      } else if (previous.eventVersion < eventVersion) statuses.set(vehicleId, row);
      return 1;
    }),
    dispatchAssignment: {
      findMany: jest.fn(async () => assignments),
    },
    dispatchJobOrder: {
      updateMany: jest.fn(async ({ where, data }: { where: { bookingUuid: string | { in: string[] }; status: { not: string } }; data: { status: string } }) => {
        const bookingIds = typeof where.bookingUuid === 'string' ? [where.bookingUuid] : where.bookingUuid.in;
        let count = 0;
        for (const bookingId of bookingIds) {
          const row = jobOrders.get(bookingId);
          if (!row || row.status === where.status.not) continue;
          row.status = data.status;
          count += 1;
        }
        return { count };
      }),
    },
    vehicleDispatchProfile: {
      findMany: jest.fn(async ({ where }: { where: { vehicleId: { in: string[] } } }) =>
        (input.profiles ?? []).filter((row) => where.vehicleId.in.includes(row.vehicleId))),
    },
    vmmsVehicleStatus: {
      findMany: jest.fn(async ({ where }: { where: { vehicleId: { in: string[] } } }) =>
        [...statuses.values()].filter((row) => where.vehicleId.in.includes(row.vehicleId))),
    },
    vmmsVehicleLifecycle: {
      findMany: jest.fn(async ({ where }: { where: { vehicleId: { in: string[] } } }) =>
        [...lifecycles.values()].filter((row) => where.vehicleId.in.includes(row.vehicleId))),
      findUnique: jest.fn(async ({ where }: { where: { vehicleId: string } }) => lifecycles.get(where.vehicleId) ?? null),
      upsert: jest.fn(async ({ where, create, update }: { where: { vehicleId: string }; create: Record<string, unknown>; update: Record<string, unknown> }) => {
        const row = { ...(lifecycles.get(where.vehicleId) ?? create), ...update };
        lifecycles.set(where.vehicleId, row as never);
        return row;
      }),
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        lifecycles.set(String(data.vehicleId), data as never);
        return data;
      }),
      deleteMany: jest.fn(async ({ where }: { where: { vehicleId: string; occurredAt: { lte: Date } } }) => {
        const row = lifecycles.get(where.vehicleId);
        if (row && row.occurredAt <= where.occurredAt.lte) {
          lifecycles.delete(where.vehicleId);
          return { count: 1 };
        }
        return { count: 0 };
      }),
    },
    vmmsWorkImpact: {
      findMany: jest.fn(async () => [...impacts.values()]),
      deleteMany: jest.fn(async ({ where }: { where: { bookingUuid: { in: string[] } } }) => {
        let count = 0;
        for (const id of where.bookingUuid.in) count += Number(impacts.delete(id));
        return { count };
      }),
      update: jest.fn(async ({ where, data }: { where: { bookingUuid: string }; data: Record<string, unknown> }) => {
        const row = { ...impacts.get(where.bookingUuid), ...data };
        impacts.set(where.bookingUuid, row);
        return row;
      }),
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: randomUUID(), ...data, createdAt: new Date(), updatedAt: new Date() };
        impacts.set(String(data.bookingUuid), row);
        return row;
      }),
    },
    notificationOutbox: {
      createMany: jest.fn(async ({ data }: { data: unknown[] }) => {
        notices.push(...data);
        return { count: data.length };
      }),
    },
    vmmsReconciliationState: {
      upsert: jest.fn(async ({ where, create, update }: { where: { id: string }; create: Record<string, unknown>; update: Record<string, unknown> }) => {
        const row = { ...(state.get(where.id) ?? create), ...update };
        state.set(where.id, row);
        return row;
      }),
      findUnique: jest.fn(async ({ where }: { where: { id: string } }) => state.get(where.id) ?? null),
    },
  };
  const bookingSync = { markNeedsReschedule: jest.fn(async (_ids: string[]) => undefined) };
  const prisma = {
    $transaction: jest.fn(async (work: (client: typeof tx) => Promise<unknown>) => work(tx)),
    vmmsReconciliationState: {
      upsert: tx.vmmsReconciliationState.upsert,
      findUnique: tx.vmmsReconciliationState.findUnique,
    },
    vmmsWorkImpact: { findMany: jest.fn(async () => [...impacts.values()].map(({ bookingUuid, cause }) => ({ bookingUuid, cause }))) },
  };
  const fleet = { freshFleetSnapshot: jest.fn(async () => input.snapshot ?? []) };
  const service = new VmmsFlowAService(prisma as never, fleet as never, bookingSync as never);
  return { service, tx, fleet, statuses, lifecycles, impacts, notices, state, bookingSync, jobOrders, blocks };
}

const uuid = () => randomUUID();

describe('VMMMS Flow A reconciliation', () => {
  const today = todayInManila();
  const repairTruck = uuid();
  const availableTruck = uuid();
  const missingTruck = uuid();
  const repairDate = addDays(today, 6);
  const updatedAt = new Date().toISOString();

  it('flags only the next seven Manila calendar days, but all upcoming work for a missing truck', async () => {
    const h = harness({
      assignments: [
        { bookingUuid: uuid(), vehicleId: repairTruck, serviceDate: repairDate },
        { bookingUuid: uuid(), vehicleId: repairTruck, serviceDate: addDays(today, 7) },
        { bookingUuid: uuid(), vehicleId: missingTruck, serviceDate: addDays(today, 30) },
        { bookingUuid: uuid(), vehicleId: availableTruck, serviceDate: addDays(today, 1) },
      ],
      snapshot: [
        { id: repairTruck, plateNumber: 'REPAIR-1', status: 'UNDER_REPAIR', availabilityVersion: 2, updatedAt },
        { id: availableTruck, plateNumber: 'READY-1', status: 'AVAILABLE', availabilityVersion: 1, updatedAt },
      ],
    });

    await h.service.reconcileFleet('poll');

    expect([...h.impacts.values()]).toHaveLength(2);
    expect([...h.impacts.values()].map((item) => item.serviceDate)).toEqual([
      repairDate,
      addDays(today, 30),
    ]);
    expect([...h.impacts.values()].map((item) => item.reason)).toEqual(expect.arrayContaining([
      'Truck REPAIR-1 is under repair in VMMMS.',
      'Truck is no longer available in VMMMS.',
    ]));
    expect(h.notices).toHaveLength(4);
    expect(h.state.get('fleet')).toMatchObject({ correctedVehicleCount: 3, lastError: null });
  });

  it('flags only the trips on a confirmed maintenance date, and clears them when the block goes', async () => {
    const onDate = uuid();
    const h = harness({
      assignments: [
        { bookingUuid: onDate, vehicleId: availableTruck, serviceDate: addDays(today, 10) },
        { bookingUuid: uuid(), vehicleId: availableTruck, serviceDate: addDays(today, 11) },
      ],
    });
    h.blocks.push({ vehicleId: availableTruck, plateNumber: 'READY-1', startDate: addDays(today, 10), endDate: addDays(today, 10), workOrderNumber: 'WO-1' });
    await h.service.applyMaintenance(h.tx as never);
    expect([...h.impacts.keys()]).toEqual([onDate]);
    expect(h.impacts.get(onDate)).toMatchObject({ cause: 'UNDER_MAINTENANCE', reason: 'Clashes with maintenance WO-1.' });
    h.blocks.length = 0;
    await h.service.applyMaintenance(h.tx as never);
    expect(h.impacts.size).toBe(0);
  });

  it('does not duplicate notifications on repeated catch-up and clears resolved impacts', async () => {
    const bookingUuid = uuid();
    const h = harness({
      assignments: [{ bookingUuid, vehicleId: availableTruck, serviceDate: addDays(today, 1) }],
      statuses: [{
        vehicleId: availableTruck,
        plateNumber: 'READY-1',
        status: 'UNDER_MAINTENANCE',
        eventVersion: 1,
        occurredAt: new Date(),
      }],
      impacts: [{
        bookingUuid,
        vehicleId: availableTruck,
        plateNumber: 'READY-1',
        cause: 'UNDER_MAINTENANCE',
        serviceDate: addDays(today, 1),
        windowEnd: addDays(today, 6),
        reason: 'Truck READY-1 is under maintenance in VMMMS.',
      }],
      snapshot: [{
        id: availableTruck,
        plateNumber: 'READY-1',
        status: 'AVAILABLE',
        availabilityVersion: 2,
        updatedAt,
      }],
    });

    await h.service.reconcileFleet('poll');
    await h.service.reconcileFleet('poll');

    expect(h.impacts.size).toBe(0);
    expect(h.notices).toHaveLength(0);
    expect(h.statuses.get(availableTruck)?.status).toBe('AVAILABLE');
  });

  it('persists affected Job Orders as Pending and syncs only active affected bookings', async () => {
    const affected = uuid();
    const unaffected = uuid();
    const h = harness({
      assignments: [
        { bookingUuid: affected, vehicleId: repairTruck, serviceDate: addDays(today, 1) },
        { bookingUuid: unaffected, vehicleId: availableTruck, serviceDate: addDays(today, 1) },
      ],
      jobOrders: [{ bookingUuid: affected, status: 'Distributed' }, { bookingUuid: unaffected, status: 'Distributed' }],
      snapshot: [
        { id: repairTruck, plateNumber: 'REPAIR-1', status: 'UNDER_REPAIR', availabilityVersion: 2, updatedAt },
        { id: availableTruck, plateNumber: 'READY-1', status: 'AVAILABLE', availabilityVersion: 1, updatedAt },
      ],
    });

    await h.service.reconcileFleet('poll');

    expect(h.jobOrders.get(affected)?.status).toBe('Pending');
    expect(h.jobOrders.get(unaffected)?.status).toBe('Distributed');
    // Spec bms/0067: the cause goes along, so the customer's email can name it
    expect(h.bookingSync.markNeedsReschedule).toHaveBeenCalledWith([affected], { [affected]: 'UNDER_REPAIR' });
  });

  it.each([
    ['takes the fresh status over a higher stored version, and keeps that version', new Date(0), 'AVAILABLE', false],
    ['does not overwrite a status that arrived after the read began', new Date(Date.now() + 60_000), 'UNDER_REPAIR', true],
  ])('%s', async (_name, storedAt, status, flagged) => {
    const bookingUuid = uuid();
    const h = harness({
      assignments: [{ bookingUuid, vehicleId: repairTruck, serviceDate: addDays(today, 1) }],
      statuses: [{
        vehicleId: repairTruck,
        plateNumber: 'REPAIR-1',
        status: 'UNDER_REPAIR',
        eventVersion: 5,
        occurredAt: new Date(),
        updatedAt: storedAt,
      }],
      snapshot: [{ id: repairTruck, plateNumber: 'REPAIR-1', status: 'AVAILABLE', availabilityVersion: 0, updatedAt }],
    });

    await h.service.reconcileFleet('poll');

    expect(h.statuses.get(repairTruck)).toMatchObject({ status, eventVersion: 5 });
    expect(h.impacts.has(bookingUuid)).toBe(flagged);
  });

  it('uses a known expected-return date instead of the seven-day fallback', async () => {
    const returnedTruck = uuid();
    const returningBy = addDays(today, 25);
    const impactedBooking = uuid();
    const safeBooking = uuid();
    const h = harness({
      assignments: [
        { bookingUuid: impactedBooking, vehicleId: returnedTruck, serviceDate: addDays(today, 20) },
        { bookingUuid: safeBooking, vehicleId: returnedTruck, serviceDate: returningBy },
      ],
      profiles: [{
        vehicleId: returnedTruck,
        expectedBackAt: new Date(`${returningBy}T00:00:00.000Z`),
      }],
      snapshot: [{
        id: returnedTruck,
        plateNumber: 'REPAIR-2',
        status: 'UNDER_REPAIR',
        availabilityVersion: 1,
        updatedAt,
      }],
    });

    await h.service.reconcileFleet('poll');

    expect(h.impacts.size).toBe(1);
    expect(h.impacts.get(impactedBooking)).toMatchObject({
      windowEnd: addDays(returningBy, -1),
      reason: `Truck REPAIR-2 is under repair in VMMMS. Expected back by ${returningBy}.`,
    });
    expect(h.impacts.has(safeBooking)).toBe(false);
  });

  it.each(['VEHICLE_DEACTIVATED', 'VEHICLE_DELETED'] as const)(
    'records %s from A3 and flags every upcoming trip',
    async (changeType) => {
      const bookingUuid = uuid();
      const h = harness({
        assignments: [{ bookingUuid, vehicleId: availableTruck, serviceDate: addDays(today, 30) }],
        statuses: [{
          vehicleId: availableTruck,
          plateNumber: 'READY-1',
          status: 'AVAILABLE',
          eventVersion: 1,
          occurredAt: new Date(),
        }],
      });

      await h.service.applyFleetChange(h.tx as never, {
        eventId: uuid(),
        entityType: 'VEHICLE',
        entityId: availableTruck,
        changeType,
        occurredAt: new Date().toISOString(),
      });

      expect(h.lifecycles.get(availableTruck)?.changeType).toBe(changeType);
      expect(h.impacts.get(bookingUuid)).toMatchObject({
        cause: changeType,
        serviceDate: addDays(today, 30),
      });
      expect(h.notices).toHaveLength(2);
    },
  );

  it('syncs recorded impact statuses but does not change impact detection when the fresh A1 read fails', async () => {
    const bookingUuid = uuid();
    const h = harness({
      jobOrders: [{ bookingUuid, status: 'Distributed' }],
      impacts: [{
        bookingUuid,
        vehicleId: repairTruck,
        plateNumber: 'REPAIR-1',
        cause: 'UNDER_REPAIR',
        serviceDate: addDays(today, 1),
        windowEnd: addDays(today, 6),
        reason: 'Truck REPAIR-1 is under repair in VMMMS.',
      }],
      snapshot: [],
    });
    h.fleet.freshFleetSnapshot.mockRejectedValue(new Error('VMMMS offline'));

    await expect(h.service.reconcileFleet('poll')).rejects.toThrow('VMMMS offline');

    expect(h.statuses.size).toBe(0);
    expect(h.impacts.size).toBe(1);
    expect(h.notices).toHaveLength(0);
    expect(h.jobOrders.get(bookingUuid)?.status).toBe('Pending');
    expect(h.bookingSync.markNeedsReschedule).toHaveBeenCalledWith([bookingUuid], { [bookingUuid]: 'UNDER_REPAIR' });
    expect(h.state.get('fleet')).toMatchObject({ lastError: 'VMMMS offline' });
  });

  it('skips reconciliation when another replica holds the advisory lock', async () => {
    const h = harness({
      snapshot: [{
        id: repairTruck,
        plateNumber: 'REPAIR-1',
        status: 'UNDER_REPAIR',
        availabilityVersion: 2,
        updatedAt,
      }],
    });
    h.tx.$queryRaw.mockResolvedValue([{ locked: false }]);

    await expect(h.service.reconcileFleet('poll')).resolves.toEqual({
      skipped: true,
      correctedVehicleCount: 0,
    });

    expect(h.tx.dispatchAssignment.findMany).not.toHaveBeenCalled();
    expect(h.tx.vmmsReconciliationState.upsert).not.toHaveBeenCalled();
  });

  it('clears only VMMMS impacts when bookings are reassigned or rescheduled', async () => {
    const reassignedBooking = uuid();
    const rescheduledBooking = uuid();
    const reassigned = { bookingUuid: reassignedBooking, vehicleId: repairTruck, serviceDate: addDays(today, 1) };
    const rescheduled = { bookingUuid: rescheduledBooking, vehicleId: repairTruck, serviceDate: addDays(today, 1) };
    const h = harness({
      assignments: [reassigned, rescheduled],
      statuses: [{
        vehicleId: repairTruck,
        plateNumber: 'REPAIR-1',
        status: 'UNDER_REPAIR',
        eventVersion: 1,
        occurredAt: new Date(),
      }],
      impacts: [reassigned, rescheduled].map(({ bookingUuid, serviceDate }) => ({
        bookingUuid,
        vehicleId: repairTruck,
        plateNumber: 'REPAIR-1',
        cause: 'UNDER_REPAIR',
        serviceDate,
        windowEnd: addDays(today, 6),
        reason: 'Truck REPAIR-1 is under repair in VMMMS.',
      })),
      snapshot: [
        { id: repairTruck, plateNumber: 'REPAIR-1', status: 'UNDER_REPAIR', availabilityVersion: 1, updatedAt },
        { id: availableTruck, plateNumber: 'READY-1', status: 'AVAILABLE', availabilityVersion: 1, updatedAt },
      ],
    });
    reassigned.vehicleId = availableTruck;
    rescheduled.serviceDate = addDays(today, 20);

    await h.service.reconcileFleet('poll');

    expect(h.impacts.has(reassignedBooking)).toBe(false);
    expect(h.impacts.has(rescheduledBooking)).toBe(false);
    expect(h.notices).toHaveLength(0);
  });
});

describe('VMMMS Flow A catch-up schedule', () => {
  it('runs at startup, polls every 30 seconds, and runs daily once after 02:00 Manila time', async () => {
    jest.useFakeTimers();
    const h = harness();
    const runs: string[] = [];

    jest.spyOn(h.service, 'reconcileFleet').mockImplementation(async (source) => {
      runs.push(source);
      if (source === 'daily') h.state.set('fleet', { lastDailyRunDate: todayInManila() });
      return { skipped: false, correctedVehicleCount: 0 };
    });
    jest.setSystemTime(new Date('2026-12-03T17:59:30.000Z'));

    try {
      h.service.onModuleInit();
      expect(runs).toEqual(['startup']);

      await jest.advanceTimersByTimeAsync(30_000);
      expect(runs).toEqual(['startup', 'daily']);

      await jest.advanceTimersByTimeAsync(30_000);
      expect(runs).toEqual(['startup', 'daily', 'poll']);
    } finally {
      h.service.onModuleDestroy();
      jest.useRealTimers();
    }
  });
});
