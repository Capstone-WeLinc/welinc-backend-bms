import { BadRequestException, ConflictException, Injectable, ServiceUnavailableException } from '@nestjs/common';

export type BookingRecord = {
  id: string; bookingId: string; bookingNo: string; client: string; service: string;
  date: string; status: string; version: number; amount: string | number | null;
  operationalHold?: boolean; paymentHold?: boolean; permitRequired?: boolean; rescheduleApprovalRequired?: boolean;
  pickupAddress: string | null; deliveryAddress: string | null; preferredTime: string | null;
  // Read by the team member job order cards (spec bms/0022); the booking service sends the full row.
  contact?: string | null; pickupLandmark?: string | null; deliveryLandmark?: string | null;
  estimatedItems?: number | null; itemDetails?: string | null; specialInstructions?: string | null;
  hasInsurance?: boolean; requestedPaymentMethod?: string | null; downpayment?: string | number | null;
  additionalServicesAvailed?: unknown;
};
export type BookingSummary = { id: string; bookingId: string; bookingNo: string | null; client: string; date: string; status: string; createdAt: string };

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
    if (!response.ok) {
      const text = await response.text();
      let message = text;
      try {
        const body = JSON.parse(text) as { message?: unknown };
        if (typeof body.message === 'string') message = body.message;
      } catch { /* Preserve a plain-text upstream response. */ }
      message = message.slice(0, 500);
      if (response.status === 400) throw new BadRequestException(message || 'Booking service rejected the request');
      if (response.status === 409) throw new ConflictException(message || 'Booking service reported a conflict');
      throw new ServiceUnavailableException(`Booking service returned ${response.status}${message ? `: ${message}` : ''}`);
    }
    return response.json() as Promise<T>;
  }

  list() { return this.request<BookingRecord[]>('/internal/booking'); }
  /** Spec bms/0033: bookings by status within a service date range (a range end is required). */
  /** Spec bms/0042: `dateTo` may be left out for open statuses; `newestFirst` lists them as GET /booking does. */
  search(input: { statuses: string[]; dateFrom?: string; dateTo?: string; newestFirst?: boolean }) {
    return this.request<BookingRecord[]>('/internal/booking/search', 'POST', input);
  }
  /** Spec bms/0032: only these bookings, in batches the booking service accepts. */
  async byIds(ids: string[]): Promise<BookingRecord[]> {
    const unique = [...new Set(ids)];
    const batches: string[][] = [];
    for (let start = 0; start < unique.length; start += 500) batches.push(unique.slice(start, start + 500));
    const answers = await Promise.all(batches.map((batch) => this.request<BookingRecord[]>('/internal/booking/by-ids', 'POST', { ids: batch })));
    return answers.flat();
  }
  /** `causes` (spec bms/0067): why each booking's truck is out, so the customer's email can say so. */
  async markNeedsReschedule(ids: string[], causes: Record<string, string> = {}) {
    const unique = [...new Set(ids)];
    for (let start = 0; start < unique.length; start += 500) {
      const batch = unique.slice(start, start + 500);
      await this.request<{ updated: number }>('/internal/booking/needs-reschedule', 'POST', {
        ids: batch, causes: Object.fromEntries(batch.filter((id) => causes[id]).map((id) => [id, causes[id]])),
      });
    }
  }
  /** Flow F Operations handoff: flag the booking and notify CS without customer email. */
  markPreTripNeedsReschedule(bookingId: string, failedInspectionId: string, actorId: string) {
    return this.request<{ updated: boolean; bookingNo: string; status: string }>(
      '/internal/booking/pre-trip-needs-reschedule',
      'POST',
      { bookingId, failedInspectionId, actorId },
    );
  }
  /** Spec bms/0042: booking number, client, date and status of many bookings (newest first), 500 at a time. */
  async summaries(ids: string[]): Promise<BookingSummary[]> {
    const unique = [...new Set(ids)];
    const batches: string[][] = [];
    for (let start = 0; start < unique.length; start += 500) batches.push(unique.slice(start, start + 500));
    return (await Promise.all(batches.map((batch) => this.request<BookingSummary[]>('/internal/booking/summaries', 'POST', { ids: batch })))).flat();
  }
    pendingChange(id: string) { return this.request<{ pending: boolean }>(`/internal/booking/${encodeURIComponent(id)}/pending-change`); }
  get(id: string) { return this.request<BookingRecord>(`/internal/booking/${encodeURIComponent(id)}`); }
  route(pickupAddress: string, deliveryAddress: string) {
    return this.request<{ durationMin: number }>('/internal/booking/route', 'POST', { pickupAddress, deliveryAddress });
  }
  command(id: string, body: Record<string, unknown>) {
    return this.request<{ applied: boolean; duplicate: boolean; version: number; status: string }>(
      `/internal/booking/${encodeURIComponent(id)}/commands`, 'POST', body);
  }
}
