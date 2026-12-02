import { BadRequestException } from '@nestjs/common';
import { addDays, bookingDashboard, searchBookings, trendRange } from './booking-dashboard';

// covers: spec bms/0033 (the Admin and CS dashboards' booking figures, counted in the database)
describe('booking dashboard', () => {
  it('adds days across month and year ends', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
  });

  it('covers the week, month and year the trend chart can show', () => {
    // Tuesday 2026-12-01: its week is Nov 30 to Dec 6, inside 2026
    expect(trendRange('2026-12-01')).toEqual({ from: '2026-01-01', to: '2026-12-31' });
    // Thursday 2026-12-31: its week runs to Sunday 2027-01-03
    expect(trendRange('2026-12-31')).toEqual({ from: '2026-01-01', to: '2027-01-03' });
    // Friday 2027-01-01: its week starts Monday 2026-12-28
    expect(trendRange('2027-01-01')).toEqual({ from: '2026-12-28', to: '2027-12-31' });
  });

  function prisma() {
    const calls: Record<string, unknown[]> = { groupBy: [], findMany: [], count: [] };
    const record = (name: string, answer: unknown) => jest.fn(async (args: unknown) => { calls[name].push(args); return typeof answer === 'function' ? (answer as (a: unknown) => unknown)(args) : answer; });
    const client = {
      booking: {
        groupBy: record('groupBy', [{ date: '2026-12-01', _count: { _all: 3 } }, { date: '2026-11-02', _count: { _all: 1 } }]),
        findMany: record('findMany', (args: { take?: number }) => (args.take ? [{ id: 'newest' }] : [{ id: 'today-1' }])),
        count: record('count', (args: { where: Record<string, unknown> }) => ('createdAt' in args.where ? 4 : 'status' in args.where && (args.where.status as { in?: unknown }).in ? 2 : 6)),
      },
    };
    return { client, calls };
  }

  it('counts in the database, leaving out cancelled bookings, with Manila\'s today', async () => {
    const { client, calls } = prisma();
    // 2026-11-30 17:30 UTC is 2026-12-01 01:30 in Manila
    const answer = await bookingDashboard(client as never, new Date('2026-11-30T17:30:00Z'));
    expect(answer).toEqual({
      today: '2026-12-01',
      trend: { from: '2026-01-01', to: '2026-12-31', counts: { '2026-12-01': 3, '2026-11-02': 1 } },
      todaysBookings: [{ id: 'today-1' }],
      receivedToday: 4,
      nextDays: 6,
      latest: [{ id: 'newest' }],
      pastDueBeforeToday: 2,
    });
    const active = { status: { not: 'Cancelled' } };
    expect(calls.groupBy[0]).toEqual({ by: ['date'], where: { ...active, date: { gte: '2026-01-01', lte: '2026-12-31' } }, _count: { _all: true } });
    expect(calls.findMany).toEqual(expect.arrayContaining([
      { where: { ...active, date: '2026-12-01' } },
      { where: active, orderBy: { createdAt: 'desc' }, take: 5 },
    ]));
    expect(calls.count).toEqual(expect.arrayContaining([
      { where: { createdAt: { gte: new Date('2026-11-30T16:00:00Z'), lt: new Date('2026-12-01T16:00:00Z') } } },
      { where: { ...active, date: { gt: '2026-12-01', lte: '2026-12-08' } } },
      { where: { status: { in: ['For Plotting', 'Discrepancy', 'For Correction'] }, date: { lt: '2026-12-01' } } },
    ]));
    // Nothing reads the whole table
    for (const args of [...calls.findMany, ...calls.count] as Array<{ where?: Record<string, unknown>; take?: number }>) {
      expect(args.where && (Object.keys(args.where).length > 1 || args.take || 'createdAt' in args.where || 'date' in args.where)).toBeTruthy();
    }
  });

  it('searches by status within a date range that must have an end', async () => {
    const findMany = jest.fn(async () => []);
    const client = { booking: { findMany } } as never;
    await searchBookings(client, { statuses: ['For Plotting', 'Rescheduled'], dateTo: '2026-12-08' });
    expect(findMany).toHaveBeenLastCalledWith({ where: { status: { in: ['For Plotting', 'Rescheduled'] }, date: { lte: '2026-12-08' } }, orderBy: { date: 'asc' } });
    await searchBookings(client, { statuses: ['Assigned'], dateFrom: '2026-12-01', dateTo: '2026-12-01' });
    expect(findMany).toHaveBeenLastCalledWith({ where: { status: { in: ['Assigned'] }, date: { gte: '2026-12-01', lte: '2026-12-01' } }, orderBy: { date: 'asc' } });
    for (const bad of [{}, { statuses: [], dateTo: '2026-12-01' }, { statuses: ['x'] }, { statuses: ['x'], dateTo: '12/01/2026' }, { statuses: [7], dateTo: '2026-12-01' }]) {
      expect(() => searchBookings(client, bad)).toThrow(BadRequestException);
    }
  });
});
