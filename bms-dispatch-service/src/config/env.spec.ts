import { validateEnv } from './env';

const validEnv = {
  AUTH_ISSUER: 'https://auth.example.test',
  AUTH_JWKS_URL: 'https://auth.example.test/.well-known/jwks.json',
  AUTH_INTERNAL_URL: 'http://auth-service:3000',
  AUTH_CLIENT_ID: 'bms',
  AUTH_CLIENT_PRIVATE_KEY: 'test-private-key',
  DATABASE_URL: 'postgresql://user:password@db:5432/bms',
};

describe('validateEnv pre-trip checklist status', () => {
  it('defaults the checklist to active', () => {
    expect(validateEnv(validEnv).BMS_PRE_TRIP_CHECKLIST_STATUS).toBe('ACTIVE');
  });

  it('allows an explicit draft override', () => {
    expect(validateEnv({ ...validEnv, BMS_PRE_TRIP_CHECKLIST_STATUS: 'DRAFT' }).BMS_PRE_TRIP_CHECKLIST_STATUS)
      .toBe('DRAFT');
  });

  it('accepts explicit activation', () => {
    expect(validateEnv({ ...validEnv, BMS_PRE_TRIP_CHECKLIST_STATUS: 'ACTIVE' }).BMS_PRE_TRIP_CHECKLIST_STATUS)
      .toBe('ACTIVE');
  });

  it('rejects unsupported status values', () => {
    expect(() => validateEnv({ ...validEnv, BMS_PRE_TRIP_CHECKLIST_STATUS: 'enabled' }))
      .toThrow('Invalid environment names: BMS_PRE_TRIP_CHECKLIST_STATUS');
  });
});

describe('validateEnv Flow F delivery flag', () => {
  it('defaults Flow F VMMMS delivery to disabled', () => {
    expect(validateEnv(validEnv).BMS_VMMS_FLOW_F_ENABLED).toBe(false);
  });

  it('requires an explicit true/false value', () => {
    expect(validateEnv({
      ...validEnv, BMS_VMMS_FLOW_F_ENABLED: 'true', SUITE_GATEWAY_INTERNAL_URL: 'http://suite-gateway:8080',
    }).BMS_VMMS_FLOW_F_ENABLED).toBe(true);
    expect(validateEnv({ ...validEnv, BMS_VMMS_FLOW_F_ENABLED: 'false' }).BMS_VMMS_FLOW_F_ENABLED).toBe(false);
    expect(() => validateEnv({ ...validEnv, BMS_VMMS_FLOW_F_ENABLED: 'yes' }))
      .toThrow('Invalid environment names: BMS_VMMS_FLOW_F_ENABLED');
    expect(() => validateEnv({ ...validEnv, BMS_VMMS_FLOW_F_ENABLED: 'true' }))
      .toThrow('Invalid environment names: SUITE_GATEWAY_INTERNAL_URL');
  });
});

describe('validateEnv Flow F.2 delivery flag and post-trip checklist (spec 0085)', () => {
  it('defaults Flow F.2 delivery to disabled and the post-trip checklist to active', () => {
    expect(validateEnv(validEnv).BMS_VMMS_FLOW_F2_ENABLED).toBe(false);
    expect(validateEnv(validEnv).BMS_POST_TRIP_CHECKLIST_STATUS).toBe('ACTIVE');
    expect(validateEnv({ ...validEnv, BMS_POST_TRIP_CHECKLIST_STATUS: 'DRAFT' }).BMS_POST_TRIP_CHECKLIST_STATUS).toBe('DRAFT');
  });

  it('requires an explicit true/false value and a gateway when enabled', () => {
    expect(validateEnv({
      ...validEnv, BMS_VMMS_FLOW_F2_ENABLED: 'true', SUITE_GATEWAY_INTERNAL_URL: 'http://suite-gateway:8080',
    }).BMS_VMMS_FLOW_F2_ENABLED).toBe(true);
    expect(() => validateEnv({ ...validEnv, BMS_VMMS_FLOW_F2_ENABLED: 'yes' }))
      .toThrow('Invalid environment names: BMS_VMMS_FLOW_F2_ENABLED');
    expect(() => validateEnv({ ...validEnv, BMS_VMMS_FLOW_F2_ENABLED: 'true' }))
      .toThrow('Invalid environment names: SUITE_GATEWAY_INTERNAL_URL');
    expect(() => validateEnv({ ...validEnv, BMS_POST_TRIP_CHECKLIST_STATUS: 'enabled' }))
      .toThrow('Invalid environment names: BMS_POST_TRIP_CHECKLIST_STATUS');
  });

  it('keeps the F.1 and F.2 flags independent', () => {
    const env = validateEnv({ ...validEnv, BMS_VMMS_FLOW_F2_ENABLED: 'true', SUITE_GATEWAY_INTERNAL_URL: 'http://suite-gateway:8080' });
    expect(env.BMS_VMMS_FLOW_F2_ENABLED).toBe(true);
    expect(env.BMS_VMMS_FLOW_F_ENABLED).toBe(false);
  });
});
