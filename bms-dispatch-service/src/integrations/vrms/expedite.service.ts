import { randomUUID } from 'node:crypto';
import {
  BadRequestException, ConflictException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit, ServiceUnavailableException,
} from '@nestjs/common';
import type { VrmsExpediteRequest } from '@prisma/client';
import { PrismaService } from '../../prisma.service';
import { VrmsClient, type VrmsAnswer } from './vrms.client';
import { FINISHED } from './vrms-repairs.service';
import type { CreateExpediteDto } from './vrms.dto';

export const SEND_EVERY_MS = 10_000;
const LEASE_MS = 60_000;
const GIVE_UP_MS = 24 * 60 * 60_000;
const RETRIED = [401, 403, 408, 429];

/** The retry rule of repair-integration.md. */
export const outcome = (status: number) =>
  status >= 200 && status < 300 ? 'sent' : status === 0 || status >= 500 || RETRIED.includes(status) ? 'retry' : 'failed';
/** 30 s after the first failure, doubling up to 1 hour. */
export const retryDelayMs = (attempts: number) => Math.min(60 * 60_000, 30_000 * 2 ** Math.max(0, attempts - 1));

/**
 * Spec bms/0057: routes 11 and 13. A request is stored first and sent from here, so VRMS being
 * down loses nothing. Requests for one repair ticket go in order.
 */
@Injectable()
export class ExpediteService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ExpediteService.name);
  private timer?: NodeJS.Timeout;
  private flushing = false;

  constructor(private readonly prisma: PrismaService, private readonly vrms: VrmsClient) {}

  onModuleInit() {
    this.timer = setInterval(() => void this.flush(), SEND_EVERY_MS);
    this.timer.unref?.();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  /** Route 13: VRMS's open repair for the truck, read live. */
  async activeRepair(vehicleId: string) {
    const answer = await this.vrms.call('repair.status.read', `/vrms/integrations/bms/vehicles/${encodeURIComponent(vehicleId)}/active-repair`);
    if (answer.status !== 200 || !answer.body || !('repair' in answer.body)) {
      throw new ServiceUnavailableException({ code: 'REPAIR_UNAVAILABLE', message: 'Repair details are unavailable right now' });
    }
    return { repair: answer.body.repair };
  }

  /** One request for one Job Order, about the truck assigned to it. */
  async create(dto: CreateExpediteDto, requestedBy: string) {
    const reason = dto.reason.trim();
    if (reason.length < 5) throw new BadRequestException('reason must be 5 to 1000 characters');
    if (dto.neededBy && new Date(`${dto.neededBy}T00:00:00Z`).toJSON()?.slice(0, 10) !== dto.neededBy) {
      throw new BadRequestException('neededBy must be a real date');
    }
    const order = await this.prisma.dispatchJobOrder.findUnique({ where: { jobOrderNo: dto.jobOrderNumber } });
    if (!order) throw new NotFoundException('Job order not found');
    const assignment = await this.prisma.dispatchAssignment.findUnique({ where: { bookingUuid: order.bookingUuid } });
    if (!assignment?.vehicleId) throw new ConflictException('This job order has no truck assigned');
    const repair = await this.prisma.vrmsRepair.findFirst({
      where: { vehicleId: assignment.vehicleId, repairStatus: { notIn: FINISHED } },
      orderBy: { occurredAt: 'desc' },
    });
    const row = await this.prisma.vrmsExpediteRequest.create({ data: {
      requestId: randomUUID(), vehicleId: assignment.vehicleId, bookingUuid: order.bookingUuid, jobOrderNumber: order.jobOrderNo,
      reason, neededBy: dto.neededBy ?? null, repairTicketId: repair?.repairTicketId ?? null,
      repairTicketNumber: repair?.repairTicketNumber ?? null, requestedBy,
    } });
    await this.flush();
    return this.prisma.vrmsExpediteRequest.findUnique({ where: { requestId: row.requestId } });
  }

  /** Newest first, with VRMS's answers. */
  async list() {
    return { items: await this.prisma.vrmsExpediteRequest.findMany({ orderBy: { createdAt: 'desc' }, take: 200 }) };
  }

  /** The Admin's Retry button: a failed request starts again, with a fresh 24 hours. */
  async retry(requestId: string) {
    const reset = await this.prisma.vrmsExpediteRequest.updateMany({
      where: { requestId, sendStatus: 'FAILED' },
      data: { sendStatus: 'PENDING', attempts: 0, firstTriedAt: null, nextAttemptAt: new Date(), lockedUntil: null, lastError: null },
    });
    if (!reset.count) throw new ConflictException('Only a failed request can be retried');
    await this.flush();
    return this.prisma.vrmsExpediteRequest.findUnique({ where: { requestId } });
  }

  async flush(now = new Date()) {
    if (this.flushing) return;
    this.flushing = true;
    try {
      const waiting = await this.prisma.vrmsExpediteRequest.findMany({
        where: { sendStatus: { in: ['PENDING', 'FAILED'] } },
        orderBy: { createdAt: 'asc' },
      });
      // Only the oldest unsent request of each ticket may go: a later one waits behind a failed one
      const held = new Set<string>();
      for (const row of waiting) {
        const key = row.repairTicketId ?? row.vehicleId;
        if (held.has(key)) continue;
        held.add(key);
        if (row.sendStatus !== 'PENDING' || row.nextAttemptAt > now || (row.lockedUntil && row.lockedUntil > now)) continue;
        // Claimed first, so two replicas never send the same one
        const claim = await this.prisma.vrmsExpediteRequest.updateMany({
          where: { requestId: row.requestId, sendStatus: 'PENDING', OR: [{ lockedUntil: null }, { lockedUntil: { lt: now } }] },
          data: { lockedUntil: new Date(now.getTime() + LEASE_MS) },
        });
        if (claim.count && (await this.send(row, now))) held.delete(key);
      }
    } catch (error) {
      this.logger.warn(`Expedite requests could not be sent: ${error instanceof Error ? error.message : 'unknown error'}`);
    } finally {
      this.flushing = false;
    }
  }

  private async send(row: VrmsExpediteRequest, now: Date) {
    const answer = await this.vrms.call('repair.expedite.write', '/vrms/integrations/bms/expedite-requests', {
      idempotencyKey: row.requestId,
      body: {
        requestId: row.requestId, vmmsVehicleId: row.vehicleId, jobOrderNumber: row.jobOrderNumber, reason: row.reason,
        ...(row.neededBy && { neededBy: row.neededBy }),
      },
    });
    const result = outcome(answer.status);
    // An answer may already have arrived on route 12: only a still pending row is written
    await this.prisma.vrmsExpediteRequest.updateMany({
      where: { requestId: row.requestId, sendStatus: 'PENDING' },
      data: result === 'sent' ? this.sent(row, answer) : this.notSent(row, answer, result, now),
    });
    return result === 'sent';
  }

  private sent(row: VrmsExpediteRequest, answer: VrmsAnswer) {
    const { status, repairTicketNumber } = answer.body ?? {};
    return {
      sendStatus: 'SENT', attempts: row.attempts + 1, lockedUntil: null, lastError: null,
      decision: typeof status === 'string' ? status.slice(0, 10) : 'WAITING',
      ...(typeof repairTicketNumber === 'string' && { repairTicketNumber }),
    };
  }

  private notSent(row: VrmsExpediteRequest, answer: VrmsAnswer, result: 'retry' | 'failed', now: Date) {
    const attempts = row.attempts + 1;
    const firstTriedAt = row.firstTriedAt ?? now;
    const failed = result === 'failed' || now.getTime() - firstTriedAt.getTime() >= GIVE_UP_MS;
    return {
      sendStatus: failed ? 'FAILED' : 'PENDING', attempts, firstTriedAt, lockedUntil: null,
      lastError: (answer.error ?? `HTTP_${answer.status}`).slice(0, 500),
      nextAttemptAt: new Date(now.getTime() + retryDelayMs(attempts)),
    };
  }
}
