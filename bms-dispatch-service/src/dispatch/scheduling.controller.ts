import { BadRequestException, Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { BmsRoles, DispatchAuthGuard } from '../dispatch-auth.guard';
import { DispatchService } from './dispatch.service';
import { MaintenanceService } from '../integrations/vmms/maintenance.service';
import { ScheduleFeedService } from '../integrations/vmms/schedule-feed.service';

@Controller('scheduling')
@UseGuards(DispatchAuthGuard)
@BmsRoles('ADMIN', 'OPERATIONS')
export class SchedulingController {
  constructor(private readonly dispatch: DispatchService, private readonly maintenance: MaintenanceService, private readonly feed: ScheduleFeedService) {}

  @Get()
  list() { return this.dispatch.schedules(); }

  // Spec bms/0033: before `:id`, so "dashboard" is never read as a booking id
  @Get('dashboard')
  dashboard() { return this.dispatch.schedulingDashboard(); }

  // Spec bms/0072: also before `:id`
  @Get('maintenance-blocks')
  maintenanceBlocks() { return this.maintenance.blocks(); }

  @Get('maintenance-reviews')
  maintenanceReviews() { return this.feed.reviews(); }

  @Post('maintenance-reviews/:reviewId/approve') @HttpCode(200)
  approveMaintenance(@Param('reviewId', ParseUUIDPipe) id: string, @Req() request: Request & { bmsIdentity?: { sub?: string } }) {
    return this.feed.decide(id, 'CONFIRMED', request.bmsIdentity?.sub ?? '');
  }

  @Post('maintenance-reviews/:reviewId/reject') @HttpCode(200)
  rejectMaintenance(@Param('reviewId', ParseUUIDPipe) id: string, @Body() body: { reason?: unknown }, @Req() request: Request & { bmsIdentity?: { sub?: string } }) {
    const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';
    if (!reason || reason.length > 300) throw new BadRequestException('Give a reason of up to 300 characters');
    return this.feed.decide(id, 'REJECTED', request.bmsIdentity?.sub ?? '', reason);
  }

  @Get(':id')
  get(@Param('id') id: string) { return this.dispatch.schedule(id); }

  @Get(':id/trip-eligibility')
  tripEligibility(@Param('id') id: string, @Query('vehicleId') vehicleId = '', @Query('dispatchTime') dispatchTime = '') {
    return this.dispatch.tripEligibility(id, vehicleId, dispatchTime);
  }

  @Get(':id/resource-timing')
  resourceTiming(@Param('id') id: string) { return this.dispatch.resourceTiming(id); }

  @Put(':id/assign')
  @BmsRoles('OPERATIONS')
  assign(@Param('id') id: string, @Body() body: Record<string, unknown>, @Req() request: Request & { user?: { sub?: string } }) {
    return this.dispatch.assign(id, body, request.user?.sub ?? '');
  }

  /** Spec bms/0056 amendment: swap only the truck of a booking flagged Needs Reschedule. Operations only. */
  @Put(':id/replace-vehicle')
  @BmsRoles('OPERATIONS')
  replaceVehicle(@Param('id') id: string, @Body() body: Record<string, unknown>, @Req() request: Request & { user?: { sub?: string } }) {
    return this.dispatch.replaceFlaggedVehicle(id, body, request.user?.sub ?? '');
  }
}
