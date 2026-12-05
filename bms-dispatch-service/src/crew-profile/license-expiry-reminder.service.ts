import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { queueNotifications } from '../notifications/notification-outbox';
import { manilaToday } from '../crew-leave/crew-leave.service';

const SCAN_MS = 60 * 60 * 1000;
const REMINDER_DAYS = 30;
const REPEAT_DAYS = 7;
const DAY_MS = 86_400_000;

function daysUntil(today: string, expiry: Date) {
  return Math.round((Date.parse(`${expiry.toISOString().slice(0, 10)}T00:00:00.000Z`) -
    Date.parse(`${today}T00:00:00.000Z`)) / DAY_MS);
}

function dateOnly(date: Date) {
  return date.toISOString().slice(0, 10);
}

@Injectable()
export class LicenseExpiryReminderService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(LicenseExpiryReminderService.name);
  private timer?: NodeJS.Timeout;
  private scanning = false;

  constructor(private readonly prisma: PrismaService) {}

  onModuleInit() {
    this.timer = setInterval(() => void this.run(), SCAN_MS);
    this.timer.unref?.();
    void this.run();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  private async run() {
    if (this.scanning) return;
    this.scanning = true;
    try {
      await this.scan();
    } catch (error) {
      this.logger.error(`License expiry reminders could not be processed: ${error instanceof Error ? error.message : 'unknown error'}`);
    } finally {
      this.scanning = false;
    }
  }

  /** Sends at most one reminder per driver per seven days, then one notice after expiry. */
  async scan(now = new Date()) {
    const drivers = await this.prisma.driver.findMany({
      where: { isActive: true, deletedAt: null, userId: { not: null }, licenseExpiry: { not: null } },
      select: { id: true },
    });
    const today = manilaToday();
    let sent = 0;
    for (const { id } of drivers) sent += await this.processDriver(id, today, now);
    return sent;
  }

  private async processDriver(driverId: string, today: string, now: Date) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`license-renewal:${driverId}`}, 0))`;
      const driver = await tx.driver.findFirst({
        where: { id: driverId, isActive: true, deletedAt: null, userId: { not: null }, licenseExpiry: { not: null } },
        select: { id: true, userId: true, licenseExpiry: true },
      });
      if (!driver?.userId || !driver.licenseExpiry) return 0;

      const expiry = dateOnly(driver.licenseExpiry);
      const days = daysUntil(today, driver.licenseExpiry);
      const reminder = await tx.driverLicenseReminder.upsert({
        where: { driverId_licenseExpiry: { driverId, licenseExpiry: driver.licenseExpiry } },
        create: { driverId, licenseExpiry: driver.licenseExpiry },
        update: {},
      });

      if (days < 0) {
        if (reminder.expiredNoticeSentAt) return 0;
        await queueNotifications(tx, [{
          dedupeKey: `driver.license-expiry:${driverId}:${expiry}:expired`,
          userId: driver.userId,
          kind: 'driver.license_expired',
          title: 'Your driver license has expired',
          message: `Your license expired on ${expiry}. Renew it and submit the new expiry date for Admin approval.`,
        }]);
        await tx.driverLicenseReminder.update({
          where: { id: reminder.id },
          data: { expiredNoticeSentAt: now, nextReminderAt: null },
        });
        return 1;
      }

      if (days > REMINDER_DAYS || (reminder.nextReminderAt && reminder.nextReminderAt > now)) return 0;
      await queueNotifications(tx, [{
        dedupeKey: `driver.license-expiry:${driverId}:${expiry}:reminder:${reminder.nextReminderAt?.toISOString() ?? 'initial'}`,
        userId: driver.userId,
        kind: 'driver.license_expiring',
        title: 'Your driver license is nearing expiry',
        message: `Your license expires on ${expiry}. Renew it and submit the new expiry date for Admin approval.`,
      }]);
      await tx.driverLicenseReminder.update({
        where: { id: reminder.id },
        data: { nextReminderAt: new Date(now.getTime() + REPEAT_DAYS * DAY_MS) },
      });
      return 1;
    });
  }
}
