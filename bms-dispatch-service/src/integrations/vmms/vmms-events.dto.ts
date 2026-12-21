import { IsIn, IsInt, IsISO8601, IsString, IsUUID, Max, MaxLength, Min, MinLength } from 'class-validator';

// Spec bms/0025: the two messages VMMMS sends BMS, exactly as VMMMS's senders build them
// (welinc-backend-vmms bms-availability.service.ts and bms-fleet-changes.service.ts).

export const VEHICLE_STATUSES = ['AVAILABLE', 'UNDER_REPAIR', 'UNDER_MAINTENANCE'] as const;
export type VmmsVehicleStatusValue = (typeof VEHICLE_STATUSES)[number];

/** Route A2: one truck's status changed. Full state, with a per-truck version. */
export class VehicleAvailabilityDto {
  @IsUUID()
  eventId!: string;

  // VMMMS vehicles.availabilityVersion: keep the highest, ignore lower
  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  eventVersion!: number;

  @IsUUID()
  vmmsVehicleId!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(40)
  vehiclePlate!: string;

  @IsIn(VEHICLE_STATUSES)
  status!: VmmsVehicleStatusValue;

  @IsISO8601({ strict: true })
  occurredAt!: string;
}

/** Route A3: a truck or garage changed. Only the ids are used: BMS reads the record fresh. */
export class FleetChangeDto {
  @IsUUID()
  eventId!: string;

  @IsIn(['VEHICLE', 'GARAGE'])
  entityType!: 'VEHICLE' | 'GARAGE';

  @IsUUID()
  entityId!: string;

  // Any VMMMS value (VEHICLE_CREATED, VEHICLE_DEACTIVATED, GARAGE_UPDATED, …). Not limited to
  // today's list, so a new VMMMS change type is never refused for good (VRMS does the same).
  @IsString()
  @MinLength(1)
  @MaxLength(60)
  changeType!: string;

  @IsISO8601({ strict: true })
  occurredAt!: string;
}

/** BMS's answer to both routes, sent with 202. */
export type EventAccepted = { eventId: string; duplicate: boolean };
