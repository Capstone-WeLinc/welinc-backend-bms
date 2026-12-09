import { DispatchService } from './dispatch.service';

// covers: spec bms/0033 (the Admin and Operations dashboards' scheduling figures)
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const shift = (days: number) => {
  const [y, m, d] = today.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
};
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const booking = (n: number, date: string, status: string) => ({
  id: uuid(n), bookingId: `WL-${n}`, bookingNo: `BN-${n}`, client: `Client ${n}`, service: 'Moving', date, status,
  version: 1, amount: 1000 * n, pickupAddress: 'A', deliveryAddress: 'B', preferredTime: '8:00 AM',
});
const confirmed = (n: number, extra = {}) => ({ bookingUuid: uuid(n), state: 'CONFIRMED', dispatchTime: '08:00', garage: 'North', deliveryType: 'Inhouse', vehicleId: 'v1', driverId: 'd1', helperIds: ['h1'], ...extra });

function setup() {
  const bookings = [
    booking(1, today, 'Assigned'), booking(2, today, 'For Plotting'),
    booking(3, shift(-3), 'For Plotting'), booking(4, shift(-1), 'Rescheduled'), booking(5, shift(-2), 'Needs Reschedule'),
    booking(6, shift(2), 'For Plotting'), booking(7, shift(7), 'Rescheduled'), booking(8, shift(3), 'For Plotting'),
  ];
  const assignments = [confirmed(1, { serviceDate: today }), confirmed(5, { serviceDate: shift(-2) }), confirmed(8, { serviceDate: shift(3) })];
  const orders = [
    { id: 'jo-a', jobOrderNo: 'JO-A', bookingUuid: uuid(1), bookingIdAlias: 'WL-1', client: 'Client 1', serviceDate: today, truck: 'ABC 123', team: 'T', status: 'Pending', state: 'ACTIVE', createdAt: new Date(1) },
    { id: 'jo-b', jobOrderNo: 'JO-B', bookingUuid: uuid(5), bookingIdAlias: 'WL-5', client: 'Client 5', serviceDate: shift(-2), truck: null, team: null, status: 'Pending', state: 'ACTIVE', createdAt: new Date(2) },
    { id: 'jo-c', jobOrderNo: 'JO-C', bookingUuid: uuid(6), bookingIdAlias: 'WL-6', client: 'Client 6', serviceDate: shift(2), truck: null, team: null, status: 'Pending', state: 'ACTIVE', createdAt: new Date(3) },
  ];
  const asked: unknown[] = [];
  const bookingClient = {
    search: jest.fn(async (input: { statuses: string[]; dateFrom?: string; dateTo: string }) => {
      asked.push(input);
      return bookings.filter((item) => input.statuses.includes(item.status) && (!input.dateFrom || item.date >= input.dateFrom) && item.date <= input.dateTo);
    }),
    byIds: jest.fn(async (ids: string[]) => bookings.filter((item) => ids.includes(item.id))),
    list: jest.fn(async () => { throw new Error('the dashboard must not load every booking'); }),
  };
  const prisma = {
    dispatchAssignment: {
      findMany: jest.fn(async ({ where }: { where: { bookingUuid: { in: string[] }; helperIds?: unknown; OR?: unknown } }) =>
        assignments.filter((item) => where.bookingUuid.in.includes(item.bookingUuid))),
    },
    dispatchJobOrder: {
      findMany: jest.fn(async ({ where }: { where: { bookingUuid?: { in: string[] }; NOT?: unknown } }) =>
        where.NOT ? orders : orders.filter((item) => where.bookingUuid!.in.includes(item.bookingUuid))),
    },
  };
  const fleet = { vehicles: async () => [], drivers: async () => [{ id: 'd1', fullName: 'Driver One' }], helpers: async () => [{ id: 'h1', fullName: 'Helper One' }] };
  return { service: new DispatchService(prisma as never, bookingClient as never, fleet as never), bookingClient, asked };
}

describe('scheduling dashboard', () => {
  it('sends today\'s jobs and counts the unassigned ones before today and in the next 7 days', async () => {
    const { service, bookingClient, asked } = setup();
    const answer = await service.schedulingDashboard();
    expect(answer.today).toBe(today);
    expect(answer.todaysJobs.map((item) => [item.bookingNo, item.status, item.jobOrderTruck])).toEqual([['BN-1', 'Assigned', 'ABC 123'], ['BN-2', 'Unassigned', null]]);
    // 3 and 4 have gone by unassigned; 5 has its confirmed assignment
    expect(answer.unassigned.beforeToday).toBe(2);
    // 6 and 7 (day 7 included) are ahead; 8 is assigned
    expect(answer.unassigned.nextDays).toBe(2);
    expect(asked).toEqual([
      { statuses: ['For Plotting', 'Rescheduled', 'Assigned', 'Needs Reschedule'], dateFrom: today, dateTo: today },
      { statuses: ['For Plotting', 'Rescheduled'], dateTo: shift(7) },
      expect.objectContaining({ statuses: ['For Plotting', 'Rescheduled', 'Assigned', 'Needs Reschedule', 'Completed'] }),
    ]);
    expect(bookingClient.list).not.toHaveBeenCalled();
  });

  it('counts job orders to distribute with a complete assignment, without sending the rows', async () => {
    const { service, bookingClient } = setup();
    const { toDistribute } = await service.schedulingDashboard();
    // jo-c's booking 6 has no confirmed assignment, so it isn't ready
    expect(toDistribute).toEqual({ total: 1 });
    expect(bookingClient.byIds).toHaveBeenCalledWith([uuid(1), uuid(5)]);
  });

  // covers: spec bms/0076 (Weekly Job Volume)
  it('counts the jobs of each day of this Monday to Sunday week', async () => {
    const { service } = setup();
    const { weeklyVolume } = await service.schedulingDashboard();
    expect(weeklyVolume.map((item) => item.day)).toEqual(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']);
    expect(weeklyVolume[0].date <= today && today <= weeklyVolume[6].date).toBe(true);
    expect(weeklyVolume.find((item) => item.date === today)?.jobs).toBe(2);
  });
});
