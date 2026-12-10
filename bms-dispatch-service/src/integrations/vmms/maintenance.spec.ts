import { randomUUID } from 'node:crypto';
import { MaintenanceService } from './maintenance.service';
import { assertNoMaintenance } from './maintenance-block';
import { VmmsEventsService } from './vmms-events.service';

// Spec bms/0072: routes B3 to B5 and the assignment refusal.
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
  const table = {
    findMany: async ({ where }: Row) => rows.filter((row) => matches(row, where)),
    findUnique: async ({ where }: Row) => rows.find((row) => matches(row, where)) ?? null,
    create: async ({ data }: Row) => { rows.push({ ...data }); return data; },
    update: async ({ where, data }: Row) => Object.assign(rows.find((row) => matches(row, where))!, data),
    updateMany: async ({ where, data }: Row) => rows.filter((row) => matches(row, where)).forEach((row) => Object.assign(row, data)),
  };
  const db = { vmmsMaintenanceHold: table, $executeRaw: async () => 1 };
  const prisma = { ...db, $transaction: async (work: (tx: typeof db) => unknown) => work(db) };
  const repairs = { schedule: async () => ({ items: [{ bookingNumber: 'BN-1' }] }) };
  const flowA = { applyMaintenance: jest.fn(), syncAffectedBookingStatuses: jest.fn() };
  const receipts = { findUnique: async () => null, create: async () => ({}) };
  Object.assign(db, { vmmsEventReceipt: receipts });
  Object.assign(prisma, { vmmsEventReceipt: receipts });
  const events = new VmmsEventsService(prisma as any, {} as any, flowA as any);
  return { rows, flowA, events, db: db as any, service: new MaintenanceService(prisma as any, repairs as any, flowA as any) };
}

const truck = randomUUID();
const request = (over: Row = {}) => ({
  holdRequestId: randomUUID(), vmmsVehicleId: truck, vehiclePlate: 'NBC 1234', maintenanceScheduleId: 'S1',
  startDate: '2099-01-10', endDate: '2099-01-11', ...over,
});

describe('maintenance holds', () => {
  it('holds booked dates, lists the trips and repeats safely', async () => {
    const { service, rows } = setup();
    const body = request();
    const first = await service.hold(body);
    expect(first.conflicts).toEqual([{ bookingNumber: 'BN-1' }]);
    expect(await service.hold(body)).toMatchObject({ holdId: first.holdId, duplicate: true });
    expect(rows).toHaveLength(1);
    await expect(service.hold({ ...body, endDate: '2099-01-12' })).rejects.toMatchObject({ response: { code: 'EVENT_ID_REUSED' } });
  });

  it("refuses another schedule's dates, until that hold expires", async () => {
    const { service, rows } = setup();
    await service.hold(request());
    await expect(service.hold(request({ maintenanceScheduleId: 'S2' }))).rejects.toMatchObject({ response: { code: 'MAINTENANCE_CONFLICT' } });
    rows[0].expiresAt = new Date(0);
    await expect(service.hold(request({ maintenanceScheduleId: 'S2' }))).resolves.toBeDefined();
  });

  it('refuses bad dates', async () => {
    const { service } = setup();
    for (const over of [{ endDate: '2099-01-09' }, { endDate: '2099-01-24' }, { startDate: '2099-02-30', endDate: '2099-03-02' }, { startDate: '2000-01-01', endDate: '2000-01-01' }]) {
      await expect(service.hold(request(over))).rejects.toMatchObject({ status: 400 });
    }
  });

  it('confirms, blocks assignment, and a move replaces the old block', async () => {
    const { service, db, rows } = setup();
    const { holdId } = await service.hold(request());
    await expect(assertNoMaintenance(db, truck, '2099-01-10')).rejects.toMatchObject({ response: { code: 'VEHICLE_ON_MAINTENANCE_HOLD' } });
    const body = { workOrderNumber: 'WO-1', maintenanceScheduleId: 'S1' };
    expect(await service.confirm(holdId, body)).toEqual({ holdId, blocked: true });
    expect(await service.confirm(holdId, body)).toMatchObject({ duplicate: true });
    await expect(assertNoMaintenance(db, truck, '2099-01-11')).rejects.toMatchObject({ response: { code: 'VEHICLE_MAINTENANCE_BLOCKED' } });
    await expect(service.release(holdId)).rejects.toMatchObject({ response: { code: 'HOLD_CONFIRMED' } });
    const moved = await service.hold(request({ startDate: '2099-02-01', endDate: '2099-02-01' }));
    await service.confirm(moved.holdId, body);
    await expect(assertNoMaintenance(db, truck, '2099-01-10')).resolves.toBeUndefined();
    expect(rows[0].state).toBe('REPLACED');
  });

  it('answers 410 for an expired, released or unknown hold; release always succeeds on those', async () => {
    const { service, rows } = setup();
    const body = { workOrderNumber: 'WO-1', maintenanceScheduleId: 'S1' };
    const { holdId } = await service.hold(request());
    rows[0].expiresAt = new Date(0);
    await expect(service.confirm(holdId, body)).rejects.toMatchObject({ status: 410 });
    for (const id of [holdId, holdId, randomUUID()]) expect(await service.release(id)).toEqual({ holdId: id, released: true });
    await expect(service.confirm(randomUUID(), body)).rejects.toMatchObject({ status: 410 });
  });

  it('flags trips on confirm, and a cancellation frees the date and checks them again', async () => {
    const { service, events, flowA, db } = setup();
    const { holdId } = await service.hold(request());
    await service.confirm(holdId, { workOrderNumber: 'WO-1', maintenanceScheduleId: 'S1' });
    expect(flowA.applyMaintenance).toHaveBeenCalledTimes(1);
    await events.maintenanceCancelled({
      eventId: randomUUID(), eventVersion: 1, eventType: 'CANCELLED', vmmsVehicleId: truck,
      maintenanceScheduleId: 'S1', workOrderNumber: 'WO-1', occurredAt: '2099-01-01T00:00:00.000Z',
    });
    await expect(assertNoMaintenance(db, truck, '2099-01-10')).resolves.toBeUndefined();
    expect(flowA.applyMaintenance).toHaveBeenCalledTimes(2);
    expect(flowA.syncAffectedBookingStatuses).toHaveBeenCalledTimes(2);
  });
});
