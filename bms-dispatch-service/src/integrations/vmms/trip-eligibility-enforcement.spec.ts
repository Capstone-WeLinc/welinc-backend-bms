import { ConflictException } from '@nestjs/common';
import { DispatchService } from '../../dispatch/dispatch.service';
import { PreTripService } from '../../dispatch/pre-trip.service';

const id = '11111111-1111-4111-8111-111111111111';
const vehicleId = '22222222-2222-4222-8222-222222222222';
const restricted = () => ({ assertEligible: jest.fn().mockRejectedValue(new ConflictException('Number Coding')) });
const booking = { id, date: '2099-01-05', status: 'For Plotting' };
const today = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Manila',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
}).format(new Date());

// The server refuses even when the screen's preview is skipped (spec bms/0083).
describe('number coding is enforced on the server', () => {
  it('refuses an assignment before anything is written', async () => {
    const eligibility = restricted();
    const prisma = {
      dispatchAssignment: { findUnique: jest.fn().mockResolvedValue(null) },
      vmmsMaintenanceHold: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn(),
    };
    const fleet = { garages: jest.fn().mockResolvedValue([{ name: 'Marikina' }]), checkAssignment: jest.fn(), assertTruckInGarage: jest.fn() };
    const service = new DispatchService(prisma as never, { get: jest.fn().mockResolvedValue(booking) } as never, fleet as never, eligibility as never);
    await expect(service.validateAssignment(id, {
      dispatchTime: '08:00', garage: 'Marikina', deliveryType: 'Inhouse', vehicleId, driverId: id, helperIds: [id],
    })).rejects.toThrow('Number Coding');
    expect(eligibility.assertEligible).toHaveBeenCalledWith(booking, vehicleId, '08:00');
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  // Spec bms/0088: the truck has to belong to the garage the booking is dispatched from.
  it('refuses a truck from another garage before anything is written', async () => {
    const prisma = {
      dispatchAssignment: { findUnique: jest.fn().mockResolvedValue(null) },
      vmmsMaintenanceHold: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn(),
    };
    const fleet = {
      garages: jest.fn().mockResolvedValue([{ name: 'Marikina' }]),
      checkAssignment: jest.fn(),
      assertTruckInGarage: jest.fn().mockRejectedValue(new Error('belongs to Cavite Branch, not Marikina')),
    };
    const eligibility = { assertEligible: jest.fn() };
    const service = new DispatchService(prisma as never, { get: jest.fn().mockResolvedValue(booking) } as never, fleet as never, eligibility as never);
    await expect(service.validateAssignment(id, {
      dispatchTime: '08:00', garage: 'Marikina', deliveryType: 'Inhouse', vehicleId, driverId: id, helperIds: [id],
    })).rejects.toThrow('belongs to Cavite Branch');
    expect(fleet.assertTruckInGarage).toHaveBeenCalledWith(vehicleId, 'Marikina');
    expect(eligibility.assertEligible).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('lets a truck of another garage through only when it is chosen on purpose', async () => {
    const prisma = {
      dispatchAssignment: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null) },
      vmmsMaintenanceHold: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn(),
    };
    const fleet = {
      garages: jest.fn().mockResolvedValue([{ name: 'Marikina' }]),
      checkAssignment: jest.fn(),
      assertTruckInGarage: jest.fn().mockRejectedValue(new Error('belongs to Cavite Branch, not Marikina')),
      vehicles: jest.fn().mockResolvedValue([]), drivers: jest.fn().mockResolvedValue([]), helpers: jest.fn().mockResolvedValue([]),
    };
    const eligibility = { assertEligible: jest.fn() };
    const bookings = { get: jest.fn().mockResolvedValue(booking), pendingChange: jest.fn().mockResolvedValue({ pending: false }) };
    const service = new DispatchService(prisma as never, bookings as never, fleet as never, eligibility as never);
    await expect(service.validateAssignment(id, {
      dispatchTime: '08:00', garage: 'Marikina', deliveryType: 'Inhouse', vehicleId, driverId: id, helperIds: [id], borrowFromOtherGarage: true,
    })).resolves.toMatchObject({ garage: 'Marikina', vehicleId });
    expect(fleet.assertTruckInGarage).not.toHaveBeenCalled();
  });

  it('refuses a trip start before it is recorded', async () => {
    const prisma = { preTripStart: { findUnique: jest.fn().mockResolvedValue(null) }, $transaction: jest.fn() };
    const eligibility = restricted();
    const service = new PreTripService(
      prisma as never,
      {} as never,
      { get: jest.fn().mockResolvedValue({ ...booking, date: today }) } as never,
      eligibility as never,
    );
    jest.spyOn(service as never, 'assertAssignedDriver').mockResolvedValue({ driverId: id, vehicleId, dispatchTime: '08:00' } as never);
    await expect(service.start(id, { userId: id } as never, { inspectionId: id })).rejects.toThrow('Number Coding');
    expect(eligibility.assertEligible).toHaveBeenCalledWith({ ...booking, date: today }, vehicleId, '08:00');
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
