import { VmmsFleetProvider, permanentCrew } from "./vmms-fleet.provider";
import { ServiceTokenClient } from "../auth/verify";
const vehicle = {
  id: "v1",
  plateNumber: "ABC-123",
  status: "AVAILABLE",
  availabilityVersion: 1,
  capacity: 1000,
  odometer: 5,
  model: "Truck",
  garageId: "g1",
  updatedAt: "2026-12-03T00:00:00.000Z",
};
describe("VMMMS fleet consumer", () => {
  let fetchMock: jest.SpyInstance;
  let fleet: VmmsFleetProvider;
  let lifecycleLookup: jest.Mock;
  beforeEach(() => {
    lifecycleLookup = jest.fn(async () => null);
    fleet = new VmmsFleetProvider(
      {
        vehicleDispatchProfile: {
          findMany: async () => [],
          findUnique: async () => null,
        },
        vmmsVehicleLifecycle: { findUnique: lifecycleLookup },
        driver: { findMany: async () => [] },
      } as any,
      { lookup: async () => new Map(), roster: async () => [] } as any,
      { getOrThrow: () => "http://vmms" } as any,
      { internalUrl: "http://auth" } as any,
      {} as any,
    );
    (fleet as any).tokens = {
      withToken: (work: any) => work("test-service-token"),
    };
    fetchMock = jest
      .spyOn(globalThis, "fetch")
      .mockImplementation(
        async (input) =>
          new Response(
            JSON.stringify(
              String(input).endsWith("/garages")
                ? { garages: [{ id: "g1", name: "Main" }] }
                : { vehicles: [vehicle] },
            ),
            { status: 200 },
          ),
      );
  });
  afterEach(() => {
    fetchMock.mockRestore();
    jest.restoreAllMocks();
  });
  it("caches lists for 30 seconds and maps dispatch defaults", async () => {
    expect((await fleet.vehicles())[0]).toMatchObject({
      plateNumber: "ABC-123",
      requiredHelpers: 0,
      garage: "Main",
    });
    await fleet.vehicles();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it("takes a maintenance truck's expected return date from VMMMS (spec bms/0077)", async () => {
    fetchMock.mockImplementation(async (input) => new Response(JSON.stringify(
      String(input).endsWith("/garages")
        ? { garages: [] }
        : { vehicles: [{ ...vehicle, status: "UNDER_MAINTENANCE", expectedBackAt: "2026-12-20" }] },
    ), { status: 200 }));
    await expect(fleet.vehicles()).resolves.toMatchObject([{ expectedBackAt: "2026-12-20" }]);
  });
  it("takes a maintenance truck's reason, start day and remarks from VMMMS (spec _root/0020)", async () => {
    fetchMock.mockImplementation(async (input) => new Response(JSON.stringify(
      String(input).endsWith("/garages")
        ? { garages: [] }
        : { vehicles: [{ ...vehicle, status: "UNDER_MAINTENANCE", statusReason: "Oil Change", statusSince: "2026-12-08T17:00:00.000Z", statusRemarks: "Waiting for filter" }] },
    ), { status: 200 }));
    await expect(fleet.vehicles()).resolves.toMatchObject([
      { statusReason: "Oil Change", statusSince: "2026-12-09", statusRemarks: "Waiting for filter" },
    ]);
  });
  it("bypasses the list cache and refuses a newly unavailable vehicle", async () => {
    await fleet.vehicles();
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ ...vehicle, status: "UNDER_MAINTENANCE" }),
        { status: 200 },
      ),
    );
    await expect(fleet.assignmentResources("v1", "d1")).rejects.toMatchObject({
      status: 409,
      response: { code: "VEHICLE_UNAVAILABLE", message: "Vehicle is under maintenance in VMMMS" },
    });
    expect(String(fetchMock.mock.calls.at(-1)?.[0])).toBe(
      "http://vmms/vmms/fleet/vehicles/v1",
    );
  });
  it("reconciles from a fresh A1 snapshot and updates the list cache", async () => {
    await fleet.vehicles();
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      vehicles: [{ ...vehicle, status: "UNDER_REPAIR", availabilityVersion: 2 }],
    }), { status: 200 }));
    await expect(fleet.freshFleetSnapshot()).resolves.toEqual([{
      id: "v1",
      plateNumber: "ABC-123",
      status: "UNDER_REPAIR",
      availabilityVersion: 2,
      updatedAt: vehicle.updatedAt,
    }]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await expect(fleet.vehicles()).resolves.toMatchObject([{ status: "UNDER_REPAIR" }]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
  it("accepts version 0, a truck whose status never changed in VMMMS", async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      vehicles: [{ ...vehicle, availabilityVersion: 0 }],
    }), { status: 200 }));
    await expect(fleet.freshFleetSnapshot()).resolves.toMatchObject([{ availabilityVersion: 0 }]);
  });
  it.each([
    ["VEHICLE_DEACTIVATED", "Vehicle was deactivated in VMMMS"],
    ["VEHICLE_DELETED", "Vehicle was deleted from VMMMS"],
  ] as const)("uses a remembered %s lifecycle event to explain an inactive truck", async (changeType, message) => {
    lifecycleLookup.mockResolvedValue({ changeType });
    fetchMock.mockResolvedValueOnce(new Response("{}", { status: 404 }));
    await expect(fleet.assignmentResources("v1", "d1")).rejects.toMatchObject({
      status: 409,
      response: { code: "VEHICLE_UNAVAILABLE", message },
    });
  });
  it("fails closed on VMMMS outages and missing vehicles", async () => {
    fetchMock.mockRejectedValueOnce(new Error("offline"));
    await expect(fleet.vehicles()).rejects.toMatchObject({
      status: 503,
      response: { code: "FLEET_UNAVAILABLE" },
    });
    fetchMock.mockResolvedValueOnce(new Response("{}", { status: 404 }));
    await expect(
      fleet.assignmentResources("missing", "driver"),
    ).rejects.toMatchObject({
      status: 409,
      response: { code: "VEHICLE_UNAVAILABLE" },
    });
  });
  describe("the last list while VMMMS is offline (spec bms/0026)", () => {
    const offline = () => fetchMock.mockRejectedValue(new Error("offline"));
    const online = () =>
      fetchMock.mockImplementation(
        async (input) =>
          new Response(
            JSON.stringify(
              String(input).endsWith("/garages")
                ? { garages: [{ id: "g1", name: "Main" }] }
                : { vehicles: [vehicle] },
            ),
            { status: 200 },
          ),
      );

    it("reports fresh before and after a good answer", async () => {
      expect(fleet.fleetSource()).toEqual({ offline: false, updatedAt: null });
      await fleet.vehicles();
      expect(fleet.fleetSource()).toMatchObject({ offline: false });
      expect(fleet.fleetSource().updatedAt).toEqual(expect.any(String));
    });

    it("shows the last list when VMMMS goes down, with the time VMMMS last answered", async () => {
      await fleet.vehicles();
      const { updatedAt } = fleet.fleetSource();
      fleet.forgetCached();
      offline();
      expect((await fleet.vehicles())[0]).toMatchObject({ plateNumber: "ABC-123", garage: "Main" });
      expect(fleet.fleetSource()).toEqual({ offline: true, updatedAt });
    });

    it("still refuses an assignment with 503 while showing the old list", async () => {
      await fleet.vehicles();
      fleet.forgetCached();
      offline();
      await fleet.vehicles();
      await expect(fleet.assignmentResources("v1", "d1")).rejects.toMatchObject({
        status: 503,
        response: { code: "FLEET_UNAVAILABLE" },
      });
    });

    it("waits 10 s before asking a down VMMMS again, then reports fresh once it's back", async () => {
      const now = jest.spyOn(Date, "now");
      now.mockReturnValue(1_000_000);
      await fleet.vehicles();
      fleet.forgetCached();
      offline();
      await fleet.vehicles();
      const callsWhileDown = fetchMock.mock.calls.length;
      await fleet.vehicles();
      expect(fetchMock.mock.calls.length).toBe(callsWhileDown);
      now.mockReturnValue(1_011_000);
      online();
      await fleet.vehicles();
      expect(fleet.fleetSource()).toMatchObject({ offline: false });
    });

    it("answers 503 when VMMMS is down and BMS has no list yet", async () => {
      offline();
      await expect(fleet.vehicles()).rejects.toMatchObject({ status: 503 });
      expect(fleet.fleetSource()).toEqual({ offline: false, updatedAt: null });
    });
  });
  it("never makes a temporary or erased role pickable", () => {
    const person = {
      id: "1",
      name: "Name",
      email: "name@example.invalid",
      roles: ["DRIVER"],
      isActive: true,
      deleted: false,
    };
    expect(permanentCrew(person, "DRIVER")).toBe(true);
    expect(
      permanentCrew({ ...person, temporaryRoles: ["DRIVER"] }, "DRIVER"),
    ).toBe(false);
    expect(permanentCrew({ ...person, erased: true }, "DRIVER")).toBe(false);
  });
  it.each(["TOKEN_EXPIRED", "TOKEN_INVALID"])(
    "retries only an expired fleet token (%s)",
    async (code) => {
      const tokenRequests: string[] = [];
      let fleetRequests = 0;
      (fleet as any).tokens = new ServiceTokenClient({
        tokenUrl: "http://auth/auth/token",
        signer: { clientId: "bms", sign: async () => "test-assertion" } as any,
        audience: "VMMS",
        scope: "fleet.read",
      });
      fetchMock.mockImplementation(async (input, init) => {
        if (String(input) === "http://auth/auth/token") {
          tokenRequests.push(String(init?.body));
          return new Response(
            JSON.stringify({
              access_token: `test-token-${tokenRequests.length}`,
              expires_in: 3600,
            }),
            { status: 200 },
          );
        }
        fleetRequests++;
        if (fleetRequests === 1)
          return new Response(JSON.stringify({ code }), { status: 401 });
        return new Response(JSON.stringify(vehicle), { status: 200 });
      });
      if (code === "TOKEN_EXPIRED") {
        await expect(
          fleet.assignmentResources("v1", "d1"),
        ).resolves.toMatchObject({ vehicle: { id: "v1" } });
        expect(tokenRequests).toHaveLength(2);
        expect(tokenRequests[0]).toContain("audience=VMMS");
        expect(tokenRequests[0]).toContain("scope=fleet.read");
        expect(fleetRequests).toBe(2);
      } else {
        await expect(
          fleet.assignmentResources("v1", "d1"),
        ).rejects.toMatchObject({
          status: 503,
          response: { code: "FLEET_UNAVAILABLE" },
        });
        expect(tokenRequests).toHaveLength(1);
        expect(fleetRequests).toBe(1);
      }
    },
  );
  it("reads the maintenance schedule feed with the maintenance.schedule.read scope (spec bms/0072)", async () => {
    const tokenRequests: string[] = [];
    const paths: string[] = [];
    // Built by the real constructor, so the scope under test is the one BMS actually asks for.
    const feed = new VmmsFleetProvider(
      {} as any,
      {} as any,
      { getOrThrow: () => "http://vmms" } as any,
      { internalUrl: "http://auth" } as any,
      { clientId: "bms", sign: async () => "test-assertion" } as any,
    );
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input) === "http://auth/auth/token") {
        tokenRequests.push(String(init?.body));
        return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }), { status: 200 });
      }
      paths.push(String(input));
      return new Response(JSON.stringify({ items: [{ scheduleId: "s1" }], nextCursor: null }), { status: 200 });
    });
    await expect(feed.maintenanceSchedules()).resolves.toEqual([{ scheduleId: "s1" }]);
    expect(paths[0]).toContain("/vmms/integrations/bms/maintenance-schedules");
    expect(tokenRequests[0]).toContain("scope=maintenance.schedule.read");
    expect(tokenRequests[0]).not.toContain("fleet.read");
  });
});
