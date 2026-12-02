import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { DispatchService } from './dispatch.service';

// covers: spec bms/0034 (the analytics reports: job orders counted by dispatch, assignments for the forecast days)

function setup(counts = { total: 3, notDistributed: 1 }) {
  const queries: Prisma.Sql[] = [];
  const prisma = {
    $queryRaw: jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const query = Prisma.sql(strings, ...values);
      queries.push(query);
      return query.sql.includes('count(*)') ? [counts] : [{ bookingUuid: 'b-1', notDistributed: true }];
    }),
    dispatchAssignment: { findMany: jest.fn(async () => []) },
    dispatchJobOrder: { findMany: jest.fn(async () => { throw new Error('the report must not load every job order'); }) },
  };
  const bookings = { list: jest.fn(async () => { throw new Error('the report must not load every booking'); }) };
  const service = new DispatchService(prisma as never, bookings as never, {} as never);
  return { service, prisma, queries };
}

describe('job orders issued for the Operational Report', () => {
  it('counts them in the database between Manila midnights, with the job order list\'s rules', async () => {
    const { service, queries } = setup();
    expect(await service.issuedJobOrders('2026-11-01', '2026-11-30')).toEqual({ from: '2026-11-01', to: '2026-11-30', total: 3, notDistributed: 1 });
    expect(queries).toHaveLength(1);
    const [query] = queries;
    expect(query.sql).toContain('lower(btrim(jo.state)) <> \'superseded\'');
    expect(query.sql).toContain('lower(btrim(jo.status)) IN (\'pending\', \'distributed\')');
    expect(query.sql).toContain('a.state = \'CONFIRMED\' AND cardinality(a.helper_ids) > 0');
    expect(query.sql).toContain('a.delivery_type = \'Subcon\' OR a.driver_id IS NOT NULL');
    // Nov 1 00:00 and Dec 1 00:00 in Manila (UTC+8)
    expect(query.values).toEqual([new Date('2026-10-31T16:00:00Z'), new Date('2026-11-30T16:00:00Z')]);
  });

  it('lists each one\'s booking only when asked (the report\'s Services and Vehicle filters)', async () => {
    const { service, queries } = setup();
    const answer = await service.issuedJobOrders('2026-11-01', '2026-11-30', true);
    expect(answer.bookings).toEqual([{ bookingUuid: 'b-1', notDistributed: true }]);
    expect(queries).toHaveLength(2);
  });

  it('refuses dates that are missing, malformed or reversed', async () => {
    const { service } = setup();
    await expect(service.issuedJobOrders(undefined, '2026-11-30')).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.issuedJobOrders('2026-02-30', '2026-03-01')).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.issuedJobOrders('2026-11-30', '2026-11-01')).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('assignments for the demand forecast', () => {
  it('still lists every assignment when no dates are given', async () => {
    const { service, prisma } = setup();
    await service.assignments();
    expect(prisma.dispatchAssignment.findMany).toHaveBeenCalledWith({ orderBy: { createdAt: 'desc' } });
  });

  it('reads only the service dates asked for', async () => {
    const { service, prisma } = setup();
    await service.assignments('2026-12-01', '2026-12-30');
    expect(prisma.dispatchAssignment.findMany).toHaveBeenCalledWith({
      where: { serviceDate: { gte: '2026-12-01', lte: '2026-12-30' } }, orderBy: { createdAt: 'desc' },
    });
    expect(() => service.assignments('2026-12-01')).toThrow(BadRequestException);
  });
});
