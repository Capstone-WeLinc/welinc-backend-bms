import { BadRequestException } from '@nestjs/common';
import { InternalDispatchController } from './internal-dispatch.controller';

// covers: spec bms/0037 (the analytics projection asks dispatch for what changed since its last run)
const KEY = 'k'.repeat(40);
describe('assignments for the analytics projection', () => {
  const setup = () => {
    process.env.BMS_INTERNAL_SERVICE_KEY = KEY;
    const findMany = jest.fn(async (_args: unknown) => []);
    return { controller: new InternalDispatchController({ dispatchAssignment: { findMany } } as never, {} as never, {} as never), findMany };
  };
  const id = '00000000-0000-4000-8000-000000000001';

  it('without a time, still lists every confirmed assignment', async () => {
    const { controller, findMany } = setup();
    await controller.list(KEY);
    expect(findMany).toHaveBeenCalledWith({ where: { state: 'CONFIRMED' } });
  });

  it('with a time, lists every assignment changed since, in any state', async () => {
    const { controller, findMany } = setup();
    await controller.list(KEY, '2026-12-01T00:00:00.000Z');
    expect(findMany).toHaveBeenCalledWith({ where: { changedAt: { gte: new Date('2026-12-01T00:00:00.000Z') } } });
    expect(() => controller.list(KEY, 'not a time')).toThrow(BadRequestException);
  });

  it('gives the confirmed assignments of up to 1000 bookings', async () => {
    const { controller, findMany } = setup();
    await controller.byBookings({ bookingUuids: [id] }, KEY);
    expect(findMany).toHaveBeenCalledWith({ where: { bookingUuid: { in: [id] }, state: 'CONFIRMED' } });
    expect(() => controller.byBookings({ bookingUuids: Array(1001).fill(id) }, KEY)).toThrow(BadRequestException);
    expect(() => controller.byBookings({ bookingUuids: ['x'] }, KEY)).toThrow(BadRequestException);
    expect(() => controller.byBookings({ bookingUuids: [id] }, 'wrong')).toThrow();
  });
});
