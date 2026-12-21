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
import { BookingClient } from '../../booking-client.service';
import { carriesType, normalType } from '../../dispatch/dispatch.service';

const POLL_MS = 60_000;
const STALE_MS = 5 * 60_000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** One schedule from VMMMS's feed, reduced to what BMS blocks on (spec bms/0072). */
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
 * VMMMS's item (their spec vmms/0045). Only `serviceDate` is blocked. Returns null when it can't be used:
 * malformed, or a live schedule whose truck or date VMMMS doesn't know.
 */
export function fromVmms(item: unknown): FeedSchedule | null {
  const raw = (item ?? {}) as Record<string, unknown>;
  const closed = Boolean(raw.deletedAt) || raw.status === 'CANCELLED' || raw.status === 'COMPLETED' || raw.status === 'DONE';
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
 * Spec bms/0072: VMMMS saves its schedules without asking BMS. BMS reads them, blocks the dates at once
 * (PENDING) and flags the booked trips. Operations only acknowledges. Nothing here writes to VMMMS.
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
    private readonly bookings: BookingClient,
  ) {}

  onModuleInit() {
    // Off until VMMMS offers the feed
    if (!this.enabled()) return;
    const run = () => void this.poll().catch((error) =>
      this.logger.warn(`VMMMS schedule feed read failed: ${error instanceof Error ? error.message : 'unknown error'}`));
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
      let changed = false;
      for (const raw of await this.fleet.maintenanceSchedules()) {
        const item = fromVmms(raw);
        if (!item) {
          this.logger.warn('Skipped an unusable schedule in the VMMMS feed');
          continue;
        }
        changed = (await this.apply(item)) || changed;
      }
      this.lastReadAt = new Date();
      if (changed) await this.flowA.syncAffectedBookingStatuses();
    } finally {
      this.running = false;
    }
  }

  /** Applies one schedule. Returns true when a block was added or removed, so trips were re-checked. */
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

      // A move: the block follows VMMMS at once and needs a new acknowledgment
      await tx.vmmsMaintenanceHold.updateMany({
        where: { maintenanceScheduleId: item.maintenanceScheduleId, state: { in: ['PENDING', 'CONFIRMED'] } },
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
      // Flags the trips on these dates and tells Operations and Customer Support about each
      await this.flowA.applyMaintenance(tx);
      await queueNotifications(tx, [{
        dedupeKey: `vmms.review:${id}`,
        role: 'OPERATIONS',
        kind: 'vmms.maintenance_review',
        title: 'Maintenance schedule to acknowledge',
        message: `${item.workOrderNumber} · ${item.vehiclePlate}: ${item.startDate} to ${item.endDate}`,
        href: '/operations/scheduling',
      }]);
      return true;
    });
  }

  /**
   * The schedules Operations still has something to do with: not acknowledged, or with a trip still on
   * the blocked truck and date. Acknowledging and resolving are tracked apart.
   */
  async reviews() {
    const today = manilaDate();
    const holds = await this.prisma.vmmsMaintenanceHold.findMany({
      where: { state: { in: ['PENDING', 'CONFIRMED'] }, scheduleVersion: { not: null }, endDate: { gte: today } },
      orderBy: { startDate: 'asc' },
    });
    const conflicts = holds.length
      ? await this.prisma.vmmsMaintenanceConflict.findMany({ where: { holdId: { in: holds.map((hold) => hold.id) } } })
      : [];
    const ids = [...new Set(conflicts.map((conflict) => conflict.bookingUuid))];
    const assignments = ids.length ? await this.prisma.dispatchAssignment.findMany({ where: { bookingUuid: { in: ids } } }) : [];
    // Booking numbers and the chosen truck type; the list still shows when Booking can't be read
    const bookings = ids.length ? await this.bookings.byIds(ids).catch(() => []) : [];
    const items = [];
    for (const hold of holds) {
      const trips = [];
      for (const { bookingUuid } of conflicts.filter((conflict) => conflict.holdId === hold.id)) {
        const assignment = assignments.find((row) => row.bookingUuid === bookingUuid);
        const booking = bookings.find((row) => row.id === bookingUuid);
        const open = assignment?.state === 'CONFIRMED' && assignment.vehicleId === hold.vehicleId
          && assignment.serviceDate >= hold.startDate && assignment.serviceDate <= hold.endDate;
        const status = !open ? 'Resolved'
          : (await this.hasReplacement(assignment.serviceDate, hold.vehicleId, (booking as { selectedTruck?: { truckTypeId?: string; name?: string } } | undefined)?.selectedTruck)) ? 'Open' : 'Waiting for Customer Support';
        trips.push({
          bookingUuid, bookingNo: booking?.bookingNo ?? null, client: booking?.client ?? null,
          serviceDate: assignment?.serviceDate ?? null, status,
        });
      }
      const acknowledged = hold.acknowledgedVersion != null;
      if (acknowledged && trips.every((trip) => trip.status === 'Resolved')) continue;
      items.push({
        id: hold.id, plateNumber: hold.plateNumber, startDate: hold.startDate, endDate: hold.endDate,
        workOrderNumber: hold.workOrderNumber, acknowledgedAt: acknowledged ? hold.reviewedAt?.toISOString() ?? null : null,
        acknowledged, trips,
      });
    }
    const stale = this.enabled() && (!this.lastReadAt || Date.now() - this.lastReadAt.getTime() > STALE_MS);
    return { items, feed: { stale, lastReadAt: this.lastReadAt?.toISOString() ?? null } };
  }

  /** Whether another truck of the customer's type is free that day. */
  private async hasReplacement(date: string, blockedId: string, wanted?: { truckTypeId?: string; name?: string } | null) {
    const fleet = await this.fleet.vehicles();
    const typeOf = (item?: { truckTypeId?: string | null; type?: string | null }) => normalType(item?.truckTypeId || item?.type);
    const type = normalType(wanted?.truckTypeId || wanted?.name) || typeOf(fleet.find((item) => item.id === blockedId));
    const [booked, blocked] = await Promise.all([
      this.prisma.dispatchAssignment.findMany({ where: { serviceDate: date, state: { in: ['PENDING', 'CONFIRMED', 'RELEASING'] } } }),
      this.prisma.vmmsMaintenanceHold.findMany({ where: { state: { in: ['PENDING', 'CONFIRMED'] }, startDate: { lte: date }, endDate: { gte: date } } }),
    ]);
    const taken = new Set([blockedId, ...booked.map((row) => row.vehicleId), ...blocked.map((row) => row.vehicleId)]);
    return fleet.some((item) => !taken.has(item.id) && item.status === 'AVAILABLE' && carriesType(typeOf(item), type));
  }

  /** Records who saw which version. It changes no block, booking or Job Order, and VMMMS isn't told. */
  async acknowledge(id: string, actor: string) {
    await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const found = await tx.vmmsMaintenanceHold.findUnique({ where: { id } });
      if (!found) throw new NotFoundException('Maintenance schedule not found');
      await lockTruck(tx, found.vehicleId);
      const row = await tx.vmmsMaintenanceHold.findUnique({ where: { id } });
      if (!row || !['PENDING', 'CONFIRMED'].includes(row.state) || row.scheduleVersion == null) {
        throw new ConflictException('This schedule has changed. Refresh and check it again.');
      }
      if (row.acknowledgedVersion != null) return;
      await tx.vmmsMaintenanceHold.update({
        where: { id },
        data: { acknowledgedVersion: row.scheduleVersion, reviewedBy: actor, reviewedAt: new Date(), reviewReason: null },
      });
    });
    return { id, acknowledged: true };
  }
}
