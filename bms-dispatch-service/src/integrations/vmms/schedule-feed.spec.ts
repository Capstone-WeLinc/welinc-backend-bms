import { randomUUID } from 'node:crypto';
import { assertNoMaintenance } from './maintenance-block';
import { fromVmms, isFeedSchedule, ScheduleFeedService, type FeedSchedule } from './schedule-feed.service';

// Spec bms/0072: the VMMMS schedule feed, acknowledgment and resolution.
type Row = Record<string, any>;
const matches = (row: Row, where: Row): boolean => Object.entries(where).every(([key, want]) => {
  if (key === 'OR') return (want as Row[]).some((item) => matches(row, item));
  if (want && typeof want === 'object') {
    if ('lte' in want) return row[key] <= want.lte;
    if ('gte' in want) return row[key] >= want.gte;
    if ('gt' in want) return row[key] > want.gt;
    if ('in' in want) return want.in.includes(row[key]);
    if ('not' in want) return (row[key] ?? null) !== want.not;
  }
  return row[key] === want;
});

function setup() {
  const rows: Row[] = [];
  const notices: Row[] = [];
  const table = {
    findMany: async ({ where }: Row) => rows.filter((row) => matches(row, where)),
    findUnique: async ({ where }: Row) => rows.find((row) => matches(row, where)) ?? null,
    create: async ({ data }: Row) => { rows.push({ ...data }); return data; },
    update: async ({ where, data }: Row) => Object.assign(rows.find((row) => matches(row, where))!, data),
    updateMany: async ({ where, data }: Row) => rows.filter((row) => matches(row, where)).forEach((row) => Object.assign(row, data)),
  };
  const conflicts: Row[] = [];
  const assignments: Row[] = [];
  const db = {
    vmmsMaintenanceConflict: { findMany: async ({ where }: Row) => conflicts.filter((row) => matches(row, where)) },
    dispatchAssignment: { findMany: async ({ where }: Row) => assignments.filter((row) => matches(row, where)) },
    vmmsMaintenanceHold: table, $executeRaw: async () => 1,
    notificationOutbox: { createMany: async ({ data }: Row) => { notices.push(...[data].flat()); return {}; } },
  };
  const prisma = { ...db, $transaction: async (work: (tx: typeof db) => unknown) => work(db) };
  const flowA = { applyMaintenance: jest.fn(), syncAffectedBookingStatuses: jest.fn() };
  const fleet = { maintenanceSchedules: jest.fn(), vehicles: jest.fn().mockResolvedValue([]) };
  const bookings = { byIds: jest.fn().mockResolvedValue([]) };
  const service = new ScheduleFeedService(prisma as any, fleet as any, flowA as any, { get: () => 'false' } as any, bookings as any);
  return { rows, notices, conflicts, assignments, flowA, fleet, db: db as any, service };
}

const truck = randomUUID();
const item = (over: Partial<FeedSchedule> = {}): FeedSchedule => ({
  maintenanceScheduleId: 'S1', version: 1, vmmsVehicleId: truck, vehiclePlate: 'NBC 1234', workOrderNumber: 'WO-1',
  startDate: '2099-01-10', endDate: '2099-01-11', status: 'SCHEDULED', ...over,
});
const blocked = (db: any, day: string) => assertNoMaintenance(db, truck, day).then(() => null, (error) => error.response.code);

describe('VMMMS schedule feed', () => {
  it('blocks and checks the trips at once, and only once per version', async () => {
    const { service, rows, db, flowA } = setup();
    await service.apply(item());
    await service.apply(item());
    expect(rows).toHaveLength(1);
    expect(await blocked(db, '2099-01-10')).toBe('VEHICLE_MAINTENANCE_PENDING');
    expect(flowA.applyMaintenance).toHaveBeenCalledTimes(1);
  });

  it('acknowledging records who and which version, and changes nothing else', async () => {
    const { service, rows, db, flowA } = setup();
    await service.apply(item());
    flowA.applyMaintenance.mockClear();
    await service.acknowledge(rows[0].id, 'ops');
    expect(rows[0]).toMatchObject({ state: 'PENDING', acknowledgedVersion: 1, reviewedBy: 'ops' });
    expect(await blocked(db, '2099-01-10')).toBe('VEHICLE_MAINTENANCE_PENDING');
    expect(flowA.applyMaintenance).not.toHaveBeenCalled();
    expect((await service.reviews()).items).toEqual([]);
  });

  it('keeps an acknowledged schedule listed until its trip leaves the truck or date', async () => {
    const { service, rows, conflicts, assignments, fleet } = setup();
    await service.apply(item());
    conflicts.push({ holdId: rows[0].id, bookingUuid: 'b1' });
    assignments.push({ bookingUuid: 'b1', state: 'CONFIRMED', vehicleId: truck, serviceDate: '2099-01-10' });
    await service.acknowledge(rows[0].id, 'ops');
    const status = async () => (await service.reviews()).items[0]?.trips[0].status;
    expect(await status()).toBe('Waiting for Customer Support');
    fleet.vehicles.mockResolvedValue([{ id: truck, type: 'van', status: 'AVAILABLE' }, { id: 'other', type: 'van', status: 'AVAILABLE' }]);
    expect(await status()).toBe('Open');
    assignments[0].vehicleId = 'other';
    expect((await service.reviews()).items).toEqual([]);
  });

  it('reads a VMMMS item as a one-day block, and a closed or deleted one as cancelled', () => {
    const raw = { scheduleId: 'S1', version: 1, vehicleId: truck, vehiclePlate: 'NBC 1234', workOrderNumber: 'WO-1', serviceDate: '2099-01-10', status: 'UPCOMING', deletedAt: null };
    expect(fromVmms(raw)).toEqual(item({ endDate: '2099-01-10' }));
    expect(fromVmms({ ...raw, status: 'COMPLETED' })?.status).toBe('CANCELLED');
    expect(fromVmms({ ...raw, status: 'DONE' })?.status).toBe('CANCELLED');
    expect(fromVmms({ ...raw, vehicleId: null, serviceDate: null, deletedAt: '2099-01-01T00:00:00Z' })?.status).toBe('CANCELLED');
    expect(fromVmms({ ...raw, vehicleId: null })).toBeNull();
  });

  it('a move takes the block with it and needs a new acknowledgment', async () => {
    const { service, rows, db } = setup();
    await service.apply(item());
    await service.acknowledge(rows[0].id, 'ops');
    await service.apply(item({ version: 2, startDate: '2099-02-01', endDate: '2099-02-01' }));
    expect(await blocked(db, '2099-01-10')).toBeNull();
    expect(await blocked(db, '2099-02-01')).toBe('VEHICLE_MAINTENANCE_PENDING');
    expect((await service.reviews()).items).toMatchObject([{ id: rows[1].id, acknowledged: false }]);
  });

  it('a cancellation removes the block; an older version cannot restore it', async () => {
    const { service, db } = setup();
    await service.apply(item({ version: 2 }));
    expect(await service.apply(item({ version: 3, status: 'CANCELLED' }))).toBe(true);
    await service.apply(item({ version: 1 }));
    expect(await blocked(db, '2099-01-10')).toBeNull();
  });

  it('keeps blocks when VMMMS cannot be read, and skips malformed items', async () => {
    const { service, fleet, db, rows } = setup();
    await service.apply(item());
    fleet.maintenanceSchedules.mockRejectedValueOnce(new Error('down'));
    await expect(service.poll()).rejects.toThrow('down');
    expect(await blocked(db, '2099-01-10')).toBe('VEHICLE_MAINTENANCE_PENDING');
    fleet.maintenanceSchedules.mockResolvedValueOnce([{ scheduleId: 'S2' }]);
    await service.poll();
    expect(rows).toHaveLength(1);
    expect(isFeedSchedule(item({ endDate: '2099-01-09' }))).toBe(false);
  });
});
