import { ConflictException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';

export type BookingRecord = {
  id: string; bookingId: string; bookingNo: string; client: string; service: string;
  date: string; status: string; version: number; amount: string | number | null;
  address?: string | null;
  pickupAddress?: string | null; deliveryAddress?: string | null;
  pickupLandmark?: string | null; deliveryLandmark?: string | null;
  downpayment?: string | number | null;
  protectiveMaterials: string[];
  requestedPaymentMethod?: string | null;
};

export type BookingSummary = { id: string; bookingId: string; bookingNo: string | null; client: string; date: string; status: string; createdAt: string };

/** Spec bms/0063: at most this many batches are with the booking service at once (staging's pool is 5). */
export const BOOKING_BATCHES_AT_ONCE = 3;

/** Spec bms/0063: runs one call per batch, a few at a time, and returns the answers in batch order. */
async function inBatches<T>(batches: string[][], call: (batch: string[]) => Promise<T[]>): Promise<T[]> {
  const answers: T[][] = new Array(batches.length);
  let next = 0;
  const worker = async () => {
    while (next < batches.length) {
      const index = next++;
      answers[index] = await call(batches[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(BOOKING_BATCHES_AT_ONCE, batches.length) }, worker));
  return answers.flat();
}

@Injectable()
export class BookingClient {
  private async request<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
    const key = process.env.BMS_INTERNAL_SERVICE_KEY;
    if (!key || key.length < 32) throw new ServiceUnavailableException('Internal service identity is not configured');
    const root = process.env.BOOKING_API_URL || 'http://127.0.0.1:3021';
    let response: Response;
    try {
      response = await fetch(new URL(path, root), {
        method, headers: { 'x-bms-service-key': key, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(8000),
      });
    } catch { throw new ServiceUnavailableException('Booking service unavailable'); }
    if (response.status === 409) throw new ConflictException(await response.text());
    if (response.status === 404) throw new NotFoundException('Booking not found');
    if (!response.ok) {
      // Spec bms/0063: keep booking's own reason, so the page's error says why (as dispatch's client does)
      const text = await response.text().catch(() => '');
      let message = text;
      try {
        const answer = JSON.parse(text) as { message?: unknown };
        if (typeof answer.message === 'string') message = answer.message;
      } catch { /* a plain-text upstream answer is kept as it is */ }
      message = message.slice(0, 300);
      throw new ServiceUnavailableException(`Booking service returned ${response.status}${message ? `: ${message}` : ''}`);
    }
    return response.json() as Promise<T>;
  }

  list() { return this.request<BookingRecord[]>('/internal/booking'); }
  /** Spec bms/0033: only these bookings, in batches the booking service accepts. */
  async byIds(ids: string[]): Promise<BookingRecord[]> {
    const unique = [...new Set(ids)];
    const batches: string[][] = [];
    for (let start = 0; start < unique.length; start += 500) batches.push(unique.slice(start, start + 500));
    return inBatches(batches, (batch) => this.request<BookingRecord[]>('/internal/booking/by-ids', 'POST', { ids: batch }));
  }
  get(id: string) { return this.request<BookingRecord>(`/internal/booking/${encodeURIComponent(id)}`); }
  async resolve(idOrAlias: string) {
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrAlias)) return this.get(idOrAlias);
    // Spec bms/0038: one lookup by alias, not every booking (a 404 still answers "Booking not found")
    return this.request<BookingRecord>(`/internal/booking/alias/${encodeURIComponent(idOrAlias)}`);
  }
  /** Spec bms/0038: the post-service list's filter fields (alias, number, client, date, status), newest first. */
  async summaries(ids: string[]): Promise<BookingSummary[]> {
    const unique = [...new Set(ids)];
    const batches: string[][] = [];
    for (let start = 0; start < unique.length; start += 500) batches.push(unique.slice(start, start + 500));
    const rows = await inBatches(batches, (batch) => this.request<BookingSummary[]>('/internal/booking/summaries', 'POST', { ids: batch }));
    return rows.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  }
  /** Spec bms/0039: the protective materials catalog's active items and prices, for post-service add-ons. */
  protectiveMaterials() { return this.request<{ name: string; price: number }[]>('/internal/booking/protective-materials'); }
  route(pickupAddress: string, deliveryAddress: string) {
    return this.request<{ distanceKm: number; durationMin: number }>('/internal/booking/route', 'POST', {
      pickupAddress,
      deliveryAddress,
    });
  }
  command(id: string, body: Record<string, unknown>) {
    return this.request<{ applied: boolean; duplicate: boolean; version: number; status: string }>(
      `/internal/booking/${encodeURIComponent(id)}/commands`, 'POST', body);
  }
}
