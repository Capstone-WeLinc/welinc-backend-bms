import { Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { BmsRoles, DispatchAuthGuard } from '../dispatch-auth.guard';
import { DispatchService } from './dispatch.service';
import { VmmsFlowAService } from '../integrations/vmms/vmms-flow-a.service';

@Controller('dispatch')
@UseGuards(DispatchAuthGuard)
@BmsRoles('ADMIN', 'OPERATIONS')
export class DispatchController {
  constructor(private readonly dispatch: DispatchService, private readonly flowA: VmmsFlowAService) {}

  @Get('vmms-impacts')
  @BmsRoles('ADMIN', 'OPERATIONS', 'CUSTOMER_SUPPORT')
  vmmsImpacts(@Query('bookingUuids') bookingUuids = '') {
    return this.dispatch.vmmsImpacts(bookingUuids ? bookingUuids.split(',') : []);
  }

  @Get('vmms-reconciliation')
  @BmsRoles('ADMIN')
  vmmsReconciliation() {
    return this.flowA.reconciliationState();
  }

  /** Optional `from`/`to` (YYYY-MM-DD) limit it to those service dates (spec bms/0034, the demand forecast). */
  @Get('assignments')
  assignments(@Query('from') from?: string, @Query('to') to?: string) { return this.dispatch.assignments(from, to); }

  @Get('assignments/:bookingUuid')
  assignment(@Param('bookingUuid') bookingUuid: string) { return this.dispatch.assignment(bookingUuid); }

  @Post('assignments/:bookingUuid/retry')
  retryAssignment(@Param('bookingUuid') bookingUuid: string) { return this.dispatch.retryAssignment(bookingUuid); }

  @Post('assignments/:bookingUuid/release') @BmsRoles('ADMIN')
  releaseForReview(@Param('bookingUuid') bookingUuid: string) { return this.dispatch.releaseForReview(bookingUuid); }

  @Get('job-orders')
  jobOrders() { return this.dispatch.jobOrdersForDisplay(); }

  /** Spec bms/0034: job orders issued between two Manila days, for the Operational Report. Before `:id`. */
  @Get('job-orders/issued') @BmsRoles('ADMIN')
  issuedJobOrders(@Query('from') from?: string, @Query('to') to?: string, @Query('bookings') bookings?: string) {
    return this.dispatch.issuedJobOrders(from, to, bookings === 'true');
  }

  @Get('job-orders/:id')
  jobOrder(@Param('id') id: string) { return this.dispatch.jobOrder(id); }
}
