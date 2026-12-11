import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from './prisma.service';
import { outboxDelayMs } from './notifications/notification-outbox';

export const ARCHIVE_SWEEP_MS = 60_000;
const ENQUEUE_BATCH = 100;
const DELIVERY_BATCH = 100;
const LEASE_MS = 60_000;

type ClaimedArchive = { id: string; bookingUuid: string; businessDate: string; attempts: number };

class ArchiveDeliveryError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
  get permanent() { return this.status === 400 || this.status === 409; }
}

function manilaParts(now: Date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Manila', hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).formatToParts(now);
  return Object.fromEntries(parts.filter((part) => part.type !== 'literal').map((part) => [part.type, part.value]));
}

function previousDay(date: string) {
  return new Date(`${date}T00:00:00.000Z`).getTime() - 86_400_000;
}

function nextDay(date: string) {
  return new Date(`${date}T00:00:00.000Z`).getTime() + 86_400_000;
}

function serviceDateKey(value: string) {
  const date = value.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const parsed = new Date(`${date}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date ? date : null;
}

/** Before 23:59, process through yesterday; at/after 23:59, include today's service date. */
export function archiveCutoffDate(now = new Date()) {
  const parts = manilaParts(now);
  const today = `${parts.year}-${parts.month}-${parts.day}`;
  if (parts.hour === '23' && parts.minute === '59') return today;
  return new Date(previousDay(today)).toISOString().slice(0, 10);
}

@Injectable()
export class BookingArchiveOutbox implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BookingArchiveOutbox.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(private readonly prisma: PrismaService) {}

  onModuleInit() {
    this.timer = setInterval(() => void this.sweep(), ARCHIVE_SWEEP_MS);
    this.timer.unref?.();
    void this.sweep();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async sweep(now = new Date()) {
    if (this.running) return;
    this.running = true;
    try {
      await this.enqueueEligible(archiveCutoffDate(now));
      await this.flush(now);
    } catch (error) {
      this.logger.error(`End-of-day archive sweep failed: ${error instanceof Error ? error.message : 'unknown error'}`);
    } finally {
      this.running = false;
    }
  }

  private async enqueueEligible(cutoff: string) {
    const before = new Date(nextDay(cutoff)).toISOString().slice(0, 10);
    const candidates = await this.prisma.workOutcome.findMany({
      where: { status: 'COMPLETED', finalized: true, archiveQueued: false, serviceDate: { lt: before } },
      select: { bookingUuid: true, serviceDate: true },
      orderBy: [{ serviceDate: 'asc' }, { bookingUuid: 'asc' }],
      take: ENQUEUE_BATCH,
    });

    for (const candidate of candidates) {
      const businessDate = serviceDateKey(candidate.serviceDate);
      if (!businessDate || businessDate > cutoff) {
        this.logger.error('End-of-day archive skipped a completed record with an invalid or future service date');
        continue;
      }
      await this.prisma.$transaction(async (tx) => {
        const claimed = await tx.workOutcome.updateMany({
          where: {
            bookingUuid: candidate.bookingUuid,
            status: 'COMPLETED',
            finalized: true,
            archiveQueued: false,
            serviceDate: { lt: before },
          },
          data: { archiveQueued: true },
        });
        if (claimed.count !== 1) return;
        await tx.bookingArchiveOutbox.create({
          data: { bookingUuid: candidate.bookingUuid, businessDate },
        });
      });
    }
  }

  async flush(now = new Date()) {
    const claimed = await this.prisma.$queryRaw<ClaimedArchive[]>(Prisma.sql`
      UPDATE bms_booking_archive_outbox SET locked_until = ${new Date(now.getTime() + LEASE_MS)}
      WHERE id IN (
        SELECT id FROM bms_booking_archive_outbox
        WHERE status = 'PENDING' AND next_attempt_at <= ${now} AND (locked_until IS NULL OR locked_until < ${now})
        ORDER BY created_at LIMIT ${DELIVERY_BATCH} FOR UPDATE SKIP LOCKED
      )
      RETURNING id::text AS id, booking_uuid::text AS "bookingUuid", business_date AS "businessDate", attempts`);
    if (!claimed.length) return;

    try {
      await this.post(claimed);
      await this.prisma.bookingArchiveOutbox.updateMany({
        where: { id: { in: claimed.map((row) => row.id) }, status: 'PENDING' },
        data: { status: 'DELIVERED', attempts: { increment: 1 }, archivedAt: now, lockedUntil: null, lastError: null },
      });
    } catch (error) {
      const deliveryError = error instanceof ArchiveDeliveryError ? error : new ArchiveDeliveryError(0, 'Unexpected archive delivery failure');
      const attempts = Math.max(...claimed.map((row) => row.attempts)) + 1;
      const permanent = deliveryError.permanent;
      await this.prisma.bookingArchiveOutbox.updateMany({
        where: { id: { in: claimed.map((row) => row.id) }, status: 'PENDING' },
        data: {
          status: permanent ? 'FAILED' : 'PENDING',
          attempts,
          nextAttemptAt: new Date(now.getTime() + outboxDelayMs(attempts)),
          lockedUntil: null,
          lastError: permanent ? 'Booking service refused the archive batch' : 'Booking service is temporarily unavailable',
        },
      });
      if (permanent) this.logger.error(`End-of-day archive batch was refused (HTTP ${deliveryError.status})`);
      else this.logger.warn(`End-of-day archive delivery will retry (HTTP ${deliveryError.status || 'unavailable'})`);
    }
  }

  private async post(rows: ClaimedArchive[]) {
    const key = process.env.BMS_INTERNAL_SERVICE_KEY;
    if (!key || key.length < 32) throw new ArchiveDeliveryError(0, 'Internal service identity is not configured');
    const root = process.env.BOOKING_API_URL || 'http://127.0.0.1:3021';
    let response: Response;
    try {
      response = await fetch(new URL('/internal/booking/archive', root), {
        method: 'POST',
        headers: { 'x-bms-service-key': key, 'content-type': 'application/json' },
        body: JSON.stringify({ bookings: rows.map(({ bookingUuid, businessDate }) => ({ id: bookingUuid, businessDate })) }),
        signal: AbortSignal.timeout(8000),
      });
    } catch {
      throw new ArchiveDeliveryError(0, 'Booking service unavailable');
    }
    if (!response.ok) throw new ArchiveDeliveryError(response.status, 'Booking service refused the archive batch');
    let result: { archived?: unknown; alreadyArchived?: unknown };
    try {
      result = await response.json() as { archived?: unknown; alreadyArchived?: unknown };
    } catch {
      throw new ArchiveDeliveryError(502, 'Booking service returned an invalid archive response');
    }
    const completed = new Set([
      ...(Array.isArray(result.archived) ? result.archived : []),
      ...(Array.isArray(result.alreadyArchived) ? result.alreadyArchived : []),
    ]);
    if (rows.some((row) => !completed.has(row.bookingUuid))) {
      throw new ArchiveDeliveryError(502, 'Booking service returned an incomplete archive response');
    }
  }
}
