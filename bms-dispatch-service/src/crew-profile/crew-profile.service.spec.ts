import { BadRequestException } from '@nestjs/common';
import { manilaToday } from '../crew-leave/crew-leave.service';
import { CrewProfileService } from './crew-profile.service';

const DRIVER_USER = '11111111-1111-4111-8111-111111111111';
const ADMIN_USER = '22222222-2222-4222-8222-222222222222';
const REQUEST_ID = '33333333-3333-4333-8333-333333333333';
const DRIVER_ID = '44444444-4444-4444-8444-444444444444';

describe('CrewProfileService', () => {
  it('returns driver license details only to the linked driver and helper profiles omit licenses', async () => {
    const driver = {
      id: DRIVER_ID, userId: DRIVER_USER, emergencyName: 'Ana', emergencyContact: '+639171234567',
      licenseNumber: 'D123', licenseType: 'Professional', licenseExpiry: new Date('2030-01-02T00:00:00Z'),
      isActive: true, deletedAt: null,
    };
    const prisma = {
      driver: { findFirst: jest.fn(async () => driver) },
      helper: { findFirst: jest.fn(async () => ({ id: 'helper-id', userId: DRIVER_USER, emergencyName: null, emergencyContact: null, isActive: true })) },
      driverLicenseRenewalRequest: { findFirst: jest.fn(async () => null) },
    };
    const service = new CrewProfileService(prisma as never, {} as never);

    const driverProfile = await service.getSelf(DRIVER_USER, 'DRIVER');
    expect(driverProfile).toMatchObject({
      role: 'DRIVER',
      license: { number: 'D123', type: 'Professional', expiry: '2030-01-02' },
      renewalRequest: null,
    });

    const helperProfile = await service.getSelf(DRIVER_USER, 'HELPER');
    expect(helperProfile).toEqual({ role: 'HELPER', emergencyName: '', emergencyContact: '' });
    expect(helperProfile).not.toHaveProperty('license');
  });

  it('normalizes and saves only a valid Philippine emergency mobile number', async () => {
    const driver = {
      id: DRIVER_ID, userId: DRIVER_USER, emergencyName: 'Ana', emergencyContact: '+639171234567',
      licenseNumber: null, licenseType: 'Professional', licenseExpiry: null, isActive: true, deletedAt: null,
    };
    const prisma = {
      driver: { findFirst: jest.fn(async () => driver), update: jest.fn(async () => undefined) },
      driverLicenseRenewalRequest: { findFirst: jest.fn(async () => null) },
    };
    const service = new CrewProfileService(prisma as never, {} as never);
    await service.updateEmergencyContact(DRIVER_USER, 'DRIVER', { name: '  Bea  ', phone: '0917 123 4567' });

    expect(prisma.driver.update).toHaveBeenCalledWith({
      where: { id: DRIVER_ID },
      data: { emergencyName: 'Bea', emergencyContact: '+639171234567' },
    });
    await expect(service.updateEmergencyContact(DRIVER_USER, 'DRIVER', { name: 'Bea', phone: '12345' }))
      .rejects.toBeInstanceOf(BadRequestException);
  });

  it('approves a renewal transactionally, updates the official expiry, and notifies the requester', async () => {
    const request = {
      id: REQUEST_ID, driverId: DRIVER_ID, proposedExpiry: new Date('2035-09-10T00:00:00Z'),
      requestedBy: DRIVER_USER, status: 'Requested',
    };
    const outbox = { createMany: jest.fn(async () => ({ count: 1 })) };
    const tx = {
      $executeRaw: jest.fn(async () => 1),
      driverLicenseRenewalRequest: {
        findUnique: jest.fn(async () => request),
        updateMany: jest.fn(async () => ({ count: 1 })),
      },
      driver: { updateMany: jest.fn(async () => ({ count: 1 })) },
      notificationOutbox: outbox,
    };
    const prisma = { $transaction: jest.fn(async (callback) => callback(tx)) };
    const service = new CrewProfileService(prisma as never, {} as never);

    await expect(service.decideLicenseRenewal(REQUEST_ID, ADMIN_USER, 'Approved')).resolves.toMatchObject({
      id: REQUEST_ID, status: 'Approved', proposedExpiry: '2035-09-10',
    });
    expect(tx.driver.updateMany).toHaveBeenCalledWith({
      where: { id: DRIVER_ID, isActive: true, deletedAt: null },
      data: { licenseExpiry: request.proposedExpiry },
    });
    expect(tx.driverLicenseRenewalRequest.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: REQUEST_ID, status: 'Requested' },
      data: expect.objectContaining({ status: 'Approved', decidedBy: ADMIN_USER }),
    }));
    expect(outbox.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ payload: expect.objectContaining({
        userId: DRIVER_USER,
        kind: 'driver.license_renewal.approved',
      }) })],
    });
  });

  it('stores a driver renewal as pending without changing the official license date', async () => {
    const proposedExpiry = new Date(Date.parse(`${manilaToday()}T00:00:00.000Z`) + 365 * 86_400_000);
    const driver = {
      id: DRIVER_ID, userId: DRIVER_USER, emergencyName: null, emergencyContact: null,
      licenseNumber: 'D123', licenseType: 'Professional', licenseExpiry: new Date('2027-01-01T00:00:00Z'),
      isActive: true, deletedAt: null,
    };
    const tx = {
      $executeRaw: jest.fn(async () => 1),
      driverLicenseRenewalRequest: {
        findFirst: jest.fn(async () => null),
        create: jest.fn(async () => undefined),
      },
    };
    const prisma = {
      driver: { findFirst: jest.fn(async () => driver) },
      driverLicenseRenewalRequest: {
        findFirst: jest.fn(async () => ({
          id: REQUEST_ID, status: 'Requested', proposedExpiry, decisionReason: null, requestedAt: new Date(),
        })),
      },
      $transaction: jest.fn(async (callback) => callback(tx)),
    };
    const service = new CrewProfileService(prisma as never, {} as never);

    await expect(service.submitLicenseRenewal(DRIVER_USER, proposedExpiry.toISOString().slice(0, 10))).resolves.toMatchObject({
      license: { expiry: '2027-01-01' },
      renewalRequest: { id: REQUEST_ID, status: 'Requested' },
    });
    expect(tx.driverLicenseRenewalRequest.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ driverId: DRIVER_ID, requestedBy: DRIVER_USER }),
    });
    expect(prisma.driver.findFirst).toHaveBeenCalledTimes(2);
    expect(prisma.driver).not.toHaveProperty('update');
  });

  it('requires an Admin rejection reason', async () => {
    const service = new CrewProfileService({} as never, {} as never);
    await expect(service.decideLicenseRenewal(REQUEST_ID, ADMIN_USER, 'Rejected', '  '))
      .rejects.toBeInstanceOf(BadRequestException);
  });
});
