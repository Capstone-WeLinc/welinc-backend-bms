import { ConflictException } from '@nestjs/common';
import { DispatchService } from './dispatch.service';

// Spec bms/0056 amendment: Operations swaps only the truck of a booking flagged Needs Reschedule.

const id = '00000000-0000-4000-8000-000000000001';
const oldTruck = '00000000-0000-4000-8000-0000000000a1';
const newTruck = '00000000-0000-4000-8000-0000000000a2';
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' });
const flagged = { id, status: 'Needs Reschedule', date: day(3), version: 7, rescheduleApprovalRequired: false, paymentHold: false, selectedTruck: { name: '10-Wheeler', truckTypeId: '10-wheeler' } };
const confirmed = { id, bookingUuid: id, state: 'CONFIRMED', vehicleId: oldTruck, driverId: 'driver', helperIds: ['helper'], serviceDate: flagged.date, dispatchTime: '08:00' };
const fleet = [
  { id: oldTruck, plateNumber: 'OLD-111', type: '10-Wheeler', truckTypeId: '10-wheeler' },
  { id: newTruck, plateNumber: 'NEW-222', type: '10-Wheeler', truckTypeId: '10-wheeler' },
  { id: '00000000-0000-4000-8000-0000000000a3', plateNumber: 'OTH-333', type: 'Closed Van', truckTypeId: 'closed-van' },
];

function setup(over: { booking?: Record<string, unknown>; assignment?: Record<string, unknown> | null; pending?: boolean; held?: unknown; checkError?: Error; commandError?: Error } = {}) {
  const tx = {
    dispatchAssignment: { update: jest.fn(async () => ({})) }, dispatchJobOrder: { updateMany: jest.fn(async () => ({})) },
    driver: { findUnique: jest.fn(async () => ({ userId: 'driver-user' })) }, helper: { findMany: jest.fn(async () => [{ userId: 'helper-user' }]) },
    vmmsWorkImpact: { deleteMany: jest.fn(async () => ({})) },
    notificationOutbox: { createMany: jest.fn(async () => ({})) },
  };
  const prisma = {
    dispatchAssignment: { findUnique: jest.fn(async () => (over.assignment === undefined ? confirmed : over.assignment)), findFirst: jest.fn(async () => over.held ?? null) },
    $transaction: jest.fn(async (run: (t: typeof tx) => unknown) => run(tx)),
  };
  const bookings = {
    get: jest.fn(async () => ({ ...flagged, ...over.booking })),
    pendingChange: jest.fn(async () => ({ pending: over.pending ?? false })),
    command: jest.fn(async () => { if (over.commandError) throw over.commandError; return { applied: true }; }),
  };
  const fleetService = {
    vehicles: jest.fn(async () => fleet),
    checkAssignment: jest.fn(async () => { if (over.checkError) throw over.checkError; return {}; }),
    assertTruckInGarage: jest.fn(),
  };
  const service = new DispatchService(prisma as never, bookings as never, fleetService as never);
  jest.spyOn(service as never, 'takeTruck' as never).mockImplementation((async (_v: unknown, _d: unknown, write: (t: typeof tx) => unknown) => write(tx)) as never);
  jest.spyOn(service, 'schedule').mockResolvedValue({ ok: true } as never);
  return { service, tx, prisma, bookings, fleetService };
}

describe('replaceFlaggedVehicle', () => {
  it('swaps only the truck and clears the flag through the booking command', async () => {
    const { service, tx, bookings, fleetService } = setup();
    await service.replaceFlaggedVehicle(id, { vehicleId: newTruck }, 'actor');
    expect(fleetService.checkAssignment).toHaveBeenCalledWith(newTruck, 'driver', ['helper'], flagged.date);
    expect(tx.dispatchAssignment.update).toHaveBeenCalledWith({ where: { id }, data: expect.objectContaining({ vehicleId: newTruck }) });
    expect(tx.dispatchJobOrder.updateMany).toHaveBeenCalledWith({ where: { bookingUuid: id }, data: expect.objectContaining({ truck: 'NEW-222' }) });
    expect(bookings.command).toHaveBeenCalledWith(id, expect.objectContaining({ kind: 'ReassignVehicle', expectedVersion: 7, reference: id, actor: 'actor' }));
    expect(tx.dispatchJobOrder.updateMany).toHaveBeenCalledWith({ where: { bookingUuid: id }, data: expect.objectContaining({ status: 'Distributed' }) });
    const sent = JSON.stringify(tx.notificationOutbox.createMany.mock.calls);
    expect(tx.vmmsWorkImpact.deleteMany).toHaveBeenCalledWith({ where: { bookingUuid: id } });
    for (const text of ['driver-user', 'helper-user', 'crew.truck_replaced', 'OLD-111', 'NEW-222']) expect(sent).toContain(text);
  });

  // Spec bms/0088: the replacement has to belong to the garage the booking is dispatched from.
  it('refuses a replacement truck from another garage without changing anything', async () => {
    const { service, tx, bookings, fleetService } = setup();
    fleetService.assertTruckInGarage.mockRejectedValueOnce(new ConflictException('NEW-222 belongs to Cavite Branch, not Marikina.'));
    await expect(service.replaceFlaggedVehicle(id, { vehicleId: newTruck }, 'actor')).rejects.toBeInstanceOf(ConflictException);
    expect(fleetService.assertTruckInGarage).toHaveBeenCalledWith(newTruck, (confirmed as { garage?: string }).garage);
    expect(tx.dispatchAssignment.update).not.toHaveBeenCalled();
    expect(bookings.command).not.toHaveBeenCalled();
  });

  it.each([
    ['a booking that is not flagged', { booking: { status: 'Assigned' } }],
    ['a booking flagged for Admin approval', { booking: { rescheduleApprovalRequired: true } }],
    ['a service date that has passed', { booking: { date: day(-1) } }],
    ['a pending reschedule request', { pending: true }],
    ['no confirmed assignment', { assignment: null }],
    ['a truck of another type', { vehicle: '00000000-0000-4000-8000-0000000000a3' }],
    ['a truck that is not in the fleet', { vehicle: '00000000-0000-4000-8000-0000000000ff' }],
    ['the truck it already has', { vehicle: oldTruck }],
    ['a truck booked on that date', { held: { id: 'x' } }],
    ['a truck that is under repair or maintenance', { checkError: new ConflictException('Vehicle is under repair') }],
  ])('refuses %s without changing anything', async (_name, over) => {
    const { vehicle, ...rest } = over as { vehicle?: string } & Record<string, unknown>;
    const { service, tx, bookings } = setup(rest);
    await expect(service.replaceFlaggedVehicle(id, { vehicleId: vehicle ?? newTruck }, 'actor')).rejects.toBeInstanceOf(ConflictException);
    expect(tx.dispatchAssignment.update).not.toHaveBeenCalled();
    expect(bookings.command).not.toHaveBeenCalled();
  });

  it.each([
    ['Medium Duty', '6W 14ft. with Lifter', true],
    ['Light Duty', '10ft. Closed Van', true],
    ['Light Duty', '4W L300 FB Van', true],
    ['Light Duty', '6W 14ft. with Lifter', false],
    ['Heavy Duty', '6W 14ft. with Lifter', false],
  ])('a truck with only the %s category, for a %s booking: allowed %s', async (category, booked, allowed) => {
    const { service, fleetService, tx } = setup({ booking: { selectedTruck: { truckTypeId: booked } } });
    fleetService.vehicles.mockResolvedValue([fleet[0], { id: newTruck, plateNumber: 'CAT-1', type: category, truckTypeId: category }]);
    const run = service.replaceFlaggedVehicle(id, { vehicleId: newTruck }, 'actor');
    if (allowed) await run; else await expect(run).rejects.toBeInstanceOf(ConflictException);
    expect(tx.dispatchAssignment.update).toHaveBeenCalledTimes(allowed ? 1 : 0);
  });

  it('puts the old truck back when the booking refuses the change', async () => {
    const { service, tx } = setup({ commandError: new ConflictException('Booking changed') });
    await expect(service.replaceFlaggedVehicle(id, { vehicleId: newTruck }, 'actor')).rejects.toBeInstanceOf(ConflictException);
    expect(tx.dispatchAssignment.update).toHaveBeenLastCalledWith({ where: { id }, data: expect.objectContaining({ vehicleId: oldTruck }) });
  });
});
