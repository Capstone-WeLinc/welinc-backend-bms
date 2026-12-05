import { LicenseExpiryReminderService } from './license-expiry-reminder.service';
import { manilaToday } from '../crew-leave/crew-leave.service';

const DRIVER_ID = '44444444-4444-4444-8444-444444444444';
const DRIVER_USER = '11111111-1111-4111-8111-111111111111';
const DAY_MS = 86_400_000;

function setup(expiry: Date) {
  let reminder = { id: 'reminder-id', driverId: DRIVER_ID, licenseExpiry: expiry, nextReminderAt: null as Date | null, expiredNoticeSentAt: null as Date | null };
  const createMany = jest.fn(async () => ({ count: 1 }));
  const tx = {
    $executeRaw: jest.fn(async () => 1),
    driver: {
      findFirst: jest.fn(async () => ({ id: DRIVER_ID, userId: DRIVER_USER, licenseExpiry: expiry })),
    },
    driverLicenseReminder: {
      upsert: jest.fn(async () => reminder),
      update: jest.fn(async ({ data }) => { reminder = { ...reminder, ...data }; return reminder; }),
    },
    notificationOutbox: { createMany },
  };
  const prisma = {
    driver: { findMany: jest.fn(async () => [{ id: DRIVER_ID }]) },
    $transaction: jest.fn(async (callback) => callback(tx)),
  };
  return { service: new LicenseExpiryReminderService(prisma as never), tx, createMany, getReminder: () => reminder };
}

describe('LicenseExpiryReminderService', () => {
  it('sends one direct-user reminder in the 30-day window, repeating no more than weekly', async () => {
    const today = manilaToday();
    const expiry = new Date(Date.parse(`${today}T00:00:00.000Z`) + 7 * DAY_MS);
    const { service, createMany, getReminder } = setup(expiry);
    const now = new Date('2026-12-05T04:00:00.000Z');

    expect(await service.scan(now)).toBe(1);
    expect(await service.scan(now)).toBe(0);
    expect(createMany).toHaveBeenCalledTimes(1);
    expect(createMany.mock.calls[0][0].data[0].payload).toMatchObject({
      userId: DRIVER_USER,
      kind: 'driver.license_expiring',
    });
    expect(getReminder().nextReminderAt?.getTime()).toBe(now.getTime() + 7 * DAY_MS);
  });

  it('sends a separate expired notice exactly once after the expiry date', async () => {
    const today = manilaToday();
    const expiry = new Date(Date.parse(`${today}T00:00:00.000Z`) - DAY_MS);
    const { service, createMany, getReminder } = setup(expiry);
    const now = new Date('2026-12-05T04:00:00.000Z');

    expect(await service.scan(now)).toBe(1);
    expect(await service.scan(now)).toBe(0);
    expect(createMany).toHaveBeenCalledTimes(1);
    expect(createMany.mock.calls[0][0].data[0].payload).toMatchObject({
      userId: DRIVER_USER,
      kind: 'driver.license_expired',
    });
    expect(getReminder().expiredNoticeSentAt).toEqual(now);
  });

  it('does not send a reminder more than 30 days before expiry', async () => {
    const today = manilaToday();
    const expiry = new Date(Date.parse(`${today}T00:00:00.000Z`) + 31 * DAY_MS);
    const { service, createMany } = setup(expiry);

    expect(await service.scan(new Date())).toBe(0);
    expect(createMany).not.toHaveBeenCalled();
  });

  it('does not scan or notify drivers without a recorded license expiry', async () => {
    const createMany = jest.fn();
    const prisma = {
      driver: { findMany: jest.fn(async () => []) },
      $transaction: jest.fn(),
    };
    const service = new LicenseExpiryReminderService(prisma as never);

    expect(await service.scan(new Date())).toBe(0);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(createMany).not.toHaveBeenCalled();
  });
});
