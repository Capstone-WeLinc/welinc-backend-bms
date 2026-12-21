import { route } from "./routes";
describe("BMS route ownership", () => {
  it("keeps config prefixes and strips other business prefixes once", () => {
    expect(route("/bms/config/vehicles")).toEqual({
      owner: "dispatch",
      path: "/bms/config/vehicles",
      public: false,
    });
    expect(route("/bms/booking")).toEqual({
      owner: "booking",
      path: "/booking",
      public: false,
    });
    expect(route("/bms/reports/forecast")).toEqual({
      owner: "analytics",
      path: "/reports/forecast",
      public: false,
    });
  });
  it("sends the Admin-only Flow E routes to completion through the authenticated gateway", () => {
    expect(route("/bms/admin/vmms-utilization")).toEqual({
      owner: "completion",
      path: "/admin/vmms-utilization",
      public: false,
    });
    expect(route("/bms/admin/vmms-utilization/generate")).toEqual({
      owner: "completion",
      path: "/admin/vmms-utilization/generate",
      public: false,
    });
    expect(route("/bms/admin/vmms-utilization/123/retry")?.public).toBe(false);
  });
  it("sends crew leave to dispatch without exposing its internal routes", () => {
    expect(route("/bms/crew-leave")).toEqual({ owner: "dispatch", path: "/crew-leave", public: false });
    expect(route("/bms/crew-leave/abc/withdraw")).toEqual({ owner: "dispatch", path: "/crew-leave/abc/withdraw", public: false });
    expect(route("/bms/crew-availability/self")).toEqual({ owner: "dispatch", path: "/crew-availability/self", public: false });
    expect(route("/bms/crew-profile/self")).toEqual({ owner: "dispatch", path: "/crew-profile/self", public: false });
    expect(route("/bms/crew-profile/admin/license-renewals")).toEqual({ owner: "dispatch", path: "/crew-profile/admin/license-renewals", public: false });
    expect(route("/bms/crew-profile-x")).toBeNull();
    expect(route("/bms/crew-leave-x")).toBeNull();
    expect(route("/bms/internal/dispatch/crew-leave")).toBeNull();
  });
  it("sends the first time help to booking (spec bms/0089)", () => {
    expect(route("/bms/help")).toEqual({ owner: "booking", path: "/help", public: false });
    expect(route("/bms/helpers")).toBeNull();
  });
  it("sends the bell to booking and keeps its internal delivery route private (spec bms/0021)", () => {
    expect(route("/bms/notifications")).toEqual({ owner: "booking", path: "/notifications", public: false });
    expect(route("/bms/notifications/abc/read")).toEqual({ owner: "booking", path: "/notifications/abc/read", public: false });
    expect(route("/bms/internal/notifications")).toBeNull();
    // The old browser-side feeds are gone
    expect(route("/bms/integrations/welinc/notifications")).toBeNull();
  });
  it("sends VMMMS's service calls to dispatch, which checks their token (spec bms/0025)", () => {
    expect(route("/bms/integrations/vmms/vehicle-availability")).toEqual({
      owner: "dispatch",
      path: "/integrations/vmms/vehicle-availability",
      public: true,
    });
    expect(route("/bms/integrations/vmms/fleet-changes")).toEqual({
      owner: "dispatch",
      path: "/integrations/vmms/fleet-changes",
      public: true,
    });
    expect(route("/bms/integrations/vmms")).toBeNull();
    expect(route("/bms/integrations/vmms/")).toBeNull();
    expect(route("/bms/integrations/vmmsx/fleet-changes")).toBeNull();
  });
  it("sends VRMS's service calls to dispatch, which checks their token (repair-integration.md routes 9, 10, 12)", () => {
    expect(route("/bms/integrations/vrms/vehicles/veh-1/schedule")).toEqual({
      owner: "dispatch",
      path: "/integrations/vrms/vehicles/veh-1/schedule",
      public: true,
    });
    expect(route("/bms/integrations/vrms/repair-updates")).toEqual({
      owner: "dispatch",
      path: "/integrations/vrms/repair-updates",
      public: true,
    });
    expect(route("/bms/integrations/vrms/expedite-answers")).toEqual({
      owner: "dispatch",
      path: "/integrations/vrms/expedite-answers",
      public: true,
    });
    expect(route("/bms/integrations/vrms")).toBeNull();
    expect(route("/bms/integrations/vrms/")).toBeNull();
    expect(route("/bms/integrations/vrmsx/repair-updates")).toBeNull();
  });
  it("does not expose auth or internal service routes", () => {
    expect(route("/auth/login")).toBeNull();
    expect(route("/bms/auth/login")).toBeNull();
    expect(route("/bms/internal/audit")).toBeNull();
  });
  it("preserves public signed webhook access and has no customer tracking route", () => {
    expect(route("/bms/integrations/wix/bookings")?.public).toBe(true);
    expect(route("/bms/public/tracking/example")).toBeNull();
    expect(route("/bms/integrations/wix/review")?.public).toBe(false);
  });
});
