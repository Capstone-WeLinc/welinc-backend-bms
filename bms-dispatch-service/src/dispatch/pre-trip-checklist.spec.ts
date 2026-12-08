describe('pre-trip checklist activation', () => {
  const configuredStatus = process.env.BMS_PRE_TRIP_CHECKLIST_STATUS;

  afterEach(() => {
    if (configuredStatus === undefined) {
      delete process.env.BMS_PRE_TRIP_CHECKLIST_STATUS;
    } else {
      process.env.BMS_PRE_TRIP_CHECKLIST_STATUS = configuredStatus;
    }
  });

  it('defaults to active when no override is set', () => {
    delete process.env.BMS_PRE_TRIP_CHECKLIST_STATUS;
    jest.isolateModules(() => {
      const { PRE_TRIP_CHECKLIST } = require('./pre-trip-checklist') as typeof import('./pre-trip-checklist');
      expect(PRE_TRIP_CHECKLIST.status).toBe('ACTIVE');
    });
  });

  it('allows an explicit draft override', () => {
    process.env.BMS_PRE_TRIP_CHECKLIST_STATUS = 'DRAFT';
    jest.isolateModules(() => {
      const { PRE_TRIP_CHECKLIST } = require('./pre-trip-checklist') as typeof import('./pre-trip-checklist');
      expect(PRE_TRIP_CHECKLIST.status).toBe('DRAFT');
    });
  });
});
