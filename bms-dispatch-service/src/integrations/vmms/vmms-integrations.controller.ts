import { Body, Controller, Header, HttpCode, Post } from '@nestjs/common';
import { ServiceRoute } from '../../auth/verify';
import { FleetChangeDto, VehicleAvailabilityDto } from './vmms-events.dto';
import { VmmsEventsService } from './vmms-events.service';

/**
 * Spec bms/0025: the routes VMMS calls, reached through the BMS gateway at
 * /bms/integrations/vmms/*. The gateway doesn't check people here, so every route must carry
 * `@ServiceRoute(scope, 'vmms')`: a service token from client `vmms` with the route's scope.
 */
@Controller('integrations/vmms')
export class VmmsIntegrationsController {
  constructor(private readonly events: VmmsEventsService) {}

  /** Route A2: a truck's status changed in VMMS. */
  @ServiceRoute('fleet.availability.write', 'vmms')
  @Post('vehicle-availability')
  @HttpCode(202)
  @Header('Cache-Control', 'no-store')
  vehicleAvailability(@Body() dto: VehicleAvailabilityDto) {
    return this.events.vehicleAvailability(dto);
  }

  /** Route A3: a truck or garage was added, changed, moved, deactivated or deleted in VMMS. */
  @ServiceRoute('fleet.change.write', 'vmms')
  @Post('fleet-changes')
  @HttpCode(202)
  @Header('Cache-Control', 'no-store')
  fleetChange(@Body() dto: FleetChangeDto) {
    return this.events.fleetChange(dto);
  }
}
