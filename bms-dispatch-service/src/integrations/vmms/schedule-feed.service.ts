import { randomUUID } from 'node:crypto';
import { ConflictException, Inject, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma.service';
import { FLEET_PROVIDER, type FleetProvider } from '../../fleet/fleet-provider';
import { queueNotifications } from '../../notifications/notification-outbox';
import { manilaDate } from '../vrms/vrms-repairs.service';
import { lockTruck } from './maintenance-block';
import { VmmsFlowAService } from './vmms-flow-a.service';
import { bodyHash } from './vmms-events.service';

const POLL_MS = 60_000;
const STALE_MS = 5 * 60_000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** One schedule from VMMS's feed, reduced to what BMS blocks on (spec bms/0072). */
export type FeedSchedule = {
  maintenanceScheduleId: string;
  version: number;
  vmmsVehicleId: string;
  vehiclePlate: string;
  workOrderNumber: string;
  startDate: string;
  endDate: string;
  status: 'SCHEDULED' | 'CANCELLED' | 'COMPLETED';
};

const text = (value: unknown, max: number) => typeof value === 'string' && value.length > 0 && value.length <= max;

export function isFeedSchedule(item: unknown): item is FeedSchedule {
  const s = item as FeedSchedule;
  return Boolean(s) && text(s.maintenanceScheduleId, 80) && Number.isInteger(s.version) && s.version > 0
    && UUID.test(String(s.vmmsVehicleId)) && text(s.vehiclePlate, 40) && text(s.workOrderNumber, 60)
    && DATE.test(String(s.startDate)) && DATE.test(String(s.endDate)) && s.startDate <= s.endDate
    && ['SCHEDULED', 'CANCELLED', 'COMPLETED'].includes(s.status);
}

/**
 * VMMS's item (their spec vmms/0045). Only `serviceDate` is blocked. Returns null when it can't be used:
 * malformed, or a live schedule whose truck or date VMMS doesn't know.
 */
export function fromVmms(item: unknown): FeedSchedule | null {
  const raw = (item ?? {}) as Record<string, unknown>;
  const closed = Boolean(raw.deletedAt) || raw.status === 'CANCELLED' || raw.status === 'COMPLETED';
  const day = raw.serviceDate ?? (closed ? '1970-01-01' : null);
  const schedule = {
    maintenanceScheduleId: raw.scheduleId,
    version: raw.version,
    // A closed schedule is matched by its id, so a missing truck record doesn't keep it blocked
    vmmsVehicleId: raw.vehicleId ?? (closed ? '00000000-0000-0000-0000-000000000000' : null),
    vehiclePlate: raw.vehiclePlate,
    workOrderNumber: raw.workOrderNumber,
    startDate: day,
    endDate: day,
    status: closed ? 'CANCELLED' : 'SCHEDULED',
  };
  return isFeedSchedule(schedule) ? schedule : null;
}

/**
 * Spec bms/0072: VMMS saves its schedules without asking BMS. BMS reads them, blocks the dates at once
 * (PENDING) until Admin or Operations approve. Nothing here writes to VMMS.
 */
@Injectable()
export class ScheduleFeedService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ScheduleFeedService.name);
  private timer?: NodeJS.Timeout;
  private running = false;
  private lastReadAt?: Date;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(FLEET_PROVIDER) private readonly fleet: FleetProvider,
    private readonly flowA: VmmsFlowAService,
    private readonly config: ConfigService,
  ) {}

  onModuleInit() {
    // Off until VMMS offers the feed
    if (!this.enabled()) return;
    const run = () => void this.poll().catch((error) =>
      this.logger.warn(`VMMS schedule feed read failed: ${error instanceof Error ? error.message : 'unknown error'}`));
    this.timer = setInterval(run, POLL_MS);
    this.timer.unref?.();
    run();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  private enabled() {
    return String(this.config.get('BMS_VMMS_SCHEDULE_FEED_ENABLED')) === 'true';
  }

  /** Reads the whole feed. A failed read changes nothing, so existing blocks stay. */
  async poll() {
    if (this.running) return;
    this.running = true;
    try {
      let released = false;
      for (const raw of await this.fleet.maintenanceSchedules()) {
        const item = fromVmms(raw);
        if (!item) {
          this.logger.warn('Skipped an unusable schedule in the VMMS feed');
          continue;
        }
        released = (await this.apply(item)) || released;
      }
      this.lastReadAt = new Date();
      if (released) await this.flowA.syncAffectedBookingStatuses();
    } finally {
      this.running = false;
    }
  }

  /** Applies one schedule. Returns true when a block was removed. */
  async apply(item: FeedSchedule, today = manilaDate()) {
    return this.prisma.$transaction(async (tx) => {
      await lockTruck(tx, item.vmmsVehicleId);
      const rows = await tx.vmmsMaintenanceHold.findMany({ where: { maintenanceScheduleId: item.maintenanceScheduleId } });
      // An older or already seen version never overwrites a newer one
      if (rows.some((row) => (row.scheduleVersion ?? 0) >= item.version)) return false;
      const live = rows.filter((row) => row.state === 'CONFIRMED' || row.state === 'PENDING');

      if (item.status !== 'SCHEDULED') {
        if (!live.length) return false;
        await tx.vmmsMaintenanceHold.updateMany({
          where: { id: { in: live.map((row) => row.id) } },
          data: { state: 'CANCELLED', scheduleVersion: item.version },
        });
        await this.flowA.applyMaintenance(tx);
        return true;
      }

      const same = live.find((row) => row.vehicleId === item.vmmsVehicleId
        && row.startDate === item.startDate && row.endDate === item.endDate);
      if (same) {
        await tx.vmmsMaintenanceHold.update({
          where: { id: same.id },
          data: { scheduleVersion: item.version, workOrderNumber: item.workOrderNumber },
        });
        return false;
      }
      if (item.endDate < today) return false;

      // A move: the unreviewed block goes. An approved one stays until the new dates are reviewed.
      await tx.vmmsMaintenanceHold.updateMany({
        where: { maintenanceScheduleId: item.maintenanceScheduleId, state: 'PENDING' },
        data: { state: 'REPLACED' },
      });
      const id = randomUUID();
      await tx.vmmsMaintenanceHold.create({ data: {
        id, holdRequestId: randomUUID(),
        bodyHash: bodyHash([item.maintenanceScheduleId, item.version, item.vmmsVehicleId, item.startDate, item.endDate]),
        vehicleId: item.vmmsVehicleId, plateNumber: item.vehiclePlate, maintenanceScheduleId: item.maintenanceScheduleId,
        workOrderNumber: item.workOrderNumber, startDate: item.startDate, endDate: item.endDate,
        scheduleVersion: item.version, state: 'PENDING', expiresAt: new Date(),
      } });
      await queueNotifications(tx, [{
        dedupeKey: `vmms.review:${id}`,
        role: 'OPERATIONS',
        kind: 'vmms.maintenance_review',
        title: 'Maintenance schedule needs review',
        message: `${item.workOrderNumber} · ${item.vehiclePlate}: ${item.startDate} to ${item.endDate}`,
        href: '/operations/scheduling',
      }]);
      return false;
    });
  }

  async reviews() {
    const items = await this.prisma.vmmsMaintenanceHold.findMany({
      where: { state: 'PENDING', endDate: { gte: manilaDate() } },
      orderBy: { startDate: 'asc' },
      select: { id: true, plateNumber: true, startDate: true, endDate: true, workOrderNumber: true, reviewReason: true },
    });
    const stale = this.enabled() && (!this.lastReadAt || Date.now() - this.lastReadAt.getTime() > STALE_MS);
    return { items, feed: { stale, lastReadAt: this.lastReadAt?.toISOString() ?? null } };
  }

  /**
   * Approving makes the block permanent and flags booked trips. Rejecting only records the reason:
   * maintenance has priority, so the truck stays blocked until VMMS changes the schedule.
   */
  async decide(id: string, decision: 'CONFIRMED' | 'REJECTED', actor: string, reason?: string) {
    await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const found = await tx.vmmsMaintenanceHold.findUnique({ where: { id } });
      if (!found) throw new NotFoundException('Maintenance review not found');
      await lockTruck(tx, found.vehicleId);
      const row = await tx.vmmsMaintenanceHold.findUnique({ where: { id } });
      if (row?.state !== 'PENDING') throw new ConflictException('This schedule was already reviewed or has changed');
      const review = { reviewedBy: actor, reviewedAt: new Date(), reviewReason: reason ?? null };
      if (decision === 'REJECTED') {
        await tx.vmmsMaintenanceHold.update({ where: { id }, data: review });
        return;
      }
      // The earlier approved dates no longer hold: VMMS moved the schedule
      await tx.vmmsMaintenanceHold.updateMany({
        where: { maintenanceScheduleId: row.maintenanceScheduleId, state: 'CONFIRMED' },
        data: { state: 'REPLACED' },
      });
      await tx.vmmsMaintenanceHold.update({
        where: { id },
        data: { state: decision, ...review },
      });
      await this.flowA.applyMaintenance(tx);
    });
    if (decision === 'CONFIRMED') await this.flowA.syncAffectedBookingStatuses();
    return { id, state: decision === 'CONFIRMED' ? decision : 'PENDING' };
  }
}
