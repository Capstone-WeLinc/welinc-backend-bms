import {
  ConflictException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, type FlowEUtilizationOutbox } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../prisma.service';
import { BookingClient } from '../../booking-client.service';
import { VmmsFlowEClient } from './utilization-vmms.client';

export const FLOW_E_FLUSH_MS = 5_000;
export const FLOW_E_LEASE_MS = 60_000;
export const FLOW_E_GIVE_UP_MS = 24 * 60 * 60_000;
export const FLOW_E_BATCH_SIZE = 25;

const RETRYABLE_STATUSES = new Set([401, 403, 408, 429]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_SUMMARY_TRIPS = 1_000;
const MAX_TOTAL_DISTANCE_KM = 9_999_999_999.999;
const DISTANCE_LOOKUP_CONCURRENCY = 5;

export type FlowEUtilizationEvent = {
  eventId: string;
  summaryId: string;
  revision: number;
  vmmsVehicleId: string;
  periodStart: string;
  periodEnd: string;
  completedTripCount: number;
  totalDistanceKm: number;
  generatedAt: string;
};

type ClaimedOutboxRow = {
  event_id: string;
  payload: unknown;
  attempts: number;
  first_tried_at: Date | null;
};

export const flowEOutcome = (status: number) =>
  status >= 200 && status < 300
    ? 'DELIVERED'
    : status === 0 || status >= 500 || RETRYABLE_STATUSES.has(status)
      ? 'RETRY'
      : 'FAILED';

export const flowERetryDelayMs = (attempts: number) =>
  Math.min(60 * 60_000, 30_000 * 2 ** Math.max(0, attempts - 1));

export function validDay(value: string) {
  if (!DAY.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function validMonthlyPeriod(periodStart: string, periodEnd: string) {
  if (!validDay(periodStart) || !validDay(periodEnd)) return false;
  const start = new Date(`${periodStart}T00:00:00.000Z`);
  const end = new Date(`${periodEnd}T00:00:00.000Z`);
  if (start.getUTCDate() !== 1 || start.getUTCFullYear() !== end.getUTCFullYear() ||
      start.getUTCMonth() !== end.getUTCMonth()) return false;
  const lastDay = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() + 1, 0));
  return end.getUTCDate() === lastDay.getUTCDate();
}

export function manilaPeriodBounds(periodStart: string, periodEnd: string) {
  const [startYear, startMonth, startDay] = periodStart.split('-').map(Number);
  const [endYear, endMonth, endDay] = periodEnd.split('-').map(Number);
  const start = new Date(Date.UTC(startYear, startMonth - 1, startDay) - 8 * 60 * 60_000);
  const endExclusive = new Date(Date.UTC(endYear, endMonth - 1, endDay + 1) - 8 * 60 * 60_000);
  return { start, endExclusive };
}

type EligibleTrip = { bookingUuid: string; vmmsVehicleId: string; submittedAt: Date };
type TripDistanceResult = { distanceKm: number | null; blockReason: string | null };

export function isFlowEUtilizationEvent(value: unknown, expectedEventId?: string): value is FlowEUtilizationEvent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const event = value as Record<string, unknown>;
  const allowedKeys = new Set(['eventId', 'summaryId', 'revision', 'vmmsVehicleId', 'periodStart', 'periodEnd',
    'completedTripCount', 'totalDistanceKm', 'generatedAt']);
  if (Object.keys(event).some((key) => !allowedKeys.has(key))) return false;
  return typeof event.eventId === 'string' && UUID.test(event.eventId) &&
    (expectedEventId === undefined || event.eventId === expectedEventId) &&
    typeof event.summaryId === 'string' && UUID.test(event.summaryId) &&
    typeof event.revision === 'number' && Number.isSafeInteger(event.revision) && event.revision >= 1 &&
    typeof event.vmmsVehicleId === 'string' && UUID.test(event.vmmsVehicleId) &&
    typeof event.periodStart === 'string' && typeof event.periodEnd === 'string' &&
    validMonthlyPeriod(event.periodStart, event.periodEnd) &&
    typeof event.completedTripCount === 'number' && Number.isSafeInteger(event.completedTripCount) && event.completedTripCount >= 0 &&
    typeof event.totalDistanceKm === 'number' && Number.isFinite(event.totalDistanceKm) &&
    event.totalDistanceKm >= 0 && event.totalDistanceKm <= MAX_TOTAL_DISTANCE_KM &&
    typeof event.generatedAt === 'string' && /^\d{4}-\d{2}-\d{2}T.*Z$/.test(event.generatedAt) &&
    Number.isFinite(Date.parse(event.generatedAt));
}

@Injectable()
export class UtilizationVmmsOutboxService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(UtilizationVmmsOutboxService.name);
  private readonly enabled: boolean;
  private timer?: NodeJS.Timeout;
  private flushing = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly bookings: BookingClient,
    private readonly vmms: VmmsFlowEClient,
    config: ConfigService,
  ) {
    this.enabled = config.get<boolean>('BMS_VMMS_FLOW_E_ENABLED') === true;
  }

  onModuleInit() {
    if (!this.enabled) {
      this.logger.log('Flow E VMMS delivery is disabled; summaries remain blocked');
      return;
    }
    this.timer = setInterval(() => void this.flush(), FLOW_E_FLUSH_MS);
    this.timer.unref?.();
    void this.flush();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  isDeliveryEnabled() {
    return this.enabled;
  }

  async generate(vmmsVehicleId: string, periodStart: string, periodEnd: string): Promise<FlowEUtilizationOutbox> {
    if (!UUID.test(vmmsVehicleId)) throw new ConflictException('Invalid VMMS vehicle ID');
    if (!validMonthlyPeriod(periodStart, periodEnd)) {
      throw new ConflictException('Flow E periods must be complete Manila calendar months');
    }

    const bounds = manilaPeriodBounds(periodStart, periodEnd);
    const completed = await this.prisma.workOutcome.findMany({
      where: {
        status: 'COMPLETED',
        finalized: true,
        reportedVmmsVehicleId: vmmsVehicleId,
        submittedAt: { gte: bounds.start, lt: bounds.endExclusive },
      },
      orderBy: [{ submittedAt: 'asc' }, { bookingUuid: 'asc' }],
      take: MAX_SUMMARY_TRIPS + 1,
      select: { bookingUuid: true, reportedVmmsVehicleId: true, submittedAt: true },
    });
    if (completed.length > MAX_SUMMARY_TRIPS) {
      throw new ConflictException(`A utilization period cannot exceed ${MAX_SUMMARY_TRIPS} completed trips`);
    }
    const uniqueTrips = completed.flatMap((row): EligibleTrip[] =>
      row.submittedAt && row.reportedVmmsVehicleId
        ? [{ bookingUuid: row.bookingUuid, vmmsVehicleId: row.reportedVmmsVehicleId, submittedAt: row.submittedAt }]
        : []);
    let totalDistanceKm = 0;
    let distanceSourceError: string | null = null;
    const results: TripDistanceResult[] = new Array(uniqueTrips.length);
    let nextTrip = 0;
    const workers = Array.from({ length: Math.min(DISTANCE_LOOKUP_CONCURRENCY, uniqueTrips.length) }, async () => {
      while (nextTrip < uniqueTrips.length) {
        const index = nextTrip++;
        results[index] = await this.getOrCaptureTripDistance(uniqueTrips[index]);
      }
    });
    await Promise.all(workers);
    for (const result of results) {
      if (result.blockReason) distanceSourceError ??= result.blockReason;
      if (result.distanceKm !== null) totalDistanceKm += result.distanceKm;
    }
    totalDistanceKm = Math.round(totalDistanceKm * 1000) / 1000;
    if (totalDistanceKm > MAX_TOTAL_DISTANCE_KM) distanceSourceError ??= 'INVALID_DISTANCE_SOURCE';

    return this.prisma.$transaction(async (tx) => {
      const latest = await tx.flowEUtilizationOutbox.findFirst({
        where: { vmmsVehicleId, periodStart, periodEnd },
        orderBy: { revision: 'desc' },
      });
      const summaryId = latest?.summaryId ?? randomUUID();
      const revision = (latest?.revision ?? 0) + 1;
      const count = uniqueTrips.length;

      if (latest) {
        const latestDistance = latest.totalDistanceKm === null
          ? null
          : Number(latest.totalDistanceKm.toString());
        if (latest.completedTripCount === count && latestDistance === null &&
            latest.blockReason === distanceSourceError && distanceSourceError !== null) {
          return latest;
        }
        if (latest.completedTripCount === count && latestDistance !== null && latestDistance === totalDistanceKm &&
            distanceSourceError === null) {
          return latest;
        }
      }

      const eventId = randomUUID();
      const generatedAt = new Date();
      const payload: Record<string, unknown> = distanceSourceError
        ? {
            eventId, summaryId, revision, vmmsVehicleId, periodStart, periodEnd,
            completedTripCount: count, totalDistanceKm: null, generatedAt: generatedAt.toISOString(),
          }
        : {
            eventId, summaryId, revision, vmmsVehicleId, periodStart, periodEnd,
            completedTripCount: count, totalDistanceKm, generatedAt: generatedAt.toISOString(),
          };
      const blockReason = distanceSourceError
        ? distanceSourceError
        : this.enabled
          ? null
          : 'FLOW_E_DELIVERY_DISABLED';

      if (!distanceSourceError && !isFlowEUtilizationEvent(payload, eventId)) {
        throw new ConflictException('INVALID_OR_INCOMPLETE_PAYLOAD');
      }

      return tx.flowEUtilizationOutbox.create({
        data: {
          eventId,
          summaryId,
          revision,
          vmmsVehicleId,
          periodStart,
          periodEnd,
          completedTripCount: count,
          totalDistanceKm: distanceSourceError ? null : totalDistanceKm,
          payload: payload as Prisma.InputJsonValue,
          status: blockReason ? 'BLOCKED' : 'PENDING',
          blockReason,
        },
      });
    });
  }

  private async getOrCaptureTripDistance(trip: EligibleTrip): Promise<TripDistanceResult> {
    const where = {
      bookingUuid_vmmsVehicleId: {
        bookingUuid: trip.bookingUuid,
        vmmsVehicleId: trip.vmmsVehicleId,
      },
    };
    if (!UUID.test(trip.vmmsVehicleId)) return { distanceKm: null, blockReason: 'DISTANCE_SOURCE_MISSING' };

    const existing = await this.prisma.flowETripDistanceSnapshot.findUnique({ where });
    if (existing) return { distanceKm: Number(existing.distanceKm.toString()), blockReason: null };

    let booking;
    try {
      booking = await this.bookings.resolve(trip.bookingUuid);
    } catch (error) {
      if (error instanceof NotFoundException || error instanceof ServiceUnavailableException) {
        return { distanceKm: null, blockReason: 'DISTANCE_SOURCE_UNAVAILABLE' };
      }
      throw error;
    }
    const pickup = String(booking.pickupAddress ?? booking.address ?? '').trim();
    const delivery = String(booking.deliveryAddress ?? '').trim();
    if (!pickup || !delivery) return { distanceKm: null, blockReason: 'DISTANCE_SOURCE_MISSING' };

    let distanceKm: number;
    try {
      const route = await this.bookings.route(pickup, delivery);
      distanceKm = route.distanceKm;
    } catch (error) {
      if (error instanceof NotFoundException || error instanceof ServiceUnavailableException) {
        return { distanceKm: null, blockReason: 'DISTANCE_SOURCE_UNAVAILABLE' };
      }
      throw error;
    }
    if (!Number.isFinite(distanceKm) || distanceKm < 0 || distanceKm > MAX_TOTAL_DISTANCE_KM) {
      return { distanceKm: null, blockReason: 'INVALID_DISTANCE_SOURCE' };
    }
    distanceKm = Math.round(distanceKm * 1000) / 1000;

    try {
      const snapshot = await this.prisma.flowETripDistanceSnapshot.create({
        data: {
          bookingUuid: trip.bookingUuid,
          vmmsVehicleId: trip.vmmsVehicleId,
          completedAt: trip.submittedAt,
          distanceKm,
        },
      });
      return { distanceKm: Number(snapshot.distanceKm.toString()), blockReason: null };
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error;
      const concurrent = await this.prisma.flowETripDistanceSnapshot.findUnique({ where });
      if (!concurrent) throw error;
      return { distanceKm: Number(concurrent.distanceKm.toString()), blockReason: null };
    }
  }

  async list() {
    const items = await this.prisma.flowEUtilizationOutbox.findMany({
      orderBy: [{ createdAt: 'desc' }],
      take: 100,
    });
    return { items, deliveryEnabled: this.enabled };
  }

  async retryFailed(eventId: string) {
    if (!UUID.test(eventId)) throw new NotFoundException('Utilization summary event not found');
    if (!this.enabled) throw new ConflictException('Flow E VMMS delivery is disabled');
    const reset = await this.prisma.flowEUtilizationOutbox.updateMany({
      where: { eventId, status: 'FAILED' },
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
    if (!reset.count) throw new ConflictException('Only a failed Flow E event can be retried');
    await this.flush();
    return this.prisma.flowEUtilizationOutbox.findUnique({ where: { eventId } });
  }

  async flush(now = new Date()) {
    if (!this.enabled || this.flushing) return;
    this.flushing = true;
    try {
      const candidates = await this.prisma.flowEUtilizationOutbox.findMany({
        where: { status: 'BLOCKED', blockReason: 'FLOW_E_DELIVERY_DISABLED' },
        orderBy: { createdAt: 'asc' },
        take: FLOW_E_BATCH_SIZE,
        select: { eventId: true, payload: true },
      });
      for (const candidate of candidates) {
        if (!isFlowEUtilizationEvent(candidate.payload, candidate.eventId)) {
          await this.prisma.flowEUtilizationOutbox.updateMany({
            where: { eventId: candidate.eventId, status: 'BLOCKED' },
            data: { blockReason: 'INVALID_OR_INCOMPLETE_PAYLOAD' },
          });
          continue;
        }
        await this.prisma.flowEUtilizationOutbox.updateMany({
          where: { eventId: candidate.eventId, status: 'BLOCKED', blockReason: 'FLOW_E_DELIVERY_DISABLED' },
          data: { status: 'PENDING', blockReason: null, nextAttemptAt: now },
        });
      }

      const claimed = await this.prisma.$queryRaw<ClaimedOutboxRow[]>`
        UPDATE bms_utilization_vmms_outbox SET locked_until = ${new Date(now.getTime() + FLOW_E_LEASE_MS)}
        WHERE event_id IN (
          SELECT event_id FROM bms_utilization_vmms_outbox
          WHERE status = 'PENDING' AND next_attempt_at <= ${now} AND (locked_until IS NULL OR locked_until < ${now})
          ORDER BY created_at LIMIT ${FLOW_E_BATCH_SIZE} FOR UPDATE SKIP LOCKED
        )
        RETURNING event_id, payload, attempts, first_tried_at`;
      for (const row of claimed) await this.deliver(row, now);
    } catch (error) {
      this.logger.warn(`Flow E VMMS outbox could not be flushed: ${error instanceof Error ? error.message : 'unknown error'}`);
    } finally {
      this.flushing = false;
    }
  }

  private async deliver(row: ClaimedOutboxRow, now: Date) {
    if (!isFlowEUtilizationEvent(row.payload, row.event_id)) {
      await this.prisma.flowEUtilizationOutbox.updateMany({
        where: { eventId: row.event_id, status: 'PENDING' },
        data: { status: 'FAILED', lockedUntil: null, lastError: 'INVALID_OR_INCOMPLETE_PAYLOAD' },
      });
      return;
    }
    const answer = await this.vmms.send(row.event_id, row.payload);
    const attempts = row.attempts + 1;
    if (flowEOutcome(answer.status) === 'DELIVERED') {
      await this.prisma.flowEUtilizationOutbox.updateMany({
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
    const expired = now.getTime() - firstTriedAt.getTime() >= FLOW_E_GIVE_UP_MS;
    const permanent = flowEOutcome(answer.status) === 'FAILED';
    await this.prisma.flowEUtilizationOutbox.updateMany({
      where: { eventId: row.event_id, status: 'PENDING' },
      data: {
        status: permanent || expired ? 'FAILED' : 'PENDING',
        attempts,
        firstTriedAt,
        nextAttemptAt: new Date(now.getTime() + flowERetryDelayMs(attempts)),
        lockedUntil: null,
        lastStatusCode: answer.status || null,
        lastError: (answer.error ?? 'VMMS_UNAVAILABLE').slice(0, 500),
      },
    });
  }
}
