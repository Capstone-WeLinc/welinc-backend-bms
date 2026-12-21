import { BadRequestException } from '@nestjs/common';
import { LastTripService } from './last-trip.service';

// Route 19: the truck's last finished trip.

const assignments = [
  { bookingUuid: 'old', driverId: 'd1' },
  { bookingUuid: 'new', driverId: 'd1' },
  { bookingUuid: 'open', driverId: 'd1' },
];
const work = [
  { bookingUuid: 'old', submittedAt: '2026-12-01T08:00:00.000Z' },
  { bookingUuid: 'new', submittedAt: '2026-12-10T08:00:00.000Z' },
  { bookingUuid: 'open', submittedAt: null },
];

function setup(over: { assignments?: typeof assignments; startedBy?: string; license?: string | null } = {}) {
  const prisma = {
    dispatchAssignment: { findMany: jest.fn(async () => over.assignments ?? assignments) },
    preTripStart: { findUnique: jest.fn(async () => (over.startedBy ? { driverId: over.startedBy } : null)) },
    driver: { findUnique: jest.fn(async ({ where }: { where: { id: string } }) => ({
      userId: `user-${where.id}`, licenseNumber: over.license === undefined ? 'N01-23-456789' : over.license,
    })) },
  };
  const bookings = { summaries: jest.fn(async ([id]: string[]) => [{ id, bookingId: `id-${id}`, bookingNo: `BN-${id}` }]) };
  const completion = { submittedWork: jest.fn(async () => work) };
  const directory = { lookup: jest.fn(async ([id]: string[]) => new Map([[id, { id, name: `Name of ${id}` }]])) };
  const service = new LastTripService(prisma as never, bookings as never, completion as never, directory as never);
  return { service, prisma };
}

describe('last finished trip (route 19)', () => {
  it('answers the newest submitted trip of the confirmed assignments', async () => {
    const { service, prisma } = setup();
    expect(await service.lastTrip('v1')).toEqual({ trip: {
      bookingNumber: 'BN-new', driverName: 'Name of user-d1', licenseNumber: 'N01-23-456789', endedAt: '2026-12-10T08:00:00.000Z',
    } });
    expect(prisma.dispatchAssignment.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { vehicleId: 'v1', state: 'CONFIRMED' } }));
  });

  it('names the driver who started the trip over the assigned one', async () => {
    const { service } = setup({ startedBy: 'd2', license: null });
    expect(await service.lastTrip('v1')).toMatchObject({ trip: { driverName: 'Name of user-d2', licenseNumber: null } });
  });

  it('keeps to trips submitted at or before `before`', async () => {
    const { service } = setup();
    expect(await service.lastTrip('v1', '2026-12-10T07:59:59Z')).toMatchObject({ trip: { bookingNumber: 'BN-old' } });
    expect(await service.lastTrip('v1', '2026-12-10T08:00:00.000Z')).toMatchObject({ trip: { bookingNumber: 'BN-new' } });
    expect(await service.lastTrip('v1', '2026-11-30T00:00:00Z')).toEqual({ trip: null });
  });

  it('answers null for a truck with no confirmed trip', async () => {
    expect(await setup({ assignments: [] }).service.lastTrip('unknown')).toEqual({ trip: null });
  });

  it.each(['yesterday', '', '2026-12-10', '2026-12-10T08:00:00+08:00', '2026-02-30T00:00:00Z', ['2026-12-10T08:00:00Z']])(
    'refuses before=%p', async (before) => {
      await expect(setup().service.lastTrip('v1', before)).rejects.toThrow(BadRequestException);
    });
});
