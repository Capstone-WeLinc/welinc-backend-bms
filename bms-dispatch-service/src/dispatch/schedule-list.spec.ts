import { DispatchService } from './dispatch.service';

// covers: spec bms/0042 (the schedule list reads only open bookings and their assignments)
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe('schedule list', () => {
  it('asks booking only for open bookings, newest first, and reads only their confirmed assignments', async () => {
    const open = [3, 2, 1].map((n) => ({ id: uuid(n), bookingId: `WL-${n}`, bookingNo: `BN-${n}`, status: n === 2 ? 'Rescheduled' : 'Assigned', amount: '1000', preferredTime: '8:00 AM' }));
    const bookings = {
      search: jest.fn(async (_input: unknown) => open),
      list: jest.fn(async () => { throw new Error('the schedule list must not read every booking'); }),
    };
    const prisma = {
      dispatchAssignment: {
        findMany: jest.fn(async (_args: unknown) => [{ bookingUuid: uuid(3), state: 'CONFIRMED', vehicleId: 'v1', driverId: 'd1', helperIds: ['h1'], dispatchTime: '07:00', garage: 'North', deliveryType: 'Inhouse' }]),
      },
    };
    const fleet = { vehicles: async () => [], drivers: async () => [], helpers: async () => [] };
    const service = new DispatchService(prisma as never, bookings as never, fleet as never);
    const list = await service.schedules();
    expect(bookings.search).toHaveBeenCalledWith({ statuses: ['For Plotting', 'Rescheduled', 'Assigned', 'Needs Reschedule'], newestFirst: true });
    expect(prisma.dispatchAssignment.findMany).toHaveBeenCalledWith({ where: { bookingUuid: { in: [uuid(3), uuid(2), uuid(1)] }, state: 'CONFIRMED' } });
    expect(list.map((item) => [item.bookingNo, item.status])).toEqual([['BN-3', 'Assigned'], ['BN-2', 'Unassigned'], ['BN-1', 'Unassigned']]);
    expect(bookings.list).not.toHaveBeenCalled();
  });
});
