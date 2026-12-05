import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { DatabaseService } from './common/db/database.service';
import { EntitlementCacheService } from './common/cache/entitlement-cache.service';
import { AccessControlGuard } from './common/guards/access-control.guard';
import { IdempotencyService } from './common/idempotency/idempotency.service';
import { OutboxService } from './common/outbox/outbox.service';
import {
  OBJECT_STORAGE_CONFIG,
  ObjectStorageService,
  loadObjectStorageConfig,
} from './common/storage/object-storage.service';
import { AuditService } from './modules/audit/audit.service';
import { AuthController } from './modules/auth/auth.controller';
import { AuthService } from './modules/auth/auth.service';
import { HealthController } from './modules/health/health.controller';
import { OfflineSyncController } from './modules/offline-sync/offline-sync.controller';
import { OfflineSyncService } from './modules/offline-sync/offline-sync.service';
import { NotificationsController } from './modules/notifications/notifications.controller';
import {
  EMAIL_PROVIDER_ADAPTER,
  SMS_PROVIDER_ADAPTER,
  loadDefaultEmailAdapter,
  loadDefaultSmsAdapter,
} from './modules/notifications/notification-providers';
import { NotificationsService } from './modules/notifications/notifications.service';
import { PatientsController } from './modules/patients/patients.controller';
import { PatientsService } from './modules/patients/patients.service';
import { PatientPortalController } from './modules/portal/portal.controller';
import { PatientPortalService } from './modules/portal/portal.service';
import { QrCheckinController } from './modules/qr-checkin/qr-checkin.controller';
import { QrCheckinService } from './modules/qr-checkin/qr-checkin.service';
import { SchedulingController } from './modules/scheduling/scheduling.controller';
import { SchedulingService } from './modules/scheduling/scheduling.service';
import { PlatformController } from './modules/platform/platform.controller';
import { StaffController } from './modules/staff/staff.controller';
import { TenantBrandingService } from './modules/tenant-settings/branding.service';
import { TenantTaxPrintService } from './modules/tenant-settings/tax-print.service';
import { TenantSettingsController } from './modules/tenant-settings/tenant-settings.controller';
import { UsageMeterService } from './modules/usage/usage-meter.service';

@Module({
  controllers: [
    HealthController,
    AuthController,
    PlatformController,
    StaffController,
    TenantSettingsController,
    OfflineSyncController,
    PatientsController,
    NotificationsController,
    QrCheckinController,
    PatientPortalController,
    SchedulingController,
  ],
  providers: [
    DatabaseService,
    EntitlementCacheService,
    IdempotencyService,
    OutboxService,
    {
      provide: OBJECT_STORAGE_CONFIG,
      useFactory: () => loadObjectStorageConfig(),
    },
    ObjectStorageService,
    AuditService,
    AuthService,
    TenantBrandingService,
    TenantTaxPrintService,
    UsageMeterService,
    OfflineSyncService,
    PatientsService,
    {
      provide: EMAIL_PROVIDER_ADAPTER,
      useFactory: () => loadDefaultEmailAdapter(),
    },
    {
      provide: SMS_PROVIDER_ADAPTER,
      useFactory: () => loadDefaultSmsAdapter(),
    },
    NotificationsService,
    QrCheckinService,
    PatientPortalService,
    SchedulingService,
    {
      provide: APP_GUARD,
      useClass: AccessControlGuard,
    },
  ],
})
export class AppModule {}
