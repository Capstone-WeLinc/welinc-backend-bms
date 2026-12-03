import { BadRequestException } from '@nestjs/common';
import { CollectionsService } from './collections.service';
import { salesPageQuery, salesPageSql, salesRowsSql } from './sales-queries';

/* Spec bms/0043: the Daily Sales lists by date range, by page and by year. */

type Row = Record<string, any>;
const C1 = '00000000-0000-4000-8000-000000000001';
const C2 = '00000000-0000-4000-8000-000000000002';
const C3 = '00000000-0000-4000-8000-000000000003';
const R1 = '00000000-0000-4000-8000-0000000000a1';

function matches(row: Row, where: Row = {}) {
  return Object.entries(where).every(([key, cond]) => {
    const value = row[key];
    if (cond && typeof cond === 'object') {
      if ('in' in cond) return cond.in.includes(value);
      if ('gte' in cond || 'lte' in cond) return (cond.gte === undefined || value >= cond.gte) && (cond.lte === undefined || value <= cond.lte);
      if ('not' in cond) return value !== cond.not;
    }
    return value === cond;
  });
}
function table(rows: Row[]) {
  return {
    findMany: jest.fn(async ({ where, orderBy }: any = {}) => {
      const found = rows.filter((row) => matches(row, where));
      const [[field]] = orderBy ? [Object.keys(orderBy)] : [[undefined]];
      return field ? found.sort((a, b) => b[field].getTime() - a[field].getTime()) : found;
    }),
  };
}
const collection = (id: string, businessDate: string, amount: string, method: string, deliveryType = 'Inhouse', status = 'VERIFIED') => ({
  id, bookingUuid: `${id.slice(0, -1)}9`, bookingIdAlias: `BK-${id.slice(-1)}`, bookingNo: `NO-${id.slice(-1)}`, clientName: `Client ${id.slice(-1)}`,
  method, reference: `REF-${id.slice(-1)}`, businessDate, garage: 'G', deliveryType, plateNumber: 'P', assignedTeam: 'T',
  amount, status, sourceKey: null, collectedAt: new Date(`${businessDate}T03:00:00Z`),
});

function setup(raw: unknown[][] = []) {
  const collections = [
    collection(C1, '2026-11-02', '1000.00', 'Cash'),
    collection(C2, '2026-11-20', '250.50', 'GCash', 'Subcon'),
    collection(C3, '2026-11-20', '99.00', 'BDO', 'Inhouse', 'PENDING'),
  ];
  const refunds = [{ id: R1, collectionId: C1, amount: '100.00', reason: 'Damaged', businessDate: '2026-11-20', projectionState: 'SYNCED', refundedAt: new Date('2026-11-20T05:00:00Z') }];
  const submittedRows = [
    { date: '2026-11-20', type: 'Inhouse', totalDailySales: '900.00', cashPayment: '900.00', bdoPayment: '0.00', gcashPayment: '0.00', xenditPayment: '0.00' },
    { date: '2026-11-20', type: 'Subcon', totalDailySales: '250.50', cashPayment: '0.00', bdoPayment: '0.00', gcashPayment: '250.50', xenditPayment: '0.00' },
  ];
  const prisma: any = {
    collection: table(collections), refund: table(refunds),
    workOutcome: table([]), dailySalesTransaction: table([]), dailySubmission: table([]),
    dailySalesReport: { findMany: jest.fn(async () => [{ date: '2026-11-20', version: 1, items: submittedRows }]) },
    $queryRaw: jest.fn(async () => raw.shift() ?? []),
  };
  return { service: new CollectionsService(prisma, {} as any, {} as any), prisma };
}

describe('Daily Sales by date range', () => {
  it('lists the sales dated in the range, with a refund of a collection dated earlier', async () => {
    const { service } = setup();
    const rows = await service.salesRange('2026-11-20', '2026-11-20');
    expect(rows.map((row) => [row.id, row.date, row.amount])).toEqual([[C2, '2026-11-20', '₱250.50'], [R1, '2026-11-20', '₱-100.00']]);
    expect(rows[1]).toMatchObject({ bookingNo: 'NO-1', cashPayment: '₱-100.00', paymentRemarks: 'Damaged' });
  });

  it('leaves out a refund dated outside the range, and agrees with the whole list', async () => {
    const { service } = setup();
    expect((await service.salesRange('2026-11-01', '2026-11-10')).map((row) => row.id)).toEqual([C1]);
    const all = await service.sales();
    expect(await service.salesRange('2026-01-01', '2026-12-31')).toEqual(all);
  });

  it('refuses a missing or malformed date', async () => {
    const { service } = setup();
    await expect(service.salesRange('2026-11-20', undefined)).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.salesRange('20-11-2026', '2026-11-20')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('keeps the daily summary to its date, and an empty date to no sales', async () => {
    const { service } = setup();
    expect(await service.summary('2026-11-20')).toMatchObject({ totalInHouse: 0, totalSubcontracted: 1, totalCash: '₱-100.00', totalGcash: '₱250.50', totalSales: '₱150.50' });
    expect(await service.summary('')).toMatchObject({ totalInHouse: 0, totalSubcontracted: 0, totalSales: '₱0.00' });
  });
});

describe('Daily Sales by page', () => {
  it('builds the page rows in the database order, with the whole count', async () => {
    const { service } = setup([[{ collection_id: C1, refund_id: R1 }, { collection_id: C1, refund_id: null }], [{ total: 3 }]]);
    const page = await service.salesPage(1, 2);
    expect(page.total).toBe(3);
    expect(page.items.map((row) => [row.id, row.amount])).toEqual([[R1, '₱-100.00'], [C1, '₱1,000.00']]);
  });

  it('reads the offset and limit, and "all"', () => {
    expect(salesPageQuery({})).toEqual({ offset: 0, limit: 8 });
    expect(salesPageQuery({ offset: '16', limit: 'all' })).toEqual({ offset: 16, limit: 'all' });
    for (const bad of [{ offset: '-1' }, { limit: '0' }, { limit: '1001' }, { offset: '1.5' }]) expect(() => salesPageQuery(bad)).toThrow(BadRequestException);
  });

  it('pages in SQL, and checks completed work only when asked', () => {
    expect(salesPageSql(false, 8, 'all').sql).not.toMatch(/LIMIT/);
    expect(salesPageSql(false, 8, 25).sql).toMatch(/ORDER BY date DESC, kind, at DESC.*OFFSET \?\s+LIMIT \?$/s);
    expect(salesRowsSql(false).sql).not.toMatch(/work_outcomes/);
    expect(salesRowsSql(true).sql.match(/work_outcomes/g)).toHaveLength(2);
  });
});

describe('Daily Sales by year', () => {
  it('gives all twelve months and the year total in pesos', async () => {
    const { service, prisma } = setup();
    const year = await service.salesYear('2026');
    expect(prisma.dailySalesReport.findMany).toHaveBeenCalledWith({
      where: { date: { gte: '2026-01-01', lte: '2026-12-31' } },
      orderBy: [{ date: 'desc' }, { version: 'desc' }],
    });
    expect(year.months).toHaveLength(12);
    expect(year.months[0]).toEqual({ month: '01', inHouse: 0, subcontract: 0, cash: 0, bdo: 0, gcash: 0, xendit: 0, totalSales: 0 });
    expect(year.months[10]).toEqual({ month: '11', inHouse: 1, subcontract: 1, cash: 900, bdo: 0, gcash: 250.5, xendit: 0, totalSales: 1150.5 });
    expect(year.total).toEqual({ inHouse: 1, subcontract: 1, cash: 900, bdo: 0, gcash: 250.5, xendit: 0, totalSales: 1150.5 });
  });

  it('refuses a year that is not four digits', async () => {
    await expect(setup().service.salesYear('26')).rejects.toBeInstanceOf(BadRequestException);
  });
});
