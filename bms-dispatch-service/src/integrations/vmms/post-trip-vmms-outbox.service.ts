import {
  BadRequestException, ConflictException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma.service';
import { VmmsFlowF2Client } from './vmms-flow-f2.client';
import {
  FLOW_F_BATCH_SIZE as FLOW_F2_BATCH_SIZE,
  FLOW_F_FLUSH_MS as FLOW_F2_FLUSH_MS,
  FLOW_F_GIVE_UP_MS as FLOW_F2_GIVE_UP_MS,
  FLOW_F_LEASE_MS as FLOW_F2_LEASE_MS,
  flowFOutcome as flowF2Outcome,
  flowFRetryDelayMs as flowF2RetryDelayMs,
  isFlowFEvent as isFlowF2Event,
} from './pre-trip-vmms-outbox.service';

// Spec bms/0085: the post-trip event has the same shape and bounds as Flow F.1's, so it reuses that
// validator and retry policy. It has its own table, route, flag, and block reason.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const FLOW_F2_DISABLED_REASON = 'FLOW_F2_DELIVERY_DISABLED';

type ClaimedOutboxRow = {
  event_id: string;
  payload: unknown;
  attempts: number;
  first_tried_at: Date | null;
};

@Injectable()
export class PostTripVmmsOutboxService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PostTripVmmsOutboxService.name);
  private readonly enabled: boolean;
  private timer?: NodeJS.Timeout;
  private flushing = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly vmms: VmmsFlowF2Client,
    config: ConfigService,
  ) {
    this.enabled = config.get<boolean>('BMS_VMMS_FLOW_F2_ENABLED') === true;
  }

  onModuleInit() {
    if (!this.enabled) {
      this.logger.log('Flow F.2 VMMMS delivery is disabled; outbox candidates remain blocked');
      return;
    }
    this.timer = setInterval(() => void this.flush(), FLOW_F2_FLUSH_MS);
    this.timer.unref?.();
    void this.flush();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async retryFailed(bookingUuid: string, inspectionId: string) {
    if (!UUID.test(bookingUuid) || !UUID.test(inspectionId)) throw new BadRequestException('bookingUuid and inspectionId must be UUIDs');
    if (!this.enabled) throw new ConflictException('Flow F.2 VMMMS delivery is disabled');
    const inspection = await this.prisma.postTripInspection.findFirst({
      where: { id: inspectionId, bookingUuid, outcome: 'FAIL' },
      select: { id: true },
    });
    if (!inspection) throw new NotFoundException('Failed post-trip inspection not found');
    const reset = await this.prisma.postTripVmmsOutbox.updateMany({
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
    if (!reset.count) throw new ConflictException('Only a failed VMMMS handoff can be retried');
    await this.flush();
    return this.prisma.postTripVmmsOutbox.findUnique({ where: { inspectionId } });
  }

  async flush(now = new Date()) {
    if (!this.enabled || this.flushing) return;
    this.flushing = true;
    try {
      const candidates = await this.prisma.postTripVmmsOutbox.findMany({
        where: { status: 'BLOCKED', blockReason: FLOW_F2_DISABLED_REASON },
        orderBy: { createdAt: 'asc' },
        take: FLOW_F2_BATCH_SIZE,
        select: { eventId: true, payload: true },
      });
      for (const candidate of candidates) {
        if (!isFlowF2Event(candidate.payload, candidate.eventId)) {
          await this.prisma.postTripVmmsOutbox.updateMany({
            where: { eventId: candidate.eventId, status: 'BLOCKED' },
            data: { blockReason: 'INVALID_OR_INCOMPLETE_PAYLOAD' },
          });
          continue;
        }
        await this.prisma.postTripVmmsOutbox.updateMany({
          where: { eventId: candidate.eventId, status: 'BLOCKED', blockReason: FLOW_F2_DISABLED_REASON },
          data: { status: 'PENDING', blockReason: null, nextAttemptAt: now },
        });
      }

      const claimed = await this.prisma.$queryRaw<ClaimedOutboxRow[]>`
        UPDATE bms_post_trip_vmms_outbox SET locked_until = ${new Date(now.getTime() + FLOW_F2_LEASE_MS)}
        WHERE event_id IN (
          SELECT event_id FROM bms_post_trip_vmms_outbox
          WHERE status = 'PENDING' AND next_attempt_at <= ${now} AND (locked_until IS NULL OR locked_until < ${now})
          ORDER BY created_at LIMIT ${FLOW_F2_BATCH_SIZE} FOR UPDATE SKIP LOCKED
        )
        RETURNING event_id, payload, attempts, first_tried_at`;
      for (const row of claimed) await this.deliver(row, now);
    } catch (error) {
      this.logger.warn(`Flow F.2 VMMMS outbox could not be flushed: ${error instanceof Error ? error.message : 'unknown error'}`);
    } finally {
      this.flushing = false;
    }
  }

  private async deliver(row: ClaimedOutboxRow, now: Date) {
    if (!isFlowF2Event(row.payload, row.event_id)) {
      await this.prisma.postTripVmmsOutbox.updateMany({
        where: { eventId: row.event_id, status: 'PENDING' },
        data: { status: 'FAILED', lockedUntil: null, lastError: 'INVALID_OR_INCOMPLETE_PAYLOAD' },
      });
      return;
    }

    const answer = await this.vmms.send(row.event_id, row.payload);
    const attempts = row.attempts + 1;
    if (flowF2Outcome(answer.status) === 'DELIVERED') {
      await this.prisma.postTripVmmsOutbox.updateMany({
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
    const expired = now.getTime() - firstTriedAt.getTime() >= FLOW_F2_GIVE_UP_MS;
    const permanent = flowF2Outcome(answer.status) === 'FAILED';
    await this.prisma.postTripVmmsOutbox.updateMany({
      where: { eventId: row.event_id, status: 'PENDING' },
      data: {
        status: permanent || expired ? 'FAILED' : 'PENDING',
        attempts,
        firstTriedAt,
        nextAttemptAt: new Date(now.getTime() + flowF2RetryDelayMs(attempts)),
        lockedUntil: null,
        lastStatusCode: answer.status || null,
        lastError: (answer.error ?? 'VMMS_UNAVAILABLE').slice(0, 500),
      },
    });
  }
}
