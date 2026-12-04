import { BadRequestException } from '@nestjs/common';
import { BookingService } from './booking.service';

describe('Flow A Booking status sync', () => {
  const id = 'a0000000-0000-4000-8000-000000000001';
  const updateMany = jest.fn(async () => ({ count: 1 }));
  const service = new BookingService({ booking: { updateMany } } as never, {} as never, {} as never);

  beforeEach(() => updateMany.mockClear());

  it('updates only assigned Booking records and increments their versions', async () => {
    await expect(service.markNeedsReschedule([id, id])).resolves.toEqual({ updated: 1 });
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: { in: [id] }, status: { in: ['Assigned', 'Confirmed', 'Scheduled'] } },
      data: { status: 'Needs Reschedule', version: { increment: 1 } },
    });
  });

  it('does not query for an empty set and rejects invalid identifiers', async () => {
    await expect(service.markNeedsReschedule([])).resolves.toEqual({ updated: 0 });
    expect(updateMany).not.toHaveBeenCalled();
    for (const invalid of [undefined, ['bad-id'], Array.from({ length: 1001 }, () => id)]) {
      await expect(service.markNeedsReschedule(invalid)).rejects.toBeInstanceOf(BadRequestException);
    }
    expect(updateMany).not.toHaveBeenCalled();
  });
});
