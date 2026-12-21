import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { BmsAuthModule } from './auth/bms-auth.module';
import { validateEnv } from './config/env';
import { PrismaService } from './prisma.service';
import { DispatchAuthGuard } from './dispatch-auth.guard';
import { HealthController } from './health.controller';
import { DispatchController } from './dispatch/dispatch.controller';
import { DispatchService } from './dispatch/dispatch.service';
import { FleetController } from './fleet/fleet.controller';
import { FleetService } from './fleet/fleet.service';
import { FLEET_PROVIDER } from './fleet/fleet-provider';
import { VmmsFleetProvider } from './fleet/vmms-fleet.provider';
import { BookingClient } from './booking-client.service';
import { SchedulingController } from './dispatch/scheduling.controller';
import { JobOrderController } from './dispatch/job-order.controller';
import { PreTripController } from './dispatch/pre-trip.controller';
import { PreTripService } from './dispatch/pre-trip.service';
import { PostTripController } from './dispatch/post-trip.controller';
import { PostTripService } from './dispatch/post-trip.service';
import { VmmsFlowF2Client } from './integrations/vmms/vmms-flow-f2.client';
import { PostTripVmmsOutboxService } from './integrations/vmms/post-trip-vmms-outbox.service';
import { AuditController, AuditProvider } from './audit';
import { InternalDispatchController } from './dispatch/internal-dispatch.controller';
import { CrewLeaveController } from './crew-leave/crew-leave.controller';
import { InternalCrewLeaveController } from './crew-leave/internal-crew-leave.controller';
import { CrewLeaveService } from './crew-leave/crew-leave.service';
import { CrewAvailabilityController } from './crew-availability/crew-availability.controller';
import { CrewAvailabilityService } from './crew-availability/crew-availability.service';
import { CrewProfileController } from './crew-profile/crew-profile.controller';
import { CrewProfileService } from './crew-profile/crew-profile.service';
import { LicenseExpiryReminderService } from './crew-profile/license-expiry-reminder.service';
import { NotificationOutbox } from './notifications/notification-outbox';
import { TeamJobOrdersService } from './dispatch/team-job-orders';
import { VmmsIntegrationsController } from './integrations/vmms/vmms-integrations.controller';
import { VmmsEventsService } from './integrations/vmms/vmms-events.service';
import { VmmsFlowAService } from './integrations/vmms/vmms-flow-a.service';
import { VmmsFlowFClient } from './integrations/vmms/vmms-flow-f.client';
import { PreTripVmmsOutboxService } from './integrations/vmms/pre-trip-vmms-outbox.service';
import { VrmsIntegrationsController } from './integrations/vrms/vrms-integrations.controller';
import { RepairsController } from './integrations/vrms/repairs.controller';
import { VrmsRepairsService } from './integrations/vrms/vrms-repairs.service';
import { MaintenanceService } from './integrations/vmms/maintenance.service';
import { TripEligibilityService } from './integrations/vmms/trip-eligibility.service';
import { ScheduleFeedService } from './integrations/vmms/schedule-feed.service';
import { ExpediteService } from './integrations/vrms/expedite.service';
import { VrmsClient } from './integrations/vrms/vrms.client';
import { LastTripService } from './integrations/vrms/last-trip.service';
import { CompletionClient } from './integrations/vrms/completion.client';

@Module({
  imports: [ConfigModule.forRoot({ isGlobal: true, validate: validateEnv }), BmsAuthModule],
  controllers: [HealthController, DispatchController, SchedulingController, JobOrderController, PreTripController, PostTripController, FleetController, AuditController, InternalDispatchController, CrewLeaveController, InternalCrewLeaveController, CrewAvailabilityController, CrewProfileController, VmmsIntegrationsController, VrmsIntegrationsController, RepairsController],
  providers: [PrismaService, NotificationOutbox, DispatchAuthGuard, DispatchService,
    { provide: FLEET_PROVIDER, useClass: VmmsFleetProvider },
    FleetService, BookingClient, AuditProvider, CrewLeaveService, CrewAvailabilityService, CrewProfileService,
    LicenseExpiryReminderService, TeamJobOrdersService, PreTripService, PreTripVmmsOutboxService, VmmsFlowFClient,
    PostTripService, PostTripVmmsOutboxService, VmmsFlowF2Client,
    VmmsEventsService, VmmsFlowAService, VrmsClient, VrmsRepairsService, ExpediteService, MaintenanceService, ScheduleFeedService, TripEligibilityService, LastTripService, CompletionClient],
})
export class AppModule {}
