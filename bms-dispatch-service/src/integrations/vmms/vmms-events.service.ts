import { createHash } from 'node:crypto';
import { ConflictException, Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma.service';
import { FLEET_PROVIDER, type FleetProvider } from '../../fleet/fleet-provider';
import { VmmsFlowAService } from './vmms-flow-a.service';
import { lockTruck } from './maintenance-block';
import type { MaintenanceEventDto } from './maintenance.dto';
import type { EventAccepted, FleetChangeDto, VehicleAvailabilityDto } from './vmms-events.dto';

type Route = 'vehicle-availability' | 'fleet-changes' | 'maintenance-events';

/** The checked fields in a fixed order, so the same message always hashes the same. */
export const bodyHash = (fields: unknown[]) => createHash('sha256').update(JSON.stringify(fields)).digest('hex');

const eventIdReused = () =>
  new ConflictException({
    statusCode: 409,
    code: 'EVENT_ID_REUSED',
    message: 'This eventId was already used with a different body',
  });

/**
 * Spec bms/0025: what BMS does with VMMMS's messages (routes A2 and A3 in the workspace repo's
 * docs/integration/bms-vmms-integration.md). Each message is kept once by its eventId. BMS keeps
 * no copy of VMMMS's trucks, so "read it fresh" means dropping the cached lists.
 */
@Injectable()
export class VmmsEventsService {
  private readonly logger = new Logger(VmmsEventsService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(FLEET_PROVIDER) private readonly fleet: FleetProvider,
    private readonly flowA: VmmsFlowAService,
  ) {}

  /** Route A2: stores the truck's status unless a higher version is already in. */
  async vehicleAvailability(dto: VehicleAvailabilityDto): Promise<EventAccepted> {
    const hash = bodyHash([dto.eventId, dto.eventVersion, dto.vmmsVehicleId, dto.vehiclePlate, dto.status, dto.occurredAt]);
    const answer = await this.once('vehicle-availability', dto.eventId, hash, (tx) => this.flowA.applyAvailability(tx, dto));
    await this.flowA.syncAffectedBookingStatuses();
    if (!answer.duplicate) this.fleet.forgetCached();
    return answer;
  }

  /** Route A3: a truck or garage changed. Nothing in the body is trusted beyond the ids. */
  async fleetChange(dto: FleetChangeDto): Promise<EventAccepted> {
    const hash = bodyHash([dto.eventId, dto.entityType, dto.entityId, dto.changeType, dto.occurredAt]);
    const answer = await this.once('fleet-changes', dto.eventId, hash, (tx) => this.flowA.applyFleetChange(tx, dto));
    await this.flowA.syncAffectedBookingStatuses();
    if (!answer.duplicate) {
      this.fleet.forgetCached();
      this.logger.log(`VMMMS ${dto.changeType} ${dto.entityType} ${dto.entityId}: the next fleet read goes to VMMMS`);
    }
    return answer;
  }

  /**
   * Route B6 (spec bms/0072): removes the work order's block and checks its trips again. A cancel is
   * the only event and is final, so there is no older state for `eventVersion` to protect.
   */
  async maintenanceCancelled(dto: MaintenanceEventDto): Promise<EventAccepted> {
    const hash = bodyHash([dto.eventId, dto.eventVersion, dto.eventType, dto.vmmsVehicleId, dto.maintenanceScheduleId, dto.workOrderNumber, dto.occurredAt]);
    const answer = await this.once('maintenance-events', dto.eventId, hash, async (tx) => {
      await lockTruck(tx, dto.vmmsVehicleId);
      const schedule = { vehicleId: dto.vmmsVehicleId, maintenanceScheduleId: dto.maintenanceScheduleId };
      await tx.vmmsMaintenanceHold.updateMany({
        where: { ...schedule, state: 'CONFIRMED', workOrderNumber: dto.workOrderNumber },
        data: { state: 'CANCELLED' },
      });
      // A move that was in progress is dropped with it
      await tx.vmmsMaintenanceHold.updateMany({ where: { ...schedule, state: 'HELD' }, data: { state: 'RELEASED' } });
      await tx.vmmsMaintenanceHold.updateMany({ where: { ...schedule, state: 'PENDING' }, data: { state: 'CANCELLED' } });
      await this.flowA.applyMaintenance(tx);
    });
    await this.flowA.syncAffectedBookingStatuses();
    return answer;
  }

  /**
   * Runs `apply` and keeps the receipt in one transaction. The same id again answers
   * `duplicate: true`; the same id with another body, or on the other route, answers 409.
   */
  private async once(
    route: Route,
    eventId: string,
    hash: string,
    apply: (tx: Prisma.TransactionClient) => Promise<void>,
  ): Promise<EventAccepted> {
    const seen = await this.repeat(route, eventId, hash);
    if (seen) return seen;
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.vmmsEventReceipt.create({ data: { eventId, route, bodyHash: hash } });
        await apply(tx);
      });
      return { eventId, duplicate: false };
    } catch (error) {
      // The same message arrived twice at once: the other request kept it first
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const raced = await this.repeat(route, eventId, hash);
        if (raced) return raced;
      }
      throw error;
    }
  }

  private async repeat(route: Route, eventId: string, hash: string): Promise<EventAccepted | null> {
    const receipt = await this.prisma.vmmsEventReceipt.findUnique({ where: { eventId } });
    if (!receipt) return null;
    if (receipt.route !== route || receipt.bodyHash !== hash) throw eventIdReused();
    return { eventId, duplicate: true };
  }
}
