import { BookingClient, BOOKING_BATCHES_AT_ONCE } from './booking-client.service';

// covers: spec bms/0063 (booking is asked a few batches at a time, and its own reason is kept)
describe('booking client under load', () => {
  const original = global.fetch;
  const ids = (count: number) => Array.from({ length: count }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
  beforeEach(() => { process.env.BMS_INTERNAL_SERVICE_KEY = 'k'.repeat(40); });
  afterAll(() => { global.fetch = original; });

  it('never has more than the allowed batches with booking at once, and keeps the order', async () => {
    let active = 0;
    let peak = 0;
    global.fetch = jest.fn(async (_url: URL | string, init?: RequestInit) => {
      const batch = JSON.parse(String(init?.body)).ids as string[];
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return new Response(JSON.stringify(batch.map((id) => ({ id, bookingId: id, bookingNo: null, client: 'c', date: '2026-12-01', status: 'Completed', createdAt: '2026-12-01T00:00:00Z' }))), { status: 200 });
    }) as typeof fetch;
    const rows = await new BookingClient().summaries(ids(7485));
    expect(global.fetch).toHaveBeenCalledTimes(15);
    expect(peak).toBeLessThanOrEqual(BOOKING_BATCHES_AT_ONCE);
    expect(rows).toHaveLength(7485);
    const full = await new BookingClient().byIds(ids(1200));
    expect(full.map((row) => row.id)).toEqual(ids(1200));
  });

  it('says why booking failed, from its JSON message or its plain text', async () => {
    global.fetch = jest.fn(async () => new Response(JSON.stringify({ message: 'timeout exceeded when trying to connect' }), { status: 500 })) as typeof fetch;
    await expect(new BookingClient().summaries(ids(1))).rejects.toThrow('Booking service returned 500: timeout exceeded when trying to connect');
    global.fetch = jest.fn(async () => new Response('upstream down', { status: 502 })) as typeof fetch;
    await expect(new BookingClient().byIds(ids(1))).rejects.toThrow('Booking service returned 502: upstream down');
    global.fetch = jest.fn(async () => new Response('', { status: 500 })) as typeof fetch;
    await expect(new BookingClient().summaries(ids(1))).rejects.toThrow(/^Booking service returned 500$/);
  });
});
