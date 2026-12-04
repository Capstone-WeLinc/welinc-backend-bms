import { BadRequestException } from '@nestjs/common';
import { searchBookings } from './booking-dashboard';

// covers: spec bms/0042 (open bookings without a date range, newest first, for dispatch's schedule list)
describe('searching open bookings', () => {
  const setup = () => {
    const findMany = jest.fn(async (_args: unknown) => []);
    return { prisma: { booking: { findMany } } as never, findMany };
  };

  it('lists open statuses without dates, newest first when asked', async () => {
    const { prisma, findMany } = setup();
    await searchBookings(prisma, { statuses: ['For Plotting', 'Rescheduled', 'Assigned', 'Needs Reschedule'], newestFirst: true });
    expect(findMany).toHaveBeenCalledWith({ where: { status: { in: ['For Plotting', 'Rescheduled', 'Assigned', 'Needs Reschedule'] } }, orderBy: { createdAt: 'desc' } });
  });

  it('keeps the date range and date order as before', async () => {
    const { prisma, findMany } = setup();
    await searchBookings(prisma, { statuses: ['For Plotting'], dateFrom: '2026-12-01', dateTo: '2026-12-08' });
    expect(findMany).toHaveBeenCalledWith({ where: { status: { in: ['For Plotting'] }, date: { gte: '2026-12-01', lte: '2026-12-08' } }, orderBy: { date: 'asc' } });
  });

  it('still needs a range for Completed or Cancelled, so nothing reads the whole history', () => {
    const { prisma } = setup();
    expect(() => searchBookings(prisma, { statuses: ['Assigned', 'Completed'] })).toThrow(BadRequestException);
    expect(() => searchBookings(prisma, { statuses: ['Cancelled'] })).toThrow(BadRequestException);
    expect(() => searchBookings(prisma, { statuses: ['Assigned'], dateFrom: '2026-12-01' })).toThrow(BadRequestException);
  });
});
