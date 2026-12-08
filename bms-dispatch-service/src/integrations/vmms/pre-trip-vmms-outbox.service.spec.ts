import type { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../../prisma.service';
import { PreTripVmmsOutboxService, flowFOutcome, flowFRetryDelayMs, type FlowFEvent } from './pre-trip-vmms-outbox.service';
import type { VmmsFlowFClient } from './vmms-flow-f.client';

const EVENT_ID = 'e75a8264-51d5-48ac-b370-8d9ae9bbda61';
const INSPECTION_ID = '8a7915e6-5628-4c45-8bda-8a45ce33310f';
const VEHICLE_ID = '93214a25-ced2-47a2-9c08-63dd273028e8';
const TRIP_ID = '7cbb7e88-019c-49dd-a9d1-551fc7257275';

const event: FlowFEvent = {
  eventId: EVENT_ID,
  inspectionId: INSPECTION_ID,
  tripId: TRIP_ID,
  vmmsVehicleId: VEHICLE_ID,
  checklistVersion: 'bms-pretrip-v1',
  completedAt: '2026-12-08T06:46:45.000Z',
  failedItems: [{ itemCode: 'TIRES_VISIBLE_CONDITION', severity: 'CRITICAL', note: 'Tire appears flat' }],
};

function setup(enabled: boolean, response = { status: 202, error: null }) {
  const prisma = {
    preTripVmmsOutbox: {
      findMany: jest.fn().mockResolvedValue([{ eventId: EVENT_ID, payload: event }]),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    $queryRaw: jest.fn().mockResolvedValue([{
      event_id: EVENT_ID,
      payload: event,
      attempts: 0,
      first_tried_at: null,
    }]),
  };
  const vmms = { send: jest.fn().mockResolvedValue(response) };
  const config = { get: jest.fn().mockReturnValue(enabled) };
  const service = new PreTripVmmsOutboxService(
    prisma as unknown as PrismaService,
    vmms as unknown as VmmsFlowFClient,
    config as unknown as ConfigService,
  );
  return { service, prisma, vmms };
}

describe('PreTripVmmsOutboxService', () => {
  it('does not access the outbox or send when the feature flag is disabled', async () => {
    const { service, prisma, vmms } = setup(false);
    await service.flush();
    expect(prisma.preTripVmmsOutbox.findMany).not.toHaveBeenCalled();
    expect(vmms.send).not.toHaveBeenCalled();
  });

  it('promotes approved blocked candidates and records 202 as delivery acceptance', async () => {
    const { service, prisma, vmms } = setup(true);
    await service.flush(new Date('2026-12-08T07:00:00Z'));
    expect(prisma.preTripVmmsOutbox.updateMany).toHaveBeenNthCalledWith(1, expect.objectContaining({
      where: { eventId: EVENT_ID, status: 'BLOCKED', blockReason: 'FLOW_F_DELIVERY_DISABLED' },
      data: expect.objectContaining({ status: 'PENDING', blockReason: null }),
    }));
    expect(vmms.send).toHaveBeenCalledWith(EVENT_ID, event);
    expect(prisma.preTripVmmsOutbox.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({
      where: { eventId: EVENT_ID, status: 'PENDING' },
      data: expect.objectContaining({ status: 'DELIVERED', lastStatusCode: 202 }),
    }));
  });

  it('does not send candidates with extra or incomplete payload fields', async () => {
    const unsafe = { ...event, bookingUuid: '2b4953c5-7385-46bd-b06c-73390d6f186c' };
    const { service, prisma, vmms } = setup(true);
    prisma.preTripVmmsOutbox.findMany.mockResolvedValue([{ eventId: EVENT_ID, payload: unsafe }]);
    prisma.$queryRaw.mockResolvedValue([]);
    await service.flush();
    expect(vmms.send).not.toHaveBeenCalled();
    expect(prisma.preTripVmmsOutbox.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: { blockReason: 'INVALID_OR_INCOMPLETE_PAYLOAD' },
    }));
  });

  it('does not send candidates missing required payload fields', async () => {
    const { tripId: _tripId, ...incomplete } = event;
    const { service, prisma, vmms } = setup(true);
    prisma.preTripVmmsOutbox.findMany.mockResolvedValue([{ eventId: EVENT_ID, payload: incomplete }]);
    prisma.$queryRaw.mockResolvedValue([]);
    await service.flush();
    expect(vmms.send).not.toHaveBeenCalled();
    expect(prisma.preTripVmmsOutbox.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: { blockReason: 'INVALID_OR_INCOMPLETE_PAYLOAD' },
    }));
  });

  it('records transient failures for retry without marking delivery accepted', async () => {
    const { service, prisma } = setup(true, { status: 503, error: 'HTTP_503' });
    await service.flush(new Date('2026-12-08T07:00:00Z'));
    expect(prisma.preTripVmmsOutbox.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: 'PENDING', attempts: 1, lastStatusCode: 503, lastError: 'HTTP_503' }),
    }));
  });

  it('retries transient server failures and permanently fails other client errors', async () => {
    expect(flowFOutcome(503)).toBe('RETRY');
    expect(flowFOutcome(400)).toBe('FAILED');
    expect(flowFOutcome(202)).toBe('DELIVERED');
    expect(flowFRetryDelayMs(1)).toBe(30_000);
    expect(flowFRetryDelayMs(8)).toBe(60 * 60_000);
  });
});
