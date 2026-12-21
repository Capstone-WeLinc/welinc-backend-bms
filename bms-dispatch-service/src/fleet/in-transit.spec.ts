import { displayVehicleStatus, FleetService, matchesAvailabilityQuery, parseAvailabilityQuery } from './fleet.service';

// Spec bms/0050: a truck is In Transit once its driver started the trip in the mobile app.
function make(started: Array<{ bookingUuid: string; vehicleId: string }>, bookingStatus: Record<string, string> = {}, bookingsDown = false) {
  const prisma = {
    dispatchAssignment: { findMany: jest.fn().mockResolvedValue([{ vehicleId: 'busy' }]) },
    preTripStart: { findMany: jest.fn().mockResolvedValue(started.map((item) => ({ ...item, startedAt: new Date('2026-12-20T01:00:00Z') }))) },
  };
  const bookings = {
    byIds: jest.fn(async (ids: string[]) => {
      if (bookingsDown) throw new Error('booking service down');
      return ids.map((id) => ({ id, bookingNo: `BN-${id}`, status: bookingStatus[id] ?? 'Assigned' }));
    }),
  };
  const provider = { vehicles: async () => ['moving', 'busy', 'free', 'repair'].map((id) => ({ id, status: id === 'repair' ? 'UNDER_REPAIR' : 'AVAILABLE' })) };
  return new FleetService(prisma as never, {} as never, bookings as never, provider as never, {} as never);
}

describe('In Transit vehicles', () => {
  it('flags the truck of a started trip and leaves the others alone', async () => {
    const rows = await make([{ bookingUuid: 'b1', vehicleId: 'moving' }]).vehicles();
    expect(rows.filter((row) => row.isInTransit).map((row) => row.id)).toEqual(['moving']);
    expect(rows.find((row) => row.id === 'moving')?.inTransitBookingUuid).toBe('b1');
  });

  it('stops once the booking is Completed or Cancelled', async () => {
    const rows = await make([{ bookingUuid: 'b1', vehicleId: 'moving' }, { bookingUuid: 'b2', vehicleId: 'busy' }], { b1: 'Completed', b2: 'Cancelled' }).vehicles();
    expect(rows.some((row) => row.isInTransit)).toBe(false);
  });

  it('keeps showing the trip when the booking service cannot be read', async () => {
    const rows = await make([{ bookingUuid: 'b1', vehicleId: 'moving' }], {}, true).vehicles();
    expect(rows.find((row) => row.id === 'moving')?.isInTransit).toBe(true);
  });

  it('reads In Transit before Assigned or Available, but never over maintenance or repair', () => {
    expect(displayVehicleStatus('AVAILABLE', true, true)).toBe('In Transit');
    expect(displayVehicleStatus('AVAILABLE', false, true)).toBe('In Transit');
    expect(displayVehicleStatus('AVAILABLE', true)).toBe('Assigned');
    expect(displayVehicleStatus('UNDER_REPAIR', true, true)).toBe('Under Repair');
    expect(displayVehicleStatus('UNDER_MAINTENANCE', false, true)).toBe('Under Maintenance');
  });

  it('is its own filter on the availability list', () => {
    const base = (isInTransit: boolean, isAssigned: boolean) => ({ vehicle: { id: 'x', status: 'AVAILABLE', isAssigned, isInTransit }, driver: null, helpers: [] });
    const query = parseAvailabilityQuery({ status: 'In Transit' });
    expect(matchesAvailabilityQuery(base(true, true), query)).toBe(true);
    expect(matchesAvailabilityQuery(base(false, true), query)).toBe(false);
    expect(matchesAvailabilityQuery(base(true, true), parseAvailabilityQuery({ status: 'Assigned' }))).toBe(false);
  });

  it('reads the VMMMS IN_TRANSIT status as In Transit', () => {
    expect(displayVehicleStatus('IN_TRANSIT', false)).toBe('In Transit');
    expect(displayVehicleStatus('IN_TRANSIT', true)).toBe('In Transit');
    expect(displayVehicleStatus('In Transit', false)).toBe('In Transit');
  });

  it('lists the open trips for VMMMS (display only), without the finished ones', async () => {
    const answer = await make([{ bookingUuid: 'b1', vehicleId: 'moving' }, { bookingUuid: 'b2', vehicleId: 'busy' }], { b2: 'Completed' }).inTransitTrips();
    expect(answer.items).toEqual([{ vmmsVehicleId: 'moving', bookingNo: 'BN-b1', startedAt: '2026-12-20T01:00:00.000Z' }]);
  });

  it('still lists a trip, with no booking number, when the booking service is down', async () => {
    const answer = await make([{ bookingUuid: 'b1', vehicleId: 'moving' }], {}, true).inTransitTrips();
    expect(answer.items).toEqual([{ vmmsVehicleId: 'moving', bookingNo: null, startedAt: '2026-12-20T01:00:00.000Z' }]);
  });
});
