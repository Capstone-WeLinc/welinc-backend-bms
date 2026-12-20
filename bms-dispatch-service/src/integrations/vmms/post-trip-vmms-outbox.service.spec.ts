import { ConflictException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../../prisma.service';
import { PostTripVmmsOutboxService } from './post-trip-vmms-outbox.service';
import type { FlowFEvent } from './pre-trip-vmms-outbox.service';
import type { VmmsFlowF2Client } from './vmms-flow-f2.client';
import { FLOW_F2_VMMS_PATH, FLOW_F2_VMMS_SCOPE } from './vmms-flow-f2.client';

const EVENT_ID = 'e75a8264-51d5-48ac-b370-8d9ae9bbda61';
const INSPECTION_ID = '8a7915e6-5628-4c45-8bda-8a45ce33310f';
const BOOKING = '2b4953c5-7385-46bd-b06c-73390d6f186c';
const VEHICLE_ID = '93214a25-ced2-47a2-9c08-63dd273028e8';
const TRIP_ID = '7cbb7e88-019c-49dd-a9d1-551fc7257275';

const event: FlowFEvent = {
  eventId: EVENT_ID,
  inspectionId: INSPECTION_ID,
  tripId: TRIP_ID,
  vmmsVehicleId: VEHICLE_ID,
  checklistVersion: 'bms-posttrip-v1',
  completedAt: '2026-12-20T10:00:00.000Z',
  failedItems: [{ itemCode: 'TIRES_VISIBLE_CONDITION', severity: 'CRITICAL', note: 'Flat tire after the trip' }],
};

function setup(enabled: boolean, response: { status: number; error: string | null } = { status: 202, error: null }) {
  const prisma = {
    postTripInspection: { findFirst: jest.fn().mockResolvedValue({ id: INSPECTION_ID }) },
    postTripVmmsOutbox: {
      findMany: jest.fn().mockResolvedValue([{ eventId: EVENT_ID, payload: event }]),
      findUnique: jest.fn().mockResolvedValue({ eventId: EVENT_ID, status: 'PENDING' }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    $queryRaw: jest.fn().mockResolvedValue([{ event_id: EVENT_ID, payload: event, attempts: 0, first_tried_at: null }]),
  };
  const vmms = { send: jest.fn().mockResolvedValue(response) };
  const config = { get: jest.fn().mockReturnValue(enabled) };
  const service = new PostTripVmmsOutboxService(
    prisma as unknown as PrismaService,
    vmms as unknown as VmmsFlowF2Client,
    config as unknown as ConfigService,
  );
  return { service, prisma, vmms, config };
}

describe('PostTripVmmsOutboxService (spec 0085)', () => {
  it('uses the distinct post-trip route and the shared candidate scope', () => {
    expect(FLOW_F2_VMMS_PATH).toBe('/vmms/integrations/bms/post-trip-inspections');
    expect(FLOW_F2_VMMS_SCOPE).toBe('maintenance.inspection-defect.write');
  });

  it('reads only the F.2 flag', () => {
    const { config } = setup(false);
    expect(config.get).toHaveBeenCalledWith('BMS_VMMS_FLOW_F2_ENABLED');
    expect(config.get).not.toHaveBeenCalledWith('BMS_VMMS_FLOW_F_ENABLED');
  });

  it('does not access the outbox or send when the feature flag is disabled', async () => {
    const { service, prisma, vmms } = setup(false);
    await service.flush();
    expect(prisma.postTripVmmsOutbox.findMany).not.toHaveBeenCalled();
    expect(vmms.send).not.toHaveBeenCalled();
  });

  it('promotes only F.2-blocked candidates and records 202 as delivery acceptance only', async () => {
    const { service, prisma, vmms } = setup(true);
    await service.flush(new Date('2026-12-20T11:00:00Z'));
    expect(prisma.postTripVmmsOutbox.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { status: 'BLOCKED', blockReason: 'FLOW_F2_DELIVERY_DISABLED' },
    }));
    expect(prisma.postTripVmmsOutbox.updateMany).toHaveBeenNthCalledWith(1, expect.objectContaining({
      where: { eventId: EVENT_ID, status: 'BLOCKED', blockReason: 'FLOW_F2_DELIVERY_DISABLED' },
      data: expect.objectContaining({ status: 'PENDING', blockReason: null }),
    }));
    expect(vmms.send).toHaveBeenCalledWith(EVENT_ID, event);
    expect(prisma.postTripVmmsOutbox.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: 'DELIVERED', attempts: 1, lastStatusCode: 202, lastError: null }),
    }));
  });

  it('does not send candidates with extra payload fields', async () => {
    const { service, prisma, vmms } = setup(true);
    prisma.postTripVmmsOutbox.findMany.mockResolvedValue([{ eventId: EVENT_ID, payload: { ...event, driverName: 'Not allowed' } }]);
    prisma.$queryRaw.mockResolvedValue([]);
    await service.flush();
    expect(vmms.send).not.toHaveBeenCalled();
    expect(prisma.postTripVmmsOutbox.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: { blockReason: 'INVALID_OR_INCOMPLETE_PAYLOAD' },
    }));
  });

  it.each([
    [503, 'PENDING'], [403, 'PENDING'], [429, 'PENDING'], [0, 'PENDING'], [400, 'FAILED'], [409, 'FAILED'],
  ])('maps a %s response to %s', async (status, expected) => {
    const { service, prisma } = setup(true, { status, error: `HTTP_${status}` });
    await service.flush(new Date('2026-12-20T11:00:00Z'));
    expect(prisma.postTripVmmsOutbox.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: expected, attempts: 1 }),
    }));
  });

  it('retries only a FAILED delivery, and only while the flag is on', async () => {
    const off = setup(false);
    await expect(off.service.retryFailed(BOOKING, INSPECTION_ID)).rejects.toBeInstanceOf(ConflictException);

    const on = setup(true);
    on.prisma.postTripVmmsOutbox.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(on.service.retryFailed(BOOKING, INSPECTION_ID)).rejects.toBeInstanceOf(ConflictException);

    const ok = setup(true);
    await ok.service.retryFailed(BOOKING, INSPECTION_ID);
    expect(ok.prisma.postTripVmmsOutbox.updateMany).toHaveBeenNthCalledWith(1, expect.objectContaining({
      where: { inspectionId: INSPECTION_ID, status: 'FAILED' },
      data: expect.objectContaining({ status: 'PENDING', attempts: 0 }),
    }));
  });
});
