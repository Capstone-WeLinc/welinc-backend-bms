import { hostingIssues } from './hosting';
export type Env = {
  AUTH_ISSUER: string;
  AUTH_JWKS_URL: string;
  AUTH_INTERNAL_URL: string;
  AUTH_CLIENT_ID: string;
  AUTH_CLIENT_PRIVATE_KEY: string;
  WEB_APP_URL: string;
  API_PUBLIC_URL: string;
  PORTAL_URL: string;
  AUTH_PUBLIC_URL: string;
  SESSION_COOKIE_SECURE: boolean;
  TRUST_PROXY_HOPS: number;
  BMS_PRE_TRIP_CHECKLIST_STATUS: "DRAFT" | "ACTIVE";
  BMS_VMMS_FLOW_F_ENABLED: boolean;
  BMS_POST_TRIP_CHECKLIST_STATUS: "DRAFT" | "ACTIVE";
  BMS_VMMS_FLOW_F2_ENABLED: boolean;
};
export function validateEnv(
  raw: Record<string, unknown>,
): Env & Record<string, unknown> {
  const result = { ...raw } as Env & Record<string, unknown>;
  const required = [
    "AUTH_ISSUER",
    "AUTH_JWKS_URL",
    "AUTH_INTERNAL_URL",
    "AUTH_CLIENT_ID",
    "AUTH_CLIENT_PRIVATE_KEY",
  ];
  if (raw.BMS_SESSION_HOST === "true")
    required.push(
      "WEB_APP_URL",
      "API_PUBLIC_URL",
      "PORTAL_URL",
      "AUTH_PUBLIC_URL",
    );
  const invalid: string[] = hostingIssues(raw, true, "bms", ["BOOKING_API_URL", "VMMS_INTERNAL_URL"]);
  const flowFGatewayEnabled =
    String(raw.BMS_VMMS_FLOW_F_ENABLED) === "true" || String(raw.BMS_VMMS_FLOW_F2_ENABLED) === "true";
  for (const key of required)
    if (typeof raw[key] !== "string" || !(raw[key] as string).trim())
      invalid.push(key);
  for (const key of [
    "AUTH_JWKS_URL",
    "AUTH_INTERNAL_URL",
    ...(raw.BMS_SESSION_HOST === "true"
      ? ["WEB_APP_URL", "API_PUBLIC_URL", "PORTAL_URL", "AUTH_PUBLIC_URL"]
      : []),
  ]) {
    if (typeof raw[key] === "string") {
      try {
        const u = new URL(raw[key] as string);
        if (!["http:", "https:"].includes(u.protocol)) invalid.push(key);
      } catch {
        invalid.push(key);
      }
    }
  }
  if (
    raw.SESSION_COOKIE_SECURE !== undefined &&
    !["true", "false"].includes(String(raw.SESSION_COOKIE_SECURE))
  )
    invalid.push("SESSION_COOKIE_SECURE");
  result.SESSION_COOKIE_SECURE = String(raw.SESSION_COOKIE_SECURE) === "true";
  result.TRUST_PROXY_HOPS = Number(raw.TRUST_PROXY_HOPS ?? 1);
  const checklistStatus = raw.BMS_PRE_TRIP_CHECKLIST_STATUS;
  if (checklistStatus !== undefined && checklistStatus !== "DRAFT" && checklistStatus !== "ACTIVE")
    invalid.push("BMS_PRE_TRIP_CHECKLIST_STATUS");
  result.BMS_PRE_TRIP_CHECKLIST_STATUS = checklistStatus === "DRAFT" ? "DRAFT" : "ACTIVE";
  if (raw.BMS_VMMS_FLOW_F_ENABLED !== undefined && !["true", "false"].includes(String(raw.BMS_VMMS_FLOW_F_ENABLED)))
    invalid.push("BMS_VMMS_FLOW_F_ENABLED");
  const postTripStatus = raw.BMS_POST_TRIP_CHECKLIST_STATUS;
  if (postTripStatus !== undefined && postTripStatus !== "DRAFT" && postTripStatus !== "ACTIVE")
    invalid.push("BMS_POST_TRIP_CHECKLIST_STATUS");
  result.BMS_POST_TRIP_CHECKLIST_STATUS = postTripStatus === "DRAFT" ? "DRAFT" : "ACTIVE";
  if (raw.BMS_VMMS_FLOW_F2_ENABLED !== undefined && !["true", "false"].includes(String(raw.BMS_VMMS_FLOW_F2_ENABLED)))
    invalid.push("BMS_VMMS_FLOW_F2_ENABLED");
  if (flowFGatewayEnabled) {
    if (typeof raw.SUITE_GATEWAY_INTERNAL_URL !== "string" || !raw.SUITE_GATEWAY_INTERNAL_URL.trim()) {
      invalid.push("SUITE_GATEWAY_INTERNAL_URL");
    } else {
      try {
        const gateway = new URL(raw.SUITE_GATEWAY_INTERNAL_URL);
        const localHost = ['localhost', '127.0.0.1', '0.0.0.0', '[::1]'].includes(gateway.hostname) || gateway.hostname.endsWith('.localhost');
        if (!["http:", "https:"].includes(gateway.protocol) || (raw.NODE_ENV === "production" && (gateway.protocol !== "https:" || localHost))) {
          invalid.push("SUITE_GATEWAY_INTERNAL_URL");
        }
      } catch {
        invalid.push("SUITE_GATEWAY_INTERNAL_URL");
      }
    }
  }
  result.BMS_VMMS_FLOW_F_ENABLED = String(raw.BMS_VMMS_FLOW_F_ENABLED) === "true";
  result.BMS_VMMS_FLOW_F2_ENABLED = String(raw.BMS_VMMS_FLOW_F2_ENABLED) === "true";
  if (raw.BMS_VMMS_TRIP_ELIGIBILITY_ENABLED !== undefined && !["true", "false"].includes(String(raw.BMS_VMMS_TRIP_ELIGIBILITY_ENABLED)))
    invalid.push("BMS_VMMS_TRIP_ELIGIBILITY_ENABLED");
  if (raw.BMS_VMMS_SCHEDULE_FEED_ENABLED !== undefined && !["true", "false"].includes(String(raw.BMS_VMMS_SCHEDULE_FEED_ENABLED)))
    invalid.push("BMS_VMMS_SCHEDULE_FEED_ENABLED");
  if (
    !Number.isInteger(result.TRUST_PROXY_HOPS) ||
    result.TRUST_PROXY_HOPS < 0 ||
    result.TRUST_PROXY_HOPS > 10
  )
    invalid.push("TRUST_PROXY_HOPS");
  if (invalid.length)
    throw new Error(
      "Invalid environment names: " + [...new Set(invalid)].join(", "),
    );
  return result;
}
