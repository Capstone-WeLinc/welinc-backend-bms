import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { BmsAuthModule } from './auth/bms-auth.module';
import { validateEnv } from './config/env';
import { PrismaService } from './prisma.service';
import { CompletionAuthGuard } from './completion-auth.guard';
import { HealthController } from './health.controller';
import { BookingClient } from './booking-client.service';
import { DispatchClient } from './dispatch-client.service';
import { CollectionsController } from './collections/collections.controller';
import { CollectionsService } from './collections/collections.service';
import { WorkController } from './work/work.controller';
import { WorkService } from './work/work.service';
import { AuditController, AuditProvider } from './audit';
import { InternalCompletionController } from './internal-completion.controller';
import { NotificationOutbox } from './notifications/notification-outbox';
import { VmmsFlowDClient } from './integrations/vmms/trip-odometer-vmms.client';
import { TripOdometerVmmsOutboxService } from './integrations/vmms/trip-odometer-vmms-outbox.service';
import { VmmsFlowEClient } from './integrations/vmms/utilization-vmms.client';
import { UtilizationVmmsOutboxService } from './integrations/vmms/utilization-vmms-outbox.service';
import { UtilizationVmmsController } from './integrations/vmms/utilization-vmms.controller';
import { BookingArchiveOutbox } from './booking-archive-outbox';

@Module({
  imports: [ConfigModule.forRoot({ isGlobal: true, validate: validateEnv }), BmsAuthModule],
  controllers: [HealthController, CollectionsController, WorkController, AuditController, InternalCompletionController,
    UtilizationVmmsController],
  providers: [PrismaService, NotificationOutbox, BookingArchiveOutbox, CompletionAuthGuard, BookingClient, DispatchClient,
    VmmsFlowDClient, TripOdometerVmmsOutboxService, VmmsFlowEClient, UtilizationVmmsOutboxService,
    CollectionsService, WorkService, AuditProvider],
})
export class AppModule {}
