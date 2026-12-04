import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Patch,
  Post,
  Req,
} from '@nestjs/common';
import { z } from 'zod';
import { DatabaseService } from '../../common/db/database.service';
import {
  AuthenticatedRequest,
  RequireFeature,
  RequireMfa,
  RequireRoles,
} from '../../common/guards/access-control.guard';
import { AuditService } from '../audit/audit.service';
import { validateClinicLogoBuffer } from './branding.validator';

const updateSettingsSchema = z.object({
  opdPrefix: z.string().regex(/^[A-Z0-9]{2,8}$/).optional(),
  calendarPrimaryMode: z.enum(['BS_PRIMARY_DUAL', 'AD_PRIMARY_DUAL']).optional(),
  defaultSlotMinutes: z.enum(['15', '20', '30']).or(z.number().int().min(10).max(120)).optional(),
  receiptPaperSize: z.enum(['80MM_THERMAL', 'A5_HALF_SHEET']).optional(),
  rxPrintMode: z.enum(['FULL_BRANDED_HEADER', 'PREPRINTED_LETTERHEAD_OVERLAY']).optional(),
  letterheadTopMarginMm: z.number().min(0).max(100).optional(),
  letterheadBottomMarginMm: z.number().min(0).max(100).optional(),
  confirmReminderLeadHours: z.number().int().min(1).max(72).optional(),
  unconfirmedAtRiskCutoffHours: z.number().int().min(1).max(24).optional(),
});

const brandingUploadSchema = z.object({
  base64Content: z.string().min(16),
  branchId: z.string().uuid().optional(),
  primaryColorHex: z.string().regex(/^#[0-9A-Fa-f]{6}$/).optional(),
});

/**
 * Versioned clinic settings and raster branding endpoints (FR-PLAT-04 / US-P0-008, 009, 013).
 * Settings changes create new immutable versions affecting future documents only.
 */
@Controller('tenant')
@RequireRoles('CLINIC_OWNER_ADMIN')
@RequireMfa()
export class TenantSettingsController {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  @Patch('settings')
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

  @Post('branding')
  @RequireFeature('FEAT_CORE_PMS_5WAY_LOOKUP', 'NEW_WORK')
  async uploadBranding(@Body() rawBody: unknown, @Req() req: AuthenticatedRequest) {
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

    const buffer = Buffer.from(parsed.data.base64Content, 'base64');
    const validation = validateClinicLogoBuffer(buffer);
    if (!validation.valid) {
      throw new BadRequestException({
        code: validation.errorCode,
        message: validation.message,
      });
    }

    const requestId = req.id || 'req-unknown';
    const ext = validation.detectedMime === 'image/png' ? 'png' : validation.detectedMime === 'image/jpeg' ? 'jpg' : 'webp';
    const objectKey = `tenants/${tenantId}/branding/logo-${Date.now()}.${ext}`;

    const saved = await this.db.withTenantTransaction(tenantId, async (client) => {
      const latest = await client.query(
        `SELECT settings_version, settings_json, branding_json
           FROM tenant_settings_versions
          WHERE tenant_id = $1
          ORDER BY settings_version DESC
          LIMIT 1`,
        [tenantId],
      );
      const nextVersion = latest.rowCount ? Number(latest.rows[0].settings_version) + 1 : 1;
      const brandingJson = {
        ...(latest.rows[0]?.branding_json || {}),
        logoObjectKey: objectKey,
        logoMimeType: validation.detectedMime,
        logoBytes: buffer.length,
        primaryColorHex: parsed.data.primaryColorHex ?? latest.rows[0]?.branding_json?.primaryColorHex ?? '#0F4C81',
      };

      await client.query(
        `INSERT INTO tenant_settings_versions
           (tenant_id, settings_version, settings_json, branding_json, changed_by_id)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          tenantId,
          nextVersion,
          JSON.stringify(latest.rows[0]?.settings_json || {}),
          JSON.stringify(brandingJson),
          req.principal?.principalId ?? null,
        ],
      );

      await this.audit.record(client, {
        tenantId,
        branchId: parsed.data.branchId ?? null,
        actorId: req.principal?.principalId ?? null,
        actorRole: 'CLINIC_OWNER_ADMIN',
        requestId,
        entityType: 'tenant_branding',
        operation: 'UPLOAD_LOGO',
        change: { settingsVersion: nextVersion, objectKey, mimeType: validation.detectedMime },
      });

      return { settingsVersion: nextVersion, branding: brandingJson };
    });

    return { data: saved, meta: { request_id: requestId }, error: null };
  }
}
