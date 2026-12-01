import { BadRequestException } from '@nestjs/common';
import { BookingService } from './booking.service';

// covers: spec bms/0037 (the analytics projection asks booking for what changed since its last run)
describe('bookings changed since', () => {
  const setup = () => {
    const findMany = jest.fn(async (_args: unknown) => []);
    const service = new BookingService({ booking: { findMany } } as never, {} as never, {} as never);
    return { service, findMany };
  };

  it('reads only the bookings updated at or after the time', async () => {
    const { service, findMany } = setup();
    await service.changedSince('2026-12-01T00:00:00.000Z');
    expect(findMany).toHaveBeenCalledWith({ where: { updatedAt: { gte: new Date('2026-12-01T00:00:00.000Z') } }, orderBy: { createdAt: 'desc' } });
  });

  it('refuses a time that is not one', () => {
    const { service } = setup();
    expect(() => service.changedSince('yesterday-ish')).toThrow(BadRequestException);
  });
});
