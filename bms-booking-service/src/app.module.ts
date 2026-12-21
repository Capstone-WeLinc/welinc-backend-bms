import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { BmsAuthModule } from './auth/bms-auth.module';
import { validateEnv } from './config/env';
import { PrismaService } from './prisma.service';
import { BookingAuthGuard } from './booking-auth.guard';
import { HealthController } from './health.controller';
import { BookingController } from './booking/booking.controller';
import { BookingService } from './booking/booking.service';
import { CustomerNotificationService } from './booking/customer-notification.service';
import { InternalBookingController } from './booking/internal-booking.controller';
import { BookingRouteService } from './booking/booking-route.service';
import { ApprovalsService } from './booking/approvals.service';
import { ApprovalsController } from './booking/approvals.controller';
import { CatalogController } from './catalog/catalog.controller';
import { CatalogService } from './catalog/catalog.service';
import { WelincWebhookController } from './webhook/welinc-webhook.controller';
import { WelincWebhookService } from './webhook/welinc-webhook.service';
import { AuditController, AuditProvider } from './audit';
import { InternalNotificationsController, NotificationsController } from './notifications/notifications.controller';
import { NotificationsService } from './notifications/notifications.service';
import { HelpController } from './help/help.controller';
import { HelpService } from './help/help.service';

@Module({
  imports: [ConfigModule.forRoot({ isGlobal: true, validate: raw => validateEnv({ ...raw, BMS_BOOKING_HOST: 'true' }) }), BmsAuthModule],
  controllers: [HealthController, BookingController, ApprovalsController, InternalBookingController, CatalogController, WelincWebhookController, AuditController, NotificationsController, InternalNotificationsController, HelpController],
  providers: [PrismaService, BookingAuthGuard, BookingService, ApprovalsService, CustomerNotificationService, BookingRouteService, CatalogService, WelincWebhookService, NotificationsService, HelpService, AuditProvider],
})
export class AppModule {}
