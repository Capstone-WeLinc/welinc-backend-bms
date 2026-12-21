import type { BmsRole } from '../completion-auth.guard';
import { WorkController } from './work.controller';
import type { WorkService } from './work.service';

describe('WorkController VMMMS odometer visibility', () => {
  const work = {
    list: jest.fn().mockResolvedValue([]),
    forBookings: jest.fn().mockResolvedValue([]),
    page: jest.fn().mockResolvedValue({ items: [] }),
    get: jest.fn().mockResolvedValue({}),
  } as unknown as WorkService;
  const controller = new WorkController(work);
  const request = (role: BmsRole) => ({
    bmsIdentity: { sub: 'user-id', role },
  }) as Parameters<WorkController['list']>[0];

  beforeEach(() => jest.clearAllMocks());

  it('omits handoff details for Customer Support and Operations reads', async () => {
    const csRequest = request('CUSTOMER_SUPPORT');
    const operationsRequest = request('OPERATIONS');

    await controller.list(csRequest);
    await controller.forBookings({ bookingUuids: [] }, operationsRequest);
    await controller.page({ rules: 'admin' }, csRequest);
    await controller.get('booking-id', csRequest);

    expect(work.list).toHaveBeenCalledWith(false);
    expect(work.forBookings).toHaveBeenCalledWith([], false);
    expect(work.page).toHaveBeenCalledWith(expect.objectContaining({ rules: 'admin' }), false);
    expect(work.get).toHaveBeenCalledWith('booking-id', false);
  });

  it('includes handoff details only for Admin reads', async () => {
    const adminRequest = request('ADMIN');

    await controller.list(adminRequest);
    await controller.page({ rules: 'cs' }, adminRequest);
    await controller.get('booking-id', adminRequest);

    expect(work.list).toHaveBeenCalledWith(true);
    expect(work.page).toHaveBeenCalledWith(expect.objectContaining({ rules: 'cs' }), true);
    expect(work.get).toHaveBeenCalledWith('booking-id', true);
  });
});
