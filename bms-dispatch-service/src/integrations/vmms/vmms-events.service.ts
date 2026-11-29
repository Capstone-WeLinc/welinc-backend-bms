import { createHash } from 'node:crypto';
import { ConflictException, Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma.service';
import { FLEET_PROVIDER, type FleetProvider } from '../../fleet/fleet-provider';
import type { EventAccepted, FleetChangeDto, VehicleAvailabilityDto } from './vmms-events.dto';

type Route = 'vehicle-availability' | 'fleet-changes';

/** The checked fields in a fixed order, so the same message always hashes the same. */
export const bodyHash = (fields: unknown[]) => createHash('sha256').update(JSON.stringify(fields)).digest('hex');

const eventIdReused = () =>
  new ConflictException({
    statusCode: 409,
    code: 'EVENT_ID_REUSED',
    message: 'This eventId was already used with a different body',
  });

/**
 * Spec bms/0025: what BMS does with VMMS's messages (routes A2 and A3 in the workspace repo's
 * docs/integration/bms-vmms-integration.md). Each message is kept once by its eventId. BMS keeps
 * no copy of VMMS's trucks, so "read it fresh" means dropping the cached lists.
 */
@Injectable()
export class VmmsEventsService {
  private readonly logger = new Logger(VmmsEventsService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(FLEET_PROVIDER) private readonly fleet: FleetProvider,
  ) {}

  /** Route A2: stores the truck's status unless a higher version is already in. */
  async vehicleAvailability(dto: VehicleAvailabilityDto): Promise<EventAccepted> {
    const hash = bodyHash([dto.eventId, dto.eventVersion, dto.vmmsVehicleId, dto.vehiclePlate, dto.status, dto.occurredAt]);
    const answer = await this.once('vehicle-availability', dto.eventId, hash, async (tx) => {
      // One statement, so two messages for one truck can't both win: a lower or equal version
      // leaves the row as it is (the message still counts as applied)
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
    });
    if (!answer.duplicate) this.fleet.forgetCached();
    return answer;
  }

  /** Route A3: a truck or garage changed. Nothing in the body is trusted beyond the ids. */
  async fleetChange(dto: FleetChangeDto): Promise<EventAccepted> {
    const hash = bodyHash([dto.eventId, dto.entityType, dto.entityId, dto.changeType, dto.occurredAt]);
    const answer = await this.once('fleet-changes', dto.eventId, hash, async () => undefined);
    if (!answer.duplicate) {
      this.fleet.forgetCached();
      this.logger.log(`VMMS ${dto.changeType} ${dto.entityType} ${dto.entityId}: the next fleet read goes to VMMS`);
    }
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
