import {
  BadRequestException, ConflictException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma.service';
import { VmmsFlowFClient } from './vmms-flow-f.client';

export const FLOW_F_FLUSH_MS = 5_000;
export const FLOW_F_LEASE_MS = 60_000;
export const FLOW_F_GIVE_UP_MS = 24 * 60 * 60_000;
export const FLOW_F_BATCH_SIZE = 25;

const RETRYABLE_STATUSES = new Set([401, 403, 408, 429]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SEVERITIES = new Set(['LOW', 'HIGH', 'CRITICAL']);

export type FlowFEvent = {
  eventId: string;
  inspectionId: string;
  tripId: string;
  vmmsVehicleId: string;
  checklistVersion: string;
  completedAt: string;
  failedItems: Array<{ itemCode: string; severity: 'LOW' | 'HIGH' | 'CRITICAL'; note?: string }>;
};

type ClaimedOutboxRow = {
  event_id: string;
  payload: unknown;
  attempts: number;
  first_tried_at: Date | null;
};

export const flowFOutcome = (status: number) =>
  status >= 200 && status < 300
    ? 'DELIVERED'
    : status === 0 || status >= 500 || RETRYABLE_STATUSES.has(status)
      ? 'RETRY'
      : 'FAILED';

export const flowFRetryDelayMs = (attempts: number) => Math.min(60 * 60_000, 30_000 * 2 ** Math.max(0, attempts - 1));

export function isFlowFEvent(value: unknown, expectedEventId?: string): value is FlowFEvent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const event = value as Record<string, unknown>;
  const allowedEventKeys = new Set(['eventId', 'inspectionId', 'tripId', 'vmmsVehicleId', 'checklistVersion', 'completedAt', 'failedItems']);
  if (Object.keys(event).some((key) => !allowedEventKeys.has(key))) return false;
  if (
    typeof event.eventId !== 'string' || !UUID.test(event.eventId) ||
    (expectedEventId !== undefined && event.eventId !== expectedEventId) ||
    typeof event.inspectionId !== 'string' || !UUID.test(event.inspectionId) ||
    typeof event.tripId !== 'string' || !UUID.test(event.tripId) ||
    typeof event.vmmsVehicleId !== 'string' || !UUID.test(event.vmmsVehicleId) ||
    typeof event.checklistVersion !== 'string' || !event.checklistVersion ||
    typeof event.completedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T.*Z$/.test(event.completedAt) ||
    !Array.isArray(event.failedItems) || event.failedItems.length < 1 || event.failedItems.length > 100
  ) return false;

  const itemCodes = new Set<string>();
  return event.failedItems.every((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const failed = item as Record<string, unknown>;
    const allowedItemKeys = new Set(['itemCode', 'severity', 'note']);
    if (Object.keys(failed).some((key) => !allowedItemKeys.has(key))) return false;
    if (
      typeof failed.itemCode !== 'string' || !failed.itemCode ||
      failed.itemCode.length > 80 || itemCodes.has(failed.itemCode) ||
      typeof failed.severity !== 'string' || !SEVERITIES.has(failed.severity) ||
      (failed.note !== undefined && (typeof failed.note !== 'string' || failed.note.length > 500))
    ) return false;
    itemCodes.add(failed.itemCode);
    return true;
  });
}

@Injectable()
export class PreTripVmmsOutboxService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PreTripVmmsOutboxService.name);
  private readonly enabled: boolean;
  private timer?: NodeJS.Timeout;
  private flushing = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly vmms: VmmsFlowFClient,
    config: ConfigService,
  ) {
    this.enabled = config.get<boolean>('BMS_VMMS_FLOW_F_ENABLED') === true;
  }

  onModuleInit() {
    if (!this.enabled) {
      this.logger.log('Flow F VMMS delivery is disabled; outbox candidates remain blocked');
      return;
    }
    this.timer = setInterval(() => void this.flush(), FLOW_F_FLUSH_MS);
    this.timer.unref?.();
    void this.flush();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async retryFailed(bookingUuid: string, inspectionId: string) {
    if (!UUID.test(bookingUuid) || !UUID.test(inspectionId)) throw new BadRequestException('bookingUuid and inspectionId must be UUIDs');
    if (!this.enabled) throw new ConflictException('Flow F VMMS delivery is disabled');
    const inspection = await this.prisma.preTripInspection.findFirst({
      where: { id: inspectionId, bookingUuid, outcome: 'FAIL' },
      select: { id: true },
    });
    if (!inspection) throw new NotFoundException('Failed inspection not found');
    const reset = await this.prisma.preTripVmmsOutbox.updateMany({
      where: { inspectionId, status: 'FAILED' },
      data: {
        status: 'PENDING',
        attempts: 0,
        firstTriedAt: null,
        nextAttemptAt: new Date(),
        lockedUntil: null,
        lastStatusCode: null,
        lastError: null,
        blockReason: null,
      },
    });
    if (!reset.count) throw new ConflictException('Only a failed VMMS handoff can be retried');
    await this.flush();
    return this.prisma.preTripVmmsOutbox.findUnique({ where: { inspectionId } });
  }

  async flush(now = new Date()) {
    if (!this.enabled || this.flushing) return;
    this.flushing = true;
    try {
      const candidates = await this.prisma.preTripVmmsOutbox.findMany({
        where: { status: 'BLOCKED', blockReason: 'FLOW_F_DELIVERY_DISABLED' },
        orderBy: { createdAt: 'asc' },
        take: FLOW_F_BATCH_SIZE,
        select: { eventId: true, payload: true },
      });
      for (const candidate of candidates) {
        if (!isFlowFEvent(candidate.payload, candidate.eventId)) {
          await this.prisma.preTripVmmsOutbox.updateMany({
            where: { eventId: candidate.eventId, status: 'BLOCKED' },
            data: { blockReason: 'INVALID_OR_INCOMPLETE_PAYLOAD' },
          });
          continue;
        }
        await this.prisma.preTripVmmsOutbox.updateMany({
          where: { eventId: candidate.eventId, status: 'BLOCKED', blockReason: 'FLOW_F_DELIVERY_DISABLED' },
          data: { status: 'PENDING', blockReason: null, nextAttemptAt: now },
        });
      }

      const claimed = await this.prisma.$queryRaw<ClaimedOutboxRow[]>`
        UPDATE bms_pre_trip_vmms_outbox SET locked_until = ${new Date(now.getTime() + FLOW_F_LEASE_MS)}
        WHERE event_id IN (
          SELECT event_id FROM bms_pre_trip_vmms_outbox
          WHERE status = 'PENDING' AND next_attempt_at <= ${now} AND (locked_until IS NULL OR locked_until < ${now})
          ORDER BY created_at LIMIT ${FLOW_F_BATCH_SIZE} FOR UPDATE SKIP LOCKED
        )
        RETURNING event_id, payload, attempts, first_tried_at`;
      for (const row of claimed) await this.deliver(row, now);
    } catch (error) {
      this.logger.warn(`Flow F VMMS outbox could not be flushed: ${error instanceof Error ? error.message : 'unknown error'}`);
    } finally {
      this.flushing = false;
    }
  }

  private async deliver(row: ClaimedOutboxRow, now: Date) {
    if (!isFlowFEvent(row.payload, row.event_id)) {
      await this.prisma.preTripVmmsOutbox.updateMany({
        where: { eventId: row.event_id, status: 'PENDING' },
        data: { status: 'FAILED', lockedUntil: null, lastError: 'INVALID_OR_INCOMPLETE_PAYLOAD' },
      });
      return;
    }

    const answer = await this.vmms.send(row.event_id, row.payload);
    const attempts = row.attempts + 1;
    if (flowFOutcome(answer.status) === 'DELIVERED') {
      await this.prisma.preTripVmmsOutbox.updateMany({
        where: { eventId: row.event_id, status: 'PENDING' },
        data: {
          status: 'DELIVERED',
          attempts,
          firstTriedAt: row.first_tried_at ?? now,
          deliveredAt: now,
          lockedUntil: null,
          lastStatusCode: answer.status,
          lastError: null,
        },
      });
      return;
    }

    const firstTriedAt = row.first_tried_at ?? now;
    const expired = now.getTime() - firstTriedAt.getTime() >= FLOW_F_GIVE_UP_MS;
    const permanent = flowFOutcome(answer.status) === 'FAILED';
    await this.prisma.preTripVmmsOutbox.updateMany({
      where: { eventId: row.event_id, status: 'PENDING' },
      data: {
        status: permanent || expired ? 'FAILED' : 'PENDING',
        attempts,
        firstTriedAt,
        nextAttemptAt: new Date(now.getTime() + flowFRetryDelayMs(attempts)),
        lockedUntil: null,
        lastStatusCode: answer.status || null,
        lastError: (answer.error ?? 'VMMS_UNAVAILABLE').slice(0, 500),
      },
    });
  }
}
