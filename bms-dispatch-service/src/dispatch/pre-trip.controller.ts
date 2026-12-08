import { Body, Controller, Get, Param, Post, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { BmsRoles, DispatchAuthGuard } from '../dispatch-auth.guard';
import { PreTripVmmsOutboxService } from '../integrations/vmms/pre-trip-vmms-outbox.service';
import { PreTripService } from './pre-trip.service';

type IdentityRequest = Request & { bmsIdentity?: { sub?: string; role?: string } };

@Controller('job-order')
@UseGuards(DispatchAuthGuard)
export class PreTripController {
  constructor(
    private readonly preTrip: PreTripService,
    private readonly vmmsOutbox: PreTripVmmsOutboxService,
  ) {}

  @Get('mine/:bookingUuid/pre-trip-checklist')
  @BmsRoles('DRIVER')
  checklist(@Param('bookingUuid') bookingUuid: string, @Req() request: IdentityRequest) {
    return this.preTrip.checklist(bookingUuid, { userId: request.bmsIdentity?.sub ?? '', role: 'DRIVER' });
  }

  @Post('mine/:bookingUuid/pre-trip-inspections')
  @BmsRoles('DRIVER')
  submit(
    @Param('bookingUuid') bookingUuid: string,
    @Body() body: unknown,
    @Req() request: IdentityRequest,
  ) {
    return this.preTrip.submit(bookingUuid, { userId: request.bmsIdentity?.sub ?? '', role: 'DRIVER' }, body);
  }

  @Post('mine/:bookingUuid/start-trip')
  @BmsRoles('DRIVER')
  start(@Param('bookingUuid') bookingUuid: string, @Body() body: unknown, @Req() request: IdentityRequest) {
    return this.preTrip.start(bookingUuid, { userId: request.bmsIdentity?.sub ?? '', role: 'DRIVER' }, body);
  }

  @Get(':bookingUuid/pre-trip-inspections')
  @BmsRoles('ADMIN', 'OPERATIONS')
  review(@Param('bookingUuid') bookingUuid: string) {
    return this.preTrip.review(bookingUuid);
  }

  @Post(':bookingUuid/pre-trip-inspections/:failedInspectionId/request-cs-follow-up')
  @BmsRoles('ADMIN', 'OPERATIONS')
  requestCsFollowUp(
    @Param('bookingUuid') bookingUuid: string,
    @Param('failedInspectionId') failedInspectionId: string,
    @Body() body: unknown,
    @Req() request: IdentityRequest,
  ) {
    return this.preTrip.requestCsFollowUp(bookingUuid, failedInspectionId, {
      userId: request.bmsIdentity?.sub ?? '',
      role: request.bmsIdentity?.role ?? '',
    }, body);
  }

  @Post(':bookingUuid/pre-trip-inspections/:failedInspectionId/clear-hold')
  @BmsRoles('ADMIN', 'OPERATIONS')
  clearHold(
    @Param('bookingUuid') bookingUuid: string,
    @Param('failedInspectionId') failedInspectionId: string,
    @Body() body: unknown,
    @Req() request: IdentityRequest,
  ) {
    return this.preTrip.clearHold(bookingUuid, failedInspectionId, { userId: request.bmsIdentity?.sub ?? '', role: request.bmsIdentity?.role ?? '' }, body);
  }

  @Post(':bookingUuid/pre-trip-inspections/:failedInspectionId/retry-vmms-handoff')
  @BmsRoles('ADMIN')
  retryVmmsHandoff(
    @Param('bookingUuid') bookingUuid: string,
    @Param('failedInspectionId') failedInspectionId: string,
  ) {
    return this.vmmsOutbox.retryFailed(bookingUuid, failedInspectionId);
  }
}
