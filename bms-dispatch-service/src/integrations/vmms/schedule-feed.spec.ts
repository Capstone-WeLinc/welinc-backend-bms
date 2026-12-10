import { randomUUID } from 'node:crypto';
import { assertNoMaintenance } from './maintenance-block';
import { fromVmms, isFeedSchedule, ScheduleFeedService, type FeedSchedule } from './schedule-feed.service';

// Spec bms/0072: the VMMS schedule feed and its review.
type Row = Record<string, any>;
const matches = (row: Row, where: Row): boolean => Object.entries(where).every(([key, want]) => {
  if (key === 'OR') return (want as Row[]).some((item) => matches(row, item));
  if (want && typeof want === 'object') {
    if ('lte' in want) return row[key] <= want.lte;
    if ('gte' in want) return row[key] >= want.gte;
    if ('gt' in want) return row[key] > want.gt;
    if ('in' in want) return want.in.includes(row[key]);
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
  const db = {
    vmmsMaintenanceHold: table, $executeRaw: async () => 1,
    notificationOutbox: { createMany: async ({ data }: Row) => { notices.push(...[data].flat()); return {}; } },
  };
  const prisma = { ...db, $transaction: async (work: (tx: typeof db) => unknown) => work(db) };
  const flowA = { applyMaintenance: jest.fn(), syncAffectedBookingStatuses: jest.fn() };
  const fleet = { maintenanceSchedules: jest.fn() };
  const service = new ScheduleFeedService(prisma as any, fleet as any, flowA as any, { get: () => 'false' } as any);
  return { rows, notices, flowA, fleet, db: db as any, service };
}

const truck = randomUUID();
const item = (over: Partial<FeedSchedule> = {}): FeedSchedule => ({
  maintenanceScheduleId: 'S1', version: 1, vmmsVehicleId: truck, vehiclePlate: 'NBC 1234', workOrderNumber: 'WO-1',
  startDate: '2099-01-10', endDate: '2099-01-11', status: 'SCHEDULED', ...over,
});
const blocked = (db: any, day: string) => assertNoMaintenance(db, truck, day).then(() => null, (error) => error.response.code);

describe('VMMS schedule feed', () => {
  it('blocks the dates at once, without flagging trips, and only once per version', async () => {
    const { service, rows, db, flowA } = setup();
    await service.apply(item());
    await service.apply(item());
    expect(rows).toHaveLength(1);
    expect(await blocked(db, '2099-01-10')).toBe('VEHICLE_MAINTENANCE_PENDING');
    expect(flowA.applyMaintenance).not.toHaveBeenCalled();
  });

  it('approval confirms the block and checks the trips', async () => {
    const { service, rows, db, flowA } = setup();
    await service.apply(item());
    await service.decide(rows[0].id, 'CONFIRMED', 'ops');
    expect(await blocked(db, '2099-01-10')).toBe('VEHICLE_MAINTENANCE_BLOCKED');
    expect(flowA.applyMaintenance).toHaveBeenCalled();
    await expect(service.decide(rows[0].id, 'REJECTED', 'ops')).rejects.toMatchObject({ status: 409 });
  });

  it('rejection records the reason and keeps the truck blocked', async () => {
    const { service, rows, db, flowA } = setup();
    await service.apply(item());
    await service.decide(rows[0].id, 'REJECTED', 'ops', 'Needed for a trip');
    expect(await blocked(db, '2099-01-10')).toBe('VEHICLE_MAINTENANCE_PENDING');
    expect(rows[0]).toMatchObject({ state: 'PENDING', reviewReason: 'Needed for a trip' });
    expect(flowA.applyMaintenance).not.toHaveBeenCalled();
    await service.decide(rows[0].id, 'CONFIRMED', 'ops');
    expect(await blocked(db, '2099-01-10')).toBe('VEHICLE_MAINTENANCE_BLOCKED');
  });

  it('reads a VMMS item as a one-day block, and a closed or deleted one as cancelled', () => {
    const raw = { scheduleId: 'S1', version: 1, vehicleId: truck, vehiclePlate: 'NBC 1234', workOrderNumber: 'WO-1', serviceDate: '2099-01-10', status: 'UPCOMING', deletedAt: null };
    expect(fromVmms(raw)).toEqual(item({ endDate: '2099-01-10' }));
    expect(fromVmms({ ...raw, status: 'COMPLETED' })?.status).toBe('CANCELLED');
    expect(fromVmms({ ...raw, vehicleId: null, serviceDate: null, deletedAt: '2099-01-01T00:00:00Z' })?.status).toBe('CANCELLED');
    expect(fromVmms({ ...raw, vehicleId: null })).toBeNull();
  });

  it('a move keeps the approved dates until the new ones are reviewed', async () => {
    const { service, rows, db } = setup();
    await service.apply(item());
    await service.decide(rows[0].id, 'CONFIRMED', 'ops');
    await service.apply(item({ version: 2, startDate: '2099-02-01', endDate: '2099-02-01' }));
    expect(await blocked(db, '2099-01-10')).toBe('VEHICLE_MAINTENANCE_BLOCKED');
    expect(await blocked(db, '2099-02-01')).toBe('VEHICLE_MAINTENANCE_PENDING');
    await service.decide(rows[1].id, 'CONFIRMED', 'ops');
    expect(await blocked(db, '2099-01-10')).toBeNull();
  });

  it('a cancellation removes the block; an older version cannot restore it', async () => {
    const { service, db } = setup();
    await service.apply(item({ version: 2 }));
    expect(await service.apply(item({ version: 3, status: 'CANCELLED' }))).toBe(true);
    await service.apply(item({ version: 1 }));
    expect(await blocked(db, '2099-01-10')).toBeNull();
  });

  it('keeps blocks when VMMS cannot be read, and skips malformed items', async () => {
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
