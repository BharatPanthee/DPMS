import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { DatabaseService } from './common/db/database.service';
import { EntitlementCacheService } from './common/cache/entitlement-cache.service';
import { AccessControlGuard } from './common/guards/access-control.guard';
import { IdempotencyService } from './common/idempotency/idempotency.service';
import { OutboxService } from './common/outbox/outbox.service';
import { ObjectStorageService } from './common/storage/object-storage.service';
import { AuditService } from './modules/audit/audit.service';
import { AuthController } from './modules/auth/auth.controller';
import { AuthService } from './modules/auth/auth.service';
import { HealthController } from './modules/health/health.controller';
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
  ],
  providers: [
    DatabaseService,
    EntitlementCacheService,
    IdempotencyService,
    OutboxService,
    ObjectStorageService,
    AuditService,
    AuthService,
    TenantBrandingService,
    TenantTaxPrintService,
    UsageMeterService,
    {
      provide: APP_GUARD,
      useClass: AccessControlGuard,
    },
  ],
})
export class AppModule {}
