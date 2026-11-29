export type Owner = "booking" | "dispatch" | "completion" | "analytics";
export function route(
  path: string,
): { owner: Owner; path: string; public: boolean } | null {
  if (!path.startsWith("/bms/")) return null;
  const local = path.slice(4);
  if (
    /^\/integrations\/(welinc|wix)\/(bookings|review)(\/|$)/.test(
      local,
    )
  ) {
    return {
      owner: "booking",
      path: local,
      public: /^\/integrations\/(welinc|wix)\/bookings$/.test(local),
    };
  }
  // VMMS's service calls (spec bms/0025). The gateway's check is for people, so it is skipped here:
  // dispatch checks the service token, its scope and client `vmms` on every route under this prefix.
  if (/^\/integrations\/vmms\/[^/]/.test(local))
    return { owner: "dispatch", path: local, public: true };
  if (/^\/public\/tracking(\/|$)/.test(local))
    return { owner: "booking", path: local, public: true };
  if (
    /^\/config\/(booking-services|services-offered|protective-materials)(\/|$)/.test(
      local,
    )
  )
    return { owner: "booking", path, public: false };
  if (
    /^\/config\/(vehicle-availability|vehicles|drivers|helpers|garages)(\/|$)/.test(
      local,
    )
  )
    return { owner: "dispatch", path, public: false };
  // The bell (spec bms/0021); booking owns the notifications
  if (/^\/(booking|approvals|notifications)(\/|$)/.test(local))
    return { owner: "booking", path: local, public: false };
  if (/^\/(dispatch|scheduling|job-order|crew-leave)(\/|$)/.test(local))
    return { owner: "dispatch", path: local, public: false };
  if (/^\/(post-service|daily-sales|collections)(\/|$)/.test(local))
    return { owner: "completion", path: local, public: false };
  if (/^\/(reports|data)(\/|$)/.test(local))
    return { owner: "analytics", path: local, public: false };
  return null;
}
