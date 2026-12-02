import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { InternalCompletionController } from './internal-completion.controller';

/* Spec bms/0045: the demo seed asks which bookings have work or payments someone touched. */

const KEY = 'k'.repeat(40);
const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const row = (n: number) => `10000000-0000-4000-8000-00000000000${n}`;
const made = new Date('2026-11-01T01:00:00Z'), later = new Date('2026-11-02T01:00:00Z');

function controller() {
  const work = (n: number, updatedAt = made) => ({ bookingUuid: id(n), createdAt: made, updatedAt });
  const prisma = {
    workOutcome: { findMany: async () => [work(1), work(2, later), work(3), work(4), work(5), work(6), work(7)] },
    collection: { findMany: async () => [1, 4, 5, 7].map((n) => ({ id: row(n), bookingUuid: id(n) })) },
    refundRequest: { findMany: async () => [{ id: row(6), bookingUuid: id(6) }] },
    refund: { findMany: async () => [{ id: row(9), collectionId: row(7) }] },
    approvalAuditEvent: { findMany: async () => [{ id: row(1), itemId: row(1) }, { id: row(8), itemId: row(4) }] },
    demoSeedRecord: { findMany: async () => [
      ...[1, 2, 4, 5, 6, 7].map((n) => ({ tableName: 'work_outcomes', recordId: id(n) })),
      ...[1, 4, 7].map((n) => ({ tableName: 'collections', recordId: row(n) })),
      { tableName: 'approval_audit_events', recordId: row(1) },
    ] },
  };
  return new InternalCompletionController(prisma as never, {} as never);
}

describe('POST /internal/completion/demo-edited', () => {
  beforeEach(() => { process.env.BMS_INTERNAL_SERVICE_KEY = KEY; });

  it('names bookings with an edited or added work record, payment, decision, refund request or refund', async () => {
    const { bookingUuids } = await controller().demoEdited({ bookingUuids: [1, 2, 3, 4, 5, 6, 7].map(id) }, KEY);
    expect(bookingUuids.sort()).toEqual([2, 3, 4, 5, 6, 7].map(id));
  });

  it('needs the service key and up to 1000 booking ids', async () => {
    await expect(controller().demoEdited({ bookingUuids: [] }, 'wrong')).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(controller().demoEdited({ bookingUuids: 'x' }, KEY)).rejects.toBeInstanceOf(BadRequestException);
  });
});
