import { Reflector } from '@nestjs/core';
import { BookingService } from './booking.service';
import { CatalogController } from '../catalog/catalog.controller';

// covers: spec bms/0039 (the add-on catalog for completion's pricing and the driver's form)
describe('protective materials for post-service add-ons', () => {
  it('gives completion the active items with their prices as numbers', async () => {
    const protectiveMaterial = { findMany: jest.fn(async () => [{ name: 'Bubble Wrap', price: { toString: () => '1000.00', valueOf: () => 1000 } }]) };
    const service = new BookingService({ protectiveMaterial } as never, {} as never, {} as never);
    await expect(service.protectiveMaterials()).resolves.toEqual([{ name: 'Bubble Wrap', price: 1000 }]);
    expect(protectiveMaterial.findMany).toHaveBeenCalledWith({ where: { isActive: true }, orderBy: { name: 'asc' } });
  });

  it('lets drivers read the catalog list, but not change it', () => {
    const roles = (handler: keyof CatalogController) =>
      new Reflector().getAllAndOverride<string[]>('bmsRoles', [CatalogController.prototype[handler] as never, CatalogController]);
    expect(roles('protectiveMaterials')).toContain('DRIVER');
    for (const handler of ['createProtectiveMaterial', 'updateProtectiveMaterial', 'removeProtectiveMaterial'] as const) {
      expect(roles(handler)).not.toContain('DRIVER');
    }
  });
});
