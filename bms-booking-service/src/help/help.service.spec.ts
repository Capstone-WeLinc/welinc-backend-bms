import { BadRequestException } from '@nestjs/common';
import { HELP_STEP_IDS, HELP_TIP_IDS } from './help-ids';
import { HelpService } from './help.service';

/** First time help progress (spec bms/0089). */
const userId = '11111111-1111-4111-8111-111111111111';

function setup(row: { welcomeDismissedAt: Date | null; stepsDone: string[]; tipsSeen: string[] } | null = null) {
  const prisma = { helpProgress: { findUnique: jest.fn().mockResolvedValue(row) }, $executeRaw: jest.fn().mockResolvedValue(1) };
  return { prisma, service: new HelpService(prisma as never) };
}

describe('Help progress', () => {
  it('answers an empty progress when the person has no row', async () => {
    const { service } = setup();
    expect(await service.get(userId)).toEqual({ welcomeDismissedAt: null, stepsDone: [], tipsSeen: [] });
  });

  it('answers the stored progress', async () => {
    const dismissed = new Date('2026-12-21T01:00:00Z');
    const { service } = setup({ welcomeDismissedAt: dismissed, stepsDone: ['dashboard'], tipsSeen: ['bookings'] });
    expect(await service.get(userId)).toEqual({ welcomeDismissedAt: dismissed.toISOString(), stepsDone: ['dashboard'], tipsSeen: ['bookings'] });
  });

  it('records one change in one statement', async () => {
    const { prisma, service } = setup();
    await service.change(userId, { tipSeen: 'bookings' });
    await service.change(userId, { stepDone: 'scheduling' });
    await service.change(userId, { dismissWelcome: true });
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(3);
  });

  it.each([{}, null, { dismissWelcome: true, tipSeen: 'bookings' }, { dismissWelcome: false }])('refuses %j: exactly one change', async (body) => {
    const { prisma, service } = setup();
    await expect(service.change(userId, body)).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });

  it('refuses ids it does not know, and a step id used as a tip when it is not one', async () => {
    const { prisma, service } = setup();
    await expect(service.change(userId, { tipSeen: 'nope' })).rejects.toMatchObject({ response: { code: 'UNKNOWN_HELP_ID' } });
    await expect(service.change(userId, { stepDone: 'team' })).rejects.toMatchObject({ response: { code: 'UNKNOWN_HELP_ID' } });
    await expect(service.change(userId, { stepDone: 42 })).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });

  it('keeps every id within the 30 character column', () => {
    for (const id of [...HELP_STEP_IDS, ...HELP_TIP_IDS]) expect(id.length).toBeLessThanOrEqual(30);
  });
});
