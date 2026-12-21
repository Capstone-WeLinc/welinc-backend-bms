import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, GoneException, Injectable } from '@nestjs/common';
import { Prisma, type VmmsMaintenanceHold } from '@prisma/client';
import { PrismaService } from '../../prisma.service';
import { addDays, manilaDate, VrmsRepairsService } from '../vrms/vrms-repairs.service';
import { activeMaintenance, lockTruck } from './maintenance-block';
import { VmmsFlowAService } from './vmms-flow-a.service';
import { bodyHash } from './vmms-events.service';
import type { ConfirmHoldDto, MaintenanceHoldDto } from './maintenance.dto';

export const HOLD_MINUTES = 15;
const MAX_DAYS = 14;

const isDate = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value)
  && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && addDays(value, 0) === value;

const expired = () => new GoneException({ statusCode: 410, code: 'HOLD_EXPIRED', message: 'This hold expired or was released' });

const asConflict = (item: VmmsMaintenanceHold, start: string) => ({
  bookingNumber: null,
  jobOrderNumber: null,
  serviceDate: item.startDate > start ? item.startDate : start,
  dispatchTime: null,
  status: item.state === 'CONFIRMED' ? `MAINTENANCE ${item.workOrderNumber}` : 'MAINTENANCE HOLD',
});

/** Spec bms/0072: routes B1 to B5, maintenance dates with VMMMS. */
@Injectable()
export class MaintenanceService {
  constructor(private readonly prisma: PrismaService, private readonly repairs: VrmsRepairsService, private readonly flowA: VmmsFlowAService) {}

  /** Route B1: the same answer as repair route 9. */
  schedule(vehicleId: string, days?: string) {
    return this.repairs.schedule(vehicleId, days);
  }

  /** Route B2: a preview. Holds nothing. */
  async check(vehicleId: string, start: string | undefined, rawDays: string | undefined) {
    const days = rawDays === undefined ? 1 : Number(rawDays);
    if (!start || !isDate(start)) throw new BadRequestException('start must be a date, YYYY-MM-DD');
    if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) throw new BadRequestException(`days must be 1 to ${MAX_DAYS}`);
    const end = addDays(start, days - 1);
    const maintenance = await activeMaintenance(this.prisma, vehicleId, start, end);
    const conflicts = [...await this.trips(vehicleId, start, end), ...maintenance.map((item) => asConflict(item, start))];
    return { conflict: conflicts.length > 0, conflicts };
  }

  /** Route B3: booked trips don't stop a hold; another schedule's hold or block does. */
  async hold(dto: MaintenanceHoldDto) {
    const { startDate, endDate, vmmsVehicleId } = dto;
    if (!isDate(startDate) || !isDate(endDate) || endDate < startDate || endDate > addDays(startDate, MAX_DAYS - 1) || endDate < manilaDate()) {
      throw new BadRequestException(`Dates must run forward, not be past, and cover at most ${MAX_DAYS} days`);
    }
    const hash = bodyHash([dto.holdRequestId, vmmsVehicleId, dto.vehiclePlate, dto.maintenanceScheduleId, startDate, endDate]);
    const { hold, duplicate } = await this.prisma.$transaction(async (tx) => {
      await lockTruck(tx, vmmsVehicleId);
      const seen = await tx.vmmsMaintenanceHold.findUnique({ where: { holdRequestId: dto.holdRequestId } });
      if (seen) {
        if (seen.bodyHash !== hash) throw this.reused('holdRequestId');
        return { hold: seen, duplicate: true };
      }
      const others = (await activeMaintenance(tx, vmmsVehicleId, startDate, endDate))
        .filter((item) => item.maintenanceScheduleId !== dto.maintenanceScheduleId);
      if (others.length) {
        throw new ConflictException({
          statusCode: 409,
          code: 'MAINTENANCE_CONFLICT',
          message: 'Other maintenance already has these dates',
          conflicts: others.map((item) => asConflict(item, startDate)),
        });
      }
      const created = await tx.vmmsMaintenanceHold.create({ data: {
        id: randomUUID(), holdRequestId: dto.holdRequestId, bodyHash: hash, vehicleId: vmmsVehicleId,
        plateNumber: dto.vehiclePlate, maintenanceScheduleId: dto.maintenanceScheduleId, startDate, endDate,
        state: 'HELD', expiresAt: new Date(Date.now() + HOLD_MINUTES * 60_000),
      } });
      return { hold: created, duplicate: false };
    });
    // Read after the hold is saved: from here on no new trip can take these dates.
    return {
      holdId: hold.id,
      expiresAt: hold.expiresAt.toISOString(),
      conflicts: await this.trips(vmmsVehicleId, startDate, endDate),
      ...(duplicate ? { duplicate: true } : {}),
    };
  }

  /** Route B4: the hold becomes the block, replacing the schedule's earlier one. */
  async confirm(holdId: string, dto: ConfirmHoldDto) {
    const answer = await this.locked(holdId, async (tx, hold) => {
      if (!hold) throw expired();
      if (hold.maintenanceScheduleId !== dto.maintenanceScheduleId) {
        throw new BadRequestException('maintenanceScheduleId does not match the hold');
      }
      if (['CONFIRMED', 'REPLACED', 'CANCELLED'].includes(hold.state)) {
        if (hold.workOrderNumber !== dto.workOrderNumber) throw this.reused('holdId');
        return { holdId, blocked: true, duplicate: true };
      }
      if (hold.state !== 'HELD' || hold.expiresAt <= new Date()) throw expired();
      await tx.vmmsMaintenanceHold.updateMany({
        where: { maintenanceScheduleId: hold.maintenanceScheduleId, state: { in: ['CONFIRMED', 'PENDING'] } },
        data: { state: 'REPLACED' },
      });
      await tx.vmmsMaintenanceHold.update({
        where: { id: holdId },
        data: { state: 'CONFIRMED', workOrderNumber: dto.workOrderNumber },
      });
      await this.flowA.applyMaintenance(tx);
      return { holdId, blocked: true };
    });
    // Booking owns its status, so this runs after the block is saved; the 30-second poll retries it
    await this.flowA.syncAffectedBookingStatuses();
    return answer;
  }

  /** Route B5: safe to repeat, and fine for a hold BMS doesn't know. */
  async release(holdId: string) {
    return this.locked(holdId, async (tx, hold) => {
      if (hold && ['CONFIRMED', 'REPLACED', 'CANCELLED'].includes(hold.state)) {
        throw new ConflictException({ statusCode: 409, code: 'HOLD_CONFIRMED', message: 'This hold is confirmed: cancel the maintenance instead' });
      }
      if (hold?.state === 'HELD') await tx.vmmsMaintenanceHold.update({ where: { id: holdId }, data: { state: 'RELEASED' } });
      return { holdId, released: true };
    });
  }

  /** Blocks that haven't ended, for the office calendar. */
  async blocks() {
    const items = await this.prisma.vmmsMaintenanceHold.findMany({
      where: { state: { in: ['CONFIRMED', 'PENDING'] }, endDate: { gte: manilaDate() } },
      orderBy: { startDate: 'asc' },
      select: { id: true, vehicleId: true, plateNumber: true, startDate: true, endDate: true, workOrderNumber: true },
    });
    return { items };
  }

  /** Runs `work` under the hold's truck lock, with the hold read after the lock is taken. */
  private async locked<T>(holdId: string, work: (tx: Prisma.TransactionClient, hold: VmmsMaintenanceHold | null) => Promise<T>) {
    return this.prisma.$transaction(async (tx) => {
      const found = await tx.vmmsMaintenanceHold.findUnique({ where: { id: holdId } });
      if (!found) return work(tx, null);
      await lockTruck(tx, found.vehicleId);
      return work(tx, await tx.vmmsMaintenanceHold.findUnique({ where: { id: holdId } }));
    });
  }

  private async trips(vehicleId: string, start: string, end: string) {
    const { items } = await this.repairs.schedule(vehicleId, undefined, { from: start, to: end });
    return items;
  }

  private reused(name: string) {
    return new ConflictException({ statusCode: 409, code: 'EVENT_ID_REUSED', message: `This ${name} was already used with a different body` });
  }
}
