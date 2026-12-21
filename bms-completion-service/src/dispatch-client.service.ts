import { Injectable, ServiceUnavailableException } from '@nestjs/common';

export type DispatchSnapshot = { garage: string; deliveryType: string; plateNumber: string; assignedTeam: string };
export type DispatchTripContext = { tripId: string; vmmsVehicleId: string };

@Injectable()
export class DispatchClient {
  /** `only` asks about just those bookings (spec bms/0033), so the whole history isn't sent back. */
  async postServiceReadyBookingUuids(only?: string[]): Promise<string[]> {
    if (only && !only.length) return [];
    // Spec bms/0038: dispatch checks at most 1000 bookings per call
    if (only && only.length > 1000) {
      const batches: string[][] = [];
      for (let start = 0; start < only.length; start += 1000) batches.push(only.slice(start, start + 1000));
      return (await Promise.all(batches.map((batch) => this.postServiceReadyBookingUuids(batch)))).flat();
    }
    const key = process.env.BMS_INTERNAL_SERVICE_KEY;
    if (!key || key.length < 32) throw new ServiceUnavailableException('Internal service identity is not configured');
    const root = process.env.DISPATCH_API_URL || 'http://127.0.0.1:3022';
    try {
      const response = await fetch(new URL('/internal/dispatch/post-service-ready', root), only ? {
        method: 'POST', headers: { 'x-bms-service-key': key, 'content-type': 'application/json' },
        body: JSON.stringify({ bookingUuids: only }), signal: AbortSignal.timeout(8000),
      } : {
        headers: { 'x-bms-service-key': key }, signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new Error('Dispatch readiness unavailable');
      const body = await response.json() as { bookingUuids?: unknown };
      if (!Array.isArray(body.bookingUuids) || body.bookingUuids.some((id) => typeof id !== 'string')) throw new Error('Invalid dispatch readiness response');
      return body.bookingUuids;
    } catch { throw new ServiceUnavailableException('Dispatch readiness unavailable'); }
  }

  /** The bookings this login is the assigned driver of (spec bms/0022). */
  async driverBookingUuids(userId: string): Promise<string[]> {
    const key = process.env.BMS_INTERNAL_SERVICE_KEY;
    if (!key || key.length < 32) throw new ServiceUnavailableException('Internal service identity is not configured');
    const root = process.env.DISPATCH_API_URL || 'http://127.0.0.1:3022';
    try {
      const response = await fetch(new URL(`/internal/dispatch/team-bookings?userId=${encodeURIComponent(userId)}`, root), {
        headers: { 'x-bms-service-key': key }, signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new Error('Dispatch team bookings unavailable');
      const body = await response.json() as { driver?: unknown };
      if (!Array.isArray(body.driver) || body.driver.some((id) => typeof id !== 'string')) throw new Error('Invalid team bookings response');
      return body.driver;
    } catch { throw new ServiceUnavailableException('Dispatch assignment check unavailable'); }
  }

  /** The existing VMMMS-sourced vehicle ID on a confirmed dispatch assignment, if any. */
  async assignedVehicleId(bookingUuid: string): Promise<string | null> {
    const key = process.env.BMS_INTERNAL_SERVICE_KEY;
    if (!key || key.length < 32) throw new ServiceUnavailableException('Internal service identity is not configured');
    const root = process.env.DISPATCH_API_URL || 'http://127.0.0.1:3022';
    try {
      const response = await fetch(new URL(`/internal/dispatch/assignments/${encodeURIComponent(bookingUuid)}`, root), {
        headers: { 'x-bms-service-key': key }, signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new Error('Dispatch assignment unavailable');
      const body = await response.json() as { item?: { vehicleId?: unknown } | null };
      if (!body.item || typeof body.item !== 'object' || !('vehicleId' in body.item)) {
        throw new Error('Invalid dispatch assignment response');
      }
      if (body.item.vehicleId === null) return null;
      if (typeof body.item.vehicleId !== 'string' || !body.item.vehicleId) throw new Error('Invalid dispatch assignment response');
      return body.item.vehicleId;
    } catch { throw new ServiceUnavailableException('Dispatch assignment unavailable'); }
  }

  async tripContext(bookingUuid: string): Promise<DispatchTripContext | null> {
    const key = process.env.BMS_INTERNAL_SERVICE_KEY;
    if (!key || key.length < 32) throw new ServiceUnavailableException('Internal service identity is not configured');
    const root = process.env.DISPATCH_API_URL || 'http://127.0.0.1:3022';
    try {
      const response = await fetch(new URL(`/internal/dispatch/trip-context/${encodeURIComponent(bookingUuid)}`, root), {
        headers: { 'x-bms-service-key': key }, signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new Error('Dispatch trip context unavailable');
      const body = await response.json() as { item?: unknown };
      if (body.item === null) return null;
      if (!body.item || typeof body.item !== 'object') throw new Error('Invalid dispatch trip context response');
      const item = body.item as Record<string, unknown>;
      if (typeof item.tripId !== 'string' || typeof item.vmmsVehicleId !== 'string') {
        throw new Error('Invalid dispatch trip context response');
      }
      return { tripId: item.tripId, vmmsVehicleId: item.vmmsVehicleId };
    } catch {
      throw new ServiceUnavailableException('Dispatch trip context unavailable');
    }
  }

  async snapshot(bookingUuid: string): Promise<DispatchSnapshot> {
    const key = process.env.BMS_INTERNAL_SERVICE_KEY;
    if (!key || key.length < 32) throw new ServiceUnavailableException('Internal service identity is not configured');
    const root = process.env.DISPATCH_API_URL || 'http://127.0.0.1:3022';
    try {
      const [assignment, order] = await Promise.all(['assignments', 'job-orders'].map((kind) => fetch(
        new URL(`/internal/dispatch/${kind}/${encodeURIComponent(bookingUuid)}`, root),
        { headers: { 'x-bms-service-key': key }, signal: AbortSignal.timeout(8000) },
      )));
      if (!assignment.ok || !order.ok) throw new Error('Dispatch read unavailable');
      const [assignmentBody, orderBody] = await Promise.all([assignment.json(), order.json()]);
      const a = assignmentBody.item;
      const o = orderBody.item;
      return {
        garage: String(a?.garage ?? 'Unassigned'),
        deliveryType: String(a?.deliveryType ?? 'Inhouse'),
        plateNumber: String(o?.truck ?? 'N/A'),
        assignedTeam: String(o?.team ?? 'Unassigned'),
      };
    } catch { throw new ServiceUnavailableException('Dispatch details unavailable; retry collection entry'); }
  }
}
