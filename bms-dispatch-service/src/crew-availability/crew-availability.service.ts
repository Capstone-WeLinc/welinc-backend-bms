import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import type { CrewWeeklyAvailability } from '@prisma/client';
import { CrewLeaveService, type CrewType } from '../crew-leave/crew-leave.service';
import { PrismaService } from '../prisma.service';

export const WEEKDAYS = ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY'] as const;
export type Weekday = typeof WEEKDAYS[number];
export type WeeklySchedule = Record<Weekday, boolean>;
export type CrewAvailabilityStatus = 'Available' | 'Unavailable' | 'On Duty' | 'On Leave';

export type CrewAvailabilityResult = {
  status: CrewAvailabilityStatus;
  reason: string | null;
  availabilityWeekdays: WeeklySchedule;
  availabilityIsSet: boolean;
  leaveUntil?: string;
};

const EMPTY_SCHEDULE = (): WeeklySchedule => ({
  MONDAY: false,
  TUESDAY: false,
  WEDNESDAY: false,
  THURSDAY: false,
  FRIDAY: false,
  SATURDAY: false,
  SUNDAY: false,
});

export function validServiceDate(value: unknown): string {
  const date = String(value ?? '');
  const parsed = new Date(`${date}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new BadRequestException('Choose a valid service date');
  }
  return date;
}

export function weekdayForDate(date: string): Weekday {
  const parsed = new Date(`${validServiceDate(date)}T00:00:00Z`);
  return WEEKDAYS[(parsed.getUTCDay() + 6) % 7];
}

function scheduleFromRows(rows: Array<Pick<CrewWeeklyAvailability, 'weekday' | 'isAvailable'>>): WeeklySchedule {
  const schedule = EMPTY_SCHEDULE();
  for (const row of rows) {
    if (WEEKDAYS.includes(row.weekday as Weekday)) schedule[row.weekday as Weekday] = row.isAvailable;
  }
  return schedule;
}

@Injectable()
export class CrewAvailabilityService {
  constructor(private readonly prisma: PrismaService, private readonly crewLeave: CrewLeaveService) {}

  async mine(actor: string) {
    const crew = await this.crewLeave.resolveSelfCrew(actor);
    const rows = await this.prisma.crewWeeklyAvailability.findMany({
      where: { crewType: crew.type, crewId: crew.id },
    });
    return { weekdays: scheduleFromRows(rows), isSet: rows.length > 0 };
  }

  async saveMine(actor: string, input: unknown) {
    const crew = await this.crewLeave.resolveSelfCrew(actor);
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new BadRequestException('Provide availability for each weekday');
    }
    const candidate = (input as { weekdays?: unknown }).weekdays;
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
      throw new BadRequestException('Provide availability for each weekday');
    }
    const values = candidate as Record<string, unknown>;
    if (!WEEKDAYS.every((day) => typeof values[day] === 'boolean')) {
      throw new BadRequestException('Provide a true or false value for every weekday');
    }
    const weekdays = Object.fromEntries(WEEKDAYS.map((day) => [day, values[day]])) as WeeklySchedule;
    if (!Object.values(weekdays).some(Boolean)) {
      throw new BadRequestException('Select at least one day you can work');
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.crewWeeklyAvailability.deleteMany({ where: { crewType: crew.type, crewId: crew.id } });
      await tx.crewWeeklyAvailability.createMany({
        data: WEEKDAYS.map((weekday) => ({
          crewType: crew.type,
          crewId: crew.id,
          weekday,
          isAvailable: weekdays[weekday],
        })),
      });
    });
    return { weekdays, isSet: true };
  }

  async forDate(type: CrewType, crewIds: string[], serviceDate: string): Promise<Map<string, CrewAvailabilityResult>> {
    const date = validServiceDate(serviceDate);
    const uniqueIds = [...new Set(crewIds)];
    if (!uniqueIds.length) return new Map();
    const [rows, assignments, away] = await Promise.all([
      this.prisma.crewWeeklyAvailability.findMany({
        where: { crewType: type, crewId: { in: uniqueIds } },
      }),
      this.prisma.dispatchAssignment.findMany({
        where: {
          state: { in: ['PENDING', 'CONFIRMED', 'RELEASING'] },
          serviceDate: date,
          ...(type === 'DRIVER' ? { driverId: { in: uniqueIds } } : { helperIds: { hasSome: uniqueIds } }),
        },
        select: { bookingUuid: true, dispatchTime: true, driverId: true, helperIds: true },
      }),
      this.crewLeave.onLeave(date, uniqueIds),
    ]);
    const weekday = weekdayForDate(date);
    const schedules = new Map<string, WeeklySchedule>();
    const scheduledCrew = new Set<string>();
    for (const id of uniqueIds) schedules.set(id, EMPTY_SCHEDULE());
    for (const row of rows) {
      const schedule = schedules.get(row.crewId);
      if (schedule && WEEKDAYS.includes(row.weekday as Weekday)) {
        schedule[row.weekday as Weekday] = row.isAvailable;
        scheduledCrew.add(row.crewId);
      }
    }
    const assignmentByCrew = new Map<string, typeof assignments[number]>();
    for (const assignment of assignments) {
      const ids = type === 'DRIVER'
        ? (assignment.driverId ? [assignment.driverId] : [])
        : assignment.helperIds;
      for (const id of ids) if (!assignmentByCrew.has(id)) assignmentByCrew.set(id, assignment);
    }
    const results = new Map<string, CrewAvailabilityResult>();
    for (const id of uniqueIds) {
      const availabilityWeekdays = schedules.get(id) ?? EMPTY_SCHEDULE();
      const availabilityIsSet = scheduledCrew.has(id);
      const scheduleDetails = { availabilityWeekdays, availabilityIsSet };
      const leave = away.get(id);
      if (leave) {
        results.set(id, {
          ...scheduleDetails,
          status: 'On Leave',
          reason: `${leave.kind === 'EMERGENCY' ? 'Emergency leave' : 'Approved leave'} through ${leave.endDate}`,
          leaveUntil: leave.endDate,
        });
        continue;
      }
      if (!schedules.get(id)?.[weekday]) {
        results.set(id, {
          ...scheduleDetails,
          status: 'Unavailable',
          reason: availabilityIsSet
            ? `Not marked available on ${weekdayForDisplay(weekday)}`
            : 'No weekly availability is saved',
        });
        continue;
      }
      const assignment = assignmentByCrew.get(id);
      if (assignment) {
        results.set(id, {
          ...scheduleDetails,
          status: 'On Duty',
          reason: `Already assigned to another booking${assignment.dispatchTime ? ` at ${assignment.dispatchTime}` : ''} on ${date}`,
        });
        continue;
      }
      results.set(id, { ...scheduleDetails, status: 'Available', reason: null });
    }
    return results;
  }

  async assertAssignmentAvailability(
    serviceDate: string,
    crew: Array<{ type: CrewType; id: string; name: string }>,
  ): Promise<void> {
    const date = validServiceDate(serviceDate);
    const weekday = weekdayForDate(date);
    const schedules = new Map<string, WeeklySchedule>();
    for (const type of ['DRIVER', 'HELPER'] as const) {
      const members = crew.filter((person) => person.type === type);
      if (!members.length) continue;
      const rows = await this.prisma.crewWeeklyAvailability.findMany({
        where: { crewType: type, crewId: { in: members.map((person) => person.id) } },
      });
      for (const member of members) schedules.set(member.id, EMPTY_SCHEDULE());
      for (const row of rows) {
        const schedule = schedules.get(row.crewId);
        if (schedule && WEEKDAYS.includes(row.weekday as Weekday)) schedule[row.weekday as Weekday] = row.isAvailable;
      }
    }
    const away = await this.crewLeave.onLeave(date, crew.map((person) => person.id));
    const conflicts = crew.flatMap((person) => {
      const leave = away.get(person.id);
      if (leave) {
        return [{
          ...person,
          reason: `${leave.kind === 'EMERGENCY' ? 'is on emergency leave' : 'is on approved leave'} through ${leave.endDate}`,
        }];
      }
      if (!schedules.get(person.id)?.[weekday]) {
        return [{ ...person, reason: `is unavailable on ${weekdayForDisplay(weekday)} based on weekly availability` }];
      }
      return [];
    });
    if (conflicts.length) {
      const formattedDate = new Intl.DateTimeFormat('en-US', {
        weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC',
      }).format(new Date(`${date}T00:00:00Z`));
      const includesLeave = conflicts.some((person) => person.reason.includes('leave'));
      throw new ConflictException({
        code: includesLeave ? 'CREW_ON_LEAVE' : 'CREW_WEEKLY_UNAVAILABLE',
        message: `Unable to assign team. ${conflicts.map((person) => `${person.name} ${person.reason}`).join('; ')} on ${formattedDate}.`,
        conflicts: conflicts.map(({ type, id, name, reason }) => ({ crewType: type, crewId: id, name, reason })),
        weekday,
        serviceDate: date,
      });
    }
  }
}

function weekdayForDisplay(weekday: Weekday) {
  return weekday[0] + weekday.slice(1).toLowerCase();
}
