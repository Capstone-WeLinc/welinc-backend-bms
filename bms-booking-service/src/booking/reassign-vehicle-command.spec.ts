import { ConflictException } from '@nestjs/common';
import { BookingService } from './booking.service';

// Spec bms/0056 amendment: the internal ReassignVehicle command clears Needs Reschedule after a truck swap.

const id = 'c0000000-0000-4000-8000-000000000001';
const reference = 'c0000000-0000-4000-8000-0000000000aa';
const flagged = { id, status: 'Needs Reschedule', version: 5, assignmentReference: reference, rescheduleApprovalRequired: false, paymentHold: false };

function setup(booking: Record<string, unknown> = flagged, pending: unknown = null) {
  const tx = {
    $queryRaw: jest.fn(async () => []),
    internalBookingCommand: { findUnique: jest.fn(async () => null), create: jest.fn(async () => ({})) },
    booking: { findUnique: jest.fn(async () => booking), update: jest.fn(async () => ({ version: 6, status: 'Assigned' })) },
    bookingChangeRequest: { findFirst: jest.fn(async () => pending) },
    approvalAuditEvent: { create: jest.fn(async () => ({})) },
  };
  const prisma = { $transaction: jest.fn(async (run: (t: typeof tx) => unknown) => run(tx)) };
  const service = new BookingService(prisma as never, {} as never, {} as never);
  return { service, tx };
}
const command = { commandId: 'c0000000-0000-4000-8000-0000000000bb', kind: 'ReassignVehicle', expectedVersion: 5, reference, actor: 'c0000000-0000-4000-8000-0000000000cc' };

describe('ReassignVehicle command', () => {
  it('returns the booking to Assigned and keeps its date', async () => {
    const { service, tx } = setup();
    await service.command(id, command);
    expect(tx.booking.update).toHaveBeenCalledWith({ where: { id }, data: { status: 'Assigned', operationalHold: true, version: { increment: 1 } } });
    expect(tx.approvalAuditEvent.create).toHaveBeenCalledWith({ data: expect.objectContaining({ action: 'truck_replaced' }) });
  });

  it.each([
    ['a booking that is not flagged', { ...flagged, status: 'Assigned' }, null],
    ['a booking flagged for Admin approval', { ...flagged, rescheduleApprovalRequired: true }, null],
    ['another assignment reference', { ...flagged, assignmentReference: 'c0000000-0000-4000-8000-0000000000dd' }, null],
    ['a pending reschedule request', flagged, { id: 'r' }],
  ])('refuses %s', async (_name, booking, pending) => {
    const { service, tx } = setup(booking, pending);
    await expect(service.command(id, command)).rejects.toBeInstanceOf(ConflictException);
    expect(tx.booking.update).not.toHaveBeenCalled();
  });
});
