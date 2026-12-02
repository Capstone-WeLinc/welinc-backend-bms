import { BadRequestException, NotFoundException } from '@nestjs/common';
import { BookingService } from './booking.service';

// covers: spec bms/0038 (short booking summaries and the lookup by alias, for the post-service list)
describe('booking summaries and alias lookup', () => {
  const setup = () => {
    const booking = { findMany: jest.fn(async (_args: unknown) => []), findUnique: jest.fn(async (_args: unknown): Promise<unknown> => null) };
    return { service: new BookingService({ booking } as never, {} as never, {} as never), booking };
  };
  const id = '00000000-0000-4000-8000-000000000001';

  it('gives only the fields the list filters on, newest first, for up to 1000 bookings', async () => {
    const { service, booking } = setup();
    await service.summaries([id, id]);
    expect(booking.findMany).toHaveBeenCalledWith({
      where: { id: { in: [id] } },
      select: { id: true, bookingId: true, bookingNo: true, client: true, date: true, status: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
    });
    expect(() => service.summaries(Array(1001).fill(id))).toThrow(BadRequestException);
    expect(() => service.summaries(['not-a-uuid'])).toThrow(BadRequestException);
  });

  it('finds one booking by its alias, or answers not found', async () => {
    const { service, booking } = setup();
    await expect(service.byAlias('WL-1')).rejects.toBeInstanceOf(NotFoundException);
    booking.findUnique.mockResolvedValueOnce({ id, bookingId: 'WL-1' });
    await expect(service.byAlias('WL-1')).resolves.toEqual({ id, bookingId: 'WL-1' });
    expect(booking.findUnique).toHaveBeenLastCalledWith({ where: { bookingId: 'WL-1' } });
  });
});
