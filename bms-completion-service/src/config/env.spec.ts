import { validateEnv } from './env';

const baseEnv = {
  AUTH_ISSUER: 'http://localhost:3000',
  AUTH_JWKS_URL: 'http://localhost:3000/auth/.well-known/jwks.json',
  AUTH_INTERNAL_URL: 'http://localhost:3000',
  AUTH_CLIENT_ID: 'bms',
  AUTH_CLIENT_PRIVATE_KEY: 'test-key',
  DATABASE_URL: 'postgresql://user:pass@localhost:5432/completion',
  BOOKING_API_URL: 'http://localhost:3021',
  DISPATCH_API_URL: 'http://localhost:3022',
};

describe('completion environment', () => {
  it('defaults Flow D delivery to disabled', () => {
    expect(validateEnv(baseEnv).BMS_VMMS_FLOW_D_ENABLED).toBe(false);
  });

  it('requires a valid gateway URL when Flow D delivery is enabled', () => {
    expect(() => validateEnv({ ...baseEnv, BMS_VMMS_FLOW_D_ENABLED: 'true' }))
      .toThrow('SUITE_GATEWAY_INTERNAL_URL');
    expect(validateEnv({
      ...baseEnv,
      BMS_VMMS_FLOW_D_ENABLED: 'true',
      SUITE_GATEWAY_INTERNAL_URL: 'http://api-gateway:3000',
    }).BMS_VMMS_FLOW_D_ENABLED).toBe(true);
  });

  it('rejects invalid Flow D flag values', () => {
    expect(() => validateEnv({ ...baseEnv, BMS_VMMS_FLOW_D_ENABLED: 'yes' }))
      .toThrow('BMS_VMMS_FLOW_D_ENABLED');
  });
});
