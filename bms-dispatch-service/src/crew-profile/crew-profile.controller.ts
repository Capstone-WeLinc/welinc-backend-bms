import { Body, Controller, Get, Param, Patch, Post, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { BmsRoles, DispatchAuthGuard } from '../dispatch-auth.guard';
import { CrewProfileService } from './crew-profile.service';

type CrewRequest = Request & { bmsIdentity?: { sub?: string; role?: string } };
const actor = (request: CrewRequest) => request.bmsIdentity?.sub ?? '';
const role = (request: CrewRequest) => request.bmsIdentity?.role ?? '';

@Controller('crew-profile')
@UseGuards(DispatchAuthGuard)
export class CrewProfileController {
  constructor(private readonly profiles: CrewProfileService) {}

  @Get('self')
  @BmsRoles('DRIVER', 'HELPER')
  getSelf(@Req() request: CrewRequest) {
    return this.profiles.getSelf(actor(request), role(request));
  }

  @Patch('self/emergency-contact')
  @BmsRoles('DRIVER', 'HELPER')
  updateEmergencyContact(@Body() body: Record<string, unknown>, @Req() request: CrewRequest) {
    return this.profiles.updateEmergencyContact(actor(request), role(request), body ?? {});
  }

  @Post('self/license-renewals')
  @BmsRoles('DRIVER')
  submitLicenseRenewal(@Body() body: Record<string, unknown>, @Req() request: CrewRequest) {
    return this.profiles.submitLicenseRenewal(actor(request), body?.proposedExpiry);
  }

  @Get('admin/license-renewals')
  @BmsRoles('ADMIN')
  listLicenseRenewals() {
    return this.profiles.listLicenseRenewals();
  }

  @Post('admin/license-renewals/:id/approve')
  @BmsRoles('ADMIN')
  approveLicenseRenewal(@Param('id') id: string, @Req() request: CrewRequest) {
    return this.profiles.decideLicenseRenewal(id, actor(request), 'Approved');
  }

  @Post('admin/license-renewals/:id/reject')
  @BmsRoles('ADMIN')
  rejectLicenseRenewal(@Param('id') id: string, @Body() body: Record<string, unknown>, @Req() request: CrewRequest) {
    return this.profiles.decideLicenseRenewal(id, actor(request), 'Rejected', body?.reason);
  }
}
