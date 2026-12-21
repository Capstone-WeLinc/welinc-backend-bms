import { ConflictException, Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ASSERTION_SIGNER, AssertionSigner, ServiceTokenClient, VERIFY_CONFIG, type VerifyConfig } from '../../auth/verify';
import { BookingClient, type BookingRecord } from '../../booking-client.service';

export const TRIP_ELIGIBILITY_SCOPE = 'fleet.trip-eligibility.read';
export const tripEligibilityPath = (vehicleId: string) => `/vmms/fleet/vehicles/${encodeURIComponent(vehicleId)}/trip-eligibility`;
const TIMEOUT_MS = 5_000;

export type RestrictedWindow = { start: string; end: string };
export type TripEligibility =
  | { status: 'disabled' | 'eligible' }
  | { status: 'restricted'; restrictedWindow: RestrictedWindow | null; message: string }
  | { status: 'unverified'; message: string };

const unverified = (why: string): TripEligibility => ({
  status: 'unverified',
  message: `Number coding could not be checked: ${why} Try again before assigning or starting this trip.`,
});

const twelveHour = (value: string) => {
  const [hour, minute] = value.split(':').map(Number);
  return `${hour % 12 || 12}:${String(minute).padStart(2, '0')} ${hour >= 12 ? 'PM' : 'AM'}`;
};

export const restrictedMessage = (window: RestrictedWindow | null) =>
  `Unavailable for this trip — Number Coding${window ? ` (restricted ${twelveHour(window.start)} to ${twelveHour(window.end)})` : ''}. ` +
  'Choose another truck or change the dispatch time.';

/**
 * Spec bms/0083 (suite spec 0025): asks VMMMS whether a truck may make this trip under number coding.
 * VMMMS owns the rule; BMS sends only the trip's date, time, driving minutes and the Makati flag.
 * Off unless BMS_VMMS_TRIP_ELIGIBILITY_ENABLED is "true". When on, anything short of a clear answer blocks.
 */
@Injectable()
export class TripEligibilityService {
  readonly enabled: boolean;
  private readonly gateway: string;
  private readonly tokens: ServiceTokenClient;
  private nowAnswers: { minute: string; failed?: boolean; byVehicle: Map<string, { eligible: boolean; window: RestrictedWindow | null }> } = { minute: '', byVehicle: new Map() };

  constructor(
    config: ConfigService,
    @Inject(VERIFY_CONFIG) verify: VerifyConfig,
    @Inject(ASSERTION_SIGNER) signer: AssertionSigner,
    private readonly bookings: BookingClient,
  ) {
    this.enabled = String(config.get('BMS_VMMS_TRIP_ELIGIBILITY_ENABLED')) === 'true';
    this.gateway = (config.get<string>('SUITE_GATEWAY_INTERNAL_URL') ?? '').replace(/\/+$/, '');
    this.tokens = new ServiceTokenClient({
      tokenUrl: `${verify.internalUrl}/auth/token`,
      signer,
      audience: 'VMMS',
      scope: TRIP_ELIGIBILITY_SCOPE,
    });
  }

  async check(booking: BookingRecord, vehicleId: string | null | undefined, dispatchTime: string | null | undefined): Promise<TripEligibility> {
    // A Subcon trip has no VMMMS truck to check.
    if (!this.enabled || !vehicleId) return { status: 'disabled' };
    const serviceDate = String(booking.date ?? '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(serviceDate) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(dispatchTime ?? '')) {
      return unverified('the service date or dispatch time is missing.');
    }
    const { pickupAddress, deliveryAddress } = booking;
    if (!pickupAddress || !deliveryAddress) return unverified('the pickup or delivery address is missing.');

    let minutes: number;
    try {
      minutes = (await this.bookings.route(pickupAddress, deliveryAddress)).durationMin;
    } catch {
      return unverified('the driving time for this route could not be calculated.');
    }
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) return unverified('the driving time for this route is not usable.');

    const answer = await this.ask(vehicleId, {
      serviceDate,
      dispatchTime,
      estimatedDrivingMinutes: minutes,
      // From the two addresses only: a route that merely passes through Makati is not detected.
      routeIncludesMakati: /\bmakati\b/i.test(`${pickupAddress} | ${deliveryAddress}`),
    });
    if (!answer || answer.vehicleId !== vehicleId || typeof answer.eligible !== 'boolean') return unverified('VMMMS did not answer.');
    if (answer.eligible) return { status: 'eligible' };
    if (answer.reasonCode !== 'NUMBER_CODING') return unverified('VMMMS gave a reason BMS does not know.');
    const window = answer.restrictedWindow as Partial<RestrictedWindow> | null | undefined;
    const restrictedWindow = window && /^\d{2}:\d{2}$/.test(window.start ?? '') && /^\d{2}:\d{2}$/.test(window.end ?? '')
      ? { start: window.start!, end: window.end! }
      : null;
    return { status: 'restricted', restrictedWindow, message: restrictedMessage(restrictedWindow) };
  }

  /**
   * The trucks number coding keeps off the road at this minute, with the window that applies.
   * The question is a one minute trip starting now, outside Makati. A partial list would read as
   * "the rest are free", so any truck without a clear answer fails the whole request.
   */
  async codingNow(vehicleIds: string[], now = new Date()): Promise<Map<string, RestrictedWindow | null>> {
    if (!this.enabled) {
      throw new ServiceUnavailableException({ code: 'ELIGIBILITY_UNVERIFIED', message: 'Number coding checks are turned off.' });
    }
    const serviceDate = now.toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' });
    const dispatchTime = now.toLocaleTimeString('en-GB', { timeZone: 'Asia/Manila', hour: '2-digit', minute: '2-digit' });
    const minute = `${serviceDate} ${dispatchTime}`;
    // The page refreshes every few seconds; one round of questions a minute is enough.
    if (this.nowAnswers.minute !== minute) this.nowAnswers = { minute, byVehicle: new Map() };
    const round = this.nowAnswers;
    const { byVehicle } = round;
    const unchecked = () => new ServiceUnavailableException({ code: 'ELIGIBILITY_UNVERIFIED', message: 'Number coding could not be checked.' });
    // After a failure, wait for the next minute instead of holding every refresh for a timeout.
    if (round.failed) throw unchecked();
    const restricted = new Map<string, RestrictedWindow | null>();
    await Promise.all(vehicleIds.map(async (vehicleId) => {
      let answer = byVehicle.get(vehicleId);
      if (!answer) {
        const reply = await this.ask(vehicleId, { serviceDate, dispatchTime, estimatedDrivingMinutes: 1, routeIncludesMakati: false });
        if (!reply || reply.vehicleId !== vehicleId || typeof reply.eligible !== 'boolean'
          || (!reply.eligible && reply.reasonCode !== 'NUMBER_CODING')) {
          round.failed = true;
          throw unchecked();
        }
        answer = { eligible: reply.eligible, window: (reply.restrictedWindow as RestrictedWindow | null | undefined) ?? null };
        byVehicle.set(vehicleId, answer);
      }
      if (!answer.eligible) restricted.set(vehicleId, answer.window);
    }));
    return restricted;
  }

  /** Throws unless the trip may go ahead. */
  async assertEligible(booking: BookingRecord, vehicleId: string | null | undefined, dispatchTime: string | null | undefined) {
    const result = await this.check(booking, vehicleId, dispatchTime);
    if (result.status === 'restricted') {
      throw new ConflictException({ code: 'NUMBER_CODING', message: result.message, restrictedWindow: result.restrictedWindow });
    }
    if (result.status === 'unverified') {
      throw new ServiceUnavailableException({ code: 'ELIGIBILITY_UNVERIFIED', message: result.message });
    }
  }

  private async ask(vehicleId: string, body: unknown): Promise<Record<string, unknown> | null> {
    if (!this.gateway) return null;
    try {
      const token = await this.tokens.token();
      const response = await fetch(this.gateway + tripEligibilityPath(vehicleId), {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (response.status === 401) this.tokens.drop();
      return response.ok ? ((await response.json()) as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }
}
