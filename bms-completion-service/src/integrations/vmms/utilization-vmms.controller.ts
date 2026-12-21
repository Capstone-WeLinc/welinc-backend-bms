import { BadRequestException, Body, Controller, Get, Param, Post, UseGuards } from '@nestjs/common';
import { BmsRoles, CompletionAuthGuard } from '../../completion-auth.guard';
import { UtilizationVmmsOutboxService, validMonthlyPeriod } from './utilization-vmms-outbox.service';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

@Controller('admin/vmms-utilization')
@UseGuards(CompletionAuthGuard)
export class UtilizationVmmsController {
  constructor(private readonly flowE: UtilizationVmmsOutboxService) {}

  @Get()
  @BmsRoles('ADMIN', 'OPERATIONS')
  list() {
    return this.flowE.list();
  }

  @Post('generate')
  @BmsRoles('OPERATIONS')
  generate(@Body() body: { vmmsVehicleId?: unknown; periodStart?: unknown; periodEnd?: unknown }) {
    const vmmsVehicleId = String(body?.vmmsVehicleId ?? '');
    const periodStart = String(body?.periodStart ?? '');
    const periodEnd = String(body?.periodEnd ?? '');
    if (!UUID.test(vmmsVehicleId)) throw new BadRequestException('Invalid VMMMS vehicle ID');
    if (!validMonthlyPeriod(periodStart, periodEnd)) {
      throw new BadRequestException('Flow E periods must be complete Manila calendar months');
    }
    return this.flowE.generate(vmmsVehicleId, periodStart, periodEnd);
  }

  @Post(':eventId/retry')
  @BmsRoles('OPERATIONS')
  retry(@Param('eventId') eventId: string) {
    return this.flowE.retryFailed(eventId);
  }
}
