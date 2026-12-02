import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { InternalDispatchController } from './internal-dispatch.controller';

/* Spec bms/0045: the demo seed asks which bookings dispatch staff worked on. */

const KEY = 'k'.repeat(40);
const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const made = new Date('2026-11-01T01:00:00Z'), later = new Date('2026-11-02T01:00:00Z');

function controller() {
  const assignment = (n: number, extra = {}) => ({ id: id(n), bookingUuid: id(n), state: 'CONFIRMED', createdAt: made, updatedAt: made, ...extra });
  const order = (n: number, extra = {}) => ({ id: id(n), bookingUuid: id(n), state: 'ACTIVE', needsUpdate: false, createdAt: made, updatedAt: made, ...extra });
  const seeded = (tableName: string, ids: number[]) => ids.map((n) => ({ tableName, recordId: id(n) }));
  const prisma = {
    dispatchAssignment: { findMany: async () => [assignment(1), assignment(2, { updatedAt: later }), assignment(3), assignment(4), assignment(5, { state: 'REJECTED' })] },
    dispatchJobOrder: { findMany: async () => [order(1), order(3, { updatedAt: later }), order(6, { needsUpdate: true })] },
    demoSeedRecord: { findMany: async () => [...seeded('dispatch_assignments', [1, 2, 3, 5]), ...seeded('dispatch_job_orders', [1, 3, 6])] },
  };
  return new InternalDispatchController(prisma as never, {} as never, {} as never);
}

describe('POST /internal/dispatch/demo-edited', () => {
  beforeEach(() => { process.env.BMS_INTERNAL_SERVICE_KEY = KEY; });

  it('names bookings whose trip or job order was edited, made in the app, released or marked for update', async () => {
    const { bookingUuids } = await controller().demoEdited({ bookingUuids: [1, 2, 3, 4, 5, 6].map(id) }, KEY);
    expect(bookingUuids.sort()).toEqual([2, 3, 4, 5, 6].map(id));
  });

  it('needs the service key and up to 1000 booking ids', async () => {
    await expect(controller().demoEdited({ bookingUuids: [] }, 'wrong')).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(controller().demoEdited({ bookingUuids: ['x'] }, KEY)).rejects.toBeInstanceOf(BadRequestException);
    await expect(controller().demoEdited({ bookingUuids: Array(1001).fill(id(1)) }, KEY)).rejects.toBeInstanceOf(BadRequestException);
  });
});
