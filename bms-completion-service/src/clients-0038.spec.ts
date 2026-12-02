import { BookingClient } from './booking-client.service';
import { DispatchClient } from './dispatch-client.service';

// covers: spec bms/0038 (completion asks booking for one alias, and dispatch in batches)
describe('completion clients', () => {
  const original = global.fetch;
  const calls: { url: string; body?: unknown }[] = [];
  beforeEach(() => {
    process.env.BMS_INTERNAL_SERVICE_KEY = 'k'.repeat(40);
    calls.length = 0;
    global.fetch = jest.fn(async (url: URL | string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url: String(url), body });
      const answer = String(url).includes('post-service-ready') ? { bookingUuids: body?.bookingUuids ?? [] } : { id: 'b1', bookingId: 'WL-1' };
      return new Response(JSON.stringify(answer), { status: 200 });
    }) as typeof fetch;
  });
  afterAll(() => { global.fetch = original; });

  it('resolves an alias with one lookup, never the whole booking list', async () => {
    await new BookingClient().resolve('WL-1');
    expect(calls.map((call) => call.url.replace(/^https?:\/\/[^/]+/, ''))).toEqual(['/internal/booking/alias/WL-1']);
  });

  it('checks more than 1000 bookings with dispatch 1000 at a time', async () => {
    const ids = Array.from({ length: 2500 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    const ready = await new DispatchClient().postServiceReadyBookingUuids(ids);
    expect(calls.map((call) => (call.body as { bookingUuids: string[] }).bookingUuids.length)).toEqual([1000, 1000, 500]);
    expect(ready).toHaveLength(2500);
  });
});
