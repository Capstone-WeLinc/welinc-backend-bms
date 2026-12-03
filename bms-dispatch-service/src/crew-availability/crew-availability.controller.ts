import { Body, Controller, Get, Put, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { BmsRoles, DispatchAuthGuard } from '../dispatch-auth.guard';
import { CrewAvailabilityService } from './crew-availability.service';

type ActorRequest = Request & { bmsIdentity?: { sub?: string } };

@Controller('crew-availability')
@UseGuards(DispatchAuthGuard)
export class CrewAvailabilityController {
  constructor(private readonly availability: CrewAvailabilityService) {}

  @Get('self')
  @BmsRoles('DRIVER', 'HELPER')
  mine(@Req() request: ActorRequest) {
    return this.availability.mine(request.bmsIdentity?.sub ?? '');
  }

  @Put('self')
  @BmsRoles('DRIVER', 'HELPER')
  saveMine(@Body() body: unknown, @Req() request: ActorRequest) {
    return this.availability.saveMine(request.bmsIdentity?.sub ?? '', body);
  }
}
