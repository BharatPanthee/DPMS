import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { getClinicBusinessDateAd } from '@dpms/bs-calendar';
import { DatabaseService } from '../../common/db/database.service';
import { ObjectStorageService } from '../../common/storage/object-storage.service';
import { AuditService } from '../audit/audit.service';
import { ValidRasterMime, validateClinicLogoBuffer } from './branding.validator';

export interface LogoAssetRecord {
  objectKey: string;
  mimeType: ValidRasterMime;
  bytes: number;
  width: number;
  height: number;
  sha256Hex: string;
  qualityWarning: 'LOW_RESOLUTION_FOR_PRINT' | null;
  uploadedAtUtc: string;
}

export interface BrandingDocument {
  logo?: LogoAssetRecord | null;
  // Backwards-compatible flattened fields kept in sync for legacy readers
  logoObjectKey?: string | null;
  logoMimeType?: ValidRasterMime | null;
  logoBytes?: number | null;
  primaryColorHex: string;
  branchOverrides?: Record<string, LogoAssetRecord | null>;
}

export type StorageQuotaWarning = 'QUOTA_80_PERCENT' | 'QUOTA_95_PERCENT' | null;

const BYTES_PER_GB = 1024 * 1024 * 1024;

@Injectable()
export class TenantBrandingService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    private readonly storage: ObjectStorageService,
  ) {}

  private computeStorageWarning(usedBytes: number, quotaBytes: number): StorageQuotaWarning {
    if (quotaBytes <= 0) return 'QUOTA_95_PERCENT';
    const ratio = usedBytes / quotaBytes;
    if (ratio >= 0.95) return 'QUOTA_95_PERCENT';
    if (ratio >= 0.8) return 'QUOTA_80_PERCENT';
    return null;
  }

  private async getStorageQuotaBytes(tenantId: string): Promise<number> {
    return this.db.withPlatformTransaction(async (client) => {
      const res = await client.query(
        'SELECT storage_quota_gb FROM tenant_licenses WHERE tenant_id = $1',
        [tenantId],
      );
      if (res.rowCount === 0) {
        throw new ForbiddenException({
          code: 'LICENSE_MISSING',
          message: 'Tenant license record is missing; uploads are denied.',
        });
      }
      return Number(res.rows[0].storage_quota_gb) * BYTES_PER_GB;
    });
  }

  async getActiveBranding(tenantId: string, branchId?: string) {
    const quotaBytes = await this.getStorageQuotaBytes(tenantId);

    const state = await this.db.withTenantTransaction(tenantId, async (client) => {
      const [latest, usageRes] = await Promise.all([
        client.query(
          `SELECT settings_version, settings_json, branding_json, created_at_utc
             FROM tenant_settings_versions
            WHERE tenant_id = $1
            ORDER BY settings_version DESC
            LIMIT 1`,
          [tenantId],
        ),
        client.query(
          `SELECT COALESCE(SUM(delta_quantity), 0)::bigint AS used_bytes
             FROM usage_events
            WHERE tenant_id = $1 AND meter_type = 'STORAGE_BYTES'`,
          [tenantId],
        ),
      ]);

      const settingsVersion = latest.rowCount ? Number(latest.rows[0].settings_version) : 0;
      const branding: BrandingDocument = {
        primaryColorHex: '#0F4C81',
        ...(latest.rows[0]?.branding_json || {}),
      };
      const usedBytes = Number(usageRes.rows[0]?.used_bytes ?? 0);

      // Resolve branch override falling back to tenant default logo (US-P0-013 / FR-PLAT-04)
      const branchOverride =
        branchId && branding.branchOverrides && Object.prototype.hasOwnProperty.call(branding.branchOverrides, branchId)
          ? branding.branchOverrides[branchId]
          : undefined;

      const resolvedLogo: LogoAssetRecord | null =
        branchOverride !== undefined
          ? branchOverride
          : branding.logo ??
            (branding.logoObjectKey
              ? {
                  objectKey: branding.logoObjectKey,
                  mimeType: (branding.logoMimeType ?? 'image/png') as ValidRasterMime,
                  bytes: Number(branding.logoBytes ?? 0),
                  width: 0,
                  height: 0,
                  sha256Hex: '',
                  qualityWarning: null,
                  uploadedAtUtc: latest.rows[0]?.created_at_utc ?? new Date().toISOString(),
                }
              : null);

      return {
        settingsVersion,
        settings: latest.rows[0]?.settings_json || {},
        branding,
        resolvedLogo,
        resolvedScope: branchOverride !== undefined ? ('BRANCH_OVERRIDE' as const) : ('TENANT_DEFAULT' as const),
        usedBytes,
      };
    });

    const signedDownload = state.resolvedLogo?.objectKey
      ? this.storage.getPresignedDownloadUrl({ key: state.resolvedLogo.objectKey })
      : null;

    return {
      settingsVersion: state.settingsVersion,
      settings: state.settings,
      branding: state.branding,
      resolvedLogo: state.resolvedLogo,
      resolvedScope: state.resolvedScope,
      signedLogoUrl: signedDownload?.url ?? null,
      signedLogoExpiresAtUtc: signedDownload?.expiresAtUtc ?? null,
      storageUsedBytes: state.usedBytes,
      storageQuotaBytes: quotaBytes,
      storageWarning: this.computeStorageWarning(state.usedBytes, quotaBytes),
    };
  }

  async uploadLogo(params: {
    tenantId: string;
    actorId: string | null;
    branchId?: string;
    base64Content: string;
    primaryColorHex?: string;
    idempotencyKey?: string;
    requestId: string;
  }) {
    const buffer = Buffer.from(params.base64Content, 'base64');
    const validation = validateClinicLogoBuffer(buffer);
    if (!validation.valid || !validation.detectedMime || !validation.width || !validation.height || !validation.sha256Hex) {
      throw new BadRequestException({
        code: validation.errorCode ?? 'UNSUPPORTED_LOGO_FORMAT',
        message: validation.message ?? 'Invalid logo image.',
      });
    }

    const quotaBytes = await this.getStorageQuotaBytes(params.tenantId);
    const reservationKey = params.idempotencyKey || `logo-${randomUUID()}`;

    // Step 1: Atomically serialize & reserve storage quota before uploading to S3 (FR-PLAT-01)
    const reservation = await this.db.withTenantTransaction(params.tenantId, async (client) => {
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`dpms:storage_quota:${params.tenantId}`],
      );

      if (params.branchId) {
        const bCheck = await client.query(
          'SELECT 1 FROM branches WHERE tenant_id = $1 AND id = $2 AND is_active = TRUE',
          [params.tenantId, params.branchId],
        );
        if (bCheck.rowCount === 0) {
          throw new NotFoundException({
            code: 'BRANCH_NOT_FOUND',
            message: 'Target branch not found in this tenant.',
          });
        }
      }

      const existingRes = await client.query(
        `SELECT id, status, expires_at_utc
           FROM usage_reservations
          WHERE tenant_id = $1 AND meter_type = 'STORAGE_BYTES' AND idempotency_key = $2`,
        [params.tenantId, reservationKey],
      );
      if (existingRes.rowCount) {
        const ex = existingRes.rows[0];
        if (ex.status === 'COMMITTED') {
          throw new ConflictException({
            code: 'IDEMPOTENCY_KEY_REUSED',
            message: 'This logo upload idempotency key has already been committed.',
          });
        }
        if (ex.status === 'RESERVED' && new Date(ex.expires_at_utc).getTime() > Date.now()) {
          throw new ConflictException({
            code: 'UPLOAD_IN_PROGRESS',
            message: 'A logo upload with this idempotency key is already in progress.',
          });
        }
      }

      // Single combined statement snapshot under dpms:storage_quota:<tenantId> lock (prevents missed concurrent commits)
      const usageSnapshot = await client.query(
        `SELECT
           (SELECT COALESCE(SUM(delta_quantity), 0)::bigint
              FROM usage_events
             WHERE tenant_id = $1 AND meter_type = 'STORAGE_BYTES') AS used_bytes,
           (SELECT COALESCE(SUM(quantity), 0)::bigint
              FROM usage_reservations
             WHERE tenant_id = $1
               AND meter_type = 'STORAGE_BYTES'
               AND status = 'RESERVED'
               AND expires_at_utc > now()) AS reserved_bytes`,
        [params.tenantId],
      );

      const committedBytes = Number(usageSnapshot.rows[0]?.used_bytes ?? 0);
      const pendingReserved = Number(usageSnapshot.rows[0]?.reserved_bytes ?? 0);
      const projectedBytes = committedBytes + pendingReserved + buffer.length;

      if (projectedBytes > quotaBytes) {
        await this.audit.record(client, {
          tenantId: params.tenantId,
          branchId: params.branchId ?? null,
          actorId: params.actorId,
          actorRole: 'CLINIC_OWNER_ADMIN',
          requestId: params.requestId,
          entityType: 'tenant_branding',
          operation: 'UPLOAD_LOGO',
          outcome: 'DENIED',
          change: { reason: 'STORAGE_QUOTA_EXCEEDED', projectedBytes, quotaBytes },
        });
        return { allowed: false as const, projectedBytes };
      }

      const ins = await client.query(
        `INSERT INTO usage_reservations
           (tenant_id, meter_type, quantity, idempotency_key, status, expires_at_utc)
         VALUES ($1, 'STORAGE_BYTES', $2, $3, 'RESERVED', now() + interval '5 minutes')
         ON CONFLICT (tenant_id, meter_type, idempotency_key) DO UPDATE SET
           quantity = EXCLUDED.quantity,
           status = 'RESERVED',
           expires_at_utc = EXCLUDED.expires_at_utc
         RETURNING id`,
        [params.tenantId, buffer.length, reservationKey],
      );
      return {
        allowed: true as const,
        reservationId: ins.rows[0].id as string,
        projectedBytes,
      };
    });

    if (!reservation.allowed) {
      throw new ForbiddenException({
        code: 'STORAGE_QUOTA_EXCEEDED',
        message: 'Tenant storage quota exceeded; upgrade plan or clear unused optional uploads.',
        details: { projectedBytes: reservation.projectedBytes, quotaBytes },
      });
    }

    const ext =
      validation.detectedMime === 'image/png'
        ? 'png'
        : validation.detectedMime === 'image/jpeg'
          ? 'jpg'
          : 'webp';
    const objectKey = `tenants/${params.tenantId}/branding/${randomUUID()}.${ext}`;

    // Step 2: Upload to private S3/MinIO; release reservation immediately if upload fails
    try {
      await this.storage.putObject({
        key: objectKey,
        body: buffer,
        contentType: validation.detectedMime,
        sha256Hex: validation.sha256Hex,
      });
    } catch (uploadErr) {
      await this.db.withTenantTransaction(params.tenantId, async (client) => {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
          `dpms:storage_quota:${params.tenantId}`,
        ]);
        await client.query(
          `UPDATE usage_reservations
              SET status = 'RELEASED'
            WHERE tenant_id = $1 AND id = $2 AND status = 'RESERVED'`,
          [params.tenantId, reservation.reservationId],
        );
      });
      throw uploadErr;
    }

    // Step 3: Commit immutable settings version + storage usage event + audit record
    const logoRecord: LogoAssetRecord = {
      objectKey,
      mimeType: validation.detectedMime,
      bytes: buffer.length,
      width: validation.width,
      height: validation.height,
      sha256Hex: validation.sha256Hex,
      qualityWarning: validation.qualityWarning ?? null,
      uploadedAtUtc: new Date().toISOString(),
    };
    const billingPeriod = getClinicBusinessDateAd(new Date()).slice(0, 7);

    const committed = await this.db.withTenantTransaction(params.tenantId, async (client) => {
      // Acquire storage_quota lock BEFORE tenant_settings lock (consistent lock hierarchy)
      // so finalization is strictly serialized with concurrent storage quota reservations.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `dpms:storage_quota:${params.tenantId}`,
      ]);
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`dpms:tenant_settings:${params.tenantId}`],
      );

      const latest = await client.query(
        `SELECT settings_version, settings_json, branding_json
           FROM tenant_settings_versions
          WHERE tenant_id = $1
          ORDER BY settings_version DESC
          LIMIT 1`,
        [params.tenantId],
      );
      const nextVersion = latest.rowCount ? Number(latest.rows[0].settings_version) + 1 : 1;
      const prevBranding: BrandingDocument = {
        primaryColorHex: '#0F4C81',
        ...(latest.rows[0]?.branding_json || {}),
      };

      const nextBranding: BrandingDocument = {
        ...prevBranding,
        primaryColorHex: params.primaryColorHex ?? prevBranding.primaryColorHex ?? '#0F4C81',
      };

      if (params.branchId) {
        nextBranding.branchOverrides = {
          ...(prevBranding.branchOverrides || {}),
          [params.branchId]: logoRecord,
        };
      } else {
        nextBranding.logo = logoRecord;
        nextBranding.logoObjectKey = objectKey;
        nextBranding.logoMimeType = validation.detectedMime;
        nextBranding.logoBytes = buffer.length;
      }

      await client.query(
        `INSERT INTO tenant_settings_versions
           (tenant_id, settings_version, settings_json, branding_json, changed_by_id)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          params.tenantId,
          nextVersion,
          JSON.stringify(latest.rows[0]?.settings_json || {}),
          JSON.stringify(nextBranding),
          params.actorId,
        ],
      );

      await client.query(
        `UPDATE usage_reservations
            SET status = 'COMMITTED'
          WHERE tenant_id = $1 AND id = $2`,
        [params.tenantId, reservation.reservationId],
      );

      await client.query(
        `INSERT INTO usage_events
           (tenant_id, meter_type, delta_quantity, source_ref, billing_period)
         VALUES ($1, 'STORAGE_BYTES', $2, $3, $4)`,
        [params.tenantId, buffer.length, objectKey, billingPeriod],
      );

      const totalUsedRes = await client.query(
        `SELECT COALESCE(SUM(delta_quantity), 0)::bigint AS used_bytes
           FROM usage_events
          WHERE tenant_id = $1 AND meter_type = 'STORAGE_BYTES'`,
        [params.tenantId],
      );
      const storageUsedBytes = Number(totalUsedRes.rows[0]?.used_bytes ?? buffer.length);

      await this.audit.record(client, {
        tenantId: params.tenantId,
        branchId: params.branchId ?? null,
        actorId: params.actorId,
        actorRole: 'CLINIC_OWNER_ADMIN',
        requestId: params.requestId,
        entityType: 'tenant_branding',
        operation: 'UPLOAD_LOGO',
        change: {
          settingsVersion: nextVersion,
          objectKey,
          mimeType: validation.detectedMime,
          bytes: buffer.length,
          width: validation.width,
          height: validation.height,
          qualityWarning: logoRecord.qualityWarning,
          branchOverride: Boolean(params.branchId),
        },
      });

      return { settingsVersion: nextVersion, branding: nextBranding, storageUsedBytes };
    });

    const signed = this.storage.getPresignedDownloadUrl({ key: objectKey });

    return {
      settingsVersion: committed.settingsVersion,
      branding: committed.branding,
      resolvedLogo: logoRecord,
      signedLogoUrl: signed.url,
      signedLogoExpiresAtUtc: signed.expiresAtUtc,
      qualityWarning: logoRecord.qualityWarning,
      storageUsedBytes: committed.storageUsedBytes,
      storageQuotaBytes: quotaBytes,
      storageWarning: this.computeStorageWarning(committed.storageUsedBytes, quotaBytes),
    };
  }

  /**
   * Clears the active tenant or branch logo pointer via a new immutable settings version.
   * Retains prior S3 objects so already-issued receipts/prescriptions remain intact (FR-PLAT-01 / INTEGRATIONS §6).
   */
  async removeLogo(params: {
    tenantId: string;
    actorId: string | null;
    branchId?: string;
    requestId: string;
  }) {
    return this.db.withTenantTransaction(params.tenantId, async (client) => {
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`dpms:tenant_settings:${params.tenantId}`],
      );

      const latest = await client.query(
        `SELECT settings_version, settings_json, branding_json
           FROM tenant_settings_versions
          WHERE tenant_id = $1
          ORDER BY settings_version DESC
          LIMIT 1`,
        [params.tenantId],
      );
      const nextVersion = latest.rowCount ? Number(latest.rows[0].settings_version) + 1 : 1;
      const prevBranding: BrandingDocument = {
        primaryColorHex: '#0F4C81',
        ...(latest.rows[0]?.branding_json || {}),
      };
      const nextBranding: BrandingDocument = { ...prevBranding };

      if (params.branchId) {
        const nextOverrides = { ...(prevBranding.branchOverrides || {}) };
        delete nextOverrides[params.branchId];
        nextBranding.branchOverrides = nextOverrides;
      } else {
        nextBranding.logo = null;
        nextBranding.logoObjectKey = null;
        nextBranding.logoMimeType = null;
        nextBranding.logoBytes = null;
      }

      await client.query(
        `INSERT INTO tenant_settings_versions
           (tenant_id, settings_version, settings_json, branding_json, changed_by_id)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          params.tenantId,
          nextVersion,
          JSON.stringify(latest.rows[0]?.settings_json || {}),
          JSON.stringify(nextBranding),
          params.actorId,
        ],
      );

      await this.audit.record(client, {
        tenantId: params.tenantId,
        branchId: params.branchId ?? null,
        actorId: params.actorId,
        actorRole: 'CLINIC_OWNER_ADMIN',
        requestId: params.requestId,
        entityType: 'tenant_branding',
        operation: 'REMOVE_LOGO',
        change: { settingsVersion: nextVersion, branchOverrideCleared: Boolean(params.branchId) },
      });

      return { settingsVersion: nextVersion, branding: nextBranding };
    });
  }
}
