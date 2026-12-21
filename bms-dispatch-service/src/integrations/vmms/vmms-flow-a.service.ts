import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma.service';
import { FLEET_PROVIDER, type FleetProvider, type FleetVehicleSnapshot } from '../../fleet/fleet-provider';
import { queueNotifications } from '../../notifications/notification-outbox';
import { BookingClient } from '../../booking-client.service';
import type { FleetChangeDto, VehicleAvailabilityDto } from './vmms-events.dto';

const RECONCILIATION_LOCK = 520052;
const POLL_INTERVAL_MS = 30_000;
const DAILY_CATCH_UP_HOUR = 2;
const FALLBACK_WINDOW_DAYS = 7;
const STATE_ID = 'fleet';
const GENERIC_MISSING_CHANGE = 'VEHICLE_NOT_IN_ACTIVE_FLEET';

type ImpactInput = {
  bookingUuid: string;
  vehicleId: string;
  plateNumber: string | null;
  cause: string;
  serviceDate: string;
  windowEnd: string | null;
  reason: string;
};

function manilaToday(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Manila',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

function manilaHour(now = new Date()) {
  return Number(new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Manila',
    hour: '2-digit',
    hourCycle: 'h23',
  }).format(now));
}

function addDays(date: string, days: number) {
  const [year, month, day] = date.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

function manilaDate(value: Date) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Manila',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(value);
}

function unavailableReason(changeType: string | undefined, status: string | undefined, plate: string | undefined) {
  const truck = plate ? `Truck ${plate}` : 'Truck';
  if (changeType === 'VEHICLE_DEACTIVATED') return `${truck} was deactivated in VMMMS.`;
  if (changeType === 'VEHICLE_DELETED') return `${truck} was deleted from VMMMS.`;
  if (changeType === GENERIC_MISSING_CHANGE) return `${truck} is no longer available in VMMMS.`;
  if (status === 'UNDER_REPAIR') return `${truck} is under repair in VMMMS.`;
  return `${truck} is under maintenance in VMMMS.`;
}

@Injectable()
export class VmmsFlowAService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(VmmsFlowAService.name);
  private timer?: NodeJS.Timeout;
  private scheduledRun = false;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(FLEET_PROVIDER) private readonly fleet: FleetProvider,
    private readonly bookings: BookingClient,
  ) {}

  onModuleInit() {
    this.timer = setInterval(() => {
      void this.runScheduledCatchUp().catch((error) => this.logFailure('scheduled', error));
    }, POLL_INTERVAL_MS);
    this.timer.unref?.();
    void this.reconcileFleet('startup').catch((error) => this.logFailure('startup', error));
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async applyAvailability(tx: Prisma.TransactionClient, dto: VehicleAvailabilityDto) {
    await this.acquireEventLock(tx);
    await tx.$executeRaw`
      INSERT INTO "vmms_vehicle_statuses" ("vehicle_id", "plate_number", "status", "event_version", "occurred_at", "updated_at")
      VALUES (${dto.vmmsVehicleId}::uuid, ${dto.vehiclePlate}, ${dto.status}, ${dto.eventVersion}, ${new Date(dto.occurredAt)}, now())
      ON CONFLICT ("vehicle_id") DO UPDATE SET
        "plate_number" = EXCLUDED."plate_number",
        "status" = EXCLUDED."status",
        "event_version" = EXCLUDED."event_version",
        "occurred_at" = EXCLUDED."occurred_at",
        "updated_at" = now()
      WHERE "vmms_vehicle_statuses"."event_version" < EXCLUDED."event_version"`;
    await this.reconcileImpacts(tx, manilaToday());
  }

  async applyFleetChange(tx: Prisma.TransactionClient, dto: FleetChangeDto) {
    if (
      dto.entityType !== 'VEHICLE' ||
      !['VEHICLE_DEACTIVATED', 'VEHICLE_DELETED'].includes(dto.changeType)
    ) return;

    await this.acquireEventLock(tx);
    const occurredAt = new Date(dto.occurredAt);
    const previous = await tx.vmmsVehicleLifecycle.findUnique({ where: { vehicleId: dto.entityId } });
    if (!previous || previous.occurredAt <= occurredAt) {
      await tx.vmmsVehicleLifecycle.upsert({
        where: { vehicleId: dto.entityId },
        create: {
          vehicleId: dto.entityId,
          changeType: dto.changeType,
          occurredAt,
        },
        update: {
          changeType: dto.changeType,
          occurredAt,
          updatedAt: new Date(),
        },
      });
    }
    await this.reconcileImpacts(tx, manilaToday());
  }

  /** Spec bms/0072: flags or clears trips as soon as a maintenance block changes. */
  async applyMaintenance(tx: Prisma.TransactionClient) {
    await this.acquireEventLock(tx);
    await this.reconcileImpacts(tx, manilaToday());
  }

  async reconcileFleet(source: 'startup' | 'poll' | 'daily') {
    const now = new Date();
    const today = manilaToday(now);
    // Previously recorded impacts can still be synchronized when the VMMMS fleet read is down.
    await this.syncAffectedBookingStatuses();
    let snapshot: FleetVehicleSnapshot[];
    try {
      snapshot = await this.fleet.freshFleetSnapshot();
    } catch (error) {
      await this.recordFailure(error, now);
      throw error;
    }

    try {
      const result = await this.prisma.$transaction(async (tx) => {
        if (!(await this.acquireLock(tx))) return { skipped: true, correctedVehicleCount: 0 };

        const snapshotById = new Map(snapshot.map((vehicle) => [vehicle.id, vehicle]));
        const assignments = await tx.dispatchAssignment.findMany({
          where: {
            state: 'CONFIRMED',
            serviceDate: { gte: today },
            vehicleId: { not: null },
          },
          select: { vehicleId: true },
        });
        const assignedVehicleIds = new Set(assignments.flatMap((item) => item.vehicleId ? [item.vehicleId] : []));
        const allVehicleIds = [...new Set([...snapshotById.keys(), ...assignedVehicleIds])];
        const previousStatuses = allVehicleIds.length
          ? await tx.vmmsVehicleStatus.findMany({ where: { vehicleId: { in: allVehicleIds } } })
          : [];
        const previousById = new Map(previousStatuses.map((status) => [status.vehicleId, status]));
        const changedVehicles = new Set<string>();

        for (const vehicle of snapshot) {
          const previous = previousById.get(vehicle.id);
          // Spec bms/0059: the fresh read wins whatever its version, except over a row written
          // after this read began (an A2 that arrived meanwhile is newer).
          if (previous?.status !== vehicle.status && !(previous && previous.updatedAt >= now)) {
            changedVehicles.add(vehicle.id);
          }
          await tx.$executeRaw`
            INSERT INTO "vmms_vehicle_statuses" ("vehicle_id", "plate_number", "status", "event_version", "occurred_at", "updated_at")
            VALUES (${vehicle.id}::uuid, ${vehicle.plateNumber}, ${vehicle.status}, ${vehicle.availabilityVersion}, ${new Date(vehicle.updatedAt)}, now())
            ON CONFLICT ("vehicle_id") DO UPDATE SET
              "plate_number" = EXCLUDED."plate_number",
              "status" = EXCLUDED."status",
              "occurred_at" = EXCLUDED."occurred_at",
              "updated_at" = now()
            WHERE "vmms_vehicle_statuses"."updated_at" < ${now}
              AND ("vmms_vehicle_statuses"."status" <> EXCLUDED."status"
                OR "vmms_vehicle_statuses"."plate_number" <> EXCLUDED."plate_number")`;
        }

        const lifecycles = allVehicleIds.length
          ? await tx.vmmsVehicleLifecycle.findMany({ where: { vehicleId: { in: allVehicleIds } } })
          : [];
        const lifecycleById = new Map(lifecycles.map((lifecycle) => [lifecycle.vehicleId, lifecycle]));
        for (const vehicle of snapshot) {
          const lifecycle = lifecycleById.get(vehicle.id);
          if (lifecycle && Date.parse(vehicle.updatedAt) >= lifecycle.occurredAt.getTime()) {
            const cleared = await tx.vmmsVehicleLifecycle.deleteMany({
              where: { vehicleId: vehicle.id, occurredAt: { lte: new Date(vehicle.updatedAt) } },
            });
            if (cleared.count) changedVehicles.add(vehicle.id);
          }
        }

        const missingIds = [...assignedVehicleIds].filter((vehicleId) => !snapshotById.has(vehicleId));
        for (const vehicleId of missingIds) {
          if (lifecycleById.has(vehicleId)) continue;
          await tx.vmmsVehicleLifecycle.create({
            data: {
              vehicleId,
              changeType: GENERIC_MISSING_CHANGE,
              occurredAt: now,
            },
          });
          changedVehicles.add(vehicleId);
        }

        await this.reconcileImpacts(tx, today);
        const lastDailyRunDate = source === 'daily' || (source === 'startup' && manilaHour(now) >= DAILY_CATCH_UP_HOUR)
          ? today
          : undefined;
        const state = {
          lastAttemptAt: now,
          lastRunAt: now,
          correctedVehicleCount: changedVehicles.size,
          lastError: null,
          ...(lastDailyRunDate ? { lastDailyRunDate } : {}),
        };
        await tx.vmmsReconciliationState.upsert({
          where: { id: STATE_ID },
          create: { id: STATE_ID, ...state },
          update: state,
        });
        return { skipped: false, correctedVehicleCount: changedVehicles.size };
      }, { timeout: 15_000 });
      if (!result.skipped) await this.syncAffectedBookingStatuses();
      return result;
    } catch (error) {
      await this.recordFailure(error, now);
      throw error;
    }
  }

  async reconciliationState() {
    return this.prisma.vmmsReconciliationState.findUnique({ where: { id: STATE_ID } });
  }

  /** Called after the impact transaction commits; Booking owns its database and status. */
  async syncAffectedBookingStatuses() {
    try {
      const impacts = await this.prisma.vmmsWorkImpact.findMany({ select: { bookingUuid: true, cause: true } });
      const bookingUuids = [...new Set(impacts.map((impact) => impact.bookingUuid))];
      if (!bookingUuids.length) return;
      await this.prisma.$transaction(async (tx) => {
        await tx.dispatchJobOrder.updateMany({
          where: { bookingUuid: { in: bookingUuids }, status: { not: 'Pending' } },
          data: { status: 'Pending' },
        });
      });
      await this.bookings.markNeedsReschedule(bookingUuids, Object.fromEntries(impacts.map((impact) => [impact.bookingUuid, impact.cause])));
    } catch (error) {
      this.logger.error(`Could not sync Flow A booking statuses: ${error instanceof Error ? error.message : 'unknown error'}`);
    }
  }

  private async runScheduledCatchUp() {
    if (this.scheduledRun) return;
    this.scheduledRun = true;
    try {
      const state = await this.reconciliationState();
      const today = manilaToday();
      const isDailyDue = manilaHour() >= DAILY_CATCH_UP_HOUR && state?.lastDailyRunDate !== today;
      await this.reconcileFleet(isDailyDue ? 'daily' : 'poll');
    } finally {
      this.scheduledRun = false;
    }
  }

  private async acquireEventLock(tx: Prisma.TransactionClient) {
    if (!(await this.acquireLock(tx))) {
      throw new ServiceUnavailableException('VMMMS fleet reconciliation is busy; retry this event');
    }
  }

  private async acquireLock(tx: Prisma.TransactionClient) {
    const rows = await tx.$queryRaw<Array<{ locked: boolean }>>`
      SELECT pg_try_advisory_xact_lock(${RECONCILIATION_LOCK}::bigint) AS locked`;
    return rows[0]?.locked === true;
  }

  private async reconcileImpacts(tx: Prisma.TransactionClient, today: string) {
    const assignments = await tx.dispatchAssignment.findMany({
      where: {
        state: 'CONFIRMED',
        serviceDate: { gte: today },
        vehicleId: { not: null },
      },
      select: { bookingUuid: true, vehicleId: true, serviceDate: true },
    });
    const vehicleIds = [...new Set(assignments.flatMap((item) => item.vehicleId ? [item.vehicleId] : []))];
    const [statuses, lifecycles, profiles, existingImpacts, blocks] = await Promise.all([
      vehicleIds.length ? tx.vmmsVehicleStatus.findMany({ where: { vehicleId: { in: vehicleIds } } }) : [],
      vehicleIds.length ? tx.vmmsVehicleLifecycle.findMany({ where: { vehicleId: { in: vehicleIds } } }) : [],
      vehicleIds.length ? tx.vehicleDispatchProfile.findMany({
        where: { vehicleId: { in: vehicleIds } },
        select: { vehicleId: true, expectedBackAt: true },
      }) : [],
      tx.vmmsWorkImpact.findMany(),
      vehicleIds.length ? tx.vmmsMaintenanceHold.findMany({
        where: { vehicleId: { in: vehicleIds }, state: { in: ['CONFIRMED', 'PENDING'] }, endDate: { gte: today } },
      }) : [],
    ]);
    const statusById = new Map(statuses.map((status) => [status.vehicleId, status]));
    const lifecycleById = new Map(lifecycles.map((lifecycle) => [lifecycle.vehicleId, lifecycle]));
    const expectedBackById = new Map(profiles.map((profile) => [
      profile.vehicleId,
      profile.expectedBackAt ? manilaDate(profile.expectedBackAt) : null,
    ]));
    const desired = new Map<string, ImpactInput>();
    const fallbackEnd = addDays(today, FALLBACK_WINDOW_DAYS - 1);

    for (const assignment of assignments) {
      if (!assignment.vehicleId) continue;
      const status = statusById.get(assignment.vehicleId);
      const lifecycle = lifecycleById.get(assignment.vehicleId);
      const changeType = lifecycle?.changeType;
      const lifecycleAffectsAllTrips = [
        'VEHICLE_DEACTIVATED',
        'VEHICLE_DELETED',
        GENERIC_MISSING_CHANGE,
      ].includes(changeType ?? '');
      const unavailableStatus = status?.status === 'UNDER_REPAIR' || status?.status === 'UNDER_MAINTENANCE';
      // Spec bms/0072: a trip on a confirmed maintenance date clashes whatever the truck's status is today
      const block = blocks.find((item) => item.vehicleId === assignment.vehicleId
        && item.startDate <= assignment.serviceDate && assignment.serviceDate <= item.endDate);
      if (block) {
        // Remembered so the clash can show as Resolved once the trip has moved off this truck or date
        await tx.vmmsMaintenanceConflict.createMany({
          data: [{ holdId: block.id, bookingUuid: assignment.bookingUuid }], skipDuplicates: true,
        });
      }
      if (block && !lifecycleAffectsAllTrips) {
        desired.set(assignment.bookingUuid, {
          bookingUuid: assignment.bookingUuid,
          vehicleId: assignment.vehicleId,
          plateNumber: block.plateNumber,
          cause: 'UNDER_MAINTENANCE',
          serviceDate: assignment.serviceDate,
          windowEnd: block.endDate,
          reason: `Clashes with maintenance ${block.workOrderNumber}.`,
        });
        continue;
      }
      if (!lifecycleAffectsAllTrips && !unavailableStatus) continue;
      const expectedBack = expectedBackById.get(assignment.vehicleId);
      const hasFutureExpectedBack = Boolean(expectedBack && expectedBack > today);
      const windowEnd = hasFutureExpectedBack ? addDays(expectedBack!, -1) : fallbackEnd;
      if (!lifecycleAffectsAllTrips && assignment.serviceDate > windowEnd) continue;

      const cause = lifecycleAffectsAllTrips ? changeType! : status!.status;
      const reason = hasFutureExpectedBack && !lifecycleAffectsAllTrips
        ? `${unavailableReason(changeType, status?.status, status?.plateNumber)} Expected back by ${expectedBack}.`
        : unavailableReason(changeType, status?.status, status?.plateNumber);
      desired.set(assignment.bookingUuid, {
        bookingUuid: assignment.bookingUuid,
        vehicleId: assignment.vehicleId,
        plateNumber: status?.plateNumber ?? null,
        cause,
        serviceDate: assignment.serviceDate,
        windowEnd: lifecycleAffectsAllTrips ? null : windowEnd,
        reason,
      });
    }

    const desiredIds = new Set(desired.keys());
    const staleIds = existingImpacts
      .filter((impact) => !desiredIds.has(impact.bookingUuid))
      .map((impact) => impact.bookingUuid);
    if (staleIds.length) {
      await tx.vmmsWorkImpact.deleteMany({ where: { bookingUuid: { in: staleIds } } });
    }

    const existingByBooking = new Map(existingImpacts.map((impact) => [impact.bookingUuid, impact]));
    for (const impact of desired.values()) {
      await tx.dispatchJobOrder.updateMany({
        where: { bookingUuid: impact.bookingUuid, status: { not: 'Pending' } },
        data: { status: 'Pending' },
      });
      const existing = existingByBooking.get(impact.bookingUuid);
      if (existing) {
        await tx.vmmsWorkImpact.update({
          where: { bookingUuid: impact.bookingUuid },
          data: {
            vehicleId: impact.vehicleId,
            plateNumber: impact.plateNumber,
            cause: impact.cause,
            serviceDate: impact.serviceDate,
            windowEnd: impact.windowEnd,
            reason: impact.reason,
          },
        });
        continue;
      }

      const created = await tx.vmmsWorkImpact.create({ data: impact });
      await queueNotifications(tx, (['OPERATIONS', 'CUSTOMER_SUPPORT'] as const).map((role) => ({
        dedupeKey: `vmms.impact:${created.id}:${role}`,
        role,
        kind: 'vmms.work_needs_update',
        title: impact.reason.startsWith('Clashes with maintenance') ? 'Maintenance clash: trip needs update' : 'Truck unavailable: trip needs update',
        message: `${impact.serviceDate} — ${impact.reason} Reassign or reschedule the trip.`,
        href: role === 'OPERATIONS' ? '/operations/scheduling' : '/cs/bookings',
        bookingUuid: impact.bookingUuid,
      })));
    }
  }

  private async recordFailure(error: unknown, attemptedAt: Date) {
    const message = (error instanceof Error ? error.message : 'Unknown VMMMS reconciliation error').slice(0, 1000);
    try {
      await this.prisma.vmmsReconciliationState.upsert({
        where: { id: STATE_ID },
        create: { id: STATE_ID, lastAttemptAt: attemptedAt, lastError: message },
        update: { lastAttemptAt: attemptedAt, lastError: message },
      });
    } catch (stateError) {
      this.logger.error(`Could not record VMMMS reconciliation failure: ${stateError instanceof Error ? stateError.message : 'unknown error'}`);
    }
  }

  private logFailure(source: string, error: unknown) {
    this.logger.error(`VMMMS ${source} catch-up failed: ${error instanceof Error ? error.message : 'unknown error'}`);
  }
}
