import { BadRequestException, Body, Controller, Get, Param, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { BmsRoles, CompletionAuthGuard } from '../completion-auth.guard';
import type { BmsRole } from '../completion-auth.guard';
import { WorkService, type PostServicePageQuery } from './work.service';

type ActorRequest = Request & { bmsIdentity?: { sub?: string; role?: BmsRole } };

@Controller('post-service')
@UseGuards(CompletionAuthGuard)
@BmsRoles('ADMIN', 'CUSTOMER_SUPPORT')
export class WorkController {
  constructor(private readonly work: WorkService) {}

  private canViewVmmsOdometerHandoff(request: ActorRequest) {
    return request.bmsIdentity?.role === 'ADMIN';
  }

  // The driver's own forms from the mobile app (spec bms/0022). Declared before `:id`.
  @Get('mine') @BmsRoles('DRIVER') mine(@Req() request: ActorRequest) { return this.work.teamStatus(request.bmsIdentity!.sub!); }
  @Put('mine/:bookingUuid') @BmsRoles('DRIVER')
  submitMine(@Param('bookingUuid') bookingUuid: string, @Body() body: Record<string, unknown>, @Req() request: ActorRequest) {
    return this.work.submitFromTeam(bookingUuid, body ?? {}, request.bmsIdentity!.sub!);
  }

  @Get() @BmsRoles('ADMIN', 'CUSTOMER_SUPPORT', 'OPERATIONS')
  list(@Req() request: ActorRequest) { return this.work.list(this.canViewVmmsOdometerHandoff(request)); }
  @Get('pending') @BmsRoles('ADMIN') pending() { return this.work.pending(); }
  // Spec bms/0033: the dashboards' counts; declared before `:id`
  @Get('dashboard') dashboard() { return this.work.dashboard(); }
  /** Spec bms/0042: the post-service rows of up to 1000 bookings (the Job Order page's shown rows). */
  @Post('for-bookings') @BmsRoles('ADMIN', 'CUSTOMER_SUPPORT', 'OPERATIONS')
  forBookings(@Body() body: { bookingUuids?: unknown }, @Req() request: ActorRequest) {
    return this.work.forBookings(body?.bookingUuids, this.canViewVmmsOdometerHandoff(request));
  }
  /** Spec bms/0038: one page of the Admin (rules=admin) or CS (rules=cs) Post-Service list. Before `:id`. */
  @Get('page') @BmsRoles('ADMIN', 'CUSTOMER_SUPPORT', 'OPERATIONS')
  page(@Query() query: Record<string, string | undefined>, @Req() request: ActorRequest) {
    return this.work.page(postServicePageQuery(query), this.canViewVmmsOdometerHandoff(request));
  }
  @Get(':id') @BmsRoles('ADMIN', 'CUSTOMER_SUPPORT', 'OPERATIONS')
  get(@Param('id') id: string, @Req() request: ActorRequest) {
    return this.work.get(id, this.canViewVmmsOdometerHandoff(request));
  }
  @Post(':id/retry') @BmsRoles('ADMIN') retry(@Param('id') id: string, @Req() request: ActorRequest) {
    return this.work.retry(id, request.bmsIdentity!.sub!);
  }
  @Post(':id/vmms-odometer/retry') @BmsRoles('ADMIN')
  retryVmmsOdometer(@Param('id') id: string) { return this.work.retryVmmsOdometer(id); }
  // Spec bms/0039: only Customer Service edits and finalizes on the web; Admin and Operations view.
  @Put(':id') @BmsRoles('CUSTOMER_SUPPORT')
  upsert(@Param('id') id: string, @Body() body: Record<string, unknown>, @Req() request: ActorRequest) {
    return this.work.upsert(id, body, request.bmsIdentity!.sub!);
  }
  @Post(':id/return') @BmsRoles('CUSTOMER_SUPPORT')
  returnForCorrection(@Param('id') id: string, @Body() body: Record<string, unknown>, @Req() request: ActorRequest) {
    return this.work.returnForCorrection(id, body ?? {}, request.bmsIdentity!.sub!);
  }
  @Post(':id/finalize') @BmsRoles('CUSTOMER_SUPPORT')
  finalize(@Param('id') id: string, @Body() body: Record<string, unknown>, @Req() request: ActorRequest) {
    return this.work.finalize(id, body ?? {}, request.bmsIdentity!.sub!);
  }
}

const POST_SERVICE_TABS = ['All', 'Pending Review', 'Returned', 'Completed', 'Issue Reported'] as const;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Reads and checks GET /post-service/page's query (spec bms/0038). */
export function postServicePageQuery(raw: Record<string, string | undefined>): PostServicePageQuery {
  const rules = raw.rules ?? 'admin';
  if (rules !== 'admin' && rules !== 'cs') throw new BadRequestException('rules must be admin or cs');
  const tab = (raw.tab ?? 'All') as PostServicePageQuery['tab'];
  if (!POST_SERVICE_TABS.includes(tab!)) throw new BadRequestException(`tab must be one of ${POST_SERVICE_TABS.join(', ')}`);
  const search = raw.search ?? '';
  if (search.length > 200) throw new BadRequestException('search is too long');
  for (const name of ['dateFrom', 'dateTo'] as const) {
    if (raw[name] && !DAY.test(raw[name]!)) throw new BadRequestException(`${name} must be a date like 2026-11-10`);
  }
  const page = Number(raw.page ?? 1);
  if (!Number.isInteger(page) || page < 1) throw new BadRequestException('page must be 1 or more');
  const pageSize = raw.pageSize === 'all' ? 'all' : Number(raw.pageSize ?? 8);
  if (pageSize !== 'all' && (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 1000)) {
    throw new BadRequestException('pageSize must be all or 1 to 1000');
  }
  return { rules, tab, search, dateFrom: raw.dateFrom || undefined, dateTo: raw.dateTo || undefined, page, pageSize };
}
