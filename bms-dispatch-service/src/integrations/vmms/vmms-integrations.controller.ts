import { Body, Controller, Get, Header, HttpCode, Param, ParseUUIDPipe, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { ServiceRoute } from '../../auth/verify';
import { FleetChangeDto, VehicleAvailabilityDto } from './vmms-events.dto';
import { VmmsEventsService } from './vmms-events.service';
import { ConfirmHoldDto, MaintenanceEventDto, MaintenanceHoldDto } from './maintenance.dto';
import { MaintenanceService } from './maintenance.service';
import { FleetService } from '../../fleet/fleet.service';

/**
 * Spec bms/0025: the routes VMMMS calls, reached through the BMS gateway at
 * /bms/integrations/vmms/*. The gateway doesn't check people here, so every route must carry
 * `@ServiceRoute(scope, 'vmms')`: a service token from client `vmms` with the route's scope.
 */
@Controller('integrations/vmms')
export class VmmsIntegrationsController {
  constructor(private readonly events: VmmsEventsService, private readonly maintenance: MaintenanceService, private readonly fleet: FleetService) {}

  /** Route A5 (spec bms/0050 AC-22): trucks on a started trip right now; VMMMS shows them as In Transit and does nothing else. */
  @ServiceRoute('fleet.in-transit.read', 'vmms')
  @Get('fleet/in-transit')
  @Header('Cache-Control', 'no-store')
  inTransit() {
    return this.fleet.inTransitTrips();
  }

  /** Route B6. */
  @ServiceRoute('maintenance.write', 'vmms')
  @Post('maintenance-events')
  @HttpCode(202)
  @Header('Cache-Control', 'no-store')
  maintenanceEvent(@Body() dto: MaintenanceEventDto) {
    return this.events.maintenanceCancelled(dto);
  }

  /** Route B1. */
  @ServiceRoute('schedule.read', 'vmms')
  @Get('vehicles/:vmmsVehicleId/schedule')
  @Header('Cache-Control', 'no-store')
  schedule(@Param('vmmsVehicleId', ParseUUIDPipe) vehicleId: string, @Query('days') days?: string) {
    return this.maintenance.schedule(vehicleId, days);
  }

  /** Route B2. */
  @ServiceRoute('schedule.read', 'vmms')
  @Get('vehicles/:vmmsVehicleId/maintenance-check')
  @Header('Cache-Control', 'no-store')
  maintenanceCheck(@Param('vmmsVehicleId', ParseUUIDPipe) vehicleId: string, @Query('start') start?: string, @Query('days') days?: string) {
    return this.maintenance.check(vehicleId, start, days);
  }

  /** Route B3: 201 for a new hold, 200 for the same request again. */
  @ServiceRoute('maintenance.write', 'vmms')
  @Post('maintenance-holds')
  @Header('Cache-Control', 'no-store')
  async hold(@Body() dto: MaintenanceHoldDto, @Res({ passthrough: true }) response: Response) {
    const answer = await this.maintenance.hold(dto);
    response.status(answer.duplicate ? 200 : 201);
    return answer;
  }

  /** Route B4. */
  @ServiceRoute('maintenance.write', 'vmms')
  @Post('maintenance-holds/:holdId/confirm')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  confirm(@Param('holdId', ParseUUIDPipe) holdId: string, @Body() dto: ConfirmHoldDto) {
    return this.maintenance.confirm(holdId, dto);
  }

  /** Route B5. */
  @ServiceRoute('maintenance.write', 'vmms')
  @Post('maintenance-holds/:holdId/release')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  release(@Param('holdId', ParseUUIDPipe) holdId: string) {
    return this.maintenance.release(holdId);
  }

  /** Route A2: a truck's status changed in VMMMS. */
  @ServiceRoute('fleet.availability.write', 'vmms')
  @Post('vehicle-availability')
  @HttpCode(202)
  @Header('Cache-Control', 'no-store')
  vehicleAvailability(@Body() dto: VehicleAvailabilityDto) {
    return this.events.vehicleAvailability(dto);
  }

  /** Route A3: a truck or garage was added, changed, moved, deactivated or deleted in VMMMS. */
  @ServiceRoute('fleet.change.write', 'vmms')
  @Post('fleet-changes')
  @HttpCode(202)
  @Header('Cache-Control', 'no-store')
  fleetChange(@Body() dto: FleetChangeDto) {
    return this.events.fleetChange(dto);
  }
}
