import {
  ConflictException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, type FlowDOdometerOutbox } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../prisma.service';
import { VmmsFlowDClient } from './trip-odometer-vmms.client';

export const FLOW_D_FLUSH_MS = 5_000;
export const FLOW_D_LEASE_MS = 60_000;
export const FLOW_D_GIVE_UP_MS = 24 * 60 * 60_000;
export const FLOW_D_BATCH_SIZE = 25;

const RETRYABLE_STATUSES = new Set([401, 403, 408, 429]);
const MAX_VMMS_ODOMETER_KM = 2_147_483_647;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type FlowDOdometerEvent = {
  eventId: string;
  tripId: string;
  vmmsVehicleId: string;
  odometerKm: number;
  completedAt: string;
};

type ClaimedOutboxRow = {
  event_id: string;
  payload: unknown;
  attempts: number;
  first_tried_at: Date | null;
};

type FinalizedOdometer = {
  bookingUuid: string;
  expectedVmmsVehicleId: string | null;
  tripContext: { tripId: string; vmmsVehicleId: string } | null;
  tripContextError: string | null;
  odometerKm: number | null;
  completedAt: Date | null;
};

export const flowDOutcome = (status: number) =>
  status >= 200 && status < 300
    ? 'DELIVERED'
    : status === 0 || status >= 500 || RETRYABLE_STATUSES.has(status)
      ? 'RETRY'
      : 'FAILED';

export const flowDRetryDelayMs = (attempts: number) =>
  Math.min(60 * 60_000, 30_000 * 2 ** Math.max(0, attempts - 1));

export function isFlowDOdometerEvent(value: unknown, expectedEventId?: string): value is FlowDOdometerEvent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const event = value as Record<string, unknown>;
  const allowedKeys = new Set(['eventId', 'tripId', 'vmmsVehicleId', 'odometerKm', 'completedAt']);
  if (Object.keys(event).some((key) => !allowedKeys.has(key))) return false;
  return typeof event.eventId === 'string' && UUID.test(event.eventId) &&
    (expectedEventId === undefined || event.eventId === expectedEventId) &&
    typeof event.tripId === 'string' && UUID.test(event.tripId) &&
    typeof event.vmmsVehicleId === 'string' && UUID.test(event.vmmsVehicleId) &&
    typeof event.odometerKm === 'number' && Number.isSafeInteger(event.odometerKm) &&
    event.odometerKm > 0 && event.odometerKm <= MAX_VMMS_ODOMETER_KM &&
    typeof event.completedAt === 'string' && /^\d{4}-\d{2}-\d{2}T.*Z$/.test(event.completedAt) &&
    Number.isFinite(Date.parse(event.completedAt));
}

@Injectable()
export class TripOdometerVmmsOutboxService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TripOdometerVmmsOutboxService.name);
  private readonly enabled: boolean;
  private timer?: NodeJS.Timeout;
  private flushing = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly vmms: VmmsFlowDClient,
    config: ConfigService,
  ) {
    this.enabled = config.get<boolean>('BMS_VMMS_FLOW_D_ENABLED') === true;
  }

  onModuleInit() {
    if (!this.enabled) {
      this.logger.log('Flow D VMMMS delivery is disabled; outbox candidates remain blocked');
      return;
    }
    this.timer = setInterval(() => void this.flush(), FLOW_D_FLUSH_MS);
    this.timer.unref?.();
    void this.flush();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  isDeliveryEnabled() {
    return this.enabled;
  }

  async createForFinalization(tx: Prisma.TransactionClient, input: FinalizedOdometer): Promise<FlowDOdometerOutbox> {
    const eventId = randomUUID();
    const context = input.tripContext;
    const payload = {
      eventId,
      tripId: context?.tripId ?? null,
      vmmsVehicleId: context?.vmmsVehicleId ?? null,
      odometerKm: input.odometerKm,
      completedAt: input.completedAt?.toISOString() ?? null,
    };

    let blockReason = input.tripContextError;
    if (!blockReason && (
      !Number.isSafeInteger(input.odometerKm) ||
      input.odometerKm === null ||
      input.odometerKm <= 0 ||
      input.odometerKm > MAX_VMMS_ODOMETER_KM
    )) {
      blockReason = 'INVALID_ODOMETER_READING';
    }
    if (!blockReason && !input.completedAt) blockReason = 'MISSING_DRIVER_SUBMIT_TIME';
    if (!blockReason && !context) blockReason = 'TRIP_CONTEXT_MISSING';
    if (!blockReason && !input.expectedVmmsVehicleId) blockReason = 'SUBMISSION_VEHICLE_MISSING';
    if (!blockReason && context?.vmmsVehicleId !== input.expectedVmmsVehicleId) blockReason = 'TRIP_VEHICLE_MISMATCH';
    if (!blockReason && !isFlowDOdometerEvent(payload, eventId)) blockReason = 'INVALID_OR_INCOMPLETE_PAYLOAD';

    return tx.flowDOdometerOutbox.create({
      data: {
        eventId,
        bookingUuid: input.bookingUuid,
        tripId: context?.tripId ?? null,
        vmmsVehicleId: context?.vmmsVehicleId ?? null,
        payload: payload as Prisma.InputJsonValue,
        status: blockReason ? 'BLOCKED' : this.enabled ? 'PENDING' : 'BLOCKED',
        blockReason: blockReason ?? (this.enabled ? null : 'FLOW_D_DELIVERY_DISABLED'),
      },
    });
  }

  async retryFailed(bookingUuid: string) {
    if (!UUID.test(bookingUuid)) throw new NotFoundException('Post-service record not found');
    if (!this.enabled) throw new ConflictException('Flow D VMMMS delivery is disabled');
    const outcome = await this.prisma.workOutcome.findUnique({
      where: { bookingUuid },
      select: { flowDEligible: true },
    });
    if (!outcome?.flowDEligible) throw new NotFoundException('Flow D handoff not found');
    const reset = await this.prisma.flowDOdometerOutbox.updateMany({
      where: { bookingUuid, status: 'FAILED' },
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
    if (!reset.count) throw new ConflictException('Only a failed Flow D handoff can be retried');
    await this.flush();
    return this.prisma.flowDOdometerOutbox.findUnique({ where: { bookingUuid } });
  }

  async flush(now = new Date()) {
    if (!this.enabled || this.flushing) return;
    this.flushing = true;
    try {
      const candidates = await this.prisma.flowDOdometerOutbox.findMany({
        where: { status: 'BLOCKED', blockReason: 'FLOW_D_DELIVERY_DISABLED' },
        orderBy: { createdAt: 'asc' },
        take: FLOW_D_BATCH_SIZE,
        select: { eventId: true, payload: true },
      });
      for (const candidate of candidates) {
        if (!isFlowDOdometerEvent(candidate.payload, candidate.eventId)) {
          await this.prisma.flowDOdometerOutbox.updateMany({
            where: { eventId: candidate.eventId, status: 'BLOCKED' },
            data: { blockReason: 'INVALID_OR_INCOMPLETE_PAYLOAD' },
          });
          continue;
        }
        await this.prisma.flowDOdometerOutbox.updateMany({
          where: { eventId: candidate.eventId, status: 'BLOCKED', blockReason: 'FLOW_D_DELIVERY_DISABLED' },
          data: { status: 'PENDING', blockReason: null, nextAttemptAt: now },
        });
      }

      const claimed = await this.prisma.$queryRaw<ClaimedOutboxRow[]>`
        UPDATE bms_trip_odometer_vmms_outbox SET locked_until = ${new Date(now.getTime() + FLOW_D_LEASE_MS)}
        WHERE event_id IN (
          SELECT event_id FROM bms_trip_odometer_vmms_outbox
          WHERE status = 'PENDING' AND next_attempt_at <= ${now} AND (locked_until IS NULL OR locked_until < ${now})
          ORDER BY created_at LIMIT ${FLOW_D_BATCH_SIZE} FOR UPDATE SKIP LOCKED
        )
        RETURNING event_id, payload, attempts, first_tried_at`;
      for (const row of claimed) await this.deliver(row, now);
    } catch (error) {
      this.logger.warn(`Flow D VMMMS outbox could not be flushed: ${error instanceof Error ? error.message : 'unknown error'}`);
    } finally {
      this.flushing = false;
    }
  }

  private async deliver(row: ClaimedOutboxRow, now: Date) {
    if (!isFlowDOdometerEvent(row.payload, row.event_id)) {
      await this.prisma.flowDOdometerOutbox.updateMany({
        where: { eventId: row.event_id, status: 'PENDING' },
        data: { status: 'FAILED', lockedUntil: null, lastError: 'INVALID_OR_INCOMPLETE_PAYLOAD' },
      });
      return;
    }

    const answer = await this.vmms.send(row.event_id, row.payload);
    const attempts = row.attempts + 1;
    if (flowDOutcome(answer.status) === 'DELIVERED') {
      await this.prisma.flowDOdometerOutbox.updateMany({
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
    const expired = now.getTime() - firstTriedAt.getTime() >= FLOW_D_GIVE_UP_MS;
    const permanent = flowDOutcome(answer.status) === 'FAILED';
    await this.prisma.flowDOdometerOutbox.updateMany({
      where: { eventId: row.event_id, status: 'PENDING' },
      data: {
        status: permanent || expired ? 'FAILED' : 'PENDING',
        attempts,
        firstTriedAt,
        nextAttemptAt: new Date(now.getTime() + flowDRetryDelayMs(attempts)),
        lockedUntil: null,
        lastStatusCode: answer.status || null,
        lastError: (answer.error ?? 'VMMS_UNAVAILABLE').slice(0, 500),
      },
    });
  }
}
