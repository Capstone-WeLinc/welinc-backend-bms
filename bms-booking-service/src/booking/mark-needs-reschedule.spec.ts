import { BadRequestException } from '@nestjs/common';
import { BookingService } from './booking.service';

describe('Flow A Booking status sync', () => {
  const id = 'a0000000-0000-4000-8000-000000000001';
  const other = 'a0000000-0000-4000-8000-000000000002';
  const eligible = { status: { in: ['Assigned', 'Confirmed', 'Scheduled'] } };

  function setup(flipping: string[], failEmail = false) {
    const findMany = jest.fn()
      .mockResolvedValueOnce(flipping.map((item) => ({ id: item })))
      .mockResolvedValueOnce(flipping.map((item) => ({ id: item, bookingNo: `BK-${item.slice(-1)}`, client: 'Ana', email: 'ana@example.com', date: '2026-12-10', status: 'Needs Reschedule' })));
    const updateMany = jest.fn(async () => ({ count: flipping.length }));
    const sendNeedsReschedule = jest.fn(async () => { if (failEmail) throw new Error('mail down'); });
    const service = new BookingService({ booking: { findMany, updateMany } } as never, { sendNeedsReschedule } as never, {} as never);
    return { service, findMany, updateMany, sendNeedsReschedule };
  }

  it('updates only assigned Booking records and increments their versions', async () => {
    const { service, findMany, updateMany } = setup([id]);
    await expect(service.markNeedsReschedule([id, id])).resolves.toEqual({ updated: 1 });
    expect(findMany).toHaveBeenNthCalledWith(1, { where: { id: { in: [id] }, ...eligible }, select: { id: true } });
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: { in: [id] }, ...eligible },
      data: { status: 'Needs Reschedule', version: { increment: 1 } },
    });
  });

  it('does not query for an empty set and rejects invalid identifiers', async () => {
    const { service, findMany, updateMany } = setup([]);
    await expect(service.markNeedsReschedule([])).resolves.toEqual({ updated: 0 });
    expect(findMany).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
    for (const invalid of [undefined, ['bad-id'], Array.from({ length: 1001 }, () => id)]) {
      await expect(service.markNeedsReschedule(invalid)).rejects.toBeInstanceOf(BadRequestException);
    }
    expect(updateMany).not.toHaveBeenCalled();
  });

  // Spec bms/0067
  it('emails each customer once, naming the cause', async () => {
    const { service, sendNeedsReschedule } = setup([id, other]);
    await service.markNeedsReschedule([id, other], { [id]: 'UNDER_REPAIR', [other]: 'UNDER_MAINTENANCE' }, true);
    expect(sendNeedsReschedule).toHaveBeenCalledTimes(2);
    expect(sendNeedsReschedule).toHaveBeenCalledWith(expect.objectContaining({ id }), 'UNDER_REPAIR');
    expect(sendNeedsReschedule).toHaveBeenCalledWith(expect.objectContaining({ id: other }), 'UNDER_MAINTENANCE');
  });

  it('sends no email by default (the date has not changed yet)', async () => {
    const { service, sendNeedsReschedule } = setup([id]);
    await expect(service.markNeedsReschedule([id], { [id]: 'UNDER_REPAIR' })).resolves.toEqual({ updated: 1 });
    expect(sendNeedsReschedule).not.toHaveBeenCalled();
  });

  it('sends nothing for a booking that was already flagged', async () => {
    const { service, sendNeedsReschedule } = setup([]);
    await expect(service.markNeedsReschedule([id])).resolves.toEqual({ updated: 0 });
    expect(sendNeedsReschedule).not.toHaveBeenCalled();
  });

  it('says "unavailable" when the cause is unknown', async () => {
    const { service, sendNeedsReschedule } = setup([id]);
    await service.markNeedsReschedule([id], undefined, true);
    expect(sendNeedsReschedule).toHaveBeenCalledWith(expect.anything(), null);
  });

  it('keeps the flag when the email fails', async () => {
    const { service } = setup([id], true);
    await expect(service.markNeedsReschedule([id], { [id]: 'UNDER_REPAIR' }, true)).resolves.toEqual({ updated: 1 });
  });
});
