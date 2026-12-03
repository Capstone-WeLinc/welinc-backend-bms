import { ConflictException } from '@nestjs/common';
import type { CrewLeaveService } from '../crew-leave/crew-leave.service';
import type { PrismaService } from '../prisma.service';
import { CrewAvailabilityService } from './crew-availability.service';

const DATE = '2026-12-07';
const DRIVER_ON_DUTY = 'driver-on-duty';
const DRIVER_UNAVAILABLE = 'driver-unavailable';
const HELPER_AVAILABLE = 'helper-available';
const HELPER_ON_LEAVE = 'helper-on-leave';

describe('CrewAvailabilityService', () => {
  const rows = [
    { crewType: 'DRIVER', crewId: DRIVER_ON_DUTY, weekday: 'MONDAY', isAvailable: true },
    { crewType: 'HELPER', crewId: HELPER_AVAILABLE, weekday: 'MONDAY', isAvailable: true },
    { crewType: 'HELPER', crewId: HELPER_ON_LEAVE, weekday: 'MONDAY', isAvailable: true },
  ];
  const assignment = {
    bookingUuid: 'booking-1',
    dispatchTime: '08:00',
    driverId: DRIVER_ON_DUTY,
    helperIds: [],
  };
  const away = {
    id: 'leave-1',
    kind: 'LEAVE',
    endDate: DATE,
    crewName: 'Helper on leave',
  };

  function service() {
    const tx = {
      crewWeeklyAvailability: {
        deleteMany: jest.fn(async () => ({ count: 0 })),
        createMany: jest.fn(async () => ({ count: 7 })),
      },
    };
    const prisma = {
      crewWeeklyAvailability: {
        findMany: jest.fn(async () => rows),
      },
      dispatchAssignment: {
        findMany: jest.fn(async () => [assignment]),
      },
      $transaction: jest.fn(async (callback: (transaction: typeof tx) => unknown) => callback(tx)),
    };
    const crewLeave = {
      resolveSelfCrew: jest.fn(async () => ({ type: 'HELPER' as const, id: HELPER_AVAILABLE, name: 'Helper available' })),
      onLeave: jest.fn(async (_date: string, ids: string[]) =>
        new Map(ids.includes(HELPER_ON_LEAVE) ? [[HELPER_ON_LEAVE, away]] : []),
      ),
    };
    return {
      service: new CrewAvailabilityService(prisma as unknown as PrismaService, crewLeave as unknown as CrewLeaveService),
      prisma,
      tx,
      crewLeave,
    };
  }

  it('saves all weekdays against the authenticated user’s established crew record', async () => {
    const { service: availability, crewLeave, tx } = service();
    const weekdays = {
      MONDAY: true,
      TUESDAY: true,
      WEDNESDAY: true,
      THURSDAY: true,
      FRIDAY: true,
      SATURDAY: false,
      SUNDAY: false,
    };

    await expect(availability.saveMine('auth-user', { weekdays })).resolves.toEqual({ weekdays, isSet: true });

    expect(crewLeave.resolveSelfCrew).toHaveBeenCalledWith('auth-user');
    expect(tx.crewWeeklyAvailability.deleteMany).toHaveBeenCalledWith({
      where: { crewType: 'HELPER', crewId: HELPER_AVAILABLE },
    });
    expect(tx.crewWeeklyAvailability.createMany).toHaveBeenCalledWith({
      data: expect.arrayContaining([
        { crewType: 'HELPER', crewId: HELPER_AVAILABLE, weekday: 'MONDAY', isAvailable: true },
        { crewType: 'HELPER', crewId: HELPER_AVAILABLE, weekday: 'SUNDAY', isAvailable: false },
      ]),
    });
  });

  it('rejects an empty or malformed weekly schedule', async () => {
    const { service: availability } = service();
    await expect(availability.saveMine('auth-user', { weekdays: {} })).rejects.toThrow('true or false value for every weekday');
    await expect(availability.saveMine('auth-user', { weekdays: {
      MONDAY: false, TUESDAY: false, WEDNESDAY: false, THURSDAY: false,
      FRIDAY: false, SATURDAY: false, SUNDAY: false,
    } })).rejects.toThrow('Select at least one day');
  });

  it('computes date statuses from the weekly schedule, assignments, and leave', async () => {
    const { service: availability } = service();
    const statuses = await availability.forDate('DRIVER', [DRIVER_ON_DUTY, DRIVER_UNAVAILABLE], DATE);
    const helpers = await availability.forDate('HELPER', [HELPER_AVAILABLE, HELPER_ON_LEAVE], DATE);

    expect(statuses.get(DRIVER_ON_DUTY)).toEqual({
      status: 'On Duty',
      reason: `Already assigned to another booking at 08:00 on ${DATE}`,
      availabilityWeekdays: expect.objectContaining({ MONDAY: true }),
      availabilityIsSet: true,
    });
    expect(statuses.get(DRIVER_UNAVAILABLE)).toEqual({
      status: 'Unavailable',
      reason: 'No weekly availability is saved',
      availabilityWeekdays: expect.objectContaining({ MONDAY: false }),
      availabilityIsSet: false,
    });
    expect(helpers.get(HELPER_AVAILABLE)).toEqual({
      status: 'Available',
      reason: null,
      availabilityWeekdays: expect.objectContaining({ MONDAY: true }),
      availabilityIsSet: true,
    });
    expect(helpers.get(HELPER_ON_LEAVE)).toEqual({
      status: 'On Leave',
      reason: `Approved leave through ${DATE}`,
      availabilityWeekdays: expect.objectContaining({ MONDAY: true }),
      availabilityIsSet: true,
      leaveUntil: DATE,
    });
  });

  it('reports all selected people who fail schedule or approved-leave checks', async () => {
    const { service: availability } = service();
    let response: unknown;
    try {
      await availability.assertAssignmentAvailability(DATE, [
        { type: 'DRIVER', id: DRIVER_UNAVAILABLE, name: 'Alberto Garcia' },
        { type: 'HELPER', id: HELPER_ON_LEAVE, name: 'Juan Dela Cruz' },
      ]);
    } catch (error) {
      expect(error).toBeInstanceOf(ConflictException);
      response = (error as ConflictException).getResponse();
    }

    expect(response).toMatchObject({
      code: 'CREW_ON_LEAVE',
      conflicts: [
        { name: 'Alberto Garcia', reason: 'is unavailable on Monday based on weekly availability' },
        { name: 'Juan Dela Cruz', reason: `is on approved leave through ${DATE}` },
      ],
    });
    expect((response as { message: string }).message).toContain('Alberto Garcia');
    expect((response as { message: string }).message).toContain('Juan Dela Cruz');
    expect((response as { message: string }).message).toContain('Monday, December 7, 2026');
  });
});
