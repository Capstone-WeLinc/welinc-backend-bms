import {
  BadRequestException,
  ConflictException,
  HttpException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { PrismaService } from "../prisma.service";
import { DirectoryClient } from "../auth/directory.client";
import { accountFields, linkedCrew, type Linked } from "./crew-roster";
import {
  ASSERTION_SIGNER,
  AssertionSigner,
  ServiceTokenClient,
  VERIFY_CONFIG,
  type VerifyConfig,
} from "../auth/verify";
import type { Driver } from "@prisma/client";
import type {
  AssignmentResources,
  DriverRecord,
  FleetVehicleSnapshot,
  FleetProvider,
  FleetSource,
  GarageRecord,
  VehicleRecord,
} from "./fleet-provider";

const VEHICLES_PATH = "/vmms/fleet/vehicles";
const GARAGES_PATH = "/vmms/fleet/garages";
const SCHEDULES_PATH = "/vmms/integrations/bms/maintenance-schedules";
const STALE_RETRY_MS = 10_000;

export type FleetVehicle = {
  id: string;
  plateNumber: string;
  make: string | null;
  model: string;
  year: number | null;
  truckSizeCategory: string | null;
  capacity: number;
  odometer: number;
  status: "AVAILABLE" | "UNDER_REPAIR" | "UNDER_MAINTENANCE";
  availabilityVersion: number;
  garageId: string | null;
  updatedAt: string;
  /** Date only (YYYY-MM-DD), set while under maintenance when VMMMS knows it (spec bms/0077). */
  expectedBackAt?: string | null;
  /** The active maintenance work order, from VMMMS (spec _root/0020). */
  statusReason?: string | null;
  statusSince?: string | null;
  statusRemarks?: string | null;
};
// Kept here too for older imports; it lives with the crew roster now.
export { permanentCrew } from "./crew-roster";
const unavailable = () =>
  new ServiceUnavailableException({
    code: "FLEET_UNAVAILABLE",
    message: "Fleet service unavailable",
  });
const vehicleUnavailable = (message: string) =>
  new ConflictException({
    code: "VEHICLE_UNAVAILABLE",
    message,
  });
@Injectable()
export class VmmsFleetProvider implements FleetProvider {
  private readonly tokens: ServiceTokenClient;
  private readonly scheduleTokens: ServiceTokenClient;
  private readonly root: string;
  private readonly cache = new Map<string, { until: number; value: unknown }>();
  // The last answer VMMMS gave for each cached list, kept for when VMMMS can't be reached (spec
  // bms/0026). Only lists use it: a fresh read for an assignment never does.
  private readonly lastGood = new Map<string, { at: number; value: unknown }>();
  private readonly servedStale = new Set<string>();
  constructor(
    private readonly prisma: PrismaService,
    private readonly directory: DirectoryClient,
    config: ConfigService,
    @Inject(VERIFY_CONFIG) verify: VerifyConfig,
    @Inject(ASSERTION_SIGNER) signer: AssertionSigner,
  ) {
    this.root = config
      .getOrThrow<string>("VMMS_INTERNAL_URL")
      .replace(/\/$/, "");
    this.tokens = new ServiceTokenClient({
      tokenUrl: `${verify.internalUrl}/auth/token`,
      signer,
      audience: "VMMS",
      scope: "fleet.read",
    });
    // Flow B's schedule feed has its own scope; VMMMS refuses fleet.read on it.
    this.scheduleTokens = new ServiceTokenClient({
      tokenUrl: `${verify.internalUrl}/auth/token`,
      signer,
      audience: "VMMS",
      scope: "maintenance.schedule.read",
    });
  }
  async close() {}
  // VMMMS said a truck or garage changed (spec bms/0025). This replica reads fresh at once; others
  // still answer from their own copy for up to 30 s.
  forgetCached() {
    this.cache.clear();
  }
  private async ask<T>(path: string, cached = false, tokens = this.tokens): Promise<T> {
    const old = this.cache.get(path);
    if (cached && old && old.until > Date.now()) return old.value as T;
    try {
      const result = await tokens.withToken(async (token) => {
        const res = await fetch(this.root + path, {
          headers: { authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(3000),
        });
        if (res.status === 404)
          throw new NotFoundException("Unavailable vehicle");
        if (res.status === 401) {
          const body = await res.json().catch(() => ({}));
          if (body.code === "TOKEN_EXPIRED")
            throw new HttpException("Fleet token expired", 401);
          throw unavailable();
        }
        if (!res.ok) throw unavailable();
        return (await res.json()) as T;
      });
      if (cached) {
        this.cache.set(path, { until: Date.now() + 30_000, value: result });
        this.lastGood.set(path, { at: Date.now(), value: result });
        this.servedStale.delete(path);
      }
      return result;
    } catch (error) {
      if (error instanceof NotFoundException) throw error;
      const last = cached ? this.lastGood.get(path) : undefined;
      if (last) {
        // VMMMS is offline: show the last list. Ask again in 10 s, not on every page load, so a
        // down VMMMS doesn't make each request wait for the 3 s timeout
        this.servedStale.add(path);
        this.cache.set(path, { until: Date.now() + STALE_RETRY_MS, value: last.value });
        return last.value as T;
      }
      throw unavailable();
    }
  }
  /** Whether the truck list is VMMMS's latest answer, or the last copy while VMMMS is offline. */
  fleetSource(): FleetSource {
    const vehicles = this.lastGood.get(VEHICLES_PATH);
    return {
      offline: this.servedStale.has(VEHICLES_PATH) || this.servedStale.has(GARAGES_PATH),
      updatedAt: vehicles ? new Date(vehicles.at).toISOString() : null,
    };
  }
  async garages() {
    return (
      await this.ask<{ garages: GarageRecord[] }>(GARAGES_PATH, true)
    ).garages;
  }
  async vehicles(): Promise<VehicleRecord[]> {
    const [answer, profiles, garages] = await Promise.all([
      this.ask<{ vehicles: FleetVehicle[] }>(VEHICLES_PATH, true),
      this.prisma.vehicleDispatchProfile.findMany(),
      this.garages(),
    ]);
    const byId = new Map(profiles.map((p) => [p.vehicleId, p]));
    const garageNames = new Map(garages.map((g) => [g.id, g.name]));
    return answer.vehicles.map((v) => {
      const p = byId.get(v.id);
      // Under maintenance VMMMS describes the work; BMS's own note is only the fallback (spec _root/0020).
      const work = v.status === "UNDER_MAINTENANCE" ? v : undefined;
      return {
        id: v.id,
        plateNumber: v.plateNumber,
        brand: v.make,
        model: v.model,
        year: v.year,
        type: p?.truckTypeId ?? v.truckSizeCategory,
        truckTypeId: p?.truckTypeId ?? v.truckSizeCategory,
        capacity: String(v.capacity),
        mileage: v.odometer,
        status: v.status,
        garage: v.garageId ? (garageNames.get(v.garageId) ?? null) : null,
        requiredHelpers: p?.requiredHelpers ?? 0,
        driverId: p?.driverId ?? null,
        statusReason: work?.statusReason ?? p?.statusReason ?? null,
        // VMMMS sends a timestamp; the page shows the day in the Philippines.
        statusSince: work?.statusSince
          ? new Date(work.statusSince).toLocaleDateString("en-CA", { timeZone: "Asia/Manila" })
          : (p?.statusSince ?? null),
        // Maintenance dates are VMMMS's; repair dates are VRMS's, kept in the profile (spec bms/0077).
        expectedBackAt: v.status === "UNDER_MAINTENANCE" ? (v.expectedBackAt ?? null) : (p?.expectedBackAt ?? null),
        statusRemarks: work?.statusRemarks ?? p?.statusRemarks ?? null,
      };
    });
  }
  /** Spec bms/0072: every page of VMMMS's maintenance schedules. A failed page fails the whole read. */
  async maintenanceSchedules(): Promise<unknown[]> {
    const items: unknown[] = [];
    let cursor: string | null = null;
    do {
      const query: string = cursor ? `?limit=100&cursor=${encodeURIComponent(cursor)}` : "?limit=100";
      const page: { items?: unknown; nextCursor?: unknown } = await this.ask(SCHEDULES_PATH + query, false, this.scheduleTokens);
      if (!Array.isArray(page?.items)) throw unavailable();
      items.push(...page.items);
      const next = typeof page.nextCursor === "string" ? page.nextCursor : null;
      if (next && next === cursor) throw unavailable();
      cursor = next;
    } while (cursor);
    return items;
  }
  async freshFleetSnapshot(): Promise<FleetVehicleSnapshot[]> {
    const answer = await this.ask<{ vehicles: FleetVehicle[] }>(VEHICLES_PATH);
    if (!Array.isArray(answer.vehicles)) throw unavailable();
    const snapshot = answer.vehicles.map((vehicle) => {
      if (
        !vehicle.id ||
        !vehicle.plateNumber ||
        !Number.isInteger(vehicle.availabilityVersion) ||
        vehicle.availabilityVersion < 0 || // 0: never changed in VMMMS
        !Number.isFinite(Date.parse(vehicle.updatedAt)) ||
        !["AVAILABLE", "UNDER_REPAIR", "UNDER_MAINTENANCE"].includes(vehicle.status)
      ) {
        throw unavailable();
      }
      return {
        id: vehicle.id,
        plateNumber: vehicle.plateNumber,
        status: vehicle.status,
        availabilityVersion: vehicle.availabilityVersion,
        updatedAt: vehicle.updatedAt,
      };
    });
    const value = { vehicles: answer.vehicles };
    this.cache.set(VEHICLES_PATH, { until: Date.now() + 30_000, value });
    this.lastGood.set(VEHICLES_PATH, { at: Date.now(), value });
    this.servedStale.delete(VEHICLES_PATH);
    return snapshot;
  }
  private mapDriver({ row: d, person }: Linked<Driver>): DriverRecord {
    return {
      id: d.id,
      ...accountFields(person),
      status: d.crewStatus,
      licenseNo: d.licenseNumber ?? "",
      licenseType: d.licenseType,
      licenseExpiry: d.licenseExpiry,
      address: d.address ?? "",
      emergencyName: d.emergencyName ?? "",
      emergencyContact: d.emergencyContact ?? "",
      updatedAt: d.updatedAt,
    };
  }
  /** Everyone who holds the Driver role in Auth, with their BMS details (spec bms/0012). */
  async drivers(): Promise<DriverRecord[]> {
    return (await linkedCrew(this.prisma, this.directory, "DRIVER")).map((d) =>
      this.mapDriver(d),
    );
  }
  async assignmentResources(
    vehicleId: string,
    driverId: string,
  ): Promise<AssignmentResources> {
    let vehicle: FleetVehicle;
    try {
      vehicle = await this.ask<FleetVehicle>(
        `/vmms/fleet/vehicles/${encodeURIComponent(vehicleId)}`,
      );
    } catch (error) {
      if (error instanceof NotFoundException) {
        const lifecycle = await this.prisma.vmmsVehicleLifecycle.findUnique({
          where: { vehicleId },
          select: { changeType: true },
        });
        const message = lifecycle?.changeType === "VEHICLE_DEACTIVATED"
          ? "Vehicle was deactivated in VMMMS"
          : lifecycle?.changeType === "VEHICLE_DELETED"
            ? "Vehicle was deleted from VMMMS"
            : "Vehicle is no longer available in VMMMS";
        throw vehicleUnavailable(message);
      }
      throw error;
    }
    if (vehicle.status !== "AVAILABLE") {
      const state = vehicle.status === "UNDER_REPAIR" ? "under repair" : "under maintenance";
      throw vehicleUnavailable(`Vehicle is ${state} in VMMMS`);
    }
    const [profile, drivers] = await Promise.all([
      this.prisma.vehicleDispatchProfile.findUnique({ where: { vehicleId } }),
      this.drivers(),
    ]);
    const driver = drivers.find((d) => d.id === driverId);
    return {
      vehicle: {
        id: vehicle.id,
        status: vehicle.status,
        plateNumber: vehicle.plateNumber,
        requiredHelpers: profile?.requiredHelpers ?? 0,
      },
      driver: driver ? { id: driver.id, status: driver.status } : null,
    };
  }
  /** Only the details BMS keeps; name, email and contact number are edited in the portal. */
  private data(body: Record<string, unknown>) {
    const data: Record<string, unknown> = {};
    const fields: Record<string, string> = {
      licenseNo: "licenseNumber",
      licenseType: "licenseType",
      address: "address",
      status: "crewStatus",
      emergencyName: "emergencyName",
      emergencyContact: "emergencyContact",
    };
    for (const [from, to] of Object.entries(fields))
      if (body[from] !== undefined)
        data[to] = body[from] === null || body[from] === "" ? null : String(body[from]);
    if (data.crewStatus === null) delete data.crewStatus;
    if (data.licenseType === null) delete data.licenseType;
    for (const key of ["licenseExpiry"])
      if (body[key] !== undefined) {
        const raw = body[key];
        const date = raw
          ? new Date(`${String(raw).slice(0, 10)}T00:00:00Z`)
          : null;
        if (date && !Number.isFinite(date.getTime()))
          throw new BadRequestException("Invalid " + key);
        data[key] = date;
      }
    return data;
  }
  async updateDriver(id: string, body: Record<string, unknown>) {
    await this.prisma.driver.update({ where: { id }, data: this.data(body) });
    return (await this.drivers()).find((driver) => driver.id === id);
  }
}
