import { truckInGarage } from './garage-match';
import { DirectoryClient } from '../auth/directory.client';
import { accountFields, linkedCrew } from './crew-roster';
import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { CrewAvailabilityService, validServiceDate } from '../crew-availability/crew-availability.service';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { BookingClient } from '../booking-client.service';
import { FLEET_PROVIDER, type FleetProvider } from './fleet-provider';
import { TripEligibilityService } from '../integrations/vmms/trip-eligibility.service';

const STATUS = ['Available', 'On Duty', 'Off Duty', 'On Leave'];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const manilaToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' });

function parseCapacityKg(value: unknown): number | null {
  const digits = String(value ?? '').replace(/[^\d]/g, '');
  return Number(digits) || null;
}

function vehicleDimensions(type?: string | null) {
  if (type === '6W 14ft. with Lifter') return '14 x 7 x 6 FT.';
  if (type === '10ft. Closed Van') return '10 x 6 x 6 FT.';
  if (type === '4W L300 FB Van') return `4W - 7'5" x 4 x 4 FT.`;
  return null;
}

function dateText(value: unknown) {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const text = String(value);
  return /^\d{4}-\d{2}-\d{2}/.test(text) ? text.slice(0, 10) : text;
}

function formatRoute(deliveryLocation: unknown, pickupAddress: unknown, deliveryAddress: unknown) {
  const route = String(deliveryLocation ?? '').trim();
  if (route) return route;
  const pickup = String(pickupAddress ?? '').trim();
  const delivery = String(deliveryAddress ?? '').trim();
  return pickup || delivery ? `${pickup || 'Pickup not recorded'} → ${delivery || 'Delivery not recorded'}` : 'Route not recorded';
}

function required(value: unknown, name: string, max: number) {
  const text = String(value ?? '').trim();
  if (!text || text.length > max) throw new BadRequestException(`Invalid ${name}`);
  return text;
}

/** Name, email and contact number belong to the account; Admin edits them in the portal (spec bms/0012). */
function refuseAccountFields(body: Record<string, unknown>) {
  if (['fullName', 'email', 'contact'].some((key) => body[key] !== undefined)) {
    throw new BadRequestException('Name, email and contact number are edited in the portal');
  }
}

function optionalText(value: unknown, name: string, max: number) {
  if (value === undefined) return undefined;
  return value === null || value === '' ? null : required(value, name, max);
}

function optionalDate(value: unknown, name: string) {
  if (value === undefined || value === null || value === '') return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : null;
  const text = String(value);
  const date = new Date(`${text}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== text) {
    throw new BadRequestException(`Invalid ${name}`);
  }
  return date;
}

/** One assignment as the availability page reads it (spec bms/0032). */
type AvailabilityAssignment = {
  bookingUuid: string; serviceDate: string; dispatchTime: string | null;
  vehicleId: string | null; driverId: string | null; helperIds: string[];
};

/** The availability page's search and filters (spec bms/0032). */
export type AvailabilityQuery = { page: number; pageSize: number; search: string; status: string; garage: string; type: string };

const DISPLAY_STATUSES = ['Available', 'Assigned', 'In Transit', 'Under Maintenance', 'Under Repair', 'Unavailable'];

/** Reads `?page=&pageSize=&search=&status=&garage=&type=`; "All" or empty means no filter. */
export function parseAvailabilityQuery(query: Record<string, string | undefined>): AvailabilityQuery {
  const page = Number(query.page ?? 1);
  const pageSize = Number(query.pageSize ?? 12);
  if (!Number.isInteger(page) || page < 1 || page > 10_000) throw new BadRequestException('Invalid page');
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 48) throw new BadRequestException('Invalid pageSize');
  const text = (value: string | undefined, name: string) => {
    const result = value ?? '';
    if (result.length > 100) throw new BadRequestException(`Invalid ${name}`);
    return result;
  };
  const status = text(query.status, 'status').trim() || 'All';
  if (status !== 'All' && !DISPLAY_STATUSES.includes(status)) throw new BadRequestException('Invalid status');
  return {
    page, pageSize, search: text(query.search, 'search').toLowerCase(), status,
    garage: text(query.garage, 'garage').trim() || 'All', type: text(query.type, 'type').trim() || 'All',
  };
}

/**
 * The status a card shows, by the page's rule: "Assigned" means an open booking with its crew from today onward, and "In Transit" means
 * its driver has started the trip (spec bms/0050).
 */
export function displayVehicleStatus(status: unknown, isAssigned: boolean, isInTransit = false): string {
  switch (status) {
    case 'UNDER_MAINTENANCE': case 'Under Maintenance': return 'Under Maintenance';
    case 'UNDER_REPAIR': case 'Under Repair': return 'Under Repair';
    case 'IN_TRANSIT': case 'In Transit': return 'In Transit';
    default: return isInTransit ? 'In Transit' : isAssigned ? 'Assigned' : 'Available';
  }
}

/** The truck type the page filters by: its type id, else its type, else "Truck". */
function availabilityType(vehicle: { truckTypeId?: string | null; type?: string | null }) {
  return vehicle.truckTypeId || vehicle.type || 'Truck';
}

/** The page's search and filters, the same fields and rules it applied itself before spec bms/0032. */
export function matchesAvailabilityQuery(
  base: { vehicle: Record<string, any>; driver: { name: string } | null; helpers: Array<{ name: string }> },
  query: AvailabilityQuery,
): boolean {
  const { vehicle } = base;
  const plate = vehicle.plateNumber || vehicle.plate || '—';
  const searched = [
    plate, vehicle.alias || plate, vehicle.type || 'Truck', vehicle.brand, vehicle.model,
    [vehicle.brand, vehicle.model].filter(Boolean).join(' ') || '-',
    base.driver?.name || '', ...base.helpers.map((helper) => helper.name), vehicle.garage || '',
  ].some((value) => String(value || '').toLowerCase().includes(query.search));
  return searched
    && (query.status === 'All' || displayVehicleStatus(vehicle.status, Boolean(vehicle.isAssigned), Boolean(vehicle.isInTransit)) === query.status)
    && (query.garage === 'All' || String(vehicle.garage || '').trim() === query.garage)
    && (query.type === 'All' || String(availabilityType(vehicle)).trim() === query.type);
}

@Injectable()
export class FleetService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly directory: DirectoryClient,
    private readonly bookings: BookingClient,
    @Inject(FLEET_PROVIDER) private readonly provider: FleetProvider,
    private readonly availability: CrewAvailabilityService,
    private readonly eligibility?: TripEligibilityService,
  ) {}

  garages() { return this.provider.garages(); }

  /** Spec bms/0088: the truck has to belong to the garage the booking is dispatched from. */
  async assertTruckInGarage(vehicleId: string | null, garage: string | null | undefined) {
    if (!vehicleId || !garage) return;
    const truck = (await this.provider.vehicles()).find((item) => item.id === vehicleId);
    if (truck && !truckInGarage(truck.garage, garage)) {
      throw new ConflictException({
        code: 'TRUCK_GARAGE_MISMATCH',
        message: `${truck.plateNumber} belongs to ${truck.garage}, not ${garage}. Choose a truck from ${garage}.`,
      });
    }
  }

  async vehicles() {
    const [rows, activeAssignments] = await Promise.all([
      this.provider.vehicles(),
      this.prisma.dispatchAssignment.findMany({
        where: { state: { in: ['PENDING', 'CONFIRMED', 'RELEASING'] }, serviceDate: { gte: manilaToday() } },
        select: { vehicleId: true, driverId: true, helperIds: true },
      }),
    ]);
    // Spec bms/0086: a truck is Assigned once an open booking from today onward has its crew (driver, and
    // the helpers the truck needs), not only on the service day itself.
    const required = new Map(rows.map((vehicle) => [String(vehicle.id), Number((vehicle as { requiredHelpers?: number }).requiredHelpers ?? 0)]));
    const assigned = new Set(activeAssignments
      .filter((item) => item.driverId && (item.helperIds?.length ?? 0) >= (required.get(String(item.vehicleId)) ?? 0))
      .map((item) => item.vehicleId));
    const inTransit = await this.inTransitVehicleIds();
    return rows.map((vehicle) => ({ ...vehicle, isAssigned: assigned.has(String(vehicle.id)), isInTransit: inTransit.has(String(vehicle.id)), inTransitBookingUuid: inTransit.get(String(vehicle.id)) ?? null }));
  }

  /**
   * Trucks whose driver started the trip in the mobile app (spec bms/0050): a recorded start in the last
   * 24 hours whose booking is not yet Completed or Cancelled. If the booking service can't be read, the
   * trip is still shown as under way rather than hidden.
   */
  private async inTransitVehicleIds(): Promise<Map<string, string>> {
    return new Map((await this.openTrips()).map((trip) => [trip.vmmsVehicleId, trip.bookingUuid] as [string, string]));
  }

  /** Started trips still open: started in the last 24 h, booking not Completed or Cancelled. */
  private async openTrips(): Promise<Array<{ vmmsVehicleId: string; bookingUuid: string; bookingNo: string | null; startedAt: string }>> {
    const started = await this.prisma.preTripStart.findMany({
      where: { startedAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) } },
      select: { bookingUuid: true, vehicleId: true, startedAt: true },
    });
    if (!started.length) return [];
    const bookings = await this.bookings.byIds(started.map((item) => item.bookingUuid)).catch(() => []);
    const byId = new Map(bookings.map((booking) => [booking.id, booking]));
    return started
      .filter((item) => !['Completed', 'Cancelled'].includes(String(byId.get(item.bookingUuid)?.status)))
      .map((item) => ({ vmmsVehicleId: item.vehicleId, bookingUuid: item.bookingUuid, bookingNo: byId.get(item.bookingUuid)?.bookingNo ?? null, startedAt: item.startedAt.toISOString() }));
  }

  /** Spec bms/0050 AC-22: what VMMMS reads to show In Transit (display only). */
  async inTransitTrips() {
    const trips = await this.openTrips();
    return { items: trips.map(({ vmmsVehicleId, bookingNo, startedAt }) => ({ vmmsVehicleId, bookingNo, startedAt })), generatedAt: new Date().toISOString() };
  }

  /**
   * Each truck's assignments that matter on the availability page (spec bms/0032): today onward,
   * plus its latest one before today for a truck with nothing ahead. Filtered in the database, so a
   * year of finished jobs is never read.
   */
  private async availabilityAssignments(today: string, vehicleId?: string) {
    const [upcoming, latestPast] = await Promise.all([
      this.prisma.dispatchAssignment.findMany({
        where: { state: 'CONFIRMED', vehicleId: vehicleId ?? { not: null }, serviceDate: { gte: today } },
        orderBy: [{ serviceDate: 'asc' }, { dispatchTime: 'asc' }],
        select: { bookingUuid: true, serviceDate: true, dispatchTime: true, vehicleId: true, driverId: true, helperIds: true },
      }),
      // DESC puts a missing time first, as the old ascending list's last row did
      this.prisma.$queryRaw<AvailabilityAssignment[]>`
        SELECT DISTINCT ON (vehicle_id)
          booking_uuid::text AS "bookingUuid", service_date AS "serviceDate", dispatch_time AS "dispatchTime",
          vehicle_id::text AS "vehicleId", driver_id::text AS "driverId", helper_ids AS "helperIds"
        FROM dispatch_assignments
        WHERE state = 'CONFIRMED' AND vehicle_id IS NOT NULL AND service_date < ${today}
          ${vehicleId ? Prisma.sql`AND vehicle_id = ${vehicleId}::uuid` : Prisma.empty}
        ORDER BY vehicle_id, service_date DESC, dispatch_time DESC`,
    ]);
    return { upcoming: upcoming as AvailabilityAssignment[], latestPast };
  }

  /** The availability rows without any booking details yet: enough to search, filter and page. */
  private async availabilityBase(vehicleId?: string) {
    const today = manilaToday();
    const [allVehicles, { upcoming, latestPast }, drivers, helpers] = await Promise.all([
      this.vehicles(),
      this.availabilityAssignments(today, vehicleId),
      this.provider.drivers(),
      this.helpers(),
    ]);
    const vehicles = vehicleId ? allVehicles.filter((vehicle) => vehicle.id === vehicleId) : allVehicles;
    const upcomingByVehicle = new Map<string, AvailabilityAssignment[]>();
    for (const item of upcoming) upcomingByVehicle.set(item.vehicleId!, [...(upcomingByVehicle.get(item.vehicleId!) ?? []), item]);
    const pastByVehicle = new Map(latestPast.map((item) => [item.vehicleId!, item]));
    const driverById = new Map(drivers.map((item) => [item.id, item]));
    const helperById = new Map(helpers.map((item) => [item.id, item]));

    return vehicles.map((vehicle) => {
      const ahead = upcomingByVehicle.get(vehicle.id) ?? [];
      const primary = ahead[0] ?? pastByVehicle.get(vehicle.id);
      const driver = primary?.driverId ? driverById.get(primary.driverId) : undefined;
      const assignedDriver = driver ?? (vehicle.driverId ? driverById.get(vehicle.driverId) : undefined);
      const assignedHelpers = primary ? primary.helperIds.map((id) => helperById.get(id)).filter(Boolean) : [];
      return {
        vehicle,
        primary,
        upcoming: ahead.filter((item) => item.bookingUuid !== primary?.bookingUuid),
        driver: assignedDriver ? { id: assignedDriver.id, name: assignedDriver.fullName } : null,
        helpers: assignedHelpers.map((helper) => ({ id: helper!.id, name: helper!.fullName })),
      };
    });
  }

  /** The full rows, reading only the bookings these trucks show (spec bms/0032). */
  private async availabilityRows(bases: Awaited<ReturnType<FleetService['availabilityBase']>>) {
    const primaryIds = bases.flatMap((base) => (base.primary ? [base.primary.bookingUuid] : []));
    const [bookings, jobOrders] = await Promise.all([
      this.bookings.byIds([...primaryIds, ...bases.flatMap((base) => base.upcoming.map((item) => item.bookingUuid))]),
      primaryIds.length
        ? this.prisma.dispatchJobOrder.findMany({ where: { bookingUuid: { in: primaryIds } }, select: { bookingUuid: true, jobOrderNo: true } })
        : Promise.resolve([]),
    ]);
    const bookingById = new Map(bookings.map((booking) => [booking.id, booking]));
    const jobOrderByBooking = new Map(jobOrders.map((item) => [item.bookingUuid, item.jobOrderNo]));

    return bases.map(({ vehicle, primary, upcoming, driver, helpers }) => {
      const currentBooking = primary ? bookingById.get(primary.bookingUuid) : undefined;
      const upcomingSchedule = upcoming.map((item) => {
        const booking = bookingById.get(item.bookingUuid);
        return {
          date: item.serviceDate,
          time: item.dispatchTime ?? booking?.preferredTime ?? '',
          bookingNumber: booking?.bookingNo ?? booking?.bookingId ?? '—',
          locationCode: ((booking as any)?.deliveryLocation ?? '').split(/[—–-]/, 1)[0].trim() || '—',
        };
      });
      return {
        ...vehicle,
        truckTypeId: vehicle.truckTypeId || vehicle.type || '',
        capacityKg: parseCapacityKg(vehicle.capacity),
        dimensions: vehicleDimensions(vehicle.truckTypeId || vehicle.type),
        requiredHelpersMin: vehicle.requiredHelpers,
        requiredHelpersMax: vehicle.requiredHelpers,
        driver,
        helpers,
        currentAssignment: primary && currentBooking ? {
          bookingNumber: currentBooking.bookingNo || currentBooking.bookingId,
          jobOrderNumber: jobOrderByBooking.get(primary.bookingUuid) ?? null,
          service: currentBooking.service,
          date: primary.serviceDate,
          startTime: primary.dispatchTime,
          endTime: null,
          route: formatRoute((currentBooking as any).deliveryLocation, currentBooking.pickupAddress, currentBooking.deliveryAddress),
        } : null,
        upcomingSchedule,
        statusDetails: vehicle.statusReason || vehicle.statusSince || vehicle.expectedBackAt || vehicle.statusRemarks ? {
          reason: vehicle.statusReason ?? null,
          since: dateText(vehicle.statusSince),
          expectedBack: dateText(vehicle.expectedBackAt),
          remarks: vehicle.statusRemarks ?? null,
        } : null,
      };
    });
  }

  /** View-only inventory from VMMMS, enriched with BMS assignment details. */
  async vehicleAvailability() {
    return this.availabilityRows(await this.availabilityBase());
  }

  /** The availability page's list with where it came from, for the "VMMMS offline" note (spec bms/0026). */
  async vehicleAvailabilityWithSource() {
    const vehicles = await this.vehicleAvailability();
    return { vehicles, fleet: this.provider.fleetSource() };
  }

  /**
   * One page of the availability list (spec bms/0032): the page's search and filters are applied
   * here, by the same rules the page used, and only that page's trucks read their bookings. The
   * garage and type lists cover the whole fleet, for the filter menus.
   */
  async vehicleAvailabilityPage(query: AvailabilityQuery) {
    const bases = await this.availabilityBase();
    // Number coding right now (spec bms/0083), which VMMMS answers: a coded truck that would read
    // "Available" reads "Unavailable", and the "Unavailable" filter lists every coded truck.
    const { status } = query;
    let matching = bases.filter((base) => matchesAvailabilityQuery(base, { ...query, status: 'All' }));
    let coded = new Map<string, unknown>();
    let codingUnchecked = false;
    if (status === 'Unavailable') {
      coded = await this.eligibility!.codingNow(matching.map(({ vehicle }) => String(vehicle.id)));
    } else if (this.eligibility?.enabled && (status === 'All' || status === 'Available')) {
      try {
        coded = await this.eligibility.codingNow(matching.map(({ vehicle }) => String(vehicle.id)));
      } catch {
        // The everyday list must still load; the page says coding was not checked.
        codingUnchecked = true;
      }
    }
    const isCoded = ({ vehicle }: (typeof bases)[number]) => coded.has(String(vehicle.id));
    if (status === 'Unavailable') matching = matching.filter(isCoded);
    else if (status !== 'All') matching = matching.filter((base) => matchesAvailabilityQuery(base, query) && !(status === 'Available' && isCoded(base)));
    const pageCount = Math.max(1, Math.ceil(matching.length / query.pageSize));
    const page = Math.min(query.page, pageCount);
    const slice = matching.slice((page - 1) * query.pageSize, page * query.pageSize);
    return {
      vehicles: (await this.availabilityRows(slice)).map((row) => (coded.has(String(row.id))
        && (status === 'Unavailable' || displayVehicleStatus(row.status, Boolean(row.isAssigned), Boolean(row.isInTransit)) === 'Available')
        ? { ...row, numberCoding: coded.get(String(row.id)) ?? {} } : row)),
      codingUnchecked,
      fleet: this.provider.fleetSource(),
      total: matching.length,
      page,
      pageSize: query.pageSize,
      garages: bases.map(({ vehicle }) => vehicle.garage || ''),
      types: bases.map(({ vehicle }) => availabilityType(vehicle)),
    };
  }

  async vehicleAvailabilityDetails(id: string) {
    if (!uuid.test(id)) throw new NotFoundException('Vehicle not found');
    const [vehicle] = await this.availabilityRows(await this.availabilityBase(id));
    if (!vehicle) throw new NotFoundException('Vehicle not found');
    return vehicle;
  }

  async drivers(serviceDate = manilaToday()) {
    const date = validServiceDate(serviceDate);
    const rows = await this.provider.drivers();
    const statuses = await this.availability.forDate('DRIVER', rows.map((driver) => String(driver.id)), date);
    return rows.map((driver) => ({
      ...driver,
      ...statuses.get(String(driver.id)),
      status: statuses.get(String(driver.id))?.status ?? 'Unavailable',
      availabilityReason: statuses.get(String(driver.id))?.reason ?? 'No weekly availability is saved',
    }));
  }

  /** Everyone who holds the Helper role in Auth, with their BMS details (spec bms/0012). */
  async helpers(serviceDate = manilaToday()) {
    const date = validServiceDate(serviceDate);
    const linked = await linkedCrew(this.prisma, this.directory, 'HELPER');
    const statuses = await this.availability.forDate('HELPER', linked.map(({ row }) => row.id), date);
    return linked.map(({ row: helper, person }) => ({
      id: helper.id, ...accountFields(person),
      ...statuses.get(helper.id),
      status: statuses.get(helper.id)?.status ?? 'Unavailable',
      availabilityReason: statuses.get(helper.id)?.reason ?? 'No weekly availability is saved',
      emergencyName: helper.emergencyName ?? '', emergencyContact: helper.emergencyContact ?? '',
      updatedAt: helper.updatedAt?.toISOString() ?? null,
    }));
  }

  /** `serviceDate` (YYYY-MM-DD) also blocks crew who are on leave that day (spec bms/0003). */
  /**
   * Checks the truck, driver and helpers for an assignment. A Subcon assignment passes null for the
   * vehicle and driver (the subcontractor brings them), so only its helpers are checked.
   */
  async checkAssignment(vehicleId: string | null, driverId: string | null, helperIds: string[], serviceDate?: string) {
    const subcon = vehicleId === null && driverId === null;
    if ((!subcon && (!uuid.test(vehicleId ?? '') || !uuid.test(driverId ?? ''))) || helperIds.some((id) => !uuid.test(id))) {
      throw new BadRequestException('Assignment requires persisted fleet and crew IDs');
    }
    let requiredHelpers = 1;
    let plateNumber: string | null = null;
    let driverName = '';
    if (!subcon) {
      const { vehicle, driver } = await this.provider.assignmentResources(vehicleId!, driverId!);
      if (!vehicle || vehicle.status !== 'AVAILABLE') {
        const state = vehicle?.status === 'UNDER_REPAIR'
          ? 'under repair'
          : vehicle?.status === 'UNDER_MAINTENANCE'
            ? 'under maintenance'
            : 'no longer available in VMMMS';
        throw new ConflictException({ code: 'VEHICLE_UNAVAILABLE', message: `Vehicle is ${state}` });
      }
      if (!driver || !['Available', 'On Duty'].includes(driver.status ?? 'Available')) {
        throw new BadRequestException('Driver is unavailable');
      }
      driverName = (await this.provider.drivers()).find((item) => item.id === driverId)?.fullName ?? driverId!;
      requiredHelpers = vehicle.requiredHelpers;
      plateNumber = vehicle.plateNumber;
    }
    if (new Set(helperIds).size !== helperIds.length || helperIds.length < Math.max(1, requiredHelpers)) {
      throw new BadRequestException('Required helpers are missing or duplicated');
    }
    // Only helpers who hold the role in Auth right now can be assigned.
    const linkedHelpers = await linkedCrew(this.prisma, this.directory, 'HELPER');
    const crew = new Map(linkedHelpers.map(({ row }) => [row.id, row]));
    const helperNames = new Map(linkedHelpers.map(({ row, person }) => [row.id, person.name]));
    const helpers = helperIds.map((id) => crew.get(id));
    if (helpers.some((h) => !h)) throw new BadRequestException('Helper is unavailable');
    // Helpers get the same manual-status check as drivers; before this, helper status was never checked.
    if (helpers.some((h) => !['Available', 'On Duty'].includes(h!.crewStatus || 'Available'))) throw new BadRequestException('Helper is unavailable');
    if (serviceDate) {
      await this.availability.assertAssignmentAvailability(serviceDate, [
        ...(!subcon ? [{ type: 'DRIVER' as const, id: driverId!, name: driverName || driverId! }] : []),
        ...helpers.map((helper, index) => ({
          type: 'HELPER' as const,
          id: helperIds[index],
          name: helperNames.get(helperIds[index]) ?? helperIds[index],
        })),
      ]);
    }
    return { plateNumber };
  }

  /** Saves the helper's BMS details only; name, email and contact number come from Auth. */
  async updateHelper(id: string, body: Record<string, unknown>) {
    refuseAccountFields(body);
    const helper = await this.prisma.helper.findUnique({ where: { id } });
    if (!helper?.isActive || !helper.userId) throw new NotFoundException('Helper not found');
    if (body.status !== undefined && !STATUS.includes(String(body.status))) throw new BadRequestException('Invalid status');
    await this.prisma.helper.update({ where: { id }, data: {
      ...(body.status !== undefined && { crewStatus: String(body.status) }),
      ...(body.emergencyName !== undefined && { emergencyName: optionalText(body.emergencyName, 'emergencyName', 160) }),
      ...(body.emergencyContact !== undefined && { emergencyContact: optionalText(body.emergencyContact, 'emergencyContact', 80) }),
    } });
    return (await this.helpers()).find((item) => item.id === id);
  }

  /** Saves the driver's BMS details only; name, email and contact number come from Auth. */
  async updateDriver(id: string, body: Record<string, unknown>) {
    refuseAccountFields(body);
    if (!uuid.test(id)) throw new BadRequestException('Invalid driver ID');
    const current = (await this.provider.drivers()).find((driver) => driver.id === id);
    if (!current) throw new NotFoundException('Driver not found');
    if (body.status !== undefined && !STATUS.includes(String(body.status))) throw new BadRequestException('Invalid status');
    if (body.licenseNo !== undefined) optionalText(body.licenseNo, 'licenseNo', 50);
    if (body.licenseExpiry !== undefined) optionalDate(body.licenseExpiry, 'licenseExpiry');
    if (body.emergencyName !== undefined) optionalText(body.emergencyName, 'emergencyName', 160);
    if (body.emergencyContact !== undefined) optionalText(body.emergencyContact, 'emergencyContact', 80);
    return this.provider.updateDriver(id, body);
  }
}
