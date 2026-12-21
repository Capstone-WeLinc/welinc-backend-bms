import { Body, Controller, Get, Patch, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { BmsRoles, BookingAuthGuard } from '../booking-auth.guard';
import { HelpService } from './help.service';

type HelpRequest = Request & { bmsIdentity?: { sub?: string } };

/** Spec bms/0089: first time help progress for the web roles. Each person only ever reads and writes their own. */
@Controller('help')
@UseGuards(BookingAuthGuard)
@BmsRoles('ADMIN', 'CUSTOMER_SUPPORT', 'OPERATIONS')
export class HelpController {
  constructor(private readonly help: HelpService) {}

  @Get()
  get(@Req() request: HelpRequest) { return this.help.get(request.bmsIdentity!.sub!); }

  @Patch()
  change(@Body() body: unknown, @Req() request: HelpRequest) { return this.help.change(request.bmsIdentity!.sub!, body); }
}
