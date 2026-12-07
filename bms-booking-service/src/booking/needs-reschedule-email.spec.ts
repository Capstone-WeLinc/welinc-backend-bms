import { CustomerNotificationService, truckProblemWording } from './customer-notification.service';

// Spec bms/0067: the email for a booking whose truck is out.

describe('Needs Reschedule customer email', () => {
  const booking = { id: 'b1', bookingNo: 'BK-0001', client: 'Ana', email: 'ana@example.com', date: '2026-12-10' };
  const sent = async (cause: string | null) => {
    const service = new CustomerNotificationService({} as never);
    const send = jest.spyOn(service as never, 'send' as never).mockResolvedValue(undefined as never);
    await service.sendNeedsReschedule(booking, cause);
    return send.mock.calls[0] as unknown as [unknown, { subject: string; paragraphs: string[]; nextStep: string }, string];
  };

  it('names the cause in plain words', () => {
    expect(truckProblemWording('UNDER_REPAIR')).toBe('under repair');
    expect(truckProblemWording('UNDER_MAINTENANCE')).toBe('under maintenance');
    for (const other of [undefined, null, '', 'RETIRED', 'DELETED']) expect(truckProblemWording(other)).toBe('unavailable');
  });

  it('asks the customer to reply with dates and gives no repair detail', async () => {
    const [, content] = await sent('UNDER_REPAIR');
    expect(content.subject).toBe('We need to reschedule your booking (BK-0001)');
    expect(content.paragraphs[0]).toContain('is under repair');
    expect(content.nextStep).toContain('reply to this email');
    expect(JSON.stringify(content)).not.toMatch(/REP-|ticket|cost|plate/i);
  });
});
