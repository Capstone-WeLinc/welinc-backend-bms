import { BadRequestException, Body, Controller, Get, Param, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { BookingAuthGuard, BmsRoles } from '../booking-auth.guard';
import { BookingService } from './booking.service';
import { bookingPageQuery } from './booking-page';
import { bookingArchivePageQuery } from './booking-archive-page';
import { CreateBookingDto, UpdateBookingDto } from './booking.dto';
import { BookingRouteDto } from './booking-route.dto';
import { BookingRouteService } from './booking-route.service';
import { ApprovalsService } from './approvals.service';

type ActorRequest = Request & { bmsIdentity?: { sub?: string } };
const actor = (request: ActorRequest) => request.bmsIdentity!.sub!;

@Controller('booking')
@UseGuards(BookingAuthGuard)
export class BookingController {
  constructor(private readonly bookings: BookingService, private readonly routes: BookingRouteService, private readonly approvals: ApprovalsService) {}

  @Post('route')
  @BmsRoles('ADMIN', 'CUSTOMER_SUPPORT')
  route(@Body() input: BookingRouteDto) {
    return this.routes.calculateRoute(input.pickupAddress, input.deliveryAddress, input.pickupLandmark, input.deliveryLandmark);
  }

  @Get('truck-rates')
  @BmsRoles('CUSTOMER_SUPPORT')
  truckRates(@Query('location') location: string, @Query('truckTypeId') truckTypeId: string) {
    if (!location?.trim() || !truckTypeId?.trim()) {
      throw new BadRequestException('location and truckTypeId are required');
    }
    return this.bookings.truckRates(location.trim(), truckTypeId.trim());
  }

  @Get()
  @BmsRoles('ADMIN', 'OPERATIONS', 'CUSTOMER_SUPPORT')
  list() { return this.bookings.listActive(); }

  // Spec bms/0033: before `:id`, so "dashboard" is never read as a booking id
  /** Spec bms/0041: one page of the Admin and CS Bookings lists, filtered and counted in the database. Before `:id`. */
  @Get('page')
  @BmsRoles('ADMIN', 'OPERATIONS', 'CUSTOMER_SUPPORT')
  page(@Query() query: Record<string, string | undefined>) { return this.bookings.page(bookingPageQuery(query)); }

  @Get('archive/page')
  @BmsRoles('ADMIN', 'CUSTOMER_SUPPORT')
  archivePage(@Query() query: Record<string, string | undefined>) { return this.bookings.archivePage(bookingArchivePageQuery(query)); }

  @Get('dashboard')
  @BmsRoles('ADMIN', 'CUSTOMER_SUPPORT')
  dashboard() { return this.bookings.dashboard(); }

  // Spec bms/0071: before `:id`
  @Get('duplicates')
  @BmsRoles('ADMIN', 'OPERATIONS', 'CUSTOMER_SUPPORT')
  duplicates() { return this.bookings.duplicates(); }

  @Post(':id/not-duplicate')
  @BmsRoles('CUSTOMER_SUPPORT')
  notDuplicate(@Param('id') id: string, @Body() input: Record<string, unknown>, @Req() request: ActorRequest) {
    return this.bookings.dismissDuplicate(id, input.otherId, actor(request));
  }

  @Get(':id')
  @BmsRoles('ADMIN', 'OPERATIONS', 'CUSTOMER_SUPPORT')
  get(@Param('id') id: string) { return this.bookings.get(id); }

  @Post(':id/change-requests')
  @BmsRoles('CUSTOMER_SUPPORT')
  requestChange(@Param('id') id: string, @Body() input: Record<string, unknown>, @Req() request: ActorRequest) {
    return this.approvals.submitChange(id, input, actor(request));
  }

  /** Spec bms/0067: a booking flagged Needs Reschedule is moved by Customer Support with no approval. Customer Support only. */
  @Post(':id/reschedule-flagged')
  @BmsRoles('CUSTOMER_SUPPORT')
  rescheduleFlagged(@Param('id') id: string, @Body() input: Record<string, unknown>, @Req() request: ActorRequest) {
    return this.approvals.rescheduleFlagged(id, input, actor(request));
  }

  @Post()
  @BmsRoles('ADMIN', 'CUSTOMER_SUPPORT')
  create(@Body() input: CreateBookingDto, @Req() request: ActorRequest) { return this.bookings.create(input, actor(request)); }

  @Put(':id/details')
  @BmsRoles('CUSTOMER_SUPPORT')
  updateDetails(@Param('id') id: string, @Body() input: Record<string, unknown>, @Req() request: ActorRequest) {
    return this.bookings.updateDetails(id, input, actor(request));
  }

  @Put(':id')
  @BmsRoles('ADMIN')
  update(@Param('id') id: string, @Body() input: UpdateBookingDto, @Req() request: ActorRequest) { return this.bookings.update(id, input, actor(request)); }
}
