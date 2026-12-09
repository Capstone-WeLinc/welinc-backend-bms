import { IsIn, IsInt, IsISO8601, IsString, IsUUID, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Route B3. */
export class MaintenanceHoldDto {
  @IsUUID()
  holdRequestId!: string;

  @IsUUID()
  vmmsVehicleId!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(40)
  vehiclePlate!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(80)
  maintenanceScheduleId!: string;

  @Matches(DATE)
  startDate!: string;

  @Matches(DATE)
  endDate!: string;
}

/** Route B4. */
export class ConfirmHoldDto {
  @IsString()
  @MinLength(1)
  @MaxLength(60)
  workOrderNumber!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(80)
  maintenanceScheduleId!: string;
}

/** Route B6. */
export class MaintenanceEventDto {
  @IsUUID()
  eventId!: string;

  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  eventVersion!: number;

  @IsIn(['CANCELLED'])
  eventType!: 'CANCELLED';

  @IsUUID()
  vmmsVehicleId!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(80)
  maintenanceScheduleId!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(60)
  workOrderNumber!: string;

  @IsISO8601({ strict: true })
  occurredAt!: string;
}
