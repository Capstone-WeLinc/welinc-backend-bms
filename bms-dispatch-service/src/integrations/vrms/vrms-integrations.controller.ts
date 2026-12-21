import { Body, Controller, Get, Header, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ServiceRoute } from '../../auth/verify';
import { ExpediteAnswerDto, RepairUpdateDto } from './vrms.dto';
import { VrmsRepairsService } from './vrms-repairs.service';
import { LastTripService } from './last-trip.service';

/**
 * Spec bms/0057: the routes VRMS calls, reached through the BMS gateway at /bms/integrations/vrms/*.
 * The gateway doesn't check people here, so every route must carry `@ServiceRoute(scope, 'vrms')`.
 */
@Controller('integrations/vrms')
export class VrmsIntegrationsController {
  constructor(private readonly repairs: VrmsRepairsService, private readonly trips: LastTripService) {}

  /** Route 9. */
  @ServiceRoute('schedule.read', 'vrms')
  @Get('vehicles/:vmmsVehicleId/schedule')
  @Header('Cache-Control', 'no-store')
  schedule(@Param('vmmsVehicleId', ParseUUIDPipe) vehicleId: string, @Query('days') days?: string) {
    return this.repairs.schedule(vehicleId, days);
  }

  /** Route 19. */
  @ServiceRoute('schedule.read', 'vrms')
  @Get('vehicles/:vmmsVehicleId/last-trip')
  @Header('Cache-Control', 'no-store')
  lastTrip(@Param('vmmsVehicleId', ParseUUIDPipe) vehicleId: string, @Query('before') before?: string) {
    return this.trips.lastTrip(vehicleId, before);
  }

  /** Route 10. */
  @ServiceRoute('repair.update.write', 'vrms')
  @Post('repair-updates')
  @HttpCode(202)
  @Header('Cache-Control', 'no-store')
  repairUpdate(@Body() dto: RepairUpdateDto) {
    return this.repairs.repairUpdate(dto);
  }

  /** Route 12. */
  @ServiceRoute('repair.update.write', 'vrms')
  @Post('expedite-answers')
  @HttpCode(202)
  @Header('Cache-Control', 'no-store')
  expediteAnswer(@Body() dto: ExpediteAnswerDto) {
    return this.repairs.expediteAnswer(dto);
  }
}
