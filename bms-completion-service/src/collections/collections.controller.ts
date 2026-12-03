import { Body, Controller, Get, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { BmsRoles, CompletionAuthGuard } from '../completion-auth.guard';
import { CollectionsService } from './collections.service';
import { salesPageQuery } from './sales-queries';

type ActorRequest = Request & { bmsIdentity?: { sub?: string } };
const actor = (request: ActorRequest) => request.bmsIdentity!.sub!;

@Controller()
@UseGuards(CompletionAuthGuard)
export class CollectionsController {
  constructor(private readonly collections: CollectionsService) {}

  @Post('collections') @BmsRoles('ADMIN', 'CUSTOMER_SUPPORT')
  create(@Body() body: Record<string, unknown>, @Req() request: ActorRequest) { return this.collections.create(body, actor(request)); }

  @Get('collections/eligible-bookings') @BmsRoles('ADMIN', 'CUSTOMER_SUPPORT')
  eligibleBookings() { return this.collections.eligibleBookings(); }

  @Get('collections/pending') @BmsRoles('ADMIN')
  pending() { return this.collections.pending(); }

  @Get('collections') @BmsRoles('ADMIN')
  all() { return this.collections.all(); }

  @Get('collections/refunds/pending') @BmsRoles('ADMIN')
  pendingRefunds() { return this.collections.pendingRefunds(); }

  @Post('collections/refunds/:id/retry') @BmsRoles('ADMIN')
  retryRefund(@Param('id') id: string) { return this.collections.retryRefund(id); }

  @Post('collections/:id/verify') @BmsRoles('ADMIN')
  verify(@Param('id') id: string, @Req() request: ActorRequest) { return this.collections.verify(id, actor(request)); }

  @Post('collections/:id/reject') @BmsRoles('ADMIN')
  reject(@Param('id') id: string, @Body() body: Record<string, unknown>, @Req() request: ActorRequest) { return this.collections.reject(id, actor(request), String(body.reason ?? '')); }

  @Post('collections/:id/refunds') @BmsRoles('ADMIN')
  refund(@Param('id') id: string, @Body() body: Record<string, unknown>, @Req() request: ActorRequest) {
    return this.collections.refund(id, body, actor(request));
  }

  @Post('collections/:id/refund-requests') @BmsRoles('CUSTOMER_SUPPORT')
  requestRefund(@Param('id') id: string, @Body() body: Record<string, unknown>, @Req() request: ActorRequest) {
    return this.collections.requestRefund(id, body, actor(request));
  }

  @Get('daily-sales') @BmsRoles('ADMIN', 'CUSTOMER_SUPPORT')
  sales(@Query('submittedOnly') submittedOnly?: string, @Query('completedOnly') completedOnly?: string) {
    return this.collections.sales(submittedOnly === 'true', completedOnly === 'true');
  }

  /** Spec bms/0043: the sales dated from..to, for the Admin Sales Report's Daily, Weekly and Monthly views and the CS dashboard. */
  @Get('daily-sales/range') @BmsRoles('ADMIN', 'CUSTOMER_SUPPORT')
  range(@Query('from') from?: string, @Query('to') to?: string, @Query('completedOnly') completedOnly?: string) {
    return this.collections.salesRange(from, to, completedOnly === 'true');
  }

  /** Spec bms/0043: one page of the sales list, for CS Daily Sales. */
  @Get('daily-sales/page') @BmsRoles('ADMIN', 'CUSTOMER_SUPPORT')
  page(@Query('offset') offset?: string, @Query('limit') limit?: string, @Query('completedOnly') completedOnly?: string) {
    const query = salesPageQuery({ offset, limit });
    return this.collections.salesPage(query.offset, query.limit, completedOnly === 'true');
  }

  /** Spec bms/0043: each month's sales totals for one year, for the Admin Sales Report's Yearly view. */
  @Get('daily-sales/year') @BmsRoles('ADMIN')
  year(@Query('year') year?: string) { return this.collections.salesYear(year); }

  /** Spec bms/0033: the Admin dashboard's daily and monthly revenue. */
  @Get('daily-sales/revenue') @BmsRoles('ADMIN')
  revenue() { return this.collections.revenue(); }

  @Get('daily-sales/summary') @BmsRoles('ADMIN', 'CUSTOMER_SUPPORT')
  summary(@Query('date') date?: string, @Query('completedOnly') completedOnly?: string) {
    return this.collections.summary(date, completedOnly === 'true');
  }

  @Get('daily-sales/reports') @BmsRoles('ADMIN', 'CUSTOMER_SUPPORT')
  reportHistory(@Query('date') date?: string) { return this.collections.reportHistory(date); }

  @Get('daily-sales/reports/:date') @BmsRoles('ADMIN', 'CUSTOMER_SUPPORT')
  submittedReport(@Param('date') date: string, @Query('version') version?: string) {
    return this.collections.submittedReport(date, version);
  }

  @Get('daily-sales/drafts') @BmsRoles('ADMIN', 'CUSTOMER_SUPPORT')
  drafts(@Req() request: ActorRequest) {
    const roles = (request as ActorRequest & { bmsIdentity?: { roles?: Array<{ role: string; system: string }> } }).bmsIdentity?.roles ?? [];
    const admin = roles.some((item) => item.system === 'BMS' && item.role === 'ADMIN');
    return this.collections.worklist(actor(request), admin);
  }

  @Post('daily-sales/submit-collections') @BmsRoles('CUSTOMER_SUPPORT')
  submitDrafts(@Body() body: Record<string, unknown>, @Req() request: ActorRequest) {
    return this.collections.submitDrafts(body ?? {}, actor(request));
  }

  @Post('daily-sales/submit') @BmsRoles('CUSTOMER_SUPPORT')
  submit(@Query('date') date: string, @Req() request: ActorRequest) { return this.collections.submit(date, actor(request)); }
}
