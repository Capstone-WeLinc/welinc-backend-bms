import { TripEligibilityService, tripEligibilityPath } from './trip-eligibility.service';

const booking = {
  id: 'b1', date: '2026-12-21', client: 'Juan Dela Cruz',
  pickupAddress: '1 Rizal St., Marikina', deliveryAddress: '2 Ayala Ave., Makati',
} as never;

function make(options: { enabled?: boolean; route?: jest.Mock } = {}) {
  const route = options.route ?? jest.fn().mockResolvedValue({ durationMin: 75 });
  const config = { get: (name: string) => ({
    BMS_VMMS_TRIP_ELIGIBILITY_ENABLED: options.enabled === false ? 'false' : 'true',
    SUITE_GATEWAY_INTERNAL_URL: 'http://gateway/',
  })[name] };
  const service = new TripEligibilityService(config as never, { internalUrl: 'http://auth' } as never, {} as never, { route } as never);
  (service as unknown as { tokens: unknown }).tokens = { token: async () => 'token', drop: jest.fn() };
  return { service, route };
}

const answer = (body: unknown, status = 200) =>
  jest.spyOn(global, 'fetch').mockResolvedValue({ ok: status < 300, status, json: async () => body } as never);

afterEach(() => jest.restoreAllMocks());

describe('TripEligibilityService', () => {
  it('sends only the trip context, with the Makati flag, and lets an eligible trip through', async () => {
    const send = answer({ vehicleId: 'v1', eligible: true });
    await expect(make().service.assertEligible(booking, 'v1', '08:30')).resolves.toBeUndefined();
    const [url, init] = send.mock.calls[0];
    expect(url).toBe(`http://gateway${tripEligibilityPath('v1')}`);
    expect(JSON.parse(String(init!.body))).toEqual({
      serviceDate: '2026-12-21', dispatchTime: '08:30', estimatedDrivingMinutes: 75, routeIncludesMakati: true,
    });
  });

  it('blocks a restricted trip and names the window', async () => {
    answer({ vehicleId: 'v1', eligible: false, reasonCode: 'NUMBER_CODING', restrictedWindow: { start: '07:00', end: '19:00' } });
    await expect(make().service.assertEligible(booking, 'v1', '08:30')).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('Unavailable for this trip — Number Coding (restricted 7:00 AM to 7:00 PM)'),
    });
  });

  it.each([
    ['an error status', () => answer({}, 500)],
    ['a timeout', () => jest.spyOn(global, 'fetch').mockRejectedValue(new Error('TimeoutError'))],
    ['another truck in the answer', () => answer({ vehicleId: 'v2', eligible: true })],
    ['an unknown reason', () => answer({ vehicleId: 'v1', eligible: false, reasonCode: 'OTHER' })],
  ])('blocks on %s', async (_name, arrange) => {
    arrange();
    await expect(make().service.assertEligible(booking, 'v1', '08:30')).rejects.toMatchObject({ status: 503 });
  });

  it('blocks when the driving time cannot be worked out, without calling VMMMS', async () => {
    const send = answer({ vehicleId: 'v1', eligible: true });
    const { service } = make({ route: jest.fn().mockRejectedValue(new Error('no route')) });
    await expect(service.assertEligible(booking, 'v1', '08:30')).rejects.toMatchObject({ status: 503 });
    expect(send).not.toHaveBeenCalled();
  });

  it('asks nothing when switched off or for a Subcon trip', async () => {
    const send = answer({});
    await expect(make({ enabled: false }).service.check(booking, 'v1', '08:30')).resolves.toEqual({ status: 'disabled' });
    await expect(make().service.check(booking, null, '08:30')).resolves.toEqual({ status: 'disabled' });
    expect(send).not.toHaveBeenCalled();
  });
  it('lists the trucks coded at this minute, in Manila time, asking once a minute', async () => {
    const send = jest.spyOn(global, 'fetch').mockImplementation(async (url) => {
      const vehicleId = String(url).includes('/v1/') ? 'v1' : 'v2';
      return { ok: true, status: 200, json: async () => ({
        vehicleId, eligible: vehicleId === 'v2', reasonCode: vehicleId === 'v1' ? 'NUMBER_CODING' : null,
        restrictedWindow: vehicleId === 'v1' ? { start: '07:00', end: '10:00' } : null,
      }) } as never;
    });
    const { service } = make();
    const now = new Date('2026-12-22T00:30:00Z');
    await expect(service.codingNow(['v1', 'v2'], now)).resolves.toEqual(new Map([['v1', { start: '07:00', end: '10:00' }]]));
    await service.codingNow(['v1', 'v2'], now);
    expect(send).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(send.mock.calls[0][1]!.body))).toEqual({
      serviceDate: '2026-12-22', dispatchTime: '08:30', estimatedDrivingMinutes: 1, routeIncludesMakati: false,
    });
  });

  it('fails the whole list when a truck cannot be checked or the switch is off', async () => {
    answer({}, 500);
    await expect(make().service.codingNow(['v1'])).rejects.toMatchObject({ status: 503 });
    await expect(make({ enabled: false }).service.codingNow(['v1'])).rejects.toMatchObject({ status: 503 });
  });
});
