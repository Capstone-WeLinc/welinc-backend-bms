import { BadRequestException } from '@nestjs/common';
import { BookingService } from './booking.service';

// covers: spec bms/0032 (the bookings behind a page of vehicle availability, by id)
describe('BookingService.byIds', () => {
  const a = 'a0000000-0000-4000-8000-000000000001';
  const b = 'a0000000-0000-4000-8000-000000000002';

  function service() {
    const findMany = jest.fn(async ({ where }: { where: { id: { in: string[] } } }) => where.id.in.map((id) => ({ id })));
    return { bookings: new BookingService({ booking: { findMany } } as never, {} as never, {} as never), findMany };
  }

  it('reads only the asked bookings, each once', async () => {
    const { bookings, findMany } = service();
    await expect(bookings.byIds([a, b, a])).resolves.toEqual([{ id: a }, { id: b }]);
    expect(findMany).toHaveBeenCalledWith({ where: { id: { in: [a, b] } } });
  });

  it('answers none for none, without a query', async () => {
    const { bookings, findMany } = service();
    await expect(bookings.byIds([])).resolves.toEqual([]);
    expect(findMany).not.toHaveBeenCalled();
  });

  it('refuses anything but up to 1000 booking UUIDs', () => {
    const { bookings, findMany } = service();
    for (const bad of [undefined, 'x', [a, 'not-a-uuid'], [a, 7], Array.from({ length: 1001 }, () => a)]) {
      expect(() => bookings.byIds(bad)).toThrow(BadRequestException);
    }
    expect(findMany).not.toHaveBeenCalled();
  });
});
