import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { BmsRoles, DispatchAuthGuard } from '../../dispatch-auth.guard';
import { ExpediteService } from './expedite.service';
import { VrmsRepairsService } from './vrms-repairs.service';
import { CreateExpediteDto } from './vrms.dto';

type ActorRequest = Request & { bmsIdentity?: { sub?: string } };

/** Spec bms/0057: what the office web app reads and sends about repairs. */
@Controller('dispatch/repairs')
@UseGuards(DispatchAuthGuard)
@BmsRoles('ADMIN', 'OPERATIONS')
export class RepairsController {
  constructor(private readonly repairs: VrmsRepairsService, private readonly expedites: ExpediteService) {}

  @Get('affected') @BmsRoles('ADMIN', 'OPERATIONS', 'CUSTOMER_SUPPORT')
  affected() { return this.repairs.affected(); }

  @Get('vehicles/:vehicleId/active') @BmsRoles('ADMIN', 'OPERATIONS', 'CUSTOMER_SUPPORT')
  active(@Param('vehicleId', ParseUUIDPipe) vehicleId: string) { return this.expedites.activeRepair(vehicleId); }

  @Get('expedites') list() { return this.expedites.list(); }

  @Post('expedites')
  create(@Body() dto: CreateExpediteDto, @Req() request: ActorRequest) {
    return this.expedites.create(dto, request.bmsIdentity?.sub ?? '');
  }

  @Post('expedites/:requestId/retry') @BmsRoles('ADMIN')
  retry(@Param('requestId', ParseUUIDPipe) requestId: string) { return this.expedites.retry(requestId); }
}
