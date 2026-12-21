import { BadRequestException, ConflictException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { BookingClient, BookingRecord } from '../booking-client.service';
import { FleetService } from '../fleet/fleet.service';
import { checkBookingTiming, worstTiming, type TimedBooking, type TimingResult } from './assignment-timing';
import { assertNoMaintenance, lockTruck } from '../integrations/vmms/maintenance-block';
import { TripEligibilityService } from '../integrations/vmms/trip-eligibility.service';
import { queueNotifications } from '../notifications/notification-outbox';
import { assignedNotices, crewAccounts, truckReplacedNotices } from '../notifications/dispatch-notices';

const TRAVEL_CACHE_MS = 6 * 60 * 60 * 1000;

/**
 * Spec bms/0056: a truck with no booked type stored only has its VMMMS size category. These are the
 * booked types each category can carry (the spec bms/0030 rule). Heavy Duty has none.
 */
const CATEGORY_TRUCK_TYPES: Record<string, string[]> = {
  'medium duty': ['6w 14ft. with lifter'],
  'light duty': ['10ft. closed van', '4w l300 fb van'],
};
export const normalType = (value?: string | null) => String(value ?? '').trim().toLowerCase();
export function carriesType(truckType: string, wanted: string) {
  return Boolean(wanted) && (truckType === wanted || (CATEGORY_TRUCK_TYPES[truckType]?.includes(wanted) ?? false));
}

function requireUuid(value: string) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
    throw new BadRequestException('Expected a booking or job order UUID');
  }
}

/** Today's date in Manila as YYYY-MM-DD, the same calendar the bookings use. */
function manilaToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

/** The booking statuses the schedule list shows. */
const SCHEDULE_STATUSES = ['For Plotting', 'Rescheduled', 'Assigned', 'Needs Reschedule'];
/** Operations' "Next 7 days" and the job orders shown on the dashboard (spec bms/0033). */
const DASHBOARD_UPCOMING_DAYS = 7;
/** Jobs counted in the Weekly Job Volume chart: every booking still on the books, not Cancelled. */
const VOLUME_STATUSES = [...SCHEDULE_STATUSES, 'Completed'];
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const ELIGIBLE_JOB_ORDER_BOOKING_STATUSES = ['Assigned', 'Confirmed', 'Scheduled'];

function addDateDays(dateKey: string, days: number) {
  const [year, month, day] = dateKey.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

/** Two calendar days, YYYY-MM-DD, the first on or before the second (spec bms/0034). */
function dayRange(from: unknown, to: unknown) {
  const valid = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && addDateDays(value, 0) === value;
  if (!valid(from) || !valid(to)) throw new BadRequestException('from and to must be dates like 2026-11-10');
  if (from > to) throw new BadRequestException('from must be on or before to');
  return { from, to };
}

/**
 * Reads an assignment request. A Subcon booking is done by a subcontractor's own truck and driver,
 * so it has no garage, vehicle or driver of ours: those are stored as null and only helpers are assigned.
 */
function assignmentFields(input: Record<string, unknown>) {
  const deliveryType = String(input.deliveryType ?? '');
  const subcon = deliveryType === 'Subcon';
  return {
    dispatchTime: String(input.dispatchTime ?? input.time ?? ''),
    deliveryType,
    subcon,
    garage: subcon ? null : String(input.garage ?? ''),
    vehicleId: subcon ? null : String(input.vehicleId ?? ''),
    driverId: subcon ? null : String(input.driverId ?? ''),
    helperIds: input.helperIds,
    // Spec bms/0088: Operations may knowingly use a truck from another garage.
    borrowFromOtherGarage: input.borrowFromOtherGarage === true,
  };
}

/** Matches another assignment that holds the same truck, driver or any of the helpers. */
function sharesCrew(vehicleId: string | null, driverId: string | null, helperIds: string[]) {
  return [
    ...(vehicleId ? [{ vehicleId }] : []),
    ...(driverId ? [{ driverId }] : []),
    { helperIds: { hasSome: helperIds } },
  ];
}

/** Subcon assignments have no driver of ours; everything else needs one before a job order. */
function hasRequiredCrew(assignment: { deliveryType: string | null; driverId: string | null; vehicleId: string | null; garage: string | null; dispatchTime: string | null; helperIds: string[] }) {
  return Boolean(assignment.dispatchTime) && assignment.helperIds.length > 0 &&
    (assignment.deliveryType === 'Subcon' || Boolean(assignment.deliveryType && assignment.driverId && assignment.vehicleId && assignment.garage));
}

@Injectable()
export class DispatchService {
  // Each lookup is a paid Google request, and the same addresses repeat while a dialog is open.
  private readonly travelCache = new Map<string, { minutes: number; expiresAt: number }>();

  constructor(private readonly prisma: PrismaService, private readonly bookings: BookingClient, private readonly fleet: FleetService, private readonly eligibility?: TripEligibilityService) {}

  /** Repair legacy/interrupted Pending rows from their authoritative assignment without resending notices. */
  private async catchUpDistributions(only?: string[]) {
    if (only && !only.length) return;
    if (typeof this.prisma.$executeRaw !== 'function') return;
    // A Pending order attached to a reschedule status must stay Pending even after the
    // temporary VMMMS impact row clears. Check Booking's owning service before repairing it.
    const candidates = await this.prisma.$queryRaw<Array<{ bookingUuid: string }>>`
      SELECT jo.booking_uuid::text AS "bookingUuid"
      FROM dispatch_job_orders AS jo
      JOIN dispatch_assignments AS da ON jo.booking_uuid = da.booking_uuid
      WHERE jo.status = 'Pending' AND jo.state = 'ACTIVE'
        AND jo.service_date = da.service_date
        AND da.state = 'CONFIRMED' AND cardinality(da.helper_ids) > 0 AND da.dispatch_time IS NOT NULL
        AND (lower(da.delivery_type) = 'subcon' OR
          (da.delivery_type IS NOT NULL AND da.driver_id IS NOT NULL AND da.vehicle_id IS NOT NULL AND da.garage IS NOT NULL))
        AND NOT EXISTS (SELECT 1 FROM vmms_work_impacts AS wi WHERE wi.booking_uuid = jo.booking_uuid)
        ${only ? Prisma.sql`AND jo.booking_uuid = ANY(${only}::uuid[])` : Prisma.empty}
    `;
    const candidateIds = [...new Set(candidates.map((item) => item.bookingUuid))];
    if (!candidateIds.length) return;
    const bookings = await this.bookings.byIds(candidateIds);
    const eligibleIds = bookings
      .filter((booking) => ['Assigned', 'Confirmed', 'Scheduled'].includes(booking.status))
      .map((booking) => booking.id);
    if (!eligibleIds.length) return;
    await this.prisma.$executeRaw`
      UPDATE dispatch_job_orders AS jo
      SET status = 'Distributed', updated_at = NOW()
      FROM dispatch_assignments AS da
      WHERE jo.booking_uuid = da.booking_uuid
        AND jo.booking_uuid = ANY(${eligibleIds}::uuid[])
        AND jo.status = 'Pending' AND jo.state = 'ACTIVE'
        AND jo.service_date = da.service_date
        AND da.state = 'CONFIRMED' AND cardinality(da.helper_ids) > 0 AND da.dispatch_time IS NOT NULL
        AND (lower(da.delivery_type) = 'subcon' OR
          (da.delivery_type IS NOT NULL AND da.driver_id IS NOT NULL AND da.vehicle_id IS NOT NULL AND da.garage IS NOT NULL))
        AND NOT EXISTS (SELECT 1 FROM vmms_work_impacts AS wi WHERE wi.booking_uuid = jo.booking_uuid)
    `;
  }

  private async travelMinutes(from: string, to: string) {
    const key = `${from}|${to}`;
    const cached = this.travelCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.minutes;
    try {
      const { durationMin } = await this.bookings.route(from, to);
      this.travelCache.set(key, { minutes: durationMin, expiresAt: Date.now() + TRAVEL_CACHE_MS });
      return durationMin;
    } catch {
      return null;
    }
  }

  /** How each truck, driver and helper already working on this booking's date fits with it. Anyone not listed is free. */
  async resourceTiming(id: string) {
    requireUuid(id);
    const booking = await this.bookings.get(id);
    const others = await this.prisma.dispatchAssignment.findMany({ where: {
      bookingUuid: { not: id }, serviceDate: booking.date, state: { in: ['PENDING', 'CONFIRMED', 'RELEASING'] },
    } });
    const toTimed = (record: BookingRecord): TimedBooking => ({
      bookingNo: record.bookingNo || record.bookingId, pickupTime: record.preferredTime,
      pickupAddress: record.pickupAddress, deliveryAddress: record.deliveryAddress,
    });
    const groups = { vehicles: new Map<string, TimingResult[]>(), drivers: new Map<string, TimingResult[]>(), helpers: new Map<string, TimingResult[]>() };
    const add = (group: Map<string, TimingResult[]>, key: string | null, result: TimingResult) => {
      if (key) group.set(key, [...(group.get(key) ?? []), result]);
    };
    await Promise.all(others.map(async (other) => {
      const result = await checkBookingTiming(toTimed(booking), toTimed(await this.bookings.get(other.bookingUuid)),
        (from, to) => this.travelMinutes(from, to));
      add(groups.vehicles, other.vehicleId, result);
      add(groups.drivers, other.driverId, result);
      other.helperIds.forEach((helperId) => add(groups.helpers, helperId, result));
    }));
    const summarize = (group: Map<string, TimingResult[]>) => Object.fromEntries([...group].map(([key, results]) => [key, worstTiming(results)]));
    return { vehicles: summarize(groups.vehicles), drivers: summarize(groups.drivers), helpers: summarize(groups.helpers) };
  }

  /** Spec bms/0083: advisory preview; assigning checks again. */
  async tripEligibility(id: string, vehicleId: string, dispatchTime: string) {
    requireUuid(id);
    requireUuid(vehicleId);
    if (!this.eligibility) return { status: 'disabled' as const };
    return this.eligibility.check(await this.bookings.get(id), vehicleId, dispatchTime);
  }

  private async enforceTiming(id: string, input: { vehicleId: string | null; driverId: string | null; helperIds: string[] }, travelConfirmed: boolean) {
    const timing = await this.resourceTiming(id);
    const results = [
      input.vehicleId ? timing.vehicles[input.vehicleId] : undefined, input.driverId ? timing.drivers[input.driverId] : undefined,
      ...input.helperIds.map((helperId) => timing.helpers[helperId]),
    ].filter((result): result is TimingResult => Boolean(result));
    const worst = worstTiming(results);
    if (worst.status === 'blocked') throw new ConflictException(worst.message);
    if (worst.status === 'unverified' && !travelConfirmed) {
      throw new ConflictException(`${worst.message} Confirm the timing yourself to continue.`);
    }
  }

  private formatSchedule(booking: BookingRecord, assignment?: { dispatchTime: string | null; garage: string | null; deliveryType: string | null; vehicleId: string | null; driverId: string | null; helperIds: string[]; state: string } | null,
    fleet?: { vehicles: Awaited<ReturnType<FleetService['vehicles']>>; drivers: Awaited<ReturnType<FleetService['drivers']>>; helpers: Awaited<ReturnType<FleetService['helpers']>> }) {
    const assigned = assignment?.state === 'CONFIRMED';
    return {
      ...booking, amount: booking.amount === null ? null : Number(booking.amount),
      bookingStatus: booking.status === 'Needs Reschedule' ? booking.status : assigned ? 'Assigned' : booking.status,
      status: assigned ? 'Assigned' : 'Unassigned',
      pickupTime: booking.preferredTime ?? '', dispatchTime: assignment?.dispatchTime ?? '',
      origin: booking.pickupAddress ?? 'Unknown pickup', destination: booking.deliveryAddress ?? 'Unknown delivery',
      garage: assignment?.garage ?? null, deliveryType: assignment?.deliveryType ?? null,
      vehicleId: assignment?.vehicleId ?? null, driverId: assignment?.driverId ?? null,
      helperIds: assignment?.helperIds ?? [],
      vehicle: fleet?.vehicles.find((item) => item.id === assignment?.vehicleId) ?? null,
      assignedDriver: fleet?.drivers.find((item) => item.id === assignment?.driverId) ?? null,
      assignedHelpers: fleet?.helpers.filter((item) => assignment?.helperIds.includes(item.id)) ?? [],
    };
  }

  /**
   * The schedule list: bookings For Plotting, Rescheduled or Assigned, newest first, with their confirmed
   * assignment. Spec bms/0042: booking sends only those bookings and only their assignments are read,
   * instead of every booking and every confirmed assignment.
   */
  async schedules() {
    const [bookings, vehicles, drivers, helpers] = await Promise.all([
      this.bookings.search({ statuses: SCHEDULE_STATUSES, newestFirst: true }),
      this.fleet.vehicles(), this.fleet.drivers(), this.fleet.helpers(),
    ]);
    const assignments = bookings.length
      ? await this.prisma.dispatchAssignment.findMany({ where: { bookingUuid: { in: bookings.map((item) => item.id) }, state: 'CONFIRMED' } })
      : [];
    const byBooking = new Map(assignments.map((item) => [item.bookingUuid, item]));
    return bookings.map((item) => this.formatSchedule(item, byBooking.get(item.id), { vehicles, drivers, helpers }));
  }

  /**
   * Spec bms/0033: the Admin and Operations dashboards' scheduling figures, without loading every
   * booking. The booking service sends only today's schedulable bookings and the ones still to plot
   * up to a week ahead; only those bookings' assignments are read. "Unassigned" is the schedule
   * list's rule: no confirmed assignment. Before today and in the next days, a booking still to plot
   * is For Plotting or Rescheduled; one marked Assigned has its confirmed assignment.
   */
  async schedulingDashboard() {
    await this.catchUpDistributions();
    const today = manilaToday();
    const lastUpcoming = addDateDays(today, DASHBOARD_UPCOMING_DAYS);
    const weekStart = addDateDays(today, -((new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7));
    const [todays, toPlot, weekJobs, vehicles, drivers, helpers] = await Promise.all([
      this.bookings.search({ statuses: SCHEDULE_STATUSES, dateFrom: today, dateTo: today }),
      this.bookings.search({ statuses: ['For Plotting', 'Rescheduled'], dateTo: lastUpcoming }),
      this.bookings.search({ statuses: VOLUME_STATUSES, dateFrom: weekStart, dateTo: addDateDays(weekStart, 6) }),
      this.fleet.vehicles(), this.fleet.drivers(), this.fleet.helpers(),
    ]);
    const ids = [...new Set([...todays, ...toPlot].map((item) => item.id))];
    const [assignments, todaysOrders] = await Promise.all([
      ids.length ? this.prisma.dispatchAssignment.findMany({ where: { bookingUuid: { in: ids }, state: 'CONFIRMED' } }) : Promise.resolve([]),
      todays.length ? this.prisma.dispatchJobOrder.findMany({ where: { bookingUuid: { in: todays.map((item) => item.id) } }, select: { bookingUuid: true, truck: true } }) : Promise.resolve([]),
    ]);
    const byBooking = new Map(assignments.map((item) => [item.bookingUuid, item]));
    const truckByBooking = new Map(todaysOrders.map((item) => [item.bookingUuid, item.truck]));
    const unassigned = (date: (value: string) => boolean) => toPlot.filter((item) => !byBooking.has(item.id) && date(item.date)).length;
    return {
      today,
      // Every job dated today; the page leaves out an unassigned one whose pickup time has passed
      todaysJobs: todays.map((item) => ({
        ...this.formatSchedule(item, byBooking.get(item.id), { vehicles, drivers, helpers }),
        // Saved job orders still know the plate after a truck leaves the fleet
        jobOrderTruck: truckByBooking.get(item.id) ?? null,
      })),
      unassigned: {
        beforeToday: unassigned((date) => date < today),
        nextDays: unassigned((date) => date > today && date <= lastUpcoming),
      },
      // Spec bms/0076: only the count; the rows are no longer sent
      toDistribute: { total: await this.jobOrdersToDistributeCount() },
      // Spec bms/0076: jobs per day for this Monday to Sunday, for the Operations "Weekly Job Volume" chart
      weeklyVolume: WEEKDAYS.map((day, index) => {
        const date = addDateDays(weekStart, index);
        return { day, date, jobs: weekJobs.filter((item) => String(item.date).slice(0, 10) === date).length };
      }),
    };
  }

  /**
   * Job orders not yet distributed whose assignment is complete, the way the job order list counts
   * them (any status but Distributed), soonest service date first: the count.
   */
  private async jobOrdersToDistributeCount() {
    const orders = await this.prisma.dispatchJobOrder.findMany({
      where: { state: 'ACTIVE', NOT: { status: { equals: 'Distributed', mode: 'insensitive' } } },
      orderBy: [{ serviceDate: 'asc' }, { createdAt: 'desc' }],
    });
    if (!orders.length) return 0;
    const assignments = await this.prisma.dispatchAssignment.findMany({
      where: {
        bookingUuid: { in: orders.map((item) => item.bookingUuid) },
        state: 'CONFIRMED', helperIds: { isEmpty: false }, dispatchTime: { not: null },
        OR: [
          { deliveryType: 'Subcon' },
          { deliveryType: { not: null }, driverId: { not: null }, vehicleId: { not: null }, garage: { not: null } },
        ],
      },
      select: { bookingUuid: true, serviceDate: true },
    });
    const orderByBooking = new Map(orders.map((item) => [item.bookingUuid, item]));
    const complete = new Set(assignments
      .filter((item) => orderByBooking.get(item.bookingUuid)?.serviceDate === item.serviceDate)
      .map((item) => item.bookingUuid));
    const ready = orders.filter((item) => complete.has(item.bookingUuid));
    const bookingById = new Map((await this.bookings.byIds(ready.map((item) => item.bookingUuid))).map((booking) => [booking.id, booking]));
    const eligible = ready.filter((item) => ELIGIBLE_JOB_ORDER_BOOKING_STATUSES.includes(bookingById.get(item.bookingUuid)?.status ?? ''));
    return eligible.length;
  }

  async schedule(id: string) {
    requireUuid(id);
    const [booking, assignment, vehicles, drivers, helpers] = await Promise.all([
      this.bookings.get(id), this.prisma.dispatchAssignment.findUnique({ where: { bookingUuid: id } }),
      this.fleet.vehicles(), this.fleet.drivers(), this.fleet.helpers(),
    ]);
    return this.formatSchedule(booking, assignment, { vehicles, drivers, helpers });
  }

  /** `only` limits the answer to those bookings (spec bms/0033), so a caller never gets the whole history. */
  async postServiceReadyBookingUuids(only?: string[]) {
    const today = manilaToday();
    await this.catchUpDistributions(only);
    const distributedOrders = await this.prisma.dispatchJobOrder.findMany({
      where: { status: 'Distributed', state: 'ACTIVE', serviceDate: { lte: today }, truck: { not: null }, team: { not: null }, ...(only && { bookingUuid: { in: only } }) },
      select: { bookingUuid: true },
    });
    if (!distributedOrders.length) return [];
    const assignments = await this.prisma.dispatchAssignment.findMany({
      where: {
        bookingUuid: { in: distributedOrders.map((item) => item.bookingUuid) },
        state: 'CONFIRMED', helperIds: { isEmpty: false }, dispatchTime: { not: null },
        OR: [
          { deliveryType: 'Subcon' },
          { deliveryType: { not: null }, driverId: { not: null }, vehicleId: { not: null }, garage: { not: null } },
        ],
      },
      select: { bookingUuid: true },
    });
    const assignedIds = assignments.map((item) => item.bookingUuid);
    const bookingRows = await this.bookings.byIds(assignedIds);
    const eligible = new Set(bookingRows
      // Spec bms/0062: the driver's post-service submission marks the booking Completed, so it stays ready.
      .filter((booking) => booking.status === 'Completed' || ELIGIBLE_JOB_ORDER_BOOKING_STATUSES.includes(booking.status))
      .map((booking) => booking.id));
    return assignedIds.filter((id) => eligible.has(id));
  }

  private async releaseAssignment(id: string) {
    let current = await this.prisma.dispatchAssignment.findUniqueOrThrow({ where: { id } });
    const order = await this.prisma.dispatchJobOrder.findUnique({ where: { bookingUuid: id } });
    if (current.state === 'CONFIRMED') {
      const booking = await this.bookings.get(id);
      if (booking.status !== 'Assigned' || booking.paymentHold) throw new ConflictException('Booking work or payment prevents reassignment');
      const changed = await this.prisma.dispatchAssignment.updateMany({
        where: { id, state: 'CONFIRMED' },
        data: { state: 'RELEASING', releaseCommandId: randomUUID(), releaseBookingVersion: booking.version, lastError: null },
      });
      if (changed.count !== 1) throw new ConflictException('Assignment changed; retry');
      current = await this.prisma.dispatchAssignment.findUniqueOrThrow({ where: { id } });
    }
    if (current.state !== 'RELEASING') throw new ConflictException('Assignment is not ready to release');
    try {
      try {
        await this.bookings.command(id, {
          commandId: current.releaseCommandId, kind: 'ReleaseAssignment',
          expectedVersion: current.releaseBookingVersion, reference: current.id,
        });
      } catch (error) {
        if (!(error instanceof ConflictException)) throw error;
        const booking = await this.bookings.get(id);
        if (booking.status !== 'Assigned' || booking.paymentHold) throw error;
        current = await this.prisma.dispatchAssignment.update({ where: { id }, data: {
          releaseCommandId: randomUUID(), releaseBookingVersion: booking.version,
        } });
        await this.bookings.command(id, {
          commandId: current.releaseCommandId, kind: 'ReleaseAssignment',
          expectedVersion: current.releaseBookingVersion, reference: current.id,
        });
      }
    } catch (error) {
      await this.prisma.dispatchAssignment.update({ where: { id }, data: {
        lastError: error instanceof Error ? error.message.slice(0, 1000) : 'Unknown release error',
      } });
      throw error;
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.dispatchAssignment.update({ where: { id }, data: { state: 'REJECTED', lastError: null } });
      if (order) await tx.dispatchJobOrder.update({ where: { id: order.id }, data: { state: 'SUPERSEDED', status: 'Pending' } });
    });
  }

  async assign(id: string, input: Record<string, unknown>, actor: string) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(actor)) throw new BadRequestException('Unable to identify the assigning user');
    await this.enforcePermitCrewLock(id, input);
    // The usual slot and travel-time (double-booking) checks still run for every assignment, permit or not.
    const validated = await this.validateAssignment(id, input);
    await this.enforceTiming(id, validated, input.travelConfirmed === true);
    return this.confirmAssignment(id, validated, actor);
  }

  /**
   * A booking that needs a barangay pass / permit is filed under a specific truck and crew, so once it is
   * assigned Operations can no longer swap them. Dispatch time, garage and delivery type may still change.
   * A reschedule or cancellation (approved by Admin) clears the assignment and lifts the lock.
   */
  private async enforcePermitCrewLock(id: string, input: Record<string, unknown>) {
    requireUuid(id);
    const [booking, assignment] = await Promise.all([
      this.bookings.get(id),
      this.prisma.dispatchAssignment.findUnique({ where: { bookingUuid: id } }),
    ]);
    if (!booking.permitRequired || !assignment || !['PENDING', 'CONFIRMED', 'RELEASING'].includes(assignment.state)) return;
    const requested = assignmentFields(input);
    const requestedHelpers = Array.isArray(input.helperIds) ? (input.helperIds as unknown[]).map(String) : [];
    const sameHelpers = requestedHelpers.length === assignment.helperIds.length &&
      [...requestedHelpers].sort().join('|') === [...assignment.helperIds].sort().join('|');
    if (requested.vehicleId !== assignment.vehicleId || requested.driverId !== assignment.driverId || !sameHelpers) {
      throw new ConflictException('This booking requires a permit, so its truck, driver and helpers are locked once assigned. You can still change the dispatch time, garage and delivery type.');
    }
  }

  /** Spec bms/0072: writes the trip under the truck's lock, unless maintenance has the date. */
  private takeTruck<T>(vehicleId: string | null, date: string, write: (tx: Prisma.TransactionClient) => Promise<T>) {
    return this.prisma.$transaction(async (tx) => {
      if (vehicleId) {
        await lockTruck(tx, vehicleId);
        await assertNoMaintenance(tx, vehicleId, date);
      }
      return write(tx);
    });
  }

  async validateAssignment(id: string, input: Record<string, unknown>) {
    requireUuid(id);
    const { dispatchTime, garage, deliveryType, vehicleId, driverId, helperIds, subcon, borrowFromOtherGarage } = assignmentFields(input);
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(dispatchTime) || (!subcon && !garage) || !['Inhouse', 'Subcon'].includes(deliveryType) ||
      !Array.isArray(helperIds) || helperIds.length === 0 || helperIds.some((value) => typeof value !== 'string')) {
      throw new BadRequestException(subcon
        ? 'Complete dispatch time, delivery type, and helpers'
        : 'Complete dispatch time, garage, delivery type, vehicle, driver, and helpers');
    }
    const booking = await this.bookings.get(id);
    if (booking.status === 'Needs Reschedule') {
      throw new ConflictException('Booking needs to be rescheduled before it can receive a Job Order');
    }
    // A truck can't be sent on a day that has already gone; CS reschedules first.
    if (String(booking.date ?? '').slice(0, 10) < manilaToday()) {
      throw new ConflictException('The service date has passed. Customer Service needs to reschedule this booking before it can be assigned.');
    }
    const assignment = await this.prisma.dispatchAssignment.findUnique({ where: { bookingUuid: id } });
    if (!assignment && !['For Plotting', 'Rescheduled'].includes(booking.status)) {
      throw new ConflictException('Booking is not ready for assignment');
    }
    if (!subcon) {
      const activeGarage = (await this.fleet.garages()).some((item) => item.name === garage);
      if (!activeGarage) throw new BadRequestException('Garage is unavailable');
    }
    await this.fleet.checkAssignment(vehicleId, driverId, helperIds as string[], String(booking.date ?? ''));
    if (!subcon && !borrowFromOtherGarage) await this.fleet.assertTruckInGarage(vehicleId, garage);
    // Spec bms/0072: asked here first, so a refused reassignment keeps the team it has
    if (vehicleId) await assertNoMaintenance(this.prisma, vehicleId, String(booking.date ?? ''));
    // Spec bms/0083: after the truck's own availability, so a repair or maintenance reason still wins.
    await this.eligibility?.assertEligible(booking, vehicleId, dispatchTime);
    if ((await this.bookings.pendingChange(id)).pending) throw new ConflictException('This booking has a pending reschedule or cancellation request');
    const conflict = await this.prisma.dispatchAssignment.findFirst({ where: {
      bookingUuid: { not: id }, serviceDate: booking.date, dispatchTime,
      state: { in: ['PENDING', 'CONFIRMED', 'RELEASING'] },
      OR: sharesCrew(vehicleId, driverId, helperIds as string[]),
    } });
    if (conflict) throw new ConflictException('Vehicle or crew is already assigned in this slot');
    const [vehicles, drivers, helpers] = await Promise.all([this.fleet.vehicles(), this.fleet.drivers(), this.fleet.helpers()]);
    return {
      dispatchTime, garage, deliveryType, vehicleId, driverId, helperIds: helperIds as string[],
      vehicleLabel: subcon ? 'Subcon' : vehicles.find((item) => item.id === vehicleId)?.plateNumber ?? 'Unavailable vehicle',
      driverName: subcon ? 'Subcon' : drivers.find((item) => item.id === driverId)?.fullName ?? driverId,
      helperNames: (helperIds as string[]).map((helperId) => helpers.find((item) => item.id === helperId)?.fullName ?? helperId),
    };
  }

  /**
   * Spec bms/0056 amendment: Operations swaps only the truck of a booking flagged Needs Reschedule
   * because its truck became unavailable. The date, driver, helpers, time and garage stay as they are;
   * the flag clears and the booking is Assigned again. Nothing is chosen automatically.
   */
  async replaceFlaggedVehicle(id: string, input: Record<string, unknown>, actor?: string) {
    requireUuid(id);
    const vehicleId = typeof input.vehicleId === 'string' ? input.vehicleId : '';
    requireUuid(vehicleId);
    const booking = await this.bookings.get(id) as BookingRecord & { selectedTruck?: { name?: string; truckTypeId?: string } | null };
    if (booking.status !== 'Needs Reschedule') {
      throw new ConflictException('Only a booking that needs rescheduling can have its truck replaced here');
    }
    if (booking.rescheduleApprovalRequired) {
      throw new ConflictException('This booking needs a new date approved by Admin; its truck cannot be replaced');
    }
    if (booking.paymentHold) throw new ConflictException('Booking payment prevents reassignment');
    if (String(booking.date ?? '').slice(0, 10) < manilaToday()) {
      throw new ConflictException('The service date has passed. Customer Service needs to reschedule this booking.');
    }
    if ((await this.bookings.pendingChange(id)).pending) throw new ConflictException('This booking has a pending reschedule or cancellation request');
    const assignment = await this.prisma.dispatchAssignment.findUnique({ where: { bookingUuid: id } });
    if (!assignment || assignment.state !== 'CONFIRMED' || !assignment.vehicleId || !assignment.driverId) {
      throw new ConflictException('This booking has no confirmed truck assignment to replace');
    }
    if (assignment.vehicleId === vehicleId) throw new ConflictException('Choose a different truck');

    // Same type as the customer's original choice (or, with none recorded, as the truck being replaced).
    const fleet = await this.fleet.vehicles();
    const next = fleet.find((item) => item.id === vehicleId);
    const previous = fleet.find((item) => item.id === assignment.vehicleId);
    const typeOf = (item?: { truckTypeId?: string | null; type?: string | null }) => normalType(item?.truckTypeId || item?.type);
    const wanted = normalType(booking.selectedTruck?.truckTypeId || booking.selectedTruck?.name) || typeOf(previous);
    if (!next || !carriesType(typeOf(next), wanted)) {
      throw new ConflictException('The replacement must be the same truck type the customer chose');
    }
    // AVAILABLE in VMMMS (not under repair or maintenance), crew still valid, and free on the date.
    await this.fleet.checkAssignment(vehicleId, assignment.driverId, assignment.helperIds, String(booking.date ?? ''));
    await this.fleet.assertTruckInGarage(vehicleId, assignment.garage);
    const held = await this.prisma.dispatchAssignment.findFirst({ where: {
      bookingUuid: { not: id }, serviceDate: booking.date, vehicleId, state: { in: ['PENDING', 'CONFIRMED', 'RELEASING'] },
    } });
    if (held) throw new ConflictException('That truck is already booked on this date');
    await this.eligibility?.assertEligible(booking, vehicleId, assignment.dispatchTime);

    const oldVehicleId = assignment.vehicleId;
    const plate = next.plateNumber ?? 'Subcon';
    await this.takeTruck(vehicleId, booking.date, async (tx) => {
      await tx.dispatchAssignment.update({ where: { id: assignment.id }, data: { vehicleId, updatedAt: new Date() } });
      await tx.dispatchJobOrder.updateMany({ where: { bookingUuid: id }, data: { truck: plate, updatedAt: new Date() } });
      // The old truck's Flow A record would flag the booking again before the next fleet check clears it.
      await tx.vmmsWorkImpact.deleteMany({ where: { bookingUuid: id } });
    });
    try {
      await this.bookings.command(id, {
        commandId: randomUUID(), kind: 'ReassignVehicle', expectedVersion: booking.version, reference: assignment.id, actor,
      });
    } catch (error) {
      await this.prisma.$transaction(async (tx) => {
        await tx.dispatchAssignment.update({ where: { id: assignment.id }, data: { vehicleId: oldVehicleId, updatedAt: new Date() } });
        await tx.dispatchJobOrder.updateMany({ where: { bookingUuid: id }, data: { truck: previous?.plateNumber ?? plate, updatedAt: new Date() } });
      });
      throw error;
    }
    // Flow A held the Job Order as Pending; with a working truck it goes back to the crew, who are told.
    await this.prisma.$transaction(async (tx) => {
      await tx.dispatchJobOrder.updateMany({ where: { bookingUuid: id }, data: { status: 'Distributed', updatedAt: new Date() } });
      const crew = await crewAccounts(tx, assignment.driverId, assignment.helperIds);
      await queueNotifications(tx, truckReplacedNotices({
        booking: { bookingUuid: id, bookingNo: booking.bookingNo, client: booking.client, date: booking.date },
        from: previous?.plateNumber ?? 'previously assigned', to: plate, changeKey: `${booking.version}:${vehicleId}`, actorId: actor || null, crew,
      }));
    });
    return this.schedule(id);
  }

  private async confirmAssignment(id: string, input: Record<string, unknown>, actor?: string) {
    requireUuid(id);
    const { dispatchTime, garage, deliveryType, vehicleId, driverId, helperIds } = assignmentFields(input);
    let booking = await this.bookings.get(id);
    if (booking.status === 'Needs Reschedule') {
      throw new ConflictException('Booking needs to be rescheduled before it can receive a Job Order');
    }
    const vehicle = await this.fleet.checkAssignment(vehicleId, driverId, helperIds as string[], String(booking.date ?? ''));
    const assignedDriverName = driverId
      ? String((await this.fleet.drivers()).find((item) => item.id === driverId)?.fullName ?? driverId)
      : null;
    // Sent with ConfirmAssignment so the customer's "Team assigned" email can name the truck and crew.
    // (Booking emails while this assignment is still PENDING here, so it can't look the team up itself.)
    // A Subcon assignment has no truck or driver of ours, so the email lists only the helpers.
    const [fleetVehicles, fleetHelpers] = await Promise.all([this.fleet.vehicles(), this.fleet.helpers()]);
    const truck = vehicleId ? fleetVehicles.find((item) => item.id === vehicleId) : undefined;
    const helperNames = (helperIds as string[]).map((helperId) => fleetHelpers.find((item) => item.id === helperId)?.fullName).filter((name): name is string => Boolean(name));
    const team = {
      truck: truck ? `${truck.plateNumber} ${truck.alias ?? ''}`.trim() : vehicle.plateNumber ?? undefined,
      driverName: assignedDriverName ?? undefined,
      helperNames,
      dispatchTime,
    };
    // The job order's truck and team columns: Subcon has no plate or driver, so it shows "Subcon" and the helpers.
    const jobOrderTruck = vehicle.plateNumber ?? 'Subcon';
    const jobOrderTeam = (assignedDriverName ?? (helperNames.join(', ') || 'Subcon')).slice(0, 100);
    let assignment = await this.prisma.dispatchAssignment.findUnique({ where: { bookingUuid: id } });
    // The team before this assignment, to tell each person what changed for them (spec bms/0023): the
    // confirmed team being replaced, or the team a reschedule released. Read before the row is updated.
    const previousTruckId = assignment?.state === 'CONFIRMED' ? assignment.vehicleId : null;
    const previousCrew = assignment?.state === 'CONFIRMED'
      ? { driverId: assignment.driverId, helperIds: assignment.helperIds, serviceDate: assignment.serviceDate, dispatchTime: assignment.dispatchTime }
      : assignment && (assignment.releasedDriverId || assignment.releasedHelperIds.length)
        ? { driverId: assignment.releasedDriverId, helperIds: assignment.releasedHelperIds, serviceDate: assignment.serviceDate, dispatchTime: assignment.dispatchTime }
        : null;
    if (!assignment && (!['For Plotting', 'Rescheduled'].includes(booking.status) || booking.operationalHold || booking.paymentHold)) {
      throw new ConflictException('Booking is no longer ready for assignment');
    }
    if (assignment?.state === 'CONFIRMED') {
      if (assignment.dispatchTime === dispatchTime && assignment.vehicleId === vehicleId && assignment.driverId === driverId &&
        assignment.garage === garage && assignment.deliveryType === deliveryType &&
        JSON.stringify(assignment.helperIds) === JSON.stringify(helperIds)) return this.schedule(id);
      if (booking.status !== 'Assigned' || booking.paymentHold) throw new ConflictException('Booking work or payment prevents reassignment');
      const conflicting = await this.prisma.dispatchAssignment.findFirst({ where: {
        id: { not: id }, serviceDate: booking.date, dispatchTime,
        state: { in: ['PENDING', 'CONFIRMED', 'RELEASING'] },
        OR: sharesCrew(vehicleId, driverId, helperIds as string[]),
      } });
      if (conflicting) throw new ConflictException('Vehicle or crew is held in this slot');
      await this.releaseAssignment(id);
      booking = await this.bookings.get(id);
      assignment = await this.prisma.dispatchAssignment.findUnique({ where: { bookingUuid: id } });
    }
    if (assignment?.state === 'RELEASING') {
      await this.releaseAssignment(id);
      booking = await this.bookings.get(id);
      assignment = await this.prisma.dispatchAssignment.findUnique({ where: { bookingUuid: id } });
    }
    if (assignment?.state === 'REJECTED') {
      if (!['For Plotting', 'Rescheduled'].includes(booking.status) || booking.operationalHold) {
        throw new ConflictException('Booking is no longer ready for assignment');
      }
      assignment = await this.takeTruck(vehicleId, booking.date, (tx) => tx.dispatchAssignment.update({ where: { id }, data: {
        serviceDate: booking.date, dispatchTime, garage, deliveryType, vehicleId, driverId,
        helperIds: helperIds as string[], state: 'PENDING', confirmCommandId: randomUUID(),
        bookingVersion: booking.version, lastError: null,
      } }));
    }
    if (!assignment) {
      try {
        assignment = await this.takeTruck(vehicleId, booking.date, (tx) => tx.dispatchAssignment.create({ data: {
          id, bookingUuid: id, serviceDate: booking.date, dispatchTime, garage, deliveryType,
          vehicleId, driverId, helperIds: helperIds as string[], state: 'PENDING',
          confirmCommandId: randomUUID(), bookingVersion: booking.version,
          createdAt: new Date(), updatedAt: new Date(),
        } }));
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
          throw new ConflictException('Vehicle, driver, or booking already has an assignment in this slot');
        }
        throw error;
      }
    }
    if (assignment.serviceDate !== booking.date || assignment.dispatchTime !== dispatchTime || assignment.vehicleId !== vehicleId ||
      assignment.driverId !== driverId || assignment.garage !== garage) {
      throw new ConflictException('Pending assignment differs from this request');
    }
    try {
      try {
        await this.bookings.command(id, {
          commandId: assignment.confirmCommandId, kind: 'ConfirmAssignment',
          expectedVersion: assignment.bookingVersion, reference: assignment.id, actor, team,
        });
      } catch (error) {
        if (!(error instanceof ConflictException)) throw error;
        const current = await this.bookings.get(id);
        if (!['For Plotting', 'Rescheduled'].includes(current.status) || current.operationalHold || current.paymentHold) throw error;
        assignment = await this.prisma.dispatchAssignment.update({ where: { id }, data: {
          confirmCommandId: randomUUID(), bookingVersion: current.version, lastError: null,
        } });
        await this.bookings.command(id, {
          commandId: assignment.confirmCommandId, kind: 'ConfirmAssignment',
          expectedVersion: assignment.bookingVersion, reference: assignment.id, actor, team,
        });
      }
    } catch (error) {
      await this.prisma.dispatchAssignment.update({ where: { id }, data: {
        state: error instanceof ConflictException ? 'REJECTED' : 'PENDING',
        lastError: error instanceof Error ? error.message.slice(0, 1000) : 'Unknown error',
      } });
      throw error;
    }
    await this.prisma.$transaction(async (tx) => {
      const current = await tx.dispatchAssignment.findUniqueOrThrow({ where: { id } });
      if (current.state !== 'CONFIRMED') {
        await tx.dispatchAssignment.update({ where: { id }, data: {
          state: 'CONFIRMED', lastError: null, releasedDriverId: null, releasedHelperIds: [],
        } });
        const [{ value }] = await tx.$queryRaw<Array<{ value: bigint }>>`SELECT nextval('dispatch_job_order_no_seq') AS value`;
        const order = await tx.dispatchJobOrder.upsert({ where: { bookingUuid: id },
          create: {
            id, bookingUuid: id, bookingIdAlias: booking.bookingId,
            jobOrderNo: `JO-${new Date().getFullYear()}-${String(value).padStart(4, '0')}`,
            client: booking.client, serviceDate: booking.date, truck: jobOrderTruck,
            team: jobOrderTeam,
            status: 'Distributed', state: 'ACTIVE',
            generatedAt: new Date(), createdAt: new Date(), updatedAt: new Date(),
          },
          update: { client: booking.client, serviceDate: booking.date, truck: jobOrderTruck,
            team: jobOrderTeam, status: 'Distributed', state: 'ACTIVE', updatedAt: new Date() },
        });
        const crew = await crewAccounts(tx, current.driverId, current.helperIds);
        const previous = previousCrew ? await crewAccounts(tx, previousCrew.driverId, previousCrew.helperIds) : null;
        await queueNotifications(tx, assignedNotices({
          booking: { bookingUuid: id, bookingNo: booking.bookingNo, client: booking.client, date: booking.date },
          jobOrderNo: order.jobOrderNo, dispatchTime: current.dispatchTime, commandId: current.confirmCommandId ?? current.id,
          actorId: actor ?? null, crew, previous,
          truckChange: previousTruckId && vehicleId && previousTruckId !== vehicleId
            ? { from: fleetVehicles.find((item) => item.id === previousTruckId)?.plateNumber ?? 'previously assigned', to: jobOrderTruck }
            : undefined,
          scheduleChanged: !!previousCrew && (previousCrew.serviceDate !== booking.date || previousCrew.dispatchTime !== current.dispatchTime),
        }));
      }
    });
    return this.schedule(id);
  }

  /** Every assignment, or (spec bms/0034) only those whose service date is between two days. */
  assignments(from?: string, to?: string) {
    if (from === undefined && to === undefined) return this.prisma.dispatchAssignment.findMany({ orderBy: { createdAt: 'desc' } });
    const range = dayRange(from, to);
    return this.prisma.dispatchAssignment.findMany({
      where: { serviceDate: { gte: range.from, lte: range.to } }, orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * Job orders issued between two Asia/Manila days, counted in the database (spec bms/0034,
   * the Operational Report). Same rule as the job order list the report used to read: an active
   * (not superseded) order that is Pending or Distributed, on a complete confirmed assignment.
   * `withBookings` also lists each one's booking, for the report's Services and Vehicle filters.
   */
  async issuedJobOrders(from?: string, to?: string, withBookings = false) {
    await this.catchUpDistributions();
    const range = dayRange(from, to);
    const start = new Date(`${range.from}T00:00:00+08:00`);
    const end = new Date(`${addDateDays(range.to, 1)}T00:00:00+08:00`);
    const issued = Prisma.sql`
      FROM dispatch_job_orders jo
      JOIN dispatch_assignments a ON a.booking_uuid = jo.booking_uuid
      WHERE jo.generated_at >= ${start} AND jo.generated_at < ${end}
        AND lower(btrim(jo.state)) <> 'superseded'
        AND lower(btrim(jo.status)) IN ('pending', 'distributed')
        AND a.state = 'CONFIRMED' AND cardinality(a.helper_ids) > 0
        AND (a.delivery_type = 'Subcon' OR a.driver_id IS NOT NULL)`;
    const [[counts], bookings] = await Promise.all([
      this.prisma.$queryRaw<Array<{ total: number; notDistributed: number }>>`
        SELECT count(*)::int AS total, (count(*) FILTER (WHERE lower(btrim(jo.status)) = 'pending'))::int AS "notDistributed" ${issued}`,
      withBookings
        ? this.prisma.$queryRaw<Array<{ bookingUuid: string; notDistributed: boolean }>>`
          SELECT jo.booking_uuid::text AS "bookingUuid", lower(btrim(jo.status)) = 'pending' AS "notDistributed" ${issued}`
        : Promise.resolve(null),
    ]);
    return { from: range.from, to: range.to, total: counts.total, notDistributed: counts.notDistributed, ...(bookings && { bookings }) };
  }

  async releaseForReview(bookingUuid: string) {
    requireUuid(bookingUuid);
    await this.releaseAssignment(bookingUuid);
    return this.assignment(bookingUuid);
  }

  async retryAssignment(bookingUuid: string) {
    requireUuid(bookingUuid);
    const item = await this.assignment(bookingUuid);
    if (item.state === 'RELEASING') {
      await this.releaseAssignment(bookingUuid);
      return this.assignment(bookingUuid);
    }
    if (item.state !== 'PENDING') throw new ConflictException('Only pending assignment commands can be retried');
    await this.eligibility?.assertEligible(await this.bookings.get(bookingUuid), item.vehicleId, item.dispatchTime);
    return this.confirmAssignment(bookingUuid, {
      dispatchTime: item.dispatchTime, garage: item.garage, deliveryType: item.deliveryType,
      vehicleId: item.vehicleId, driverId: item.driverId, helperIds: item.helperIds,
    });
  }

  async assignment(bookingUuid: string) {
    requireUuid(bookingUuid);
    const item = await this.prisma.dispatchAssignment.findUnique({ where: { bookingUuid } });
    if (!item) throw new NotFoundException('Assignment not found');
    return item;
  }

  jobOrders() { return this.prisma.dispatchJobOrder.findMany({ orderBy: { createdAt: 'desc' } }); }

  async jobOrdersForDisplay() {
    const orders = await this.prisma.dispatchJobOrder.findMany({ where: { state: 'ACTIVE' }, orderBy: { createdAt: 'desc' } });
    if (!orders.length) return orders;
    const [bookings, assignments] = await Promise.all([
      this.bookings.byIds(orders.map((order) => order.bookingUuid)),
      this.prisma.dispatchAssignment.findMany({
        where: {
          bookingUuid: { in: orders.map((order) => order.bookingUuid) }, state: 'CONFIRMED',
          helperIds: { isEmpty: false }, dispatchTime: { not: null },
          OR: [
            { deliveryType: 'Subcon' },
            { deliveryType: { not: null }, driverId: { not: null }, vehicleId: { not: null }, garage: { not: null } },
          ],
        },
        select: { bookingUuid: true, serviceDate: true },
      }),
    ]);
    const bookingById = new Map(bookings.map((booking) => [booking.id, booking]));
    const orderByBooking = new Map(orders.map((order) => [order.bookingUuid, order]));
    const complete = new Set(assignments
      .filter((assignment) => orderByBooking.get(assignment.bookingUuid)?.serviceDate === assignment.serviceDate)
      .map((assignment) => assignment.bookingUuid));
    return orders.filter((order) => complete.has(order.bookingUuid) && bookingById.get(order.bookingUuid)?.status !== 'Needs Reschedule');
  }

  async vmmsImpacts(bookingUuids: string[]) {
    const ids = [...new Set(bookingUuids)];
    if (ids.length > 500 || ids.some((id) => !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))) {
      throw new BadRequestException('bookingUuids must be up to 500 booking UUIDs');
    }
    if (!ids.length) return [];
    return this.prisma.vmmsWorkImpact.findMany({
      where: { bookingUuid: { in: ids } },
      select: {
        bookingUuid: true,
        vehicleId: true,
        plateNumber: true,
        cause: true,
        serviceDate: true,
        windowEnd: true,
        reason: true,
      },
    });
  }

  private async formatJobOrder(item: Awaited<ReturnType<DispatchService['jobOrder']>>) {
    const booking = await this.bookings.get(item.bookingUuid);
    if (booking.status === 'Needs Reschedule') throw new NotFoundException('Job order not found');
    return this.withBooking(item, booking);
  }

  /** A job order as the web shows it: its booking number and the booking's amount. */
  private withBooking(item: Awaited<ReturnType<DispatchService['jobOrder']>>, booking: Pick<BookingRecord, 'bookingNo' | 'amount'>) {
    return {
      ...item, bookingId: item.bookingIdAlias, bookingNo: booking.bookingNo,
      totalAmount: `₱${Number(booking.amount ?? 0).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
      paymentStatus: 'Unknown',
    };
  }

  async legacyJobOrders() {
    await this.catchUpDistributions();
    const items = await this.prisma.dispatchJobOrder.findMany({ where: { state: 'ACTIVE' }, orderBy: { createdAt: 'desc' } });
    if (!items.length) return [];
    const completeAssignments = await this.prisma.dispatchAssignment.findMany({
      where: {
        bookingUuid: { in: items.map((item) => item.bookingUuid) },
        state: 'CONFIRMED',
        helperIds: { isEmpty: false },
        dispatchTime: { not: null },
        OR: [
          { deliveryType: 'Subcon' },
          { deliveryType: { not: null }, driverId: { not: null }, vehicleId: { not: null }, garage: { not: null } },
        ],
      },
      select: { bookingUuid: true, serviceDate: true },
    });
    const orderByBooking = new Map(items.map((item) => [item.bookingUuid, item]));
    const assignedBookingUuids = new Set(completeAssignments
      .filter((assignment) => orderByBooking.get(assignment.bookingUuid)?.serviceDate === assignment.serviceDate)
      .map((item) => item.bookingUuid));
    const listed = items.filter((item) => assignedBookingUuids.has(item.bookingUuid));
    // Spec bms/0035: every listed job order's booking in one batched lookup (by-ids, 500 a call),
    // not one call per job order, which used up the booking service's database connections.
    const bookings = new Map((await this.bookings.byIds(listed.map((item) => item.bookingUuid))).map((booking) => [booking.id, booking]));
    return listed.flatMap((item) => {
      const booking = bookings.get(item.bookingUuid);
      // As before, a job order whose booking is gone fails the list rather than showing without one.
      if (!booking) throw new ServiceUnavailableException(`Booking service returned 404: booking ${item.bookingUuid} not found`);
      return booking.status === 'Needs Reschedule' ? [] : [this.withBooking(item, booking)];
    });
  }

  /**
   * Spec bms/0042: one page of the Job Order list with search, status and service-date filters. It lists
   * complete confirmed assignments newest first; each row carries its booking and amount. A selected
   * service date scopes the rows and status counts. Distributed is the status "distributed" in any case
   * and everything else is Pending; search matches the job order number (or id), client or booking number,
   * as typed, ignoring case.
   */
  async jobOrderPage(query: { search: string; status: 'All' | 'Pending' | 'Distributed'; date: string; page: number; pageSize: number | 'all' }) {
    await this.catchUpDistributions();
    const listed = await this.prisma.$queryRaw<Array<{ id: string; jobOrderNo: string; bookingUuid: string; bookingIdAlias: string; client: string; status: string; serviceDate: string }>>`
      SELECT jo.id::text AS id, jo.job_order_no AS "jobOrderNo", jo.booking_uuid::text AS "bookingUuid", jo.booking_id_alias AS "bookingIdAlias",
        jo.service_date AS "serviceDate",
        jo.client, jo.status
      FROM dispatch_job_orders jo
      WHERE lower(btrim(jo.state)) = 'active'
        AND EXISTS (SELECT 1 FROM dispatch_assignments a WHERE a.booking_uuid = jo.booking_uuid AND a.state = 'CONFIRMED'
          AND a.service_date = jo.service_date AND a.dispatch_time IS NOT NULL AND cardinality(a.helper_ids) > 0
          AND (lower(a.delivery_type) = 'subcon' OR
            (a.delivery_type IS NOT NULL AND a.driver_id IS NOT NULL AND a.vehicle_id IS NOT NULL AND a.garage IS NOT NULL)))
      ORDER BY jo.created_at DESC`;
    const summaries = new Map((await this.bookings.summaries(listed.map((row) => row.bookingUuid))).map((row) => [row.id, row]));
    // As the full list did, a job order whose booking is gone fails the list rather than showing without one
    const missing = listed.find((row) => !summaries.has(row.bookingUuid));
    if (missing) throw new ServiceUnavailableException(`Booking service returned 404: booking ${missing.bookingUuid} not found`);
    const rows = listed.map((row) => ({ ...row, bookingNo: summaries.get(row.bookingUuid)!.bookingNo, bookingStatus: summaries.get(row.bookingUuid)!.status,
      shownStatus: String(row.status || '').toLowerCase() === 'distributed' ? 'Distributed' : 'Pending' }));
    const eligibleRows = rows.filter((row) => row.bookingStatus !== 'Needs Reschedule');
    const dateScopedRows = eligibleRows.filter((row) => !query.date || row.serviceDate === query.date);
    const counts = {
      total: dateScopedRows.length,
      pending: dateScopedRows.filter((row) => row.shownStatus === 'Pending').length,
      distributed: dateScopedRows.filter((row) => row.shownStatus === 'Distributed').length,
    };
    const q = query.search.toLowerCase();
    const filtered = dateScopedRows.filter((row) => ((row.jobOrderNo || row.id).toLowerCase().includes(q) || (row.client || '').toLowerCase().includes(q)
      || (row.bookingNo ?? '').toLowerCase().includes(q)) && (query.status === 'All' || row.shownStatus === query.status));
    const size = query.pageSize === 'all' ? Math.max(1, filtered.length) : query.pageSize;
    const totalPages = Math.max(1, Math.ceil(filtered.length / size));
    const page = Math.min(query.page, totalPages);
    const shown = filtered.slice((page - 1) * size, page * size);
    const [orders, bookings] = await Promise.all([
      shown.length ? this.prisma.dispatchJobOrder.findMany({ where: { id: { in: shown.map((row) => row.id) } } }) : Promise.resolve([]),
      this.bookings.byIds(shown.map((row) => row.bookingUuid)),
    ]);
    const orderById = new Map(orders.map((order) => [order.id, order]));
    const bookingById = new Map(bookings.map((booking) => [booking.id, booking]));
    const items = shown.map((row) => {
      const booking = bookingById.get(row.bookingUuid);
      if (!booking) throw new ServiceUnavailableException(`Booking service returned 404: booking ${row.bookingUuid} not found`);
      return { ...this.withBooking(orderById.get(row.id)!, booking), booking };
    });
    // The bookings that still take a job order (For Plotting, Rescheduled, Assigned) and already have one,
    // so the "Distribute job order" dialog leaves them out, as it did with the whole list
    const openWithJobOrder = eligibleRows.filter((row) => SCHEDULE_STATUSES.includes(row.bookingStatus)).map((row) => row.bookingIdAlias);
    return { items, total: filtered.length, page, pageSize: query.pageSize, counts, openWithJobOrder };
  }

    async assignedBookings() {
    return (await this.schedules()).filter((item) =>
      item.status === 'Assigned' && item.bookingStatus !== 'Needs Reschedule' && item.helperIds.length > 0 && item.assignedHelpers.length > 0 &&
      (item.deliveryType === 'Subcon' || (Boolean(item.driverId) && Boolean(item.assignedDriver))),
    );
  }

  async legacyJobOrder(id: string) {
    const item = await this.jobOrder(id);
    const booking = await this.bookings.get(item.bookingUuid);
    if (booking.status === 'Needs Reschedule') throw new NotFoundException('Job order not found');
    return this.withBooking(item, booking);
  }

  async generateJobOrder(bookingIdAlias: string) {
    const booking = (await this.bookings.list()).find((item) => item.bookingId === bookingIdAlias || item.id === bookingIdAlias);
    if (booking?.status === 'Needs Reschedule') throw new ConflictException('Booking needs to be rescheduled before it can receive a Job Order');
    if (!booking || booking.status !== 'Assigned') throw new ConflictException('Only assigned bookings can have a job order');
    const assignment = await this.prisma.dispatchAssignment.findUnique({ where: { bookingUuid: booking.id } });
    if (assignment?.state !== 'CONFIRMED' || !hasRequiredCrew(assignment) ||
      assignment.serviceDate !== String(booking.date ?? '').slice(0, 10)) {
      throw new ConflictException('A driver and at least one helper must be assigned before a job order is available');
    }
    const item = await this.prisma.dispatchJobOrder.findUnique({ where: { bookingUuid: booking.id } });
    if (!item) throw new ConflictException('Assignment confirmation is still pending');
    return this.formatJobOrder(item);
  }

  async jobOrder(id: string) {
    requireUuid(id);
    const item = await this.prisma.dispatchJobOrder.findUnique({ where: { id } });
    if (!item) throw new NotFoundException('Job order not found');
    const [booking, assignment] = await Promise.all([
      this.bookings.get(item.bookingUuid),
      this.prisma.dispatchAssignment.findUnique({ where: { bookingUuid: item.bookingUuid } }),
    ]);
    if (booking.status === 'Needs Reschedule' || item.state !== 'ACTIVE' ||
      assignment?.state !== 'CONFIRMED' || !hasRequiredCrew(assignment) || assignment.serviceDate !== item.serviceDate) {
      throw new NotFoundException('Job order not found');
    }
    return item;
  }
}
