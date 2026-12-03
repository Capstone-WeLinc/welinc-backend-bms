import { Body, Controller, Get, Param, Patch, Query, UseGuards } from '@nestjs/common';
import { BmsRoles, DispatchAuthGuard } from '../dispatch-auth.guard';
import { FleetService, parseAvailabilityQuery } from './fleet.service';

@Controller('bms/config')
@UseGuards(DispatchAuthGuard)
export class FleetController {
  constructor(private readonly fleet: FleetService) {}

  @Get('garages') @BmsRoles('ADMIN', 'OPERATIONS') garages() { return this.fleet.garages(); }
  @Get('vehicles') @BmsRoles('ADMIN', 'OPERATIONS') vehicles() { return this.fleet.vehicles(); }
  // `?include=fleet` answers `{ vehicles, fleet: { offline, updatedAt } }` (spec bms/0026); without it, the plain list as before.
  // `?page=` answers one page with the search and filters applied here (spec bms/0032).
  @Get('vehicle-availability') @BmsRoles('ADMIN', 'OPERATIONS') vehicleAvailability(@Query() query: Record<string, string | undefined>) { return this.availability(query); }
  @Get('vehicle-availability/:id/details') @BmsRoles('ADMIN', 'OPERATIONS') vehicleAvailabilityDetails(@Param('id') id: string) { return this.fleet.vehicleAvailabilityDetails(id); }
  // Keep these aliases under the existing gateway allow-list for older running gateways.
  @Get('vehicles/availability') @BmsRoles('ADMIN', 'OPERATIONS') vehicleAvailabilityCompat(@Query() query: Record<string, string | undefined>) { return this.availability(query); }
  @Get('vehicles/availability/:id/details') @BmsRoles('ADMIN', 'OPERATIONS') vehicleAvailabilityDetailsCompat(@Param('id') id: string) { return this.fleet.vehicleAvailabilityDetails(id); }
  // Drivers and helpers are everyone with the role in Auth; there is no add or delete here (spec bms/0012).
  // The PATCH routes save only the BMS details.
  @Get('drivers') @BmsRoles('ADMIN', 'OPERATIONS') drivers(@Query('date') date?: string) { return this.fleet.drivers(date); }
  @Get('helpers') @BmsRoles('ADMIN', 'OPERATIONS') helpers(@Query('date') date?: string) { return this.fleet.helpers(date); }
  @Patch('drivers/:id') @BmsRoles('ADMIN') updateDriver(@Param('id') id: string, @Body() body: Record<string, unknown>) { return this.fleet.updateDriver(id, body); }
  @Patch('drivers/:id/status') @BmsRoles('ADMIN') setDriverStatus(@Param('id') id: string, @Body() body: { status: string }) { return this.fleet.updateDriver(id, body); }
  @Patch('helpers/:id') @BmsRoles('ADMIN') updateHelper(@Param('id') id: string, @Body() body: Record<string, unknown>) { return this.fleet.updateHelper(id, body); }
  @Patch('helpers/:id/status') @BmsRoles('ADMIN') setHelperStatus(@Param('id') id: string, @Body() body: { status: string }) { return this.fleet.updateHelper(id, body); }

  private availability(query: Record<string, string | undefined>) {
    if (query.page !== undefined) return this.fleet.vehicleAvailabilityPage(parseAvailabilityQuery(query));
    return query.include === 'fleet' ? this.fleet.vehicleAvailabilityWithSource() : this.fleet.vehicleAvailability();
  }
}
