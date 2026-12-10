import { BadRequestException, NotFoundException } from '@nestjs/common';
import { categoriesFor, mutedKinds } from './notification-categories';
import { NotificationsService } from './notifications.service';

/** Notification settings (spec bms/0077). */
const viewer = { userId: '11111111-1111-4111-8111-111111111111', roles: ['OPERATIONS'] };

function setup(muted: string[] = []) {
  const prisma = {
    notificationMute: {
      findMany: jest.fn().mockResolvedValue(muted.map((category) => ({ category }))),
      createMany: jest.fn(), deleteMany: jest.fn(),
    },
    notification: { findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) },
  };
  return { prisma, service: new NotificationsService(prisma as never) };
}

describe('Notification settings', () => {
  it('lists only the categories of the roles held', () => {
    const keys = categoriesFor(['OPERATIONS']).map((item) => item.key);
    expect(keys).toContain('needs_assignment');
    expect(keys).not.toContain('approval_requests');
  });

  it('never hides a required category, even if a row says so', () => {
    expect(mutedKinds(['needs_assignment', 'job_orders'])).toEqual(['joborder.ready']);
  });

  it('leaves muted kinds out of the bell list and its unread count', async () => {
    const { prisma, service } = setup(['job_orders']);
    await service.list(viewer);
    expect(prisma.notification.findMany.mock.calls[0][0].where.kind).toEqual({ notIn: ['joborder.ready'] });
    expect(prisma.notification.count.mock.calls[0][0].where.kind).toEqual({ notIn: ['joborder.ready'] });
  });

  it('leaves the mobile inbox alone', async () => {
    const { prisma, service } = setup(['job_orders']);
    await service.listMine(viewer);
    expect(prisma.notification.findMany.mock.calls[0][0].where.kind).toBeUndefined();
  });

  it('turns an optional category off', async () => {
    const { prisma, service } = setup();
    await service.setPreference(viewer, 'job_orders', false);
    expect(prisma.notificationMute.createMany).toHaveBeenCalledWith({ data: [{ userId: viewer.userId, category: 'job_orders' }], skipDuplicates: true });
  });

  it('refuses a required category and one of another role', async () => {
    const { service } = setup();
    await expect(service.setPreference(viewer, 'needs_assignment', false)).rejects.toThrow(BadRequestException);
    await expect(service.setPreference(viewer, 'approval_requests', false)).rejects.toThrow(NotFoundException);
  });
});
