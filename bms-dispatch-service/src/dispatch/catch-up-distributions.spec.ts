import { DispatchService } from './dispatch.service';

describe('job order distribution catch-up', () => {
  const assignedId = '00000000-0000-4000-8000-000000000001';
  const needsRescheduleId = '00000000-0000-4000-8000-000000000002';

  it('repairs only pending orders whose Booking still has an assigned status', async () => {
    const calls: Array<{ sql: TemplateStringsArray; values: unknown[] }> = [];
    const prisma = {
      $queryRaw: jest.fn(async (sql: TemplateStringsArray, ...values: unknown[]) => {
        calls.push({ sql, values });
        return [{ bookingUuid: assignedId }, { bookingUuid: needsRescheduleId }];
      }),
      $executeRaw: jest.fn(async (sql: TemplateStringsArray, ...values: unknown[]) => {
        calls.push({ sql, values });
      }),
    };
    const bookings = {
      byIds: jest.fn(async () => [
        { id: assignedId, status: 'Assigned' },
        { id: needsRescheduleId, status: 'Needs Reschedule' },
      ]),
    };
    const service = new DispatchService(prisma as never, bookings as never, {} as never);

    await (service as unknown as { catchUpDistributions(): Promise<void> }).catchUpDistributions();

    expect(bookings.byIds).toHaveBeenCalledWith([assignedId, needsRescheduleId]);
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
    expect(calls[0].sql.join('?')).toContain('NOT EXISTS (SELECT 1 FROM vmms_work_impacts');
    expect(calls[1].values).toContainEqual([assignedId]);
    expect(calls[1].sql.join('?')).toContain('NOT EXISTS (SELECT 1 FROM vmms_work_impacts');
  });
});
