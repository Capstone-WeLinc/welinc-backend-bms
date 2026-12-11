import 'reflect-metadata';
import { UnauthorizedException } from '@nestjs/common';
import { BookingController } from './booking.controller';
import { InternalBookingController } from './internal-booking.controller';

describe('booking archive access', () => {
  it('limits the archive page to Admin and Customer Service', () => {
    expect(Reflect.getMetadata('bmsRoles', BookingController.prototype.archivePage)).toEqual(['ADMIN', 'CUSTOMER_SUPPORT']);
  });

  it('exposes archived bookings through the internal booking service key only', async () => {
    const archiveCompleted = jest.fn().mockResolvedValue({ archived: [], alreadyArchived: [] });
    const controller = new InternalBookingController({ archiveCompleted } as never, {} as never);
    const previous = process.env.BMS_INTERNAL_SERVICE_KEY;
    process.env.BMS_INTERNAL_SERVICE_KEY = 'k'.repeat(40);

    try {
      await expect(controller.archiveCompleted({ bookings: [] }, 'k'.repeat(40))).resolves.toEqual({
        archived: [], alreadyArchived: [],
      });
      expect(archiveCompleted).toHaveBeenCalledWith([]);
      expect(() => controller.archiveCompleted({ bookings: [] }, 'wrong')).toThrow(UnauthorizedException);
    } finally {
      if (previous === undefined) delete process.env.BMS_INTERNAL_SERVICE_KEY;
      else process.env.BMS_INTERNAL_SERVICE_KEY = previous;
    }
  });
});
