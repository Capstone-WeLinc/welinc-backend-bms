import { Reflector } from '@nestjs/core';
import { WorkController } from './work.controller';
import { addOnKey, amountDueCents, postServiceStatusOf, priceAddOns } from './post-service-rules';

// covers: spec bms/0039 (who may edit and finalize, the statuses, add-on pricing)

/** The roles the guard reads for a route: the handler's own, else the controller's. */
function rolesOf(handler: keyof WorkController) {
  return new Reflector().getAllAndOverride<string[]>('bmsRoles', [WorkController.prototype[handler] as never, WorkController]);
}

describe('post-service roles', () => {
  it('lets only Customer Support edit and finalize on the web', () => {
    expect(rolesOf('upsert')).toEqual(['CUSTOMER_SUPPORT']);
    expect(rolesOf('finalize')).toEqual(['CUSTOMER_SUPPORT']);
  });

  it('lets Admin, Customer Support and Operations view', () => {
    for (const handler of ['list', 'page', 'get'] as const) expect(rolesOf(handler)).toEqual(['ADMIN', 'CUSTOMER_SUPPORT', 'OPERATIONS']);
  });

  it('keeps the driver on their own routes only', () => {
    expect(rolesOf('mine')).toEqual(['DRIVER']);
    expect(rolesOf('submitMine')).toEqual(['DRIVER']);
  });
});

describe('post-service status', () => {
  it('shows an issue whether or not the record is finalized', () => {
    expect(postServiceStatusOf({ issueReported: false, finalized: false })).toBe('Pending Review');
    expect(postServiceStatusOf({ issueReported: false, finalized: true })).toBe('Completed');
    expect(postServiceStatusOf({ issueReported: true, finalized: false })).toBe('Issue Reported');
    expect(postServiceStatusOf({ issueReported: true, finalized: true })).toBe('Issue Reported');
    expect(postServiceStatusOf({ issueReported: true, finalized: false, returned: true })).toBe('Returned');
  });
});

describe('add-on pricing', () => {
  const catalog = async () => [{ name: '20x20x20 Box', price: 130 }, { name: 'Cling Wrap', price: 400 }];

  it('matches names ignoring case, spaces and "×"', () => {
    expect(addOnKey('20×20×20 Box')).toBe(addOnKey('20x20x20 box'));
    expect(addOnKey('Cling  Wrap')).toBe(addOnKey('clingwrap'));
  });

  it('prices repeated names as quantity and refuses unknown names', async () => {
    await expect(priceAddOns(['20×20×20 Box', 'cling wrap', 'Cling Wrap'], [], catalog))
      .resolves.toEqual({
        items: [
          { name: '20x20x20 Box', price: 130, quantity: 1 },
          { name: 'Cling Wrap', price: 400, quantity: 2 },
        ],
        total: 930,
      });
    await expect(priceAddOns(['Gold leaf'], [], catalog)).rejects.toThrow('Unknown add-on: Gold leaf');
    await expect(priceAddOns([], [], async () => { throw new Error('not read'); })).resolves.toEqual({ items: [], total: 0 });
  });

  it('calculates fractional unit prices in integer cents', async () => {
    await expect(priceAddOns(
      ['Tape', 'Tape', 'Tape'],
      [],
      async () => [{ name: 'Tape', price: 0.1 }],
    )).resolves.toEqual({
      items: [{ name: 'Tape', price: 0.1, quantity: 3 }],
      total: 0.3,
    });
  });

  it('uses the requested quantity when Customer Service changes a saved quantity', async () => {
    await expect(priceAddOns(
      ['20x20x20 Box'],
      [{ name: '20x20x20 Box', price: 130, quantity: 3 }],
      async () => { throw new Error('catalog should not be read'); },
    )).resolves.toEqual({
      items: [{ name: '20x20x20 Box', price: 130, quantity: 1 }],
      total: 130,
    });
  });

  it('preserves saved quantities when a retry resends an unchanged add-on', async () => {
    await expect(priceAddOns(
      ['20x20x20 Box'],
      [{ name: '20x20x20 Box', price: 130, quantity: 3 }],
      async () => { throw new Error('catalog should not be read'); },
      true,
    )).resolves.toEqual({
      items: [{ name: '20x20x20 Box', price: 130, quantity: 3 }],
      total: 390,
    });
  });

  it('adds the add-ons to the booking amount', () => {
    expect(amountDueCents('3000.00', 530)).toBe(353000);
    expect(amountDueCents(null, 530)).toBeNull();
  });
});
