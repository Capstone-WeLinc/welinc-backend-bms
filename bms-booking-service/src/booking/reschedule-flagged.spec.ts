import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ApprovalsService, rescheduleUpdate } from './approvals.service';
import { BookingController } from './booking.controller';

// Spec bms/0067: Customer Support moves a booking flagged Needs Reschedule, with no approval.

const id = 'c0000000-0000-4000-8000-000000000001';
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' });
const flagged = { id, bookingNo: 'BK-0001', status: 'Needs Reschedule', rescheduleApprovalRequired: false, date: day(-1), version: 4, email: 'ana@example.com', client: 'Ana' };

function setup(booking: Record<string, unknown> | null = flagged, pending: unknown = null) {
  const tx = {
    booking: { updateMany: jest.fn(async () => ({ count: 1 })), findUniqueOrThrow: jest.fn(async () => ({ ...flagged, status: 'Rescheduled', date: day(3), version: 5 })) },
    approvalAuditEvent: { create: jest.fn(async () => ({})) },
    approvalOutbox: { create: jest.fn(async () => ({})) },
  };
  const prisma = {
    booking: { findUnique: jest.fn(async () => booking) },
    bookingChangeRequest: { findFirst: jest.fn(async () => pending) },
    $transaction: jest.fn(async (run: (t: typeof tx) => unknown) => run(tx)),
  };
  const customerNotifications = { sendBookingUpdate: jest.fn(async () => undefined) };
  const notifications = { add: jest.fn(async () => undefined) };
  const service = new ApprovalsService(prisma as never, customerNotifications as never, {} as never, notifications as never);
  jest.spyOn(service as never, 'flushOutbox' as never).mockResolvedValue(undefined as never);
  return { service, tx, prisma, customerNotifications, notifications };
}

describe('direct reschedule of a flagged booking', () => {
  const realFetch = global.fetch;
  beforeEach(() => {
    process.env.BMS_INTERNAL_SERVICE_KEY = 'k'.repeat(40);
    global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ distributed: false }) })) as never;
  });
  afterEach(() => { global.fetch = realFetch; });

  it('does what an approved reschedule does', async () => {
    const { service, tx, customerNotifications, notifications } = setup();
    await service.rescheduleFlagged(id, { date: day(3), reason: 'Truck in repair' }, 'cs-user');
    expect(tx.booking.updateMany).toHaveBeenCalledWith({ where: { id, version: 4, status: 'Needs Reschedule' }, data: rescheduleUpdate(day(3)) });
    expect(rescheduleUpdate('2026-12-20')).toEqual({ date: '2026-12-20', status: 'Rescheduled', rescheduleApprovalRequired: false, operationalHold: false, assignmentReference: null, version: { increment: 1 } });
    expect(tx.approvalOutbox.create).toHaveBeenCalledWith({ data: expect.objectContaining({ eventType: 'BOOKING_RESCHEDULE_APPROVED', aggregateId: id }) });
    expect(tx.approvalAuditEvent.create).toHaveBeenCalledWith({ data: expect.objectContaining({ action: 'rescheduled_direct', actorId: 'cs-user' }) });
    expect(notifications.add).toHaveBeenCalled();
    expect(customerNotifications.sendBookingUpdate).toHaveBeenCalledWith(expect.anything(), 'rescheduled', flagged.date);
  });

  it.each([
    ['no date', { }, BadRequestException],
    ['a date that is not real', { date: '2026-02-31' }, BadRequestException],
    ['a past date', { date: day(-2) }, BadRequestException],
    ['the same date', { date: flagged.date }, BadRequestException],
    ['a reason that is too long', { date: day(3), reason: 'x'.repeat(501) }, BadRequestException],
  ])('refuses %s', async (_name, input, error) => {
    const { service, tx } = setup({ ...flagged, date: flagged.date });
    await expect(service.rescheduleFlagged(id, input, 'cs-user')).rejects.toBeInstanceOf(error);
    expect(tx.booking.updateMany).not.toHaveBeenCalled();
  });

  it('allows today', async () => {
    const { service } = setup();
    await expect(service.rescheduleFlagged(id, { date: day(0) }, 'cs-user')).resolves.toBeDefined();
  });

  it('refuses a booking that is not flagged, so every other booking still needs approval', async () => {
    for (const status of ['Assigned', 'For Plotting', 'Rescheduled', 'Cancelled']) {
      const { service, tx } = setup({ ...flagged, status });
      await expect(service.rescheduleFlagged(id, { date: day(3) }, 'cs-user')).rejects.toBeInstanceOf(ConflictException);
      expect(tx.booking.updateMany).not.toHaveBeenCalled();
    }
  });

  it('refuses to bypass Admin approval for a pre-trip handoff', async () => {
    const { service, tx } = setup({ ...flagged, rescheduleApprovalRequired: true });

    await expect(service.rescheduleFlagged(id, { date: day(3) }, 'cs-user'))
      .rejects.toThrow('This booking requires Admin approval');
    expect(tx.booking.updateMany).not.toHaveBeenCalled();
  });

  it('refuses an unknown booking and one with a pending request', async () => {
    await expect(setup(null).service.rescheduleFlagged(id, { date: day(3) }, 'cs-user')).rejects.toBeInstanceOf(NotFoundException);
    await expect(setup(flagged, { id: 'req' }).service.rescheduleFlagged(id, { date: day(3) }, 'cs-user')).rejects.toBeInstanceOf(ConflictException);
  });

  it('refuses a trip that is already distributed', async () => {
    global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ distributed: true }) })) as never;
    const { service, tx } = setup();
    await expect(service.rescheduleFlagged(id, { date: day(3) }, 'cs-user')).rejects.toBeInstanceOf(ConflictException);
    expect(tx.booking.updateMany).not.toHaveBeenCalled();
  });

  it('refuses when the booking changed while it was being applied', async () => {
    const { service, tx } = setup();
    tx.booking.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(service.rescheduleFlagged(id, { date: day(3) }, 'cs-user')).rejects.toBeInstanceOf(ConflictException);
  });
});

describe('who may use the direct reschedule route', () => {
  it('is Customer Support only: not Admin, not Operations', () => {
    const roles = new Reflector().getAllAndOverride<string[]>('bmsRoles', [BookingController.prototype.rescheduleFlagged as never, BookingController]);
    expect(roles).toEqual(['CUSTOMER_SUPPORT']);
  });
});