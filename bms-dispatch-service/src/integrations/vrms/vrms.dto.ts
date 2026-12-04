import { IsIn, IsInt, IsISO8601, IsString, IsUUID, Matches, Max, MaxLength, Min, MinLength, ValidateIf } from 'class-validator';

// Spec bms/0057: the two messages VRMS sends BMS (routes 10 and 12 of
// docs/integration/repair-integration.md), exactly as VRMS's delivery worker builds them.

/** Route 10: one repair ticket's current state. */
export class RepairUpdateDto {
  @IsUUID() eventId!: string;
  // Per ticket: keep the highest, ignore lower
  @IsInt() @Min(1) @Max(2_147_483_647) eventVersion!: number;
  @IsUUID() vmmsVehicleId!: string;
  @IsString() @MinLength(1) @MaxLength(40) vehiclePlate!: string;
  @IsUUID() repairTicketId!: string;
  @IsString() @MinLength(1) @MaxLength(40) repairTicketNumber!: string;
  // VRMS's own status. Not limited to today's list, so a new one is never refused for good
  @IsString() @MinLength(1) @MaxLength(40) repairStatus!: string;
  @IsString() @MinLength(1) @MaxLength(60) repairStatusLabel!: string;
  @IsString() @MaxLength(2000) reason!: string;
  @ValidateIf((o: RepairUpdateDto) => o.expectedReturnAt !== null) @IsISO8601({ strict: true }) expectedReturnAt!: string | null;
  @IsString() @MaxLength(200) changeReason!: string;
  @IsISO8601({ strict: true }) occurredAt!: string;
}

/** Route 12: VRMS's answer to one of our expedite requests. */
export class ExpediteAnswerDto {
  @IsUUID() eventId!: string;
  @IsUUID() requestId!: string;
  @IsString() @MinLength(1) @MaxLength(40) repairTicketNumber!: string;
  @IsIn(['ACCEPTED', 'DECLINED']) decision!: 'ACCEPTED' | 'DECLINED';
  @ValidateIf((o: ExpediteAnswerDto) => o.reason !== null) @IsString() @MaxLength(2000) reason!: string | null;
  @ValidateIf((o: ExpediteAnswerDto) => o.priority !== null) @IsString() @MaxLength(20) priority!: string | null;
  @ValidateIf((o: ExpediteAnswerDto) => o.expectedReturnAt !== null) @IsISO8601({ strict: true }) expectedReturnAt!: string | null;
  @IsISO8601({ strict: true }) occurredAt!: string;
}

/** BMS Operations asks to hurry the repair of one Job Order's truck. */
export class CreateExpediteDto {
  @IsString() @MinLength(1) @MaxLength(40) jobOrderNumber!: string;
  // 5 to 1000 after trimming; the service checks the trimmed length
  @IsString() @MaxLength(1000) reason!: string;
  @ValidateIf((o: CreateExpediteDto) => o.neededBy !== undefined) @Matches(/^\d{4}-\d{2}-\d{2}$/) neededBy?: string;
}
