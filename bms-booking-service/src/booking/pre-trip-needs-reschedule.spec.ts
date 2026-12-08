import { ConflictException, NotFoundException } from '@nestjs/common';
import { BookingService } from './booking.service';
import { NotificationsService } from '../notifications/notifications.service';

const BOOKING = '2b4953c5-7385-46bd-b06c-73390d6f186c';
const FAILED_INSPECTION = '8a7915e6-5628-4c45-8bda-8a45ce33310f';
const ACTOR = '7457c052-5219-472f-a9f1-0ef64f44535d';

function setup(status = 'Assigned', rescheduleApprovalRequired = false) {
  const booking = { id: BOOKING, bookingNo: 'BK-0070', client: 'Ana', status, rescheduleApprovalRequired, version: 3 };
  const tx = {
    booking: {
      findUnique: jest.fn().mockResolvedValue(booking),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    notification: {
      findUnique: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue({}),
      createMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    notificationRead: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
  };
  const prisma = {
    $transaction: jest.fn((callback: (client: typeof tx) => unknown) => callback(tx)),
  };
  const customerNotifications = { sendNeedsReschedule: jest.fn() };
  const service = new BookingService(
    prisma as never,
    customerNotifications as never,
    new NotificationsService(prisma as never),
  );
  return { service, tx, customerNotifications };
}

describe('BookingService Flow F reschedule handoff', () => {
  it('atomically flags the booking and adds a deduplicated internal CS deep link without emailing the customer', async () => {
    const { service, tx, customerNotifications } = setup();

    await expect(service.markPreTripNeedsReschedule(BOOKING, FAILED_INSPECTION, ACTOR)).resolves.toEqual({
      updated: true,
      bookingNo: 'BK-0070',
      status: 'Needs Reschedule',
    });

    expect(tx.booking.updateMany).toHaveBeenCalledWith({
      where: { id: BOOKING, status: 'Assigned', version: 3 },
      data: { status: 'Needs Reschedule', rescheduleApprovalRequired: true, version: { increment: 1 } },
    });
    expect(tx.notification.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({
        dedupeKey: `pre-trip-cs-follow-up:${FAILED_INSPECTION}`,
        recipientRole: 'CUSTOMER_SUPPORT',
        actorId: ACTOR,
        kind: 'booking.pre_trip.needs_reschedule',
        bookingUuid: BOOKING,
      })],
      skipDuplicates: true,
    });
    const notification = tx.notification.createMany.mock.calls[0][0].data[0];
    const href = new URL(notification.href, 'http://localhost');
    expect(href.pathname).toBe('/cs/bookings');
    expect(href.searchParams.get('status')).toBe('Needs Reschedule');
    expect(href.searchParams.get('rescheduleBookingNo')).toBe('BK-0070');
    expect(customerNotifications.sendNeedsReschedule).not.toHaveBeenCalled();
  });

  it('keeps an existing Needs Reschedule status and safely deduplicates a retry', async () => {
    const { service, tx } = setup('Needs Reschedule', true);
    tx.notification.findUnique.mockResolvedValue({
      id: 'f4f2c0f1-a3e0-45a0-8023-c9708c297dc6',
      kind: 'booking.pre_trip.needs_reschedule',
      href: '/cs/bookings?status=Needs+Reschedule&rescheduleBookingNo=BK-0070',
    });

    await expect(service.markPreTripNeedsReschedule(BOOKING, FAILED_INSPECTION, ACTOR)).resolves.toMatchObject({
      updated: false,
      status: 'Needs Reschedule',
    });

    expect(tx.booking.updateMany).not.toHaveBeenCalled();
    expect(tx.notification.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'f4f2c0f1-a3e0-45a0-8023-c9708c297dc6' },
      data: expect.not.objectContaining({ createdAt: expect.any(Date) }),
    }));
    expect(tx.notificationRead.deleteMany).not.toHaveBeenCalled();
  });

  it('adds the Admin-approval marker when an existing Needs Reschedule booking gets a pre-trip handoff', async () => {
    const { service, tx } = setup('Needs Reschedule');

    await expect(service.markPreTripNeedsReschedule(BOOKING, FAILED_INSPECTION, ACTOR)).resolves.toMatchObject({
      updated: true,
      status: 'Needs Reschedule',
    });

    expect(tx.booking.updateMany).toHaveBeenCalledWith({
      where: { id: BOOKING, status: 'Needs Reschedule', version: 3 },
      data: { status: 'Needs Reschedule', rescheduleApprovalRequired: true, version: { increment: 1 } },
    });
  });

  it('upgrades a prior dead-end notification and restores it as unread', async () => {
    const { service, tx } = setup();
    tx.notification.findUnique.mockResolvedValue({
      id: 'f4f2c0f1-a3e0-45a0-8023-c9708c297dc6',
      kind: 'PRE_TRIP_CS_FOLLOW_UP',
      href: '/cs/bookings',
    });

    await service.markPreTripNeedsReschedule(BOOKING, FAILED_INSPECTION, ACTOR);

    expect(tx.notification.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'f4f2c0f1-a3e0-45a0-8023-c9708c297dc6' },
      data: expect.objectContaining({
        kind: 'booking.pre_trip.needs_reschedule',
        href: '/cs/bookings?status=Needs+Reschedule&rescheduleBookingNo=BK-0070',
        createdAt: expect.any(Date),
      }),
    }));
    expect(tx.notificationRead.deleteMany).toHaveBeenCalledWith({
      where: { notificationId: 'f4f2c0f1-a3e0-45a0-8023-c9708c297dc6' },
    });
    expect(tx.notification.createMany).not.toHaveBeenCalled();
  });

  it('rejects a missing booking or a status that cannot enter rescheduling', async () => {
    const missing = setup();
    missing.tx.booking.findUnique.mockResolvedValue(null);
    await expect(missing.service.markPreTripNeedsReschedule(BOOKING, FAILED_INSPECTION, ACTOR))
      .rejects.toBeInstanceOf(NotFoundException);

    const completed = setup('Completed');
    await expect(completed.service.markPreTripNeedsReschedule(BOOKING, FAILED_INSPECTION, ACTOR))
      .rejects.toBeInstanceOf(ConflictException);
    expect(completed.tx.notification.createMany).not.toHaveBeenCalled();
  });
});
