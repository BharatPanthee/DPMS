import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import { EntitlementCacheService } from '../../common/cache/entitlement-cache.service';
import { DatabaseService } from '../../common/db/database.service';
import { ObjectStorageService } from '../../common/storage/object-storage.service';
import {
  AuthenticatedRequest,
  RequireAuth,
  RequireFeature,
  RequireMfa,
  RequireRoles,
} from '../../common/guards/access-control.guard';
import { AuditService } from '../audit/audit.service';
import { UsageMeterService } from '../usage/usage-meter.service';
import { TenantBrandingService } from './branding.service';
import { TenantTaxPrintService } from './tax-print.service';

const updateSettingsSchema = z.object({
  opdPrefix: z.string().regex(/^[A-Z0-9]{2,8}$/).optional(),
  calendarPrimaryMode: z.enum(['BS_PRIMARY_DUAL', 'AD_PRIMARY_DUAL']).optional(),
  defaultSlotMinutes: z.enum(['15', '20', '30']).or(z.number().int().min(10).max(120)).optional(),
  receiptPaperSize: z.enum(['80MM_THERMAL', 'A5_HALF_SHEET']).optional(),
  rxPrintMode: z.enum(['FULL_BRANDED_HEADER', 'PREPRINTED_LETTERHEAD_OVERLAY']).optional(),
  rxPaperSize: z.enum(['A4', 'A5']).optional(),
  letterheadTopMarginMm: z.number().min(0).max(100).optional(),
  letterheadBottomMarginMm: z.number().min(0).max(100).optional(),
  smsSenderId: z.string().regex(/^[A-Za-z0-9_-]{3,11}$/).optional(),
  replyToEmail: z.string().email().max(160).optional(),
  confirmReminderLeadHours: z.number().int().min(1).max(72).optional(),
  unconfirmedAtRiskCutoffHours: z.number().int().min(1).max(24).optional(),
});

const updateTaxProfileSchema = z.object({
  legalName: z.string().min(2).max(200),
  taxIdentifier: z.string().regex(/^\d{9}$/).nullable().optional(),
  taxMode: z.enum(['PAN_EXEMPT', 'VAT_13_PCT']),
  effectiveFromBsDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  cbmsReportingStatus: z.enum(['NOT_REQUIRED', 'SANDBOX', 'PENDING_IRD_APPROVAL']).optional(),
});

const updateBranchPrintSchema = z.object({
  receiptPaperSize: z.enum(['80MM_THERMAL', 'A5_HALF_SHEET']).optional(),
  rxPrintMode: z.enum(['FULL_BRANDED_HEADER', 'PREPRINTED_LETTERHEAD_OVERLAY']).optional(),
  rxPaperSize: z.enum(['A4', 'A5']).optional(),
  letterheadTopMarginMm: z.number().min(0).max(100).optional(),
  letterheadBottomMarginMm: z.number().min(0).max(100).optional(),
});

const brandingUploadSchema = z.object({
  base64Content: z.string().min(16),
  branchId: z.string().uuid().optional(),
  primaryColorHex: z.string().regex(/^#[0-9A-Fa-f]{6}$/).optional(),
});

const uuidSchema = z.string().uuid();

/**
 * Versioned clinic settings and raster branding endpoints (FR-PLAT-04 / US-P0-008, 009, 013).
 * Settings changes create new immutable versions affecting future documents only.
 */
@Controller('tenant')
@RequireAuth()
export class TenantSettingsController {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    private readonly branding: TenantBrandingService,
    private readonly storage: ObjectStorageService,
    private readonly entitlementCache: EntitlementCacheService,
    private readonly usageMeters: UsageMeterService,
    private readonly taxPrint: TenantTaxPrintService,
  ) {}

  /**
   * Live per-tenant entitlements endpoint (US-P0-002 / #4).
   * Allows active PWA sessions to refresh seat caps & feature flags immediately without relogin.
   */
  @Get('entitlements')
  async getEntitlements(
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const tenantId = req.principal?.tenantId;
    if (!tenantId) {
      throw new ForbiddenException({ code: 'TENANT_CONTEXT_REQUIRED', message: 'Tenant context missing.' });
    }
    const ent = await this.entitlementCache.getEntitlements(tenantId);
    if (!ent) {
      throw new NotFoundException({ code: 'LICENSE_MISSING', message: 'Tenant license not found.' });
    }
    reply
      .header('Cache-Control', 'no-store')
      .header('X-DPMS-License-Version', String(ent.licenseVersion));
    return { data: ent, meta: { request_id: req.id || 'req-unknown' }, error: null };
  }

  /**
   * Owner Dashboard consumable usage meters endpoint (US-P0-004 / #6).
   */
  @Get('usage')
  @RequireRoles('CLINIC_OWNER_ADMIN')
  @RequireMfa()
  async getUsageSummary(
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const tenantId = req.principal?.tenantId;
    if (!tenantId) {
      throw new ForbiddenException({ code: 'TENANT_CONTEXT_REQUIRED', message: 'Tenant context missing.' });
    }
    reply.header('Cache-Control', 'no-store');
    const summary = await this.usageMeters.getTenantUsageSummary(tenantId);
    return { data: summary, meta: { request_id: req.id || 'req-unknown' }, error: null };
  }

  /**
   * Resolved clinic operational, IRD tax profile, and per-branch print alignment settings (US-P0-008/009 / #14).
   */
  @Get('settings')
  @RequireFeature('FEAT_CORE_PMS_5WAY_LOOKUP', 'HISTORICAL_READ_EXPORT')
  async getSettings(
    @Query('branchId') branchId: string | undefined,
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const tenantId = req.principal?.tenantId;
    if (!tenantId) {
      throw new ForbiddenException({ code: 'TENANT_CONTEXT_REQUIRED', message: 'Tenant context missing.' });
    }
    if (branchId && !uuidSchema.safeParse(branchId).success) {
      throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Invalid branchId UUID.' });
    }
    reply.header('Cache-Control', 'no-store');
    const data = await this.taxPrint.getResolvedSettings(tenantId, branchId);
    return { data, meta: { request_id: req.id || 'req-unknown' }, error: null };
  }

  @Patch('tax-profile')
  @RequireRoles('CLINIC_OWNER_ADMIN')
  @RequireMfa()
  @RequireFeature('FEAT_CORE_PMS_5WAY_LOOKUP', 'NEW_WORK')
  async updateTaxProfile(@Body() rawBody: unknown, @Req() req: AuthenticatedRequest) {
    const tenantId = req.principal?.tenantId;
    if (!tenantId) {
      throw new ForbiddenException({ code: 'TENANT_CONTEXT_REQUIRED', message: 'Tenant context missing.' });
    }
    const parsed = updateTaxProfileSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Invalid IRD tax profile payload.',
        details: parsed.error.flatten(),
      });
    }
    const requestId = req.id || 'req-unknown';
    const data = await this.taxPrint.updateTaxProfile({
      tenantId,
      actorId: req.principal?.principalId ?? null,
      ...parsed.data,
      requestId,
    });
    return { data, meta: { request_id: requestId }, error: null };
  }

  @Patch('branches/:branchId/print-config')
  @RequireRoles('CLINIC_OWNER_ADMIN')
  @RequireMfa()
  @RequireFeature('FEAT_CORE_PMS_5WAY_LOOKUP', 'NEW_WORK')
  async updateBranchPrintConfig(
    @Param('branchId') branchId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const tenantId = req.principal?.tenantId;
    if (!tenantId) {
      throw new ForbiddenException({ code: 'TENANT_CONTEXT_REQUIRED', message: 'Tenant context missing.' });
    }
    if (!uuidSchema.safeParse(branchId).success) {
      throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Invalid branchId UUID.' });
    }
    const parsed = updateBranchPrintSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Invalid branch print configuration payload.',
        details: parsed.error.flatten(),
      });
    }
    const requestId = req.id || 'req-unknown';
    const data = await this.taxPrint.updateBranchPrintConfig({
      tenantId,
      branchId,
      actorId: req.principal?.principalId ?? null,
      ...parsed.data,
      requestId,
    });
    return { data, meta: { request_id: requestId }, error: null };
  }

  @Get('branding')
  @RequireFeature('FEAT_CORE_PMS_5WAY_LOOKUP', 'HISTORICAL_READ_EXPORT')
  async getBranding(
    @Query('branchId') branchId: string | undefined,
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const tenantId = req.principal?.tenantId;
    if (!tenantId) {
      throw new ForbiddenException({ code: 'TENANT_CONTEXT_REQUIRED', message: 'Tenant context missing.' });
    }
    if (branchId && !uuidSchema.safeParse(branchId).success) {
      throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Invalid branchId UUID.' });
    }
    reply.header('Cache-Control', 'no-store');
    const data = await this.branding.getActiveBranding(tenantId, branchId);
    return { data, meta: { request_id: req.id || 'req-unknown' }, error: null };
  }

  /**
   * Local/dev authenticated signed-object download route (used only when ObjectStorageService runs in local_memory mode).
   * Enforces tenant prefix isolation + HMAC signature expiry + safe inline headers.
   */
  @Get('branding/logo/object')
  @RequireFeature('FEAT_CORE_PMS_5WAY_LOOKUP', 'HISTORICAL_READ_EXPORT')
  async streamLocalLogo(
    @Query('key') key: string | undefined,
    @Query('exp') expRaw: string | undefined,
    @Query('sig') sig: string | undefined,
    @Req() req: AuthenticatedRequest,
    @Res() reply: FastifyReply,
  ) {
    const tenantId = req.principal?.tenantId;
    if (!tenantId) {
      throw new ForbiddenException({ code: 'TENANT_CONTEXT_REQUIRED', message: 'Tenant context missing.' });
    }
    const expectedPrefix = `tenants/${tenantId}/branding/`;
    if (!key || !key.startsWith(expectedPrefix) || !expRaw || !sig) {
      throw new ForbiddenException({ code: 'FORBIDDEN_OBJECT_ACCESS', message: 'Object access denied.' });
    }
    if (!this.storage.verifyLocalDownloadSignature(key, Number(expRaw), sig)) {
      throw new ForbiddenException({ code: 'INVALID_OR_EXPIRED_SIGNATURE', message: 'Signed URL is invalid or expired.' });
    }
    const obj = this.storage.getLocalObject(key);
    if (!obj) {
      throw new NotFoundException({ code: 'OBJECT_NOT_FOUND', message: 'Logo object not found.' });
    }
    reply
      .header('Content-Type', obj.contentType)
      .header('Cache-Control', 'no-store')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', 'sandbox')
      .send(obj.body);
  }

  @Patch('settings')
  @RequireRoles('CLINIC_OWNER_ADMIN')
  @RequireMfa()
  @RequireFeature('FEAT_CORE_PMS_5WAY_LOOKUP', 'NEW_WORK')
  async updateSettings(@Body() rawBody: unknown, @Req() req: AuthenticatedRequest) {
    const tenantId = req.principal?.tenantId;
    if (!tenantId) {
      throw new ForbiddenException({ code: 'TENANT_CONTEXT_REQUIRED', message: 'Tenant context missing.' });
    }
    const parsed = updateSettingsSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Invalid clinic settings payload.',
        details: parsed.error.flatten(),
      });
    }
    const requestId = req.id || 'req-unknown';

    const saved = await this.db.withTenantTransaction(tenantId, async (client) => {
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`dpms:tenant_settings:${tenantId}`],
      );
      const latest = await client.query(
        `SELECT settings_version, settings_json, branding_json
           FROM tenant_settings_versions
          WHERE tenant_id = $1
          ORDER BY settings_version DESC
          LIMIT 1`,
        [tenantId],
      );
      const nextVersion = latest.rowCount ? Number(latest.rows[0].settings_version) + 1 : 1;
      const mergedSettings = { ...(latest.rows[0]?.settings_json || {}), ...parsed.data };
      const brandingJson = latest.rows[0]?.branding_json || {};

      await client.query(
        `INSERT INTO tenant_settings_versions
           (tenant_id, settings_version, settings_json, branding_json, changed_by_id)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          tenantId,
          nextVersion,
          JSON.stringify(mergedSettings),
          JSON.stringify(brandingJson),
          req.principal?.principalId ?? null,
        ],
      );

      await this.audit.record(client, {
        tenantId,
        actorId: req.principal?.principalId ?? null,
        actorRole: 'CLINIC_OWNER_ADMIN',
        requestId,
        entityType: 'tenant_settings',
        operation: 'UPDATE_SETTINGS',
        change: { settingsVersion: nextVersion },
      });

      return { settingsVersion: nextVersion, settings: mergedSettings };
    });

    return { data: saved, meta: { request_id: requestId }, error: null };
  }

  private async handleLogoUpload(rawBody: unknown, req: AuthenticatedRequest) {
    const tenantId = req.principal?.tenantId;
    if (!tenantId) {
      throw new ForbiddenException({ code: 'TENANT_CONTEXT_REQUIRED', message: 'Tenant context missing.' });
    }
    const parsed = brandingUploadSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Invalid branding payload.',
        details: parsed.error.flatten(),
      });
    }
    const requestId = req.id || 'req-unknown';
    const rawIdem = req.headers?.['x-idempotency-key'];
    const idempotencyKey = typeof rawIdem === 'string' && rawIdem.trim() ? rawIdem.trim() : undefined;

    const saved = await this.branding.uploadLogo({
      tenantId,
      actorId: req.principal?.principalId ?? null,
      branchId: parsed.data.branchId,
      base64Content: parsed.data.base64Content,
      primaryColorHex: parsed.data.primaryColorHex,
      idempotencyKey,
      requestId,
    });
    return { data: saved, meta: { request_id: requestId }, error: null };
  }

  @Post('branding/logo')
  @RequireRoles('CLINIC_OWNER_ADMIN')
  @RequireMfa()
  @RequireFeature('FEAT_CORE_PMS_5WAY_LOOKUP', 'NEW_WORK')
  async uploadBrandingLogo(@Body() rawBody: unknown, @Req() req: AuthenticatedRequest) {
    return this.handleLogoUpload(rawBody, req);
  }

  @Post('branding')
  @RequireRoles('CLINIC_OWNER_ADMIN')
  @RequireMfa()
  @RequireFeature('FEAT_CORE_PMS_5WAY_LOOKUP', 'NEW_WORK')
  async uploadBranding(@Body() rawBody: unknown, @Req() req: AuthenticatedRequest) {
    return this.handleLogoUpload(rawBody, req);
  }

  @Delete('branding/logo')
  @RequireRoles('CLINIC_OWNER_ADMIN')
  @RequireMfa()
  @RequireFeature('FEAT_CORE_PMS_5WAY_LOOKUP', 'NEW_WORK')
  async removeBrandingLogo(
    @Query('branchId') branchId: string | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    const tenantId = req.principal?.tenantId;
    if (!tenantId) {
      throw new ForbiddenException({ code: 'TENANT_CONTEXT_REQUIRED', message: 'Tenant context missing.' });
    }
    if (branchId && !uuidSchema.safeParse(branchId).success) {
      throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Invalid branchId UUID.' });
    }
    const requestId = req.id || 'req-unknown';
    const data = await this.branding.removeLogo({
      tenantId,
      actorId: req.principal?.principalId ?? null,
      branchId,
      requestId,
    });
    return { data, meta: { request_id: requestId }, error: null };
  }
}
