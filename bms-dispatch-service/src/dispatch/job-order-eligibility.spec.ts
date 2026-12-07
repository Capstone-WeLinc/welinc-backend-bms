import { ConflictException, NotFoundException } from '@nestjs/common';
import { DispatchService } from './dispatch.service';

const bookingUuid = '00000000-0000-4000-8000-000000000001';

describe('Needs Reschedule Job Order exclusion', () => {
  it('blocks assignment validation and direct Job Order generation for an affected Booking', async () => {
    const booking = { id: bookingUuid, bookingId: 'WL-1', status: 'Needs Reschedule' };
    const bookings = { get: jest.fn(async () => booking), list: jest.fn(async () => [booking]) };
    const prisma = { dispatchJobOrder: { findUnique: jest.fn() } };
    const service = new DispatchService(prisma as never, bookings as never, {} as never);

    await expect(service.validateAssignment(bookingUuid, {
      dispatchTime: '08:00', deliveryType: 'Inhouse', garage: 'North', vehicleId: 'vehicle', driverId: 'driver', helperIds: ['helper'],
    })).rejects.toBeInstanceOf(ConflictException);
    await expect(service.generateJobOrder('WL-1')).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.dispatchJobOrder.findUnique).not.toHaveBeenCalled();
  });

  it('does not return an existing affected Job Order from the detail endpoint', async () => {
    const prisma = {
      dispatchJobOrder: { findUnique: jest.fn(async () => ({ id: 'jo-1', bookingUuid, serviceDate: '2026-12-01', state: 'ACTIVE' })) },
      dispatchAssignment: { findUnique: jest.fn(async () => ({
        state: 'CONFIRMED', serviceDate: '2026-12-01', deliveryType: 'Inhouse', driverId: 'driver',
        vehicleId: 'vehicle', garage: 'North', dispatchTime: '08:00', helperIds: ['helper'],
      })) },
    };
    const bookings = { get: jest.fn(async () => ({ id: bookingUuid, status: 'Needs Reschedule' })) };
    const service = new DispatchService(prisma as never, bookings as never, {} as never);

    await expect(service.jobOrder('00000000-0000-4000-8000-000000000002')).rejects.toBeInstanceOf(NotFoundException);
  });

  // Spec bms/0067: Operations cannot change a flagged booking's team on any route, and hears why.
  describe('every Operations write refuses a flagged booking with the same reason', () => {
    const reason = 'Booking needs to be rescheduled before it can receive a Job Order';
    const booking = { id: bookingUuid, bookingId: 'WL-1', status: 'Needs Reschedule' };
    const fields = { dispatchTime: '08:00', deliveryType: 'Inhouse', garage: 'North', vehicleId: 'v', driverId: 'd', helperIds: ['h'] };
    const make = () => new DispatchService(
      { dispatchAssignment: { findUnique: jest.fn(async () => null) }, dispatchJobOrder: { findUnique: jest.fn() } } as never,
      { get: jest.fn(async () => booking), list: jest.fn(async () => [booking]) } as never,
      {} as never,
    );

    it('assign (the route Operations uses)', async () => {
      await expect(make().assign(bookingUuid, fields, '00000000-0000-4000-8000-0000000000aa')).rejects.toThrow(reason);
    });
    it('confirming an assignment, which a retry runs', async () => {
      await expect((make() as unknown as { confirmAssignment: (...a: unknown[]) => Promise<unknown> }).confirmAssignment(bookingUuid, fields)).rejects.toThrow(reason);
    });
    it('creating a Job Order', async () => {
      await expect(make().generateJobOrder('WL-1')).rejects.toThrow(reason);
    });
  });
});