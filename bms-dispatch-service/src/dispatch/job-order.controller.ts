import { BadRequestException, Body, Controller, Get, Param, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { BmsRoles, DispatchAuthGuard } from '../dispatch-auth.guard';
import { DispatchService } from './dispatch.service';
import { TeamJobOrdersService } from './team-job-orders';

type ActorRequest = Request & { bmsIdentity?: { sub?: string } };

@Controller('job-order')
@UseGuards(DispatchAuthGuard)
@BmsRoles('ADMIN', 'OPERATIONS')
export class JobOrderController {
  constructor(private readonly dispatch: DispatchService, private readonly team: TeamJobOrdersService) {}

  /** The signed-in driver's or helper's own job orders, for the mobile app (spec bms/0022). Before `:id`. */
  @Get('mine') @BmsRoles('DRIVER', 'HELPER')
  mine(@Req() request: ActorRequest) { return this.team.mine(request.bmsIdentity?.sub ?? ''); }

  @Get() list() { return this.dispatch.legacyJobOrders(); }
  @Get('assigned-bookings') assignedBookings() { return this.dispatch.assignedBookings(); }
  /** Spec bms/0042: one page of the Job Order list. Before `:id`. */
  @Get('page') page(@Query() query: Record<string, string | undefined>) { return this.dispatch.jobOrderPage(jobOrderPageQuery(query)); }
  @Get(':id') get(@Param('id') id: string) { return this.dispatch.legacyJobOrder(id); }
  @Post() create(@Body() body: { bookingId: string }) { return this.dispatch.generateJobOrder(body.bookingId); }
  @Put(':id') update(@Param('id') id: string, @Body() body: { status?: string }) { return this.dispatch.updateJobOrder(id, body); }
  @Put(':id/distribute') distribute(@Param('id') id: string) { return this.dispatch.updateJobOrder(id, { status: 'Distributed' }); }
}

/** Reads and checks GET /job-order/page's query (spec bms/0042). */
export function jobOrderPageQuery(raw: Record<string, string | undefined>) {
  const status = raw.status ?? 'All';
  if (status !== 'All' && status !== 'Pending' && status !== 'Distributed') throw new BadRequestException('status must be All, Pending or Distributed');
  const search = raw.search ?? '';
  if (search.length > 200) throw new BadRequestException('search is too long');
  const page = Number(raw.page ?? 1);
  if (!Number.isInteger(page) || page < 1) throw new BadRequestException('page must be 1 or more');
  const pageSize = raw.pageSize === 'all' ? 'all' as const : Number(raw.pageSize ?? 8);
  if (pageSize !== 'all' && (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 1000)) throw new BadRequestException('pageSize must be all or 1 to 1000');
  return { status: status as 'All' | 'Pending' | 'Distributed', search, page, pageSize };
}
