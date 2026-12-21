import { randomUUID } from 'node:crypto';
import type { ExecutionContext, HttpException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { ResilientKeySet } from '../../auth/verify/key-set';
import { TokenVerifier } from '../../auth/verify/token-verifier';
import { fakeJwksFetch, signAccess, TEST_ISSUER, testSigner, type TestSigner } from '../../auth/verify/testing/test-auth';
import { ExpediteService, outcome, retryDelayMs } from './expedite.service';
import { ExpediteAnswerDto, RepairUpdateDto } from './vrms.dto';
import { VrmsIntegrationsController } from './vrms-integrations.controller';
import { affectedKey, finishedKey, finishedWording, justFinished, reopened, lastAffectedDate, tripsFreedByFinish } from './vrms-repairs.service';

// Spec bms/0057: the shapes VRMS sends, the retry rule and the send order.

const errorsOf = <T extends object>(type: new () => T, body: object) =>
  validateSync(plainToInstance(type, body), { whitelist: true, forbidNonWhitelisted: true }).map((e) => e.property);

const update = {
  eventId: randomUUID(), eventVersion: 1, vmmsVehicleId: randomUUID(), vehiclePlate: 'NBC 1234',
  repairTicketId: randomUUID(), repairTicketNumber: 'REP-20261205-0001', repairStatus: 'OPEN', repairStatusLabel: 'Open',
  reason: 'Not yet diagnosed', expectedReturnAt: null, changeReason: 'Repair opened', occurredAt: '2026-12-05T01:00:00.000Z',
};
const answer = {
  eventId: randomUUID(), requestId: randomUUID(), repairTicketNumber: 'REP-20261205-0001', decision: 'DECLINED',
  reason: 'Repair finished', priority: null, expectedReturnAt: null, occurredAt: '2026-12-05T01:00:00.000Z',
};

describe('VRMS message shapes', () => {
  it('accepts what VRMS sends', () => {
    expect(errorsOf(RepairUpdateDto, update)).toEqual([]);
    expect(errorsOf(ExpediteAnswerDto, answer)).toEqual([]);
  });

  it('refuses a missing field or an extra one', () => {
    expect(errorsOf(RepairUpdateDto, { ...update, expectedReturnAt: undefined })).toEqual(['expectedReturnAt']);
    expect(errorsOf(RepairUpdateDto, { ...update, cost: 100 })).toEqual(['cost']);
    expect(errorsOf(ExpediteAnswerDto, { ...answer, decision: 'MAYBE' })).toEqual(['decision']);
  });

});

describe('who may call the VRMS routes', () => {
  let signer: TestSigner;
  let verifier: TokenVerifier;
  beforeAll(async () => { signer = await testSigner(); });
  beforeEach(() => {
    const jwks = fakeJwksFetch(() => signer.jwks);
    verifier = new TokenVerifier({ issuer: TEST_ISSUER, audience: 'BMS', keys: new ResilientKeySet({ url: 'http://auth/jwks', fetch: jwks.fn }) });
  });
  const token = (clientId: string, scope: string) =>
    signAccess(signer, { sub: `client:${clientId}`, client_id: clientId, token_use: 'service', scope });
  const call = (handler: keyof VrmsIntegrationsController, raw: string) => {
    const [guard] = Reflect.getMetadata('__guards__', VrmsIntegrationsController.prototype[handler]) as unknown[];
    const Guard = guard as new (v: TokenVerifier) => { canActivate: (c: ExecutionContext) => Promise<boolean> };
    const request = { headers: { authorization: `Bearer ${raw}` } };
    const context = { switchToHttp: () => ({ getRequest: () => request }) } as unknown as ExecutionContext;
    return new Guard(verifier).canActivate(context).then(
      () => 'allowed',
      (e: HttpException) => `${e.getStatus()} ${(e.getResponse() as { code?: string }).code}`,
    );
  };

  it.each([
    ['schedule', 'schedule.read'],
    ['lastTrip', 'schedule.read'],
    ['repairUpdate', 'repair.update.write'],
    ['expediteAnswer', 'repair.update.write'],
  ] as const)('%s lets VRMS in and refuses every other caller', async (handler, scope) => {
    expect(await call(handler, await token('vrms', scope))).toBe('allowed');
    expect(await call(handler, await token('vmms', scope))).toBe('403 FORBIDDEN');
    expect(await call(handler, await token('vrms', 'fleet.read'))).toBe('403 FORBIDDEN');
    expect(await call(handler, await signAccess(signer))).toBe('403 WRONG_TOKEN_USE');
  });
});

describe('affected trips', () => {
  it('runs to the Manila date of the expected return', () => {
    expect(lastAffectedDate(new Date('2026-12-09T20:00:00Z'), '2026-12-05')).toBe('2026-12-10');
  });
  it('covers 7 days when the return is unknown', () => {
    expect(lastAffectedDate(null, '2026-12-05')).toBe('2026-12-11');
  });
});

describe('the retry rule', () => {
  it('sorts answers', () => {
    expect([200, 202].map(outcome)).toEqual(['sent', 'sent']);
    expect([0, 401, 403, 408, 429, 500, 503].map(outcome)).toEqual(Array(7).fill('retry'));
    expect([400, 404, 409].map(outcome)).toEqual(Array(3).fill('failed'));
  });
  it('doubles from 30 s up to 1 hour', () => {
    expect([1, 2, 3, 20].map(retryDelayMs)).toEqual([30_000, 60_000, 120_000, 3_600_000]);
  });
});

describe('sending expedite requests', () => {
  const now = new Date('2026-12-05T02:00:00Z');
  const row = (over: Record<string, unknown> = {}) => ({
    requestId: randomUUID(), vehicleId: 'v1', repairTicketId: 't1', jobOrderNumber: 'JO-2026-0001', reason: 'Needed soon',
    neededBy: null, sendStatus: 'PENDING', attempts: 0, firstTriedAt: null, nextAttemptAt: now, lockedUntil: null, ...over,
  });
  function setup(rows: ReturnType<typeof row>[], status: number) {
    const writes: Record<string, unknown>[] = [];
    const prisma = { vrmsExpediteRequest: {
      findMany: jest.fn(async () => rows),
      updateMany: jest.fn(async ({ data }: { data: Record<string, unknown> }) => { writes.push(data); return { count: 1 }; }),
    } };
    const vrms = { call: jest.fn(async () => ({ status, body: null, error: null })) };
    return { service: new ExpediteService(prisma as never, vrms as never), vrms, writes };
  }

  it('holds a later request behind a failed one of the same ticket', async () => {
    const { service, vrms } = setup([row({ sendStatus: 'FAILED' }), row()], 202);
    await service.flush(now);
    expect(vrms.call).not.toHaveBeenCalled();
  });

  it('sends both in order once the first is taken', async () => {
    const { service, vrms } = setup([row(), row()], 202);
    await service.flush(now);
    expect(vrms.call).toHaveBeenCalledTimes(2);
  });

  it('stops after the first one that has to be retried', async () => {
    const { service, vrms, writes } = setup([row(), row()], 503);
    await service.flush(now);
    expect(vrms.call).toHaveBeenCalledTimes(1);
    expect(writes.at(-1)).toMatchObject({ sendStatus: 'PENDING', attempts: 1 });
  });

  it('gives up after 24 hours, and at once on a 404', async () => {
    const old = setup([row({ firstTriedAt: new Date(now.getTime() - 24 * 3_600_000), attempts: 30 })], 503);
    await old.service.flush(now);
    expect(old.writes.at(-1)).toMatchObject({ sendStatus: 'FAILED' });
    const missing = setup([row()], 404);
    await missing.service.flush(now);
    expect(missing.writes.at(-1)).toMatchObject({ sendStatus: 'FAILED' });
  });
});

describe('repair finished notice (spec bms/0066)', () => {
  const trip = (serviceDate: string) => ({ bookingUuid: randomUUID(), serviceDate });
  const dates = (trips: { serviceDate: string }[]) => trips.map((item) => item.serviceDate);

  it('only fires when an open ticket becomes finished', () => {
    expect(justFinished('IN_PROGRESS', 'CLOSED')).toBe(true);
    expect(justFinished('ON_HOLD', 'CANCELLED')).toBe(true);
    expect(justFinished(undefined, 'CLOSED')).toBe(false); // first message already finished: nobody was told
    expect(justFinished('CLOSED', 'CLOSED')).toBe(false);
    expect(justFinished('CANCELLED', 'CLOSED')).toBe(false);
    expect(justFinished('OPEN', 'IN_PROGRESS')).toBe(false);
  });

  it('frees the trips the ticket was flagging, by its previous expected date', () => {
    const trips = [trip('2026-12-07'), trip('2026-12-09'), trip('2026-12-12')];
    expect(dates(tripsFreedByFinish(trips, new Date('2026-12-09T03:00:00Z'), [], '2026-12-07'))).toEqual(['2026-12-07', '2026-12-09']);
  });

  it('uses the 7 day window when the ticket had no expected date', () => {
    const trips = [trip('2026-12-07'), trip('2026-12-13'), trip('2026-12-14')];
    expect(dates(tripsFreedByFinish(trips, null, [], '2026-12-07'))).toEqual(['2026-12-07', '2026-12-13']);
  });

  it('keeps back trips another open ticket on the truck still flags', () => {
    const trips = [trip('2026-12-07'), trip('2026-12-09'), trip('2026-12-12')];
    const other = [{ expectedReturnAt: new Date('2026-12-08T03:00:00Z') }];
    expect(dates(tripsFreedByFinish(trips, new Date('2026-12-12T03:00:00Z'), other, '2026-12-07'))).toEqual(['2026-12-09', '2026-12-12']);
  });

  it('frees nothing when there are no trips', () => {
    expect(tripsFreedByFinish([], null, [], '2026-12-07')).toEqual([]);
  });

  it('says the truck is back only for a closed ticket', () => {
    expect(finishedWording('CLOSED', 'REP-1', 'NBC 1', '2026-12-08')).toEqual({
      title: 'Repair finished: REP-1', message: '2026-12-08 \u2014 truck NBC 1 is back. The repair finished.' });
    expect(finishedWording('CANCELLED', 'REP-1', 'NBC 1', '2026-12-08')).toEqual({
      title: 'Repair cancelled: REP-1', message: '2026-12-08 \u2014 truck NBC 1 is no longer in repair. The repair was cancelled.' });
  });
});
describe('a reopened ticket (spec bms/0068)', () => {
  it('knows a finished ticket put back into an open status', () => {
    expect(reopened('CLOSED', 'IN_PROGRESS')).toBe(true);
    expect(reopened('CANCELLED', 'OPEN')).toBe(true);
    expect(reopened('IN_PROGRESS', 'ON_HOLD')).toBe(false);
    expect(reopened('IN_PROGRESS', 'CLOSED')).toBe(false);
    expect(reopened(undefined, 'OPEN')).toBe(false);
  });
  it('keeps the first notice key, and gives a reopen and each finish their own', () => {
    expect(affectedKey('t', 'b', 'OPERATIONS')).toBe('vrms.repair:t:b:OPERATIONS');
    expect(affectedKey('t', 'b', 'OPERATIONS', 3)).not.toBe(affectedKey('t', 'b', 'OPERATIONS'));
    expect(finishedKey('t', 'b', 'OPERATIONS', 2)).not.toBe(finishedKey('t', 'b', 'OPERATIONS', 4));
  });
});
