import { randomUUID } from 'node:crypto';
import { ConflictException, HttpException, type ExecutionContext } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { SERVICE_ROUTE_KEY } from '../../auth/verify';
import { ResilientKeySet } from '../../auth/verify/key-set';
import { TokenVerifier } from '../../auth/verify/token-verifier';
import { fakeJwksFetch, signAccess, TEST_ISSUER, testSigner, type TestSigner } from '../../auth/verify/testing/test-auth';
import { FleetChangeDto, VehicleAvailabilityDto } from './vmms-events.dto';
import { VmmsEventsService, bodyHash } from './vmms-events.service';
import { VmmsIntegrationsController } from './vmms-integrations.controller';

// Spec bms/0025: routes A2 and A3, the receivers for VMMS's truck status and fleet change messages.

const availability = (over: Partial<VehicleAvailabilityDto> = {}): VehicleAvailabilityDto => ({
  eventId: randomUUID(),
  eventVersion: 3,
  vmmsVehicleId: randomUUID(),
  vehiclePlate: 'NBC 1234',
  status: 'UNDER_REPAIR',
  occurredAt: '2026-11-29T01:40:00.000Z',
  ...over,
});
const change = (over: Partial<FleetChangeDto> = {}): FleetChangeDto => ({
  eventId: randomUUID(),
  entityType: 'VEHICLE',
  entityId: randomUUID(),
  changeType: 'VEHICLE_DEACTIVATED',
  occurredAt: '2026-11-29T01:40:00.000Z',
  ...over,
});
const errorsOf = <T extends object>(type: new () => T, body: object) =>
  validateSync(plainToInstance(type, body), { whitelist: true, forbidNonWhitelisted: true }).map((e) => e.property);

/** A Prisma stand-in: receipts in a map, the status upsert recorded. */
function fakePrisma() {
  const receipts = new Map<string, { eventId: string; route: string; bodyHash: string }>();
  const statusWrites: unknown[][] = [];
  const tx = {
    vmmsEventReceipt: {
      create: jest.fn(async ({ data }: { data: { eventId: string; route: string; bodyHash: string } }) => {
        if (receipts.has(data.eventId)) {
          throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' });
        }
        receipts.set(data.eventId, data);
        return data;
      }),
    },
    $executeRaw: jest.fn(async (_sql: TemplateStringsArray, ...values: unknown[]) => {
      statusWrites.push(values);
      return 1;
    }),
  };
  const prisma = {
    receipts,
    statusWrites,
    tx,
    vmmsEventReceipt: { findUnique: jest.fn(async ({ where }: { where: { eventId: string } }) => receipts.get(where.eventId) ?? null) },
    $transaction: jest.fn(async (work: (t: typeof tx) => Promise<unknown>) => work(tx)),
  };
  return prisma;
}

function setup() {
  const prisma = fakePrisma();
  const fleet = { forgetCached: jest.fn() };
  const service = new VmmsEventsService(prisma as never, fleet as never);
  return { prisma, fleet, service };
}

describe('VMMS message bodies', () => {
  it('accepts what VMMS sends for route A2', () => {
    expect(errorsOf(VehicleAvailabilityDto, availability())).toEqual([]);
  });

  it.each([
    ['eventId', { eventId: 'not-a-uuid' }],
    ['eventVersion', { eventVersion: 0 }],
    ['eventVersion', { eventVersion: 1.5 }],
    ['vmmsVehicleId', { vmmsVehicleId: '42' }],
    ['vehiclePlate', { vehiclePlate: '' }],
    ['status', { status: 'IN_TRANSIT' }],
    ['occurredAt', { occurredAt: 'yesterday' }],
  ])('refuses a bad %s on route A2', (field, over) => {
    expect(errorsOf(VehicleAvailabilityDto, availability(over as never))).toContain(field);
  });

  it('accepts any VMMS change type on route A3, so a new one is never refused for good', () => {
    expect(errorsOf(FleetChangeDto, change({ changeType: 'VEHICLE_RENAMED_SOMEDAY' }))).toEqual([]);
    expect(errorsOf(FleetChangeDto, change({ entityType: 'GARAGE', changeType: 'GARAGE_DELETED' }))).toEqual([]);
  });

  it.each([
    ['entityType', { entityType: 'DRIVER' }],
    ['entityId', { entityId: 'x' }],
    ['changeType', { changeType: '' }],
  ])('refuses a bad %s on route A3', (field, over) => {
    expect(errorsOf(FleetChangeDto, change(over as never))).toContain(field);
  });

  it('refuses a field VMMS never sends', () => {
    expect(errorsOf(FleetChangeDto, { ...change(), extra: 1 })).toContain('extra');
  });
});

describe('VmmsEventsService', () => {
  describe('route A2, truck status', () => {
    it('stores the status, keeps the receipt and drops the cached fleet lists', async () => {
      const { prisma, fleet, service } = setup();
      const dto = availability();
      await expect(service.vehicleAvailability(dto)).resolves.toEqual({ eventId: dto.eventId, duplicate: false });
      expect(prisma.receipts.get(dto.eventId)).toMatchObject({ route: 'vehicle-availability' });
      expect(prisma.statusWrites).toEqual([
        [dto.vmmsVehicleId, dto.vehiclePlate, dto.status, dto.eventVersion, new Date(dto.occurredAt)],
      ]);
      expect(fleet.forgetCached).toHaveBeenCalledTimes(1);
    });

    it('answers the same message again as a duplicate and changes nothing', async () => {
      const { prisma, fleet, service } = setup();
      const dto = availability();
      await service.vehicleAvailability(dto);
      await expect(service.vehicleAvailability({ ...dto })).resolves.toEqual({ eventId: dto.eventId, duplicate: true });
      expect(prisma.statusWrites).toHaveLength(1);
      expect(fleet.forgetCached).toHaveBeenCalledTimes(1);
    });

    it('answers 409 EVENT_ID_REUSED for the same id with a different body', async () => {
      const { service } = setup();
      const dto = availability();
      await service.vehicleAvailability(dto);
      const error = await service.vehicleAvailability({ ...dto, status: 'AVAILABLE' }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ConflictException);
      expect((error as ConflictException).getResponse()).toMatchObject({ code: 'EVENT_ID_REUSED' });
    });

    it('answers a duplicate when the same message arrives twice at once', async () => {
      const { prisma, service } = setup();
      const dto = availability();
      // Both requests look before either has kept the receipt
      prisma.vmmsEventReceipt.findUnique.mockResolvedValueOnce(null as never);
      prisma.receipts.set(dto.eventId, { eventId: dto.eventId, route: 'vehicle-availability', bodyHash: bodyHash([dto.eventId, dto.eventVersion, dto.vmmsVehicleId, dto.vehiclePlate, dto.status, dto.occurredAt]) });
      await expect(service.vehicleAvailability(dto)).resolves.toEqual({ eventId: dto.eventId, duplicate: true });
    });

    it('leaves the version rule to one SQL statement: only a higher version replaces the row', async () => {
      const { prisma, service } = setup();
      await service.vehicleAvailability(availability());
      const sql = (prisma.tx.$executeRaw.mock.calls[0][0] as unknown as string[]).join('?');
      expect(sql).toContain('ON CONFLICT ("vehicle_id") DO UPDATE');
      expect(sql).toContain('WHERE "vmms_vehicle_statuses"."event_version" < EXCLUDED."event_version"');
    });
  });

  describe('route A3, fleet change', () => {
    it('keeps the receipt and drops the cached fleet lists, so the next read goes to VMMS', async () => {
      const { prisma, fleet, service } = setup();
      const dto = change();
      await expect(service.fleetChange(dto)).resolves.toEqual({ eventId: dto.eventId, duplicate: false });
      expect(prisma.receipts.get(dto.eventId)).toMatchObject({ route: 'fleet-changes' });
      expect(prisma.statusWrites).toEqual([]);
      expect(fleet.forgetCached).toHaveBeenCalledTimes(1);
    });

    it('answers the same message again as a duplicate', async () => {
      const { fleet, service } = setup();
      const dto = change();
      await service.fleetChange(dto);
      await expect(service.fleetChange(dto)).resolves.toEqual({ eventId: dto.eventId, duplicate: true });
      expect(fleet.forgetCached).toHaveBeenCalledTimes(1);
    });

    it('answers 409 when an A2 eventId comes back on route A3', async () => {
      const { service } = setup();
      const dto = availability();
      await service.vehicleAvailability(dto);
      await expect(service.fleetChange(change({ eventId: dto.eventId }))).rejects.toBeInstanceOf(ConflictException);
    });
  });
});

describe('VmmsIntegrationsController', () => {
  const scopeOf = (handler: keyof VmmsIntegrationsController) =>
    Reflect.getMetadata(SERVICE_ROUTE_KEY, VmmsIntegrationsController.prototype[handler]) as string | undefined;
  const guardsOf = (handler: keyof VmmsIntegrationsController) =>
    (Reflect.getMetadata('__guards__', VmmsIntegrationsController.prototype[handler]) ?? []) as unknown[];

  it('puts a service route guard with the right scope on every route', () => {
    expect(scopeOf('vehicleAvailability')).toBe('fleet.availability.write');
    expect(scopeOf('fleetChange')).toBe('fleet.change.write');
    expect(guardsOf('vehicleAvailability')).toHaveLength(1);
    expect(guardsOf('fleetChange')).toHaveLength(1);
  });

  describe('who may call', () => {
    let signer: TestSigner;
    let verifier: TokenVerifier;
    beforeAll(async () => {
      signer = await testSigner();
    });
    beforeEach(() => {
      const jwks = fakeJwksFetch(() => signer.jwks);
      verifier = new TokenVerifier({
        issuer: TEST_ISSUER,
        audience: 'BMS',
        keys: new ResilientKeySet({ url: 'http://auth/jwks', fetch: jwks.fn }),
      });
    });
    const token = (clientId: string, scope: string) =>
      signAccess(signer, { sub: `client:${clientId}`, client_id: clientId, token_use: 'service', scope });
    const call = async (handler: keyof VmmsIntegrationsController, raw: string) => {
      const Guard = guardsOf(handler)[0] as new (v: TokenVerifier) => { canActivate: (c: ExecutionContext) => Promise<boolean> };
      const req = { headers: { authorization: `Bearer ${raw}` } };
      const context = { switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
      return new Guard(verifier).canActivate(context).then(
        () => 'allowed',
        (e: HttpException) => `${e.getStatus()} ${(e.getResponse() as { code?: string }).code}`,
      );
    };

    it.each([
      ['vehicleAvailability', 'fleet.availability.write'],
      ['fleetChange', 'fleet.change.write'],
    ] as const)('%s lets VMMS in and refuses every other caller', async (handler, scope) => {
      expect(await call(handler, await token('vmms', scope))).toBe('allowed');
      expect(await call(handler, await token('vrms', scope))).toBe('403 FORBIDDEN');
      expect(await call(handler, await token('vmms', 'fleet.read'))).toBe('403 FORBIDDEN');
      expect(await call(handler, await signAccess(signer))).toBe('403 WRONG_TOKEN_USE');
    });
  });

  it('leaves no route under integrations/vmms without the service guard', () => {
    const handlers = Object.getOwnPropertyNames(VmmsIntegrationsController.prototype).filter((name) => name !== 'constructor');
    for (const name of handlers) expect(scopeOf(name as keyof VmmsIntegrationsController)).toBeDefined();
  });
});
