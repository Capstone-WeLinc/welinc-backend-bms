import { Injectable, ServiceUnavailableException } from '@nestjs/common';

/** The only fields dispatch reads from a work outcome. */
export type SubmittedWork = { bookingUuid: string; submittedAt: string | null };

/** The completion service accepts this many bookings in one call. */
const BATCH = 1000;

@Injectable()
export class CompletionClient {
  /** When each booking's driver submitted the post service form, from completion's read model. */
  async submittedWork(bookingUuids: string[]): Promise<SubmittedWork[]> {
    const key = process.env.BMS_INTERNAL_SERVICE_KEY;
    if (!key || key.length < 32) throw new ServiceUnavailableException('Internal service identity is not configured');
    const root = process.env.COMPLETION_API_URL || 'http://127.0.0.1:3023';
    const work: SubmittedWork[] = [];
    try {
      for (let start = 0; start < bookingUuids.length; start += BATCH) {
        const response = await fetch(new URL('/internal/completion/read-model/by-bookings', root), {
          method: 'POST', headers: { 'x-bms-service-key': key, 'content-type': 'application/json' },
          body: JSON.stringify({ bookingUuids: bookingUuids.slice(start, start + BATCH) }), signal: AbortSignal.timeout(8000),
        });
        if (!response.ok) throw new Error('Completion read unavailable');
        const body = await response.json() as { work?: unknown };
        if (!Array.isArray(body.work)) throw new Error('Invalid completion response');
        work.push(...(body.work as SubmittedWork[]));
      }
    } catch { throw new ServiceUnavailableException('Completion service unavailable'); }
    return work;
  }
}
