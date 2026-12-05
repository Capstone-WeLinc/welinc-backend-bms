import { DispatchService } from './dispatch.service';

// Spec bms/0062: which bookings the post-service pages may show.
describe('post-service readiness', () => {
  it('keeps Completed and Assigned bookings, and hides Needs Reschedule and Cancelled ones', async () => {
    const statuses: Record<string, string> = { done: 'Completed', assigned: 'Assigned', flagged: 'Needs Reschedule', cancelled: 'Cancelled' };
    const rows = Object.keys(statuses).map((bookingUuid) => ({ bookingUuid }));
    const prisma = {
      dispatchJobOrder: { findMany: jest.fn(async () => rows) },
      dispatchAssignment: { findMany: jest.fn(async () => rows) },
    };
    const bookings = { byIds: jest.fn(async () => Object.entries(statuses).map(([id, status]) => ({ id, status }))) };
    const service = new DispatchService(prisma as never, bookings as never, {} as never);
    jest.spyOn(service as never, 'catchUpDistributions').mockResolvedValue(undefined as never);

    await expect(service.postServiceReadyBookingUuids()).resolves.toEqual(['done', 'assigned']);
  });
});
