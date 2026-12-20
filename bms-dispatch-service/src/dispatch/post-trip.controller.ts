import { Body, Controller, Get, Param, Post, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { BmsRoles, DispatchAuthGuard } from '../dispatch-auth.guard';
import { PostTripVmmsOutboxService } from '../integrations/vmms/post-trip-vmms-outbox.service';
import { PostTripService } from './post-trip.service';

type IdentityRequest = Request & { bmsIdentity?: { sub?: string; role?: string } };

// Spec bms/0085.
@Controller('job-order')
@UseGuards(DispatchAuthGuard)
export class PostTripController {
  constructor(
    private readonly postTrip: PostTripService,
    private readonly vmmsOutbox: PostTripVmmsOutboxService,
  ) {}

  @Get('mine/:bookingUuid/post-trip-checklist')
  @BmsRoles('DRIVER')
  checklist(@Param('bookingUuid') bookingUuid: string, @Req() request: IdentityRequest) {
    return this.postTrip.checklist(bookingUuid, { userId: request.bmsIdentity?.sub ?? '', role: 'DRIVER' });
  }

  @Post('mine/:bookingUuid/post-trip-inspections')
  @BmsRoles('DRIVER')
  submit(@Param('bookingUuid') bookingUuid: string, @Body() body: unknown, @Req() request: IdentityRequest) {
    return this.postTrip.submit(bookingUuid, { userId: request.bmsIdentity?.sub ?? '', role: 'DRIVER' }, body);
  }

  @Get(':bookingUuid/post-trip')
  @BmsRoles('ADMIN', 'OPERATIONS')
  review(@Param('bookingUuid') bookingUuid: string) {
    return this.postTrip.review(bookingUuid);
  }

  @Post('post-trip-holds/:holdId/clear')
  @BmsRoles('ADMIN', 'OPERATIONS')
  clearHold(@Param('holdId') holdId: string, @Body() body: unknown, @Req() request: IdentityRequest) {
    return this.postTrip.clearHold(holdId, { userId: request.bmsIdentity?.sub ?? '', role: request.bmsIdentity?.role ?? '' }, body);
  }

  @Post(':bookingUuid/post-trip-inspections/:inspectionId/retry-vmms-handoff')
  @BmsRoles('ADMIN')
  retryVmmsHandoff(@Param('bookingUuid') bookingUuid: string, @Param('inspectionId') inspectionId: string) {
    return this.vmmsOutbox.retryFailed(bookingUuid, inspectionId);
  }
}
