import { Body, Controller, Get, Headers, Param, Post, Query, UnauthorizedException } from '@nestjs/common';
import { timingSafeEqual } from 'node:crypto';
import { BookingService } from './booking.service';
import { BookingRouteService } from './booking-route.service';

function authenticate(provided: string | undefined) {
  const expected = process.env.BMS_INTERNAL_SERVICE_KEY;
  if (!expected || expected.length < 32 || !provided) throw new UnauthorizedException();
  const left = Buffer.from(provided);
  const right = Buffer.from(expected);
  if (left.length !== right.length || !timingSafeEqual(left, right)) throw new UnauthorizedException();
}

@Controller('internal/booking')
export class InternalBookingController {
  constructor(private readonly bookings: BookingService, private readonly routes: BookingRouteService) {}

  /** Every booking, or (spec bms/0037, the analytics projection) only those changed since an ISO time. */
  @Get()
  list(@Headers('x-bms-service-key') key: string, @Query('since') since?: string) {
    authenticate(key);
    return since === undefined ? this.bookings.list() : this.bookings.changedSince(since);
  }

  /** Spec bms/0032: the bookings behind a page of vehicle availability, by id. */
  @Post('by-ids')
  byIds(@Body() body: { ids?: unknown }, @Headers('x-bms-service-key') key: string) {
    authenticate(key);
    return this.bookings.byIds(body?.ids);
  }

  /** Spec bms/0033: bookings by status within a date range (the scheduling dashboard). */
  @Post('search')
  search(@Body() body: { statuses?: unknown; dateFrom?: unknown; dateTo?: unknown; newestFirst?: unknown }, @Headers('x-bms-service-key') key: string) {
    authenticate(key);
    return this.bookings.search(body);
  }

  /** Flow A changes only currently assigned bookings; retries leave other statuses untouched. */
  @Post('needs-reschedule')
  needsReschedule(@Body() body: { ids?: unknown; causes?: unknown; notify?: unknown }, @Headers('x-bms-service-key') key: string) {
    authenticate(key);
    return this.bookings.markNeedsReschedule(body?.ids, body?.causes, body?.notify === true);
  }

  /** Flow F: flags a defect booking and creates its internal CS notification without customer email. */
  @Post('pre-trip-needs-reschedule')
  preTripNeedsReschedule(
    @Body() body: { bookingId?: unknown; failedInspectionId?: unknown; actorId?: unknown },
    @Headers('x-bms-service-key') key: string,
  ) {
    authenticate(key);
    return this.bookings.markPreTripNeedsReschedule(body?.bookingId, body?.failedInspectionId, body?.actorId);
  }

  @Post('route')
  async route(@Body() body: { pickupAddress?: string; deliveryAddress?: string }, @Headers('x-bms-service-key') key: string) {
    authenticate(key);
    const { distanceKm, durationMin } = await this.routes.calculateRoute(String(body.pickupAddress ?? ''), String(body.deliveryAddress ?? ''));
    return { distanceKm, durationMin };
  }

  @Get(':id/pending-change')
  pendingChange(@Param('id') id: string, @Headers('x-bms-service-key') key: string) {
    authenticate(key);
    return this.bookings.hasPendingChange(id);
  }

  /** Spec bms/0038: the post-service list's filter fields for up to 1000 bookings. */
  @Post('summaries')
  summaries(@Body() body: { ids?: unknown }, @Headers('x-bms-service-key') key: string) {
    authenticate(key);
    return this.bookings.summaries(body?.ids);
  }

  /** Spec bms/0080: the completion service's end-of-day job archives finalized completed bookings. */
  @Post('archive')
  archiveCompleted(@Body() body: { bookings?: unknown }, @Headers('x-bms-service-key') key: string) {
    authenticate(key);
    return this.bookings.archiveCompleted(body?.bookings);
  }

  /** Spec bms/0039: the protective materials catalog (active items), for pricing post-service add-ons. Before `:id`. */
  @Get('protective-materials')
  protectiveMaterials(@Headers('x-bms-service-key') key: string) {
    authenticate(key);
    return this.bookings.protectiveMaterials();
  }

  /** Spec bms/0038: one booking by its alias. */
  @Get('alias/:bookingId')
  byAlias(@Param('bookingId') bookingId: string, @Headers('x-bms-service-key') key: string) {
    authenticate(key);
    return this.bookings.byAlias(bookingId);
  }

  @Get(':id')
  get(@Param('id') id: string, @Headers('x-bms-service-key') key: string) {
    authenticate(key);
    return this.bookings.get(id);
  }

  @Post(':id/commands')
  command(@Param('id') id: string, @Body() body: Record<string, unknown>, @Headers('x-bms-service-key') key: string) {
    authenticate(key);
    return this.bookings.command(id, body);
  }

  @Post(':id/tracking-update')
  trackingUpdate(@Param('id') id: string, @Body() body: { update?: string }, @Headers('x-bms-service-key') key: string) {
    authenticate(key);
    return this.bookings.notifyTrackingUpdate(id, String(body.update ?? ''));
  }
}
