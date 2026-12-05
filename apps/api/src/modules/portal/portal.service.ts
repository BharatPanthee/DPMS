import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { createHmac, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { getClinicBusinessDateAd } from '@dpms/bs-calendar';
import { evaluateEntitlement } from '@dpms/shared';
import { EntitlementCacheService } from '../../common/cache/entitlement-cache.service';
import { DatabaseService } from '../../common/db/database.service';
import { ObjectStorageService } from '../../common/storage/object-storage.service';
import { AuditService } from '../audit/audit.service';
import { AuthService } from '../auth/auth.service';
import {
  generateOpaqueRefreshToken,
  sha256Hex,
  signAccessToken,
} from '../auth/crypto.util';
import {
  EMAIL_PROVIDER_ADAPTER,
  EmailProviderAdapter,
  SMS_PROVIDER_ADAPTER,
  SmsProviderAdapter,
} from '../notifications/notification-providers';
import { renderLocalizedNotification } from '../notifications/notification-templates.util';
import {
  computePatientAgeSummary,
  normalizeNepalPhone,
} from '../patients/patient-search.util';
import { UsageMeterService, computeQuotaWarning } from '../usage/usage-meter.service';

export type PortalChannel = 'SMS' | 'EMAIL';
export type PortalGrantBasis = 'SELF' | 'GUARDIAN' | 'DELEGATE';
export type PortalGrantScope =
  | 'PROFILE_VIEW'
  | 'APPOINTMENTS'
  | 'FINANCE_RECEIPTS'
  | 'CLINICAL_DOCUMENTS'
  | 'SHARED_IMAGING';
export type PortalSharedRecordType =
  | 'CONSENT_PDF'
  | 'RX_PDF'
  | 'IRD_RECEIPT_PDF'
  | 'SHARED_IMAGE';

const RECORD_TYPE_REQUIRED_SCOPE: Record<PortalSharedRecordType, PortalGrantScope> = {
  CONSENT_PDF: 'CLINICAL_DOCUMENTS',
  RX_PDF: 'CLINICAL_DOCUMENTS',
  IRD_RECEIPT_PDF: 'FINANCE_RECEIPTS',
  SHARED_IMAGE: 'SHARED_IMAGING',
};

const ALLOWED_ASSET_MIME_EXT: Record<string, string> = {
  'application/pdf': 'pdf',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
};
const MAX_PATIENT_ASSET_BYTES = 10 * 1024 * 1024; // 10 MB
const BYTES_PER_GB = 1024 * 1024 * 1024;

export function buildAuthorizedPatientAssetPrefix(
  tenantId: string,
  branchId: string,
  patientId: string,
): string {
  return `tenants/${tenantId}/branches/${branchId}/patients/${patientId}/assets/`;
}

function normalizeBranchScope(actorBranchIds?: string[]): string[] | null {
  if (!actorBranchIds || actorBranchIds.length === 0) return null;
  return Array.from(new Set(actorBranchIds));
}

function assertBranchAllowed(actorBranchIds: string[] | undefined, targetBranchId: string): void {
  const scope = normalizeBranchScope(actorBranchIds);
  if (scope && !scope.includes(targetBranchId)) {
    throw new ForbiddenException({
      code: 'BRANCH_SCOPE_DENIED',
      message: 'Your role is not authorized to manage portal access for this branch.',
    });
  }
}

function normalizePortalContact(channel: PortalChannel, raw: string): { normalized: string; display: string } {
  const trimmed = raw.trim();
  if (channel === 'SMS') {
    const norm = normalizeNepalPhone(trimmed);
    if (!norm || norm.length < 7) {
      throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Valid mobile number is required.' });
    }
    return { normalized: norm, display: trimmed };
  }
  const norm = trimmed.toLowerCase();
  if (!norm.includes('@') || norm.length < 5) {
    throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Valid email address is required.' });
  }
  return { normalized: norm, display: trimmed };
}

@Injectable()
export class PatientPortalService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    private readonly authService: AuthService,
    private readonly entitlements: EntitlementCacheService,
    private readonly usageMeter: UsageMeterService,
    private readonly storage: ObjectStorageService,
    @Inject(EMAIL_PROVIDER_ADAPTER) private readonly emailAdapter: EmailProviderAdapter,
    @Inject(SMS_PROVIDER_ADAPTER) private readonly smsAdapter: SmsProviderAdapter,
  ) {}

  private hashOtp(challengeId: string, otpCode: string): string {
    return createHmac('sha256', this.authService.config.jwtAccessSecret)
      .update(`${challengeId}:${otpCode}`)
      .digest('hex');
  }

  private async assertPortalEnabled(tenantId: string, actionClass: 'NEW_WORK' | 'HISTORICAL_READ_EXPORT' = 'NEW_WORK') {
    const ent = await this.entitlements.getEntitlements(tenantId);
    const decision = evaluateEntitlement(ent, 'FEAT_CLIENT_PATIENT_PORTAL', actionClass);
    if (!decision.allowed) {
      throw new ForbiddenException({
        code: decision.code || 'FEATURE_DISABLED',
        message: decision.reason || 'FEAT_CLIENT_PATIENT_PORTAL is not enabled for this clinic.',
      });
    }
  }

  private async resolveTenantBySlug(tenantSlug: string): Promise<{ tenantId: string; clinicName: string } | null> {
    return this.db.withPlatformTransaction(async (client) => {
      const res = await client.query('SELECT id, name FROM tenants WHERE slug = $1', [tenantSlug.toLowerCase().trim()]);
      if (res.rowCount === 0) return null;
      return { tenantId: res.rows[0].id as string, clinicName: res.rows[0].name as string };
    });
  }

  // =========================================================================
  // 1. Staff-Assisted Portal Account Linkage & Explicit Grants (FR-ID-04)
  // =========================================================================

  /**
   * Creates or links a `portal_accounts` identity (consuming 0 clinic staff seats) and issues
   * an explicit, evidence-backed, revocable `patient_access_grants` record (FR-ID-04 / US-P1-010).
   */
  async grantPortalAccess(params: {
    tenantId: string;
    patientId: string;
    primaryChannel: PortalChannel;
    contactValue: string;
    grantBasis: PortalGrantBasis;
    allowedScopes: PortalGrantScope[];
    evidenceReference: string;
    effectiveToUtc?: string | null;
    actorId: string;
    actorRole: string;
    actorBranchIds?: string[];
    requestId: string;
  }) {
    await this.assertPortalEnabled(params.tenantId, 'NEW_WORK');
    const uniqueScopes = Array.from(new Set(params.allowedScopes));
    if (uniqueScopes.length === 0) {
      throw new BadRequestException({ code: 'SCOPES_REQUIRED', message: 'At least one portal scope is required.' });
    }
    const evidence = params.evidenceReference.trim();
    if (evidence.length < 4) {
      throw new BadRequestException({
        code: 'EVIDENCE_REQUIRED',
        message: 'Staff identity verification evidence is required before granting portal access (FR-ID-04).',
      });
    }
    const { normalized, display } = normalizePortalContact(params.primaryChannel, params.contactValue);

    return this.db.withTenantTransaction(params.tenantId, async (client) => {
      const pRes = await client.query(
        'SELECT id, branch_id FROM patients WHERE tenant_id = $1 AND id = $2',
        [params.tenantId, params.patientId],
      );
      if (pRes.rowCount === 0) {
        throw new NotFoundException({ code: 'PATIENT_NOT_FOUND', message: 'Patient not found.' });
      }
      const branchId = pRes.rows[0].branch_id as string;
      assertBranchAllowed(params.actorBranchIds, branchId);

      // Upsert portal account (0 clinic staff seats consumed)
      const accRes = await client.query(
        `INSERT INTO portal_accounts (
           tenant_id, primary_channel, contact_normalized, contact_display, is_active, created_by_staff_id
         ) VALUES ($1, $2, $3, $4, TRUE, $5)
         ON CONFLICT (tenant_id, primary_channel, contact_normalized)
         DO UPDATE SET is_active = TRUE, contact_display = EXCLUDED.contact_display, updated_at_utc = now()
         RETURNING id`,
        [params.tenantId, params.primaryChannel, normalized, display, params.actorId],
      );
      const portalAccountId = accRes.rows[0].id as string;

      const grantIns = await client.query(
        `INSERT INTO patient_access_grants (
           tenant_id, portal_account_id, patient_id, grant_basis, allowed_scopes,
           evidence_reference, granted_by_staff_id, effective_to_utc
         ) VALUES ($1, $2, $3, $4, $5::text[], $6, $7, $8)
         RETURNING id, effective_from_utc, effective_to_utc, version`,
        [
          params.tenantId,
          portalAccountId,
          params.patientId,
          params.grantBasis,
          uniqueScopes,
          evidence,
          params.actorId,
          params.effectiveToUtc ?? null,
        ],
      );
      const grantId = grantIns.rows[0].id as string;

      await this.audit.record(client, {
        tenantId: params.tenantId,
        branchId,
        actorId: params.actorId,
        actorRole: params.actorRole,
        requestId: params.requestId,
        entityType: 'patient_access_grant',
        entityId: grantId,
        operation: 'GRANT_PORTAL_ACCESS',
        change: {
          portalAccountId,
          patientId: params.patientId,
          grantBasis: params.grantBasis,
          allowedScopes: uniqueScopes,
          evidenceReference: evidence,
        },
      });

      return {
        grantId,
        portalAccountId,
        patientId: params.patientId,
        primaryChannel: params.primaryChannel,
        contactNormalized: normalized,
        grantBasis: params.grantBasis,
        allowedScopes: uniqueScopes,
        effectiveFromUtc: new Date(grantIns.rows[0].effective_from_utc).toISOString(),
        effectiveToUtc: grantIns.rows[0].effective_to_utc
          ? new Date(grantIns.rows[0].effective_to_utc).toISOString()
          : null,
        version: Number(grantIns.rows[0].version),
      };
    });
  }

  /**
   * Immediately revokes a portal access grant (AT-ID-04: blocks future portal reads/downloads instantly).
   */
  async revokePortalAccess(params: {
    tenantId: string;
    grantId: string;
    reason: string;
    actorId: string;
    actorRole: string;
    actorBranchIds?: string[];
    requestId: string;
  }) {
    return this.db.withTenantTransaction(params.tenantId, async (client) => {
      const checkRes = await client.query(
        `SELECT g.id, g.patient_id, g.portal_account_id, p.branch_id
           FROM patient_access_grants g
           JOIN patients p ON p.tenant_id = g.tenant_id AND p.id = g.patient_id
          WHERE g.tenant_id = $1 AND g.id = $2 AND g.revoked_at_utc IS NULL
          FOR UPDATE OF g`,
        [params.tenantId, params.grantId],
      );
      if (checkRes.rowCount === 0) {
        throw new NotFoundException({ code: 'PORTAL_GRANT_NOT_FOUND', message: 'Active portal grant not found.' });
      }
      const row = checkRes.rows[0];
      assertBranchAllowed(params.actorBranchIds, row.branch_id as string);

      await client.query(
        `UPDATE patient_access_grants
            SET revoked_at_utc = now(),
                revoked_by_id = $3,
                revoked_reason = $4,
                version = version + 1
          WHERE tenant_id = $1 AND id = $2`,
        [params.tenantId, params.grantId, params.actorId, params.reason.trim()],
      );

      await this.audit.record(client, {
        tenantId: params.tenantId,
        branchId: row.branch_id as string,
        actorId: params.actorId,
        actorRole: params.actorRole,
        requestId: params.requestId,
        entityType: 'patient_access_grant',
        entityId: params.grantId,
        operation: 'REVOKE_PORTAL_ACCESS',
        change: {
          patientId: row.patient_id,
          portalAccountId: row.portal_account_id,
          reason: params.reason.trim(),
        },
      });

      return { grantId: params.grantId, revoked: true };
    });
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

  private async releaseStorageReservation(tenantId: string, reservationId: string): Promise<void> {
    await this.db
      .withTenantTransaction(tenantId, async (client) => {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
          `dpms:storage_quota:${tenantId}`,
        ]);
        await client.query(
          `UPDATE usage_reservations
              SET status = 'RELEASED'
            WHERE tenant_id = $1 AND id = $2 AND meter_type = 'STORAGE_BYTES' AND status = 'RESERVED'`,
          [tenantId, reservationId],
        );
      })
      .catch(() => {});
  }

  /**
   * Registers a server-owned patient asset under an opaque tenant/branch/patient-scoped storage key
   * with atomic `STORAGE_BYTES` quota reservation, usage accounting, and failure cleanup
   * (FR-PLAT-01 / FR-CLI-05 / SECURITY-AND-OFFLINE.md §8). Callers can NEVER supply arbitrary storage keys.
   */
  async uploadPatientAsset(params: {
    tenantId: string;
    patientId: string;
    mimeType: string;
    base64Content: string;
    actorId: string;
    actorRole: string;
    actorBranchIds?: string[];
    requestId: string;
  }) {
    const ext = ALLOWED_ASSET_MIME_EXT[params.mimeType];
    if (!ext) {
      throw new BadRequestException({
        code: 'UNSUPPORTED_ASSET_TYPE',
        message: 'Only PDF, PNG, JPEG, and WebP patient assets are permitted.',
      });
    }
    const buf = Buffer.from(params.base64Content, 'base64');
    if (buf.length === 0 || buf.length > MAX_PATIENT_ASSET_BYTES) {
      throw new BadRequestException({
        code: 'INVALID_ASSET_SIZE',
        message: `Asset size must be between 1 byte and ${MAX_PATIENT_ASSET_BYTES} bytes.`,
      });
    }

    const quotaBytes = await this.getStorageQuotaBytes(params.tenantId);
    const assetId = randomUUID();
    const reservationKey = `patient-asset:${assetId}`;

    // Step 1: Atomically validate patient/branch AND reserve STORAGE_BYTES quota under shared tenant storage lock
    const reserved = await this.db.withTenantTransaction(params.tenantId, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `dpms:storage_quota:${params.tenantId}`,
      ]);

      const pRes = await client.query(
        'SELECT id, branch_id FROM patients WHERE tenant_id = $1 AND id = $2',
        [params.tenantId, params.patientId],
      );
      if (pRes.rowCount === 0) {
        throw new NotFoundException({ code: 'PATIENT_NOT_FOUND', message: 'Patient not found.' });
      }
      const branchId = pRes.rows[0].branch_id as string;
      assertBranchAllowed(params.actorBranchIds, branchId);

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
      const projectedBytes = committedBytes + pendingReserved + buf.length;

      if (projectedBytes > quotaBytes) {
        await this.audit.record(client, {
          tenantId: params.tenantId,
          branchId,
          actorId: params.actorId,
          actorRole: params.actorRole,
          requestId: params.requestId,
          entityType: 'patient_asset',
          operation: 'UPLOAD_PATIENT_ASSET',
          outcome: 'DENIED',
          change: {
            patientId: params.patientId,
            reason: 'STORAGE_QUOTA_EXCEEDED',
            projectedBytes,
            quotaBytes,
          },
        });
        return { allowed: false as const, projectedBytes };
      }

      const resIns = await client.query(
        `INSERT INTO usage_reservations
           (tenant_id, meter_type, quantity, idempotency_key, status, expires_at_utc)
         VALUES ($1, 'STORAGE_BYTES', $2, $3, 'RESERVED', now() + interval '5 minutes')
         RETURNING id`,
        [params.tenantId, buf.length, reservationKey],
      );

      return {
        allowed: true as const,
        branchId,
        reservationId: resIns.rows[0].id as string,
      };
    });

    if (!reserved.allowed) {
      throw new ForbiddenException({
        code: 'STORAGE_QUOTA_EXCEEDED',
        message: 'Tenant storage quota exceeded; upgrade plan or reclaim unused uploads.',
        details: { projectedBytes: reserved.projectedBytes, quotaBytes },
      });
    }

    const patientBranchId = reserved.branchId;
    const objectKey = `${buildAuthorizedPatientAssetPrefix(params.tenantId, patientBranchId, params.patientId)}${assetId}.${ext}`;

    // Step 2: Upload bytes to private object storage; release reservation immediately on failure
    let stored: { key: string; bytes: number; sha256Hex: string };
    try {
      stored = await this.storage.putObject({
        key: objectKey,
        body: buf,
        contentType: params.mimeType,
      });
    } catch (uploadErr) {
      await this.releaseStorageReservation(params.tenantId, reserved.reservationId);
      throw uploadErr;
    }

    // Step 3: Revalidate active reservation expiry & fresh tenant quota under lock before committing
    const billingPeriod = getClinicBusinessDateAd(new Date()).slice(0, 7);
    let finalized:
      | {
          ok: true;
          result: {
            assetId: string;
            patientId: string;
            branchId: string;
            mimeType: string;
            sizeBytes: number;
            sha256Hex: string;
            storageUsedBytes: number;
            storageWarning: ReturnType<typeof computeQuotaWarning>['warning'];
            createdAtUtc: string;
          };
        }
      | {
          ok: false;
          reason: 'STORAGE_QUOTA_EXCEEDED' | 'UPLOAD_RESERVATION_EXPIRED' | 'UPLOAD_RESERVATION_INVALID';
          projectedBytes: number;
          quotaBytes: number;
        };

    try {
      const freshQuotaBytes = await this.getStorageQuotaBytes(params.tenantId);

      finalized = await this.db.withTenantTransaction(params.tenantId, async (client) => {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
          `dpms:storage_quota:${params.tenantId}`,
        ]);

        const resRow = await client.query(
          `SELECT status, (expires_at_utc <= now()) AS is_expired
             FROM usage_reservations
            WHERE tenant_id = $1
              AND id = $2
              AND meter_type = 'STORAGE_BYTES'
              FOR UPDATE`,
          [params.tenantId, reserved.reservationId],
        );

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
                 AND expires_at_utc > now()
                 AND id <> $2) AS other_reserved_bytes`,
          [params.tenantId, reserved.reservationId],
        );
        const committedBytes = Number(usageSnapshot.rows[0]?.used_bytes ?? 0);
        const otherReservedBytes = Number(usageSnapshot.rows[0]?.other_reserved_bytes ?? 0);
        const projectedBytes = committedBytes + otherReservedBytes + stored.bytes;

        const status = resRow.rows[0]?.status as string | undefined;
        const isExpired = Boolean(resRow.rows[0]?.is_expired);

        if (resRow.rowCount === 0 || status !== 'RESERVED') {
          return {
            ok: false as const,
            reason: 'UPLOAD_RESERVATION_INVALID' as const,
            projectedBytes,
            quotaBytes: freshQuotaBytes,
          };
        }

        if (projectedBytes > freshQuotaBytes) {
          await client.query(
            `UPDATE usage_reservations
                SET status = 'RELEASED'
              WHERE tenant_id = $1 AND id = $2 AND meter_type = 'STORAGE_BYTES' AND status = 'RESERVED'`,
            [params.tenantId, reserved.reservationId],
          );
          await this.audit.record(client, {
            tenantId: params.tenantId,
            branchId: patientBranchId,
            actorId: params.actorId,
            actorRole: params.actorRole,
            requestId: params.requestId,
            entityType: 'patient_asset',
            operation: 'UPLOAD_PATIENT_ASSET',
            outcome: 'DENIED',
            change: {
              patientId: params.patientId,
              reason: isExpired ? 'RESERVATION_EXPIRED_QUOTA_EXCEEDED' : 'STORAGE_QUOTA_EXCEEDED',
              projectedBytes,
              quotaBytes: freshQuotaBytes,
            },
          });
          return {
            ok: false as const,
            reason: 'STORAGE_QUOTA_EXCEEDED' as const,
            projectedBytes,
            quotaBytes: freshQuotaBytes,
          };
        }

        if (isExpired) {
          await client.query(
            `UPDATE usage_reservations
                SET status = 'RELEASED'
              WHERE tenant_id = $1 AND id = $2 AND meter_type = 'STORAGE_BYTES' AND status = 'RESERVED'`,
            [params.tenantId, reserved.reservationId],
          );
          await this.audit.record(client, {
            tenantId: params.tenantId,
            branchId: patientBranchId,
            actorId: params.actorId,
            actorRole: params.actorRole,
            requestId: params.requestId,
            entityType: 'patient_asset',
            operation: 'UPLOAD_PATIENT_ASSET',
            outcome: 'DENIED',
            change: {
              patientId: params.patientId,
              reason: 'UPLOAD_RESERVATION_EXPIRED',
              projectedBytes,
              quotaBytes: freshQuotaBytes,
            },
          });
          return {
            ok: false as const,
            reason: 'UPLOAD_RESERVATION_EXPIRED' as const,
            projectedBytes,
            quotaBytes: freshQuotaBytes,
          };
        }

        const commitRes = await client.query(
          `UPDATE usage_reservations
              SET status = 'COMMITTED'
            WHERE tenant_id = $1
              AND id = $2
              AND meter_type = 'STORAGE_BYTES'
              AND status = 'RESERVED'
              AND expires_at_utc > now()`,
          [params.tenantId, reserved.reservationId],
        );
        if (commitRes.rowCount !== 1) {
          return {
            ok: false as const,
            reason: 'UPLOAD_RESERVATION_EXPIRED' as const,
            projectedBytes,
            quotaBytes: freshQuotaBytes,
          };
        }

        const ins = await client.query(
          `INSERT INTO patient_assets (
             id, tenant_id, branch_id, patient_id, object_key,
             mime_type, size_bytes, sha256_hex, uploaded_by_staff_id
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           RETURNING id, created_at_utc`,
          [
            assetId,
            params.tenantId,
            patientBranchId,
            params.patientId,
            stored.key,
            params.mimeType,
            stored.bytes,
            stored.sha256Hex,
            params.actorId,
          ],
        );

        await client.query(
          `INSERT INTO usage_events
             (tenant_id, meter_type, delta_quantity, source_ref, billing_period)
           VALUES ($1, 'STORAGE_BYTES', $2, $3, $4)`,
          [params.tenantId, stored.bytes, reservationKey, billingPeriod],
        );

        const totalRes = await client.query(
          `SELECT COALESCE(SUM(delta_quantity), 0)::bigint AS used_bytes
             FROM usage_events
            WHERE tenant_id = $1 AND meter_type = 'STORAGE_BYTES'`,
          [params.tenantId],
        );
        const storageUsedBytes = Math.max(0, Number(totalRes.rows[0]?.used_bytes ?? 0));
        const { warning: storageWarning } = computeQuotaWarning(storageUsedBytes, freshQuotaBytes);

        await this.audit.record(client, {
          tenantId: params.tenantId,
          branchId: patientBranchId,
          actorId: params.actorId,
          actorRole: params.actorRole,
          requestId: params.requestId,
          entityType: 'patient_asset',
          entityId: assetId,
          operation: 'UPLOAD_PATIENT_ASSET',
          change: {
            patientId: params.patientId,
            mimeType: params.mimeType,
            sizeBytes: stored.bytes,
            sha256Hex: stored.sha256Hex,
            storageUsedBytes,
          },
        });

        return {
          ok: true as const,
          result: {
            assetId,
            patientId: params.patientId,
            branchId: patientBranchId,
            mimeType: params.mimeType,
            sizeBytes: stored.bytes,
            sha256Hex: stored.sha256Hex,
            storageUsedBytes,
            storageWarning,
            createdAtUtc: new Date(ins.rows[0].created_at_utc).toISOString(),
          },
        };
      });
    } catch (commitErr) {
      await this.storage.deleteObject(stored.key).catch(() => undefined);
      await this.releaseStorageReservation(params.tenantId, reserved.reservationId);
      throw commitErr;
    }

    if (!finalized.ok) {
      await this.storage.deleteObject(stored.key).catch(() => undefined);
      if (finalized.reason === 'STORAGE_QUOTA_EXCEEDED') {
        throw new ForbiddenException({
          code: 'STORAGE_QUOTA_EXCEEDED',
          message: 'Tenant storage quota exceeded before upload finalization; uploaded object was cleaned up.',
          details: { projectedBytes: finalized.projectedBytes, quotaBytes: finalized.quotaBytes },
        });
      }
      throw new ConflictException({
        code: finalized.reason,
        message: 'Upload storage reservation expired or became invalid before finalization; retry the upload.',
      });
    }

    return finalized.result;
  }

  /**
   * Staff/clinician helper to register a patient-visible document or clinician-shared X-ray
   * (`sharedWithPatient` explicitly controls visibility per US-P1-011 / FR-CLI-05).
   * Resolves storage keys STRICTLY through authorized `patient_assets` owned by the same
   * tenant, branch, and patient — never accepting arbitrary client-supplied object keys!
   */
  async publishSharedRecord(params: {
    tenantId: string;
    patientId: string;
    recordType: PortalSharedRecordType;
    title: string;
    sharedWithPatient: boolean;
    assetId?: string | null;
    summaryJson?: Record<string, unknown>;
    actorId: string;
    actorRole: string;
    actorBranchIds?: string[];
    requestId: string;
  }) {
    return this.db.withTenantTransaction(params.tenantId, async (client) => {
      const pRes = await client.query(
        'SELECT id, branch_id FROM patients WHERE tenant_id = $1 AND id = $2',
        [params.tenantId, params.patientId],
      );
      if (pRes.rowCount === 0) {
        throw new NotFoundException({ code: 'PATIENT_NOT_FOUND', message: 'Patient not found.' });
      }
      const branchId = pRes.rows[0].branch_id as string;
      assertBranchAllowed(params.actorBranchIds, branchId);

      let verifiedAssetId: string | null = null;
      if (params.assetId) {
        const assetRes = await client.query(
          `SELECT id, branch_id, patient_id, object_key
             FROM patient_assets
            WHERE tenant_id = $1 AND id = $2`,
          [params.tenantId, params.assetId],
        );
        if (assetRes.rowCount === 0) {
          throw new NotFoundException({
            code: 'ASSET_NOT_FOUND',
            message: 'Referenced patient asset was not found in this tenant.',
          });
        }
        const asset = assetRes.rows[0];
        assertBranchAllowed(params.actorBranchIds, asset.branch_id as string);
        const expectedPrefix = buildAuthorizedPatientAssetPrefix(
          params.tenantId,
          branchId,
          params.patientId,
        );
        if (
          asset.patient_id !== params.patientId ||
          asset.branch_id !== branchId ||
          !(asset.object_key as string).startsWith(expectedPrefix)
        ) {
          throw new ForbiddenException({
            code: 'ASSET_OWNERSHIP_MISMATCH',
            message: 'Asset does not belong to the target patient and branch.',
          });
        }
        verifiedAssetId = asset.id as string;
      }

      const ins = await client.query(
        `INSERT INTO portal_shared_records (
           tenant_id, branch_id, patient_id, asset_id, record_type, title,
           shared_with_patient, summary_json, created_by_staff_id
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)
         RETURNING id, created_at_utc`,
        [
          params.tenantId,
          branchId,
          params.patientId,
          verifiedAssetId,
          params.recordType,
          params.title.trim().slice(0, 200),
          Boolean(params.sharedWithPatient),
          JSON.stringify(params.summaryJson ?? {}),
          params.actorId,
        ],
      );
      const recordId = ins.rows[0].id as string;

      await this.audit.record(client, {
        tenantId: params.tenantId,
        branchId,
        actorId: params.actorId,
        actorRole: params.actorRole,
        requestId: params.requestId,
        entityType: 'portal_shared_record',
        entityId: recordId,
        operation: 'PUBLISH_PORTAL_SHARED_RECORD',
        change: {
          patientId: params.patientId,
          assetId: verifiedAssetId,
          recordType: params.recordType,
          sharedWithPatient: Boolean(params.sharedWithPatient),
        },
      });

      return {
        recordId,
        patientId: params.patientId,
        assetId: verifiedAssetId,
        recordType: params.recordType,
        title: params.title.trim(),
        sharedWithPatient: Boolean(params.sharedWithPatient),
        createdAtUtc: new Date(ins.rows[0].created_at_utc).toISOString(),
      };
    });
  }

  // =========================================================================
  // 2. Passwordless Mobile/Email OTP Authentication (AT-ID-04 / US-P1-010)
  // =========================================================================

  /**
   * Initiates a 6-digit OTP challenge for a portal contact (FR-ID-04 / SECURITY-AND-OFFLINE.md §2).
   * - Enforces max 3 sends/15 min per destination and 20/hour per IP.
   * - ZERO account enumeration: always returns the exact same generic response whether an account exists or not!
   * - Never marks `provider_accepted = TRUE` if the SMS/Email provider fails.
   */
  async requestPortalOtp(params: {
    tenantSlug: string;
    channel: PortalChannel;
    contactValue: string;
    locale?: 'en' | 'ne';
    ipAddress?: string;
    requestId?: string;
  }) {
    const { normalized } = normalizePortalContact(params.channel, params.contactValue);
    const ip = params.ipAddress || '127.0.0.1';

    // Throttle BEFORE lookup to prevent timing/enumeration probing (SECURITY-AND-OFFLINE.md §2)
    await this.authService.enforceRateLimit([
      {
        key: `portal_otp_dest:${params.tenantSlug.toLowerCase()}:${params.channel}:${normalized}`,
        maxAttempts: 3,
        windowSeconds: 900, // 15 minutes
        lockoutSeconds: 900,
      },
      {
        key: `portal_otp_ip:${ip}`,
        maxAttempts: 20,
        windowSeconds: 3600, // 1 hour
        lockoutSeconds: 900,
      },
    ]);

    const genericResponse = {
      accepted: true,
      expiresInSeconds: 300,
      message:
        params.locale === 'ne'
          ? 'यदि सक्रिय पोर्टल खाता यो सम्पर्कसँग मेल खान्छ भने ६-अङ्कको सत्यापन कोड पठाइएको छ।'
          : 'If an active portal account matches this contact, a 6-digit verification code has been sent.',
    };

    const tenant = await this.resolveTenantBySlug(params.tenantSlug);
    if (!tenant) {
      return genericResponse;
    }

    const ent = await this.entitlements.getEntitlements(tenant.tenantId);
    const decision = evaluateEntitlement(ent, 'FEAT_CLIENT_PATIENT_PORTAL', 'NEW_WORK');
    if (!decision.allowed) {
      throw new ForbiddenException({
        code: decision.code || 'FEATURE_DISABLED',
        message: decision.reason || 'Patient portal is disabled for this clinic.',
      });
    }

    const account = await this.db.withTenantTransaction(tenant.tenantId, async (client) => {
      const res = await client.query(
        `SELECT id
           FROM portal_accounts
          WHERE tenant_id = $1
            AND primary_channel = $2
            AND contact_normalized = $3
            AND is_active = TRUE
          LIMIT 1`,
        [tenant.tenantId, params.channel, normalized],
      );
      return res.rowCount ? (res.rows[0].id as string) : null;
    });

    if (!account) {
      // No account enumeration: return identical generic 202 response
      return genericResponse;
    }

    const otpCode = String(randomInt(100000, 1000000));
    const challengeId = randomUUID();
    const otpHash = this.hashOtp(challengeId, otpCode);
    const ipHash = sha256Hex(ip);

    await this.db.withTenantTransaction(tenant.tenantId, async (client) => {
      await client.query(
        `INSERT INTO portal_otp_challenges (
           id, tenant_id, portal_account_id, purpose, channel, destination_normalized,
           otp_hash, attempt_count, max_attempts, provider_accepted, expires_at_utc, request_ip_hash
         ) VALUES ($1, $2, $3, 'LOGIN', $4, $5, $6, 0, 5, FALSE, now() + interval '5 minutes', $7)`,
        [challengeId, tenant.tenantId, account, params.channel, normalized, otpHash, ipHash],
      );
    });

    const delivered = await this.dispatchOtpCode({
      tenantId: tenant.tenantId,
      clinicName: tenant.clinicName,
      challengeId,
      channel: params.channel,
      destination: normalized,
      otpCode,
      locale: params.locale ?? 'en',
      requestId: params.requestId || `otp-${challengeId}`,
    });

    if (delivered) {
      await this.db.withTenantTransaction(tenant.tenantId, async (client) => {
        await client.query(
          `UPDATE portal_otp_challenges
              SET provider_accepted = TRUE
            WHERE tenant_id = $1 AND id = $2`,
          [tenant.tenantId, challengeId],
        );
      });
    }

    return genericResponse;
  }

  /**
   * Verifies a 6-digit OTP challenge (5-min TTL, 5 max attempts, one-time use, provider_accepted=TRUE)
   * and issues a short-lived `PATIENT_PORTAL` JWT + rotating session (0 staff seats consumed).
   */
  async verifyPortalOtp(params: {
    tenantSlug: string;
    channel: PortalChannel;
    contactValue: string;
    otpCode: string;
    requestId?: string;
    now?: Date;
  }) {
    const { normalized } = normalizePortalContact(params.channel, params.contactValue);
    const cleanCode = params.otpCode.trim();
    if (!/^\d{6}$/.test(cleanCode)) {
      throw new UnauthorizedException({ code: 'INVALID_OTP_CODE', message: 'Invalid or expired verification code.' });
    }

    const tenant = await this.resolveTenantBySlug(params.tenantSlug);
    if (!tenant) {
      throw new UnauthorizedException({ code: 'INVALID_OTP_CODE', message: 'Invalid or expired verification code.' });
    }
    await this.assertPortalEnabled(tenant.tenantId, 'NEW_WORK');

    const nowMs = (params.now ?? new Date()).getTime();
    const outcome = await this.db.withTenantTransaction(tenant.tenantId, async (client) => {
      const chRes = await client.query(
        `SELECT c.id, c.portal_account_id, c.otp_hash, c.attempt_count, c.max_attempts,
                c.provider_accepted, c.expires_at_utc, c.consumed_at_utc,
                pa.is_active, pa.revocation_version
           FROM portal_otp_challenges c
           JOIN portal_accounts pa
             ON pa.tenant_id = c.tenant_id AND pa.id = c.portal_account_id
          WHERE c.tenant_id = $1
            AND c.purpose = 'LOGIN'
            AND c.channel = $2
            AND c.destination_normalized = $3
            AND c.consumed_at_utc IS NULL
          ORDER BY c.created_at_utc DESC
          LIMIT 1
          FOR UPDATE OF c`,
        [tenant.tenantId, params.channel, normalized],
      );

      if (chRes.rowCount === 0) {
        return { kind: 'invalid' as const };
      }
      const ch = chRes.rows[0];
      const expiresMs = new Date(ch.expires_at_utc).getTime();
      if (
        !ch.is_active ||
        !ch.provider_accepted ||
        expiresMs <= nowMs ||
        Number(ch.attempt_count) >= Number(ch.max_attempts)
      ) {
        return { kind: 'invalid' as const };
      }

      const expectedHash = this.hashOtp(ch.id as string, cleanCode);
      const match = timingSafeEqual(
        Buffer.from(expectedHash, 'utf8'),
        Buffer.from(ch.otp_hash as string, 'utf8'),
      );

      if (!match) {
        await client.query(
          `UPDATE portal_otp_challenges
              SET attempt_count = attempt_count + 1
            WHERE tenant_id = $1 AND id = $2`,
          [tenant.tenantId, ch.id],
        );
        await this.audit.record(client, {
          tenantId: tenant.tenantId,
          actorId: ch.portal_account_id as string,
          actorRole: 'PATIENT_PORTAL',
          requestId: params.requestId || `otp-fail-${Date.now()}`,
          entityType: 'portal_otp_challenge',
          entityId: ch.id as string,
          operation: 'PORTAL_OTP_VERIFY',
          outcome: 'DENIED',
          change: { attemptCount: Number(ch.attempt_count) + 1 },
        });
        return { kind: 'invalid' as const };
      }

      // Consume OTP challenge atomically (strictly one-time use)
      await client.query(
        `UPDATE portal_otp_challenges
            SET consumed_at_utc = now(), attempt_count = attempt_count + 1
          WHERE tenant_id = $1 AND id = $2`,
        [tenant.tenantId, ch.id],
      );

      const tok = generateOpaqueRefreshToken();
      const familyId = randomUUID();
      const expiresAt = new Date(nowMs + 14 * 86_400_000);
      const rv = Number(ch.revocation_version);

      const sessIns = await client.query(
        `INSERT INTO portal_sessions (
           tenant_id, portal_account_id, token_family_id, refresh_token_hash,
           revocation_version_at_issue, expires_at_utc
         ) VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id`,
        [tenant.tenantId, ch.portal_account_id, familyId, tok.tokenHash, rv, expiresAt.toISOString()],
      );
      const sessionId = sessIns.rows[0].id as string;

      await this.audit.record(client, {
        tenantId: tenant.tenantId,
        actorId: ch.portal_account_id as string,
        actorRole: 'PATIENT_PORTAL',
        requestId: params.requestId || `otp-ok-${Date.now()}`,
        entityType: 'portal_session',
        entityId: sessionId,
        operation: 'PORTAL_OTP_LOGIN',
        change: { channel: params.channel },
      });

      const { token } = signAccessToken(
        {
          typ: 'portal',
          sub: ch.portal_account_id as string,
          sid: sessionId,
          tid: tenant.tenantId,
          mid: null,
          rv,
          mfa: false,
        },
        this.authService.config,
        nowMs,
      );

      return {
        kind: 'ok' as const,
        accessToken: token,
        expiresInSeconds: this.authService.config.accessTokenTtlSeconds,
        portalAccountId: ch.portal_account_id as string,
        sessionId,
        tenantId: tenant.tenantId,
        role: 'PATIENT_PORTAL' as const,
      };
    });

    if (outcome.kind !== 'ok') {
      throw new UnauthorizedException({
        code: 'INVALID_OTP_CODE',
        message: 'Verification code is invalid, expired, already used, or exceeded maximum attempts.',
      });
    }

    return outcome;
  }

  // =========================================================================
  // 3. Household Profile Switcher & Scoped Self-Service Views (US-P1-010/011)
  // =========================================================================

  /**
   * Returns ONLY explicitly granted patient profiles for this portal account (AT-ID-03 / AT-ID-04).
   * Shared phone/email alone NEVER reveals ungranted patients.
   */
  async listGrantedProfiles(tenantId: string, portalAccountId: string) {
    await this.assertPortalEnabled(tenantId, 'HISTORICAL_READ_EXPORT');
    return this.db.withTenantTransaction(tenantId, async (client) => {
      const res = await client.query(
        `SELECT g.id AS grant_id, g.patient_id, g.grant_basis, g.allowed_scopes,
                g.effective_from_utc, g.effective_to_utc,
                p.opd_id, p.full_name_display, p.gender, p.dob_ad,
                p.is_age_estimated, p.estimated_age_value, p.estimated_age_unit,
                p.estimated_birth_year_bs, p.primary_phone_display, p.primary_email_display
           FROM patient_access_grants g
           JOIN patients p ON p.tenant_id = g.tenant_id AND p.id = g.patient_id
          WHERE g.tenant_id = $1
            AND g.portal_account_id = $2
            AND g.revoked_at_utc IS NULL
            AND g.effective_from_utc <= now()
            AND (g.effective_to_utc IS NULL OR g.effective_to_utc > now())
          ORDER BY CASE WHEN g.grant_basis = 'SELF' THEN 0 ELSE 1 END, p.full_name_display ASC`,
        [tenantId, portalAccountId],
      );

      // Deduplicate by patientId while merging scopes across multiple active grants if present
      const byPatient = new Map<
        string,
        {
          patientId: string;
          opdId: string;
          fullName: string;
          gender: string;
          ageLabel: string;
          grantBasis: PortalGrantBasis;
          allowedScopes: Set<PortalGrantScope>;
          primaryPhone: string | null;
          primaryEmail: string | null;
        }
      >();

      for (const r of res.rows) {
        const pid = r.patient_id as string;
        const existing = byPatient.get(pid);
        const scopes = (r.allowed_scopes as PortalGrantScope[]) || [];
        if (existing) {
          for (const s of scopes) existing.allowedScopes.add(s);
          if (r.grant_basis === 'SELF') existing.grantBasis = 'SELF';
        } else {
          const age = computePatientAgeSummary({
            dobAd: r.dob_ad ? new Date(r.dob_ad).toISOString().slice(0, 10) : null,
            isAgeEstimated: Boolean(r.is_age_estimated),
            estimatedBirthYearBs:
              r.estimated_birth_year_bs !== null && r.estimated_birth_year_bs !== undefined
                ? Number(r.estimated_birth_year_bs)
                : null,
            estimatedAgeValue:
              r.estimated_age_value !== null && r.estimated_age_value !== undefined
                ? Number(r.estimated_age_value)
                : null,
            estimatedAgeUnit: (r.estimated_age_unit as 'YEARS' | 'MONTHS' | null) ?? null,
          });
          byPatient.set(pid, {
            patientId: pid,
            opdId: r.opd_id as string,
            fullName: r.full_name_display as string,
            gender: r.gender as string,
            ageLabel: age.displayLabel,
            grantBasis: r.grant_basis as PortalGrantBasis,
            allowedScopes: new Set(scopes),
            primaryPhone: (r.primary_phone_display as string | null) ?? null,
            primaryEmail: (r.primary_email_display as string | null) ?? null,
          });
        }
      }

      return {
        profiles: Array.from(byPatient.values()).map((p) => ({
          ...p,
          allowedScopes: Array.from(p.allowedScopes).sort(),
        })),
      };
    });
  }

  private async resolveActiveGrantScopes(
    client: import('pg').PoolClient,
    tenantId: string,
    portalAccountId: string,
    patientId: string,
  ): Promise<{ scopes: Set<PortalGrantScope>; hasSelfGrant: boolean }> {
    const res = await client.query(
      `SELECT grant_basis, allowed_scopes
         FROM patient_access_grants
        WHERE tenant_id = $1
          AND portal_account_id = $2
          AND patient_id = $3
          AND revoked_at_utc IS NULL
          AND effective_from_utc <= now()
          AND (effective_to_utc IS NULL OR effective_to_utc > now())`,
      [tenantId, portalAccountId, patientId],
    );
    const scopes = new Set<PortalGrantScope>();
    let hasSelfGrant = false;
    for (const r of res.rows) {
      if (r.grant_basis === 'SELF') hasSelfGrant = true;
      for (const s of (r.allowed_scopes as PortalGrantScope[]) || []) {
        scopes.add(s);
      }
    }
    return { scopes, hasSelfGrant };
  }

  /**
   * Scoped Patient Portal Self-Service Overview (US-P1-011 / FR-ID-04 / FRD.md §9).
   * - Strictly checks active `patient_access_grants` scopes.
   * - Returns ONLY `shared_with_patient = TRUE` records matching granted scopes.
   * - Exposes honest `moduleAvailability` flags so UI hides unavailable Phase 2–4 module tabs.
   */
  async getPatientPortalOverview(tenantId: string, portalAccountId: string, patientId: string) {
    await this.assertPortalEnabled(tenantId, 'HISTORICAL_READ_EXPORT');

    return this.db.withTenantTransaction(tenantId, async (client) => {
      const { scopes, hasSelfGrant } = await this.resolveActiveGrantScopes(
        client,
        tenantId,
        portalAccountId,
        patientId,
      );
      if (scopes.size === 0) {
        throw new ForbiddenException({
          code: 'PORTAL_ACCESS_DENIED',
          message: 'No active portal access grant exists for this patient profile.',
        });
      }

      const pRes = await client.query(
        `SELECT id, opd_id, full_name_display, gender, dob_ad, is_age_estimated,
                estimated_age_value, estimated_age_unit, estimated_birth_year_bs,
                primary_phone_display, primary_email_display
           FROM patients
          WHERE tenant_id = $1 AND id = $2`,
        [tenantId, patientId],
      );
      if (pRes.rowCount === 0) {
        throw new NotFoundException({ code: 'PATIENT_NOT_FOUND', message: 'Patient profile not found.' });
      }
      const p = pRes.rows[0];
      const age = computePatientAgeSummary({
        dobAd: p.dob_ad ? new Date(p.dob_ad).toISOString().slice(0, 10) : null,
        isAgeEstimated: Boolean(p.is_age_estimated),
        estimatedBirthYearBs:
          p.estimated_birth_year_bs !== null && p.estimated_birth_year_bs !== undefined
            ? Number(p.estimated_birth_year_bs)
            : null,
        estimatedAgeValue:
          p.estimated_age_value !== null && p.estimated_age_value !== undefined
            ? Number(p.estimated_age_value)
            : null,
        estimatedAgeUnit: (p.estimated_age_unit as 'YEARS' | 'MONTHS' | null) ?? null,
      });

      const arrivals = scopes.has('APPOINTMENTS')
        ? (
            await client.query(
              `SELECT id, business_date_ad, token_display, stage, created_at_utc
                 FROM arrival_episodes
                WHERE tenant_id = $1 AND patient_id = $2
                ORDER BY created_at_utc DESC
                LIMIT 20`,
              [tenantId, patientId],
            )
          ).rows.map((r) => ({
            arrivalId: r.id as string,
            businessDateAd: new Date(r.business_date_ad).toISOString().slice(0, 10),
            tokenDisplay: r.token_display as string,
            stage: r.stage as string,
            createdAtUtc: new Date(r.created_at_utc).toISOString(),
          }))
        : [];

      const allowedTypes: PortalSharedRecordType[] = [];
      if (scopes.has('CLINICAL_DOCUMENTS')) {
        allowedTypes.push('CONSENT_PDF', 'RX_PDF');
      }
      if (scopes.has('FINANCE_RECEIPTS')) {
        allowedTypes.push('IRD_RECEIPT_PDF');
      }
      if (scopes.has('SHARED_IMAGING')) {
        allowedTypes.push('SHARED_IMAGE');
      }

      const sharedDocuments =
        allowedTypes.length > 0
          ? (
              await client.query(
                `SELECT r.id, r.record_type, r.title, r.summary_json, r.created_at_utc,
                        COALESCE((
                          SELECT MAX(i.issuance_number)
                            FROM portal_document_issuances i
                           WHERE i.tenant_id = r.tenant_id AND i.shared_record_id = r.id
                        ), 0)::int AS print_count
                   FROM portal_shared_records r
                  WHERE r.tenant_id = $1
                    AND r.patient_id = $2
                    AND r.shared_with_patient = TRUE
                    AND r.record_type = ANY($3::text[])
                  ORDER BY r.created_at_utc DESC
                  LIMIT 50`,
                [tenantId, patientId, allowedTypes],
              )
            ).rows.map((r) => ({
              recordId: r.id as string,
              recordType: r.record_type as PortalSharedRecordType,
              title: r.title as string,
              summary: (r.summary_json || {}) as Record<string, unknown>,
              printCount: Number(r.print_count ?? 0),
              createdAtUtc: new Date(r.created_at_utc).toISOString(),
            }))
          : [];

      return {
        patient: {
          patientId: p.id as string,
          opdId: p.opd_id as string,
          fullName: p.full_name_display as string,
          gender: p.gender as string,
          ageLabel: age.displayLabel,
          primaryPhone: (p.primary_phone_display as string | null) ?? null,
          primaryEmail: (p.primary_email_display as string | null) ?? null,
          canEditOwnEmail: hasSelfGrant,
        },
        grantedScopes: Array.from(scopes).sort(),
        moduleAvailability: {
          arrivalsAndCheckins: true,
          sharedDocumentsAndImaging: true,
          schedulingCalendar: false,
          treatmentPlansAndInstallments: false,
        },
        arrivals,
        sharedDocuments,
      };
    });
  }

  /**
   * Authorizes and logs a portal document download or shared X-ray view (US-P1-011 / FR-ID-04).
   * - Re-verifies active grant + scope + `shared_with_patient = TRUE` at download time!
   * - Appends immutable `portal_document_issuances` row: #1 = `ORIGINAL`, #2+ = `COPY OF ORIGINAL`.
   * - Returns short-lived (<= 300s) signed URL via `ObjectStorageService` when `object_key` is present.
   */
  async downloadPortalDocument(params: {
    tenantId: string;
    portalAccountId: string;
    patientId: string;
    recordId: string;
    requestId: string;
  }) {
    await this.assertPortalEnabled(params.tenantId, 'HISTORICAL_READ_EXPORT');

    const issued = await this.db.withTenantTransaction(params.tenantId, async (client) => {
      const { scopes } = await this.resolveActiveGrantScopes(
        client,
        params.tenantId,
        params.portalAccountId,
        params.patientId,
      );
      if (scopes.size === 0) {
        throw new ForbiddenException({
          code: 'PORTAL_ACCESS_DENIED',
          message: 'No active portal access grant exists for this patient profile.',
        });
      }

      const recRes = await client.query(
        `SELECT r.id, r.branch_id, r.asset_id, r.record_type, r.title,
                r.shared_with_patient, r.summary_json,
                a.object_key AS asset_object_key, a.branch_id AS asset_branch_id, a.patient_id AS asset_patient_id
           FROM portal_shared_records r
           LEFT JOIN patient_assets a
             ON a.tenant_id = r.tenant_id
            AND a.patient_id = r.patient_id
            AND a.id = r.asset_id
          WHERE r.tenant_id = $1 AND r.patient_id = $2 AND r.id = $3`,
        [params.tenantId, params.patientId, params.recordId],
      );
      if (recRes.rowCount === 0 || !recRes.rows[0].shared_with_patient) {
        throw new ForbiddenException({
          code: 'DOCUMENT_NOT_SHARED',
          message: 'Document or image is not explicitly shared with this patient.',
        });
      }
      const rec = recRes.rows[0];
      const recType = rec.record_type as PortalSharedRecordType;
      const requiredScope = RECORD_TYPE_REQUIRED_SCOPE[recType];
      if (!scopes.has(requiredScope)) {
        throw new ForbiddenException({
          code: 'PORTAL_GRANT_SCOPE_DENIED',
          message: `Active grant lacks required scope ${requiredScope} for ${recType}.`,
        });
      }

      // Re-verify storage key namespace strictly before signing (defense in depth)
      let verifiedObjectKey: string | null = null;
      if (rec.asset_id) {
        const expectedPrefix = buildAuthorizedPatientAssetPrefix(
          params.tenantId,
          rec.branch_id as string,
          params.patientId,
        );
        if (
          !rec.asset_object_key ||
          rec.asset_patient_id !== params.patientId ||
          rec.asset_branch_id !== rec.branch_id ||
          !(rec.asset_object_key as string).startsWith(expectedPrefix)
        ) {
          throw new ForbiddenException({
            code: 'ASSET_OWNERSHIP_MISMATCH',
            message: 'Asset ownership verification failed at download time.',
          });
        }
        verifiedObjectKey = rec.asset_object_key as string;
      }

      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `dpms:doc_issuance:${params.tenantId}:${params.recordId}`,
      ]);

      const seqRes = await client.query(
        `SELECT COALESCE(MAX(issuance_number), 0)::int AS max_no
           FROM portal_document_issuances
          WHERE tenant_id = $1 AND shared_record_id = $2`,
        [params.tenantId, params.recordId],
      );
      const nextIssuanceNo = Number(seqRes.rows[0]?.max_no ?? 0) + 1;
      const watermarkLabel = nextIssuanceNo === 1 ? 'ORIGINAL' : 'COPY OF ORIGINAL';

      const ins = await client.query(
        `INSERT INTO portal_document_issuances (
           tenant_id, patient_id, portal_account_id, shared_record_id,
           document_type, issuance_number, watermark_label, issued_by_role
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'PATIENT_PORTAL')
         RETURNING id, issued_at_utc`,
        [
          params.tenantId,
          params.patientId,
          params.portalAccountId,
          params.recordId,
          recType,
          nextIssuanceNo,
          watermarkLabel,
        ],
      );

      await this.audit.record(client, {
        tenantId: params.tenantId,
        branchId: rec.branch_id as string,
        actorId: params.portalAccountId,
        actorRole: 'PATIENT_PORTAL',
        requestId: params.requestId,
        entityType: 'portal_document_issuance',
        entityId: ins.rows[0].id as string,
        operation: 'PORTAL_DOCUMENT_DOWNLOAD',
        change: {
          patientId: params.patientId,
          recordId: params.recordId,
          recordType: recType,
          issuanceNumber: nextIssuanceNo,
          watermarkLabel,
        },
      });

      return {
        issuanceId: ins.rows[0].id as string,
        recordId: params.recordId,
        documentType: recType,
        title: rec.title as string,
        printCount: nextIssuanceNo,
        watermarkLabel,
        objectKey: verifiedObjectKey,
        summary: (rec.summary_json || {}) as Record<string, unknown>,
        issuedAtUtc: new Date(ins.rows[0].issued_at_utc).toISOString(),
      };
    });

    const signed = issued.objectKey
      ? this.storage.getPresignedDownloadUrl({ key: issued.objectKey, expiresInSeconds: 180 })
      : null;

    return {
      issuanceId: issued.issuanceId,
      recordId: issued.recordId,
      documentType: issued.documentType,
      title: issued.title,
      printCount: issued.printCount,
      watermarkLabel: issued.watermarkLabel,
      signedUrl: signed?.url ?? null,
      signedUrlExpiresInSeconds: signed?.expiresInSeconds ?? null,
      summary: issued.summary,
      issuedAtUtc: issued.issuedAtUtc,
    };
  }

  /**
   * Verified patient self-service optional email update (Step 1: send OTP to new email;
   * requires active `SELF` grant; notifies prior email if present; never transfers grants — AT-ID-04).
   */
  async requestContactEmailChange(params: {
    tenantId: string;
    portalAccountId: string;
    patientId: string;
    newEmail: string;
    locale?: 'en' | 'ne';
    ipAddress?: string;
    requestId: string;
  }) {
    await this.assertPortalEnabled(params.tenantId, 'NEW_WORK');
    const { normalized: newEmailNorm, display: newEmailDisplay } = normalizePortalContact('EMAIL', params.newEmail);
    const ip = params.ipAddress || '127.0.0.1';

    await this.authService.enforceRateLimit([
      {
        key: `portal_contact_change:${params.tenantId}:${params.portalAccountId}`,
        maxAttempts: 3,
        windowSeconds: 900,
        lockoutSeconds: 900,
      },
    ]);

    const ctx = await this.db.withTenantTransaction(params.tenantId, async (client) => {
      const { hasSelfGrant } = await this.resolveActiveGrantScopes(
        client,
        params.tenantId,
        params.portalAccountId,
        params.patientId,
      );
      if (!hasSelfGrant) {
        throw new ForbiddenException({
          code: 'SELF_GRANT_REQUIRED',
          message: 'Only a verified self-access grant may update a patient profile email address.',
        });
      }

      const pRes = await client.query(
        'SELECT primary_email_normalized FROM patients WHERE tenant_id = $1 AND id = $2',
        [params.tenantId, params.patientId],
      );
      if (pRes.rowCount === 0) {
        throw new NotFoundException({ code: 'PATIENT_NOT_FOUND', message: 'Patient not found.' });
      }
      const priorEmail = (pRes.rows[0].primary_email_normalized as string | null) ?? null;

      const otpCode = String(randomInt(100000, 1000000));
      const challengeId = randomUUID();
      const otpHash = this.hashOtp(challengeId, otpCode);

      await client.query(
        `INSERT INTO portal_otp_challenges (
           id, tenant_id, portal_account_id, purpose, channel, destination_normalized,
           otp_hash, attempt_count, max_attempts, provider_accepted, expires_at_utc,
           request_ip_hash, metadata_json
         ) VALUES ($1, $2, $3, 'CONTACT_CHANGE', 'EMAIL', $4, $5, 0, 5, FALSE, now() + interval '5 minutes', $6, $7::jsonb)`,
        [
          challengeId,
          params.tenantId,
          params.portalAccountId,
          newEmailNorm,
          otpHash,
          sha256Hex(ip),
          JSON.stringify({ patientId: params.patientId, newEmailDisplay }),
        ],
      );

      return { challengeId, otpCode, priorEmail };
    });

    const clinicName = await this.db.withPlatformTransaction(async (client) => {
      const r = await client.query('SELECT name FROM tenants WHERE id = $1', [params.tenantId]);
      return (r.rows[0]?.name as string | undefined) || 'DPMS Clinic';
    });

    const delivered = await this.dispatchOtpCode({
      tenantId: params.tenantId,
      clinicName,
      challengeId: ctx.challengeId,
      channel: 'EMAIL',
      destination: newEmailNorm,
      otpCode: ctx.otpCode,
      locale: params.locale ?? 'en',
      requestId: params.requestId,
    });

    if (delivered) {
      await this.db.withTenantTransaction(params.tenantId, async (client) => {
        await client.query(
          'UPDATE portal_otp_challenges SET provider_accepted = TRUE WHERE tenant_id = $1 AND id = $2',
          [params.tenantId, ctx.challengeId],
        );
      });
    }

    // Security notice to prior verified email (SECURITY-AND-OFFLINE.md §2)
    if (ctx.priorEmail && ctx.priorEmail !== newEmailNorm) {
      await this.emailAdapter
        .sendEmail({
          tenantId: params.tenantId,
          deliveryId: `contact-change-notice-${ctx.challengeId}`,
          toEmail: ctx.priorEmail,
          subject: `${clinicName} — Security Notice: Email Update Requested`,
          textBody: `A request was made to update your patient portal email address at ${clinicName}. If you did not request this, contact clinic reception immediately.`,
        })
        .catch(() => {});
    }

    return {
      challengeId: ctx.challengeId,
      pendingEmail: newEmailDisplay,
      expiresInSeconds: 300,
    };
  }

  /**
   * Verified patient self-service optional email update (Step 2: verify OTP & update patient email ONLY —
   * preserves existing grant ownership and never transfers grants to another person — AT-ID-04).
   */
  async confirmContactEmailChange(params: {
    tenantId: string;
    portalAccountId: string;
    patientId: string;
    newEmail: string;
    otpCode: string;
    requestId: string;
  }) {
    await this.assertPortalEnabled(params.tenantId, 'NEW_WORK');
    const { normalized: newEmailNorm, display: newEmailDisplay } = normalizePortalContact('EMAIL', params.newEmail);
    const cleanCode = params.otpCode.trim();
    if (!/^\d{6}$/.test(cleanCode)) {
      throw new UnauthorizedException({ code: 'INVALID_OTP_CODE', message: 'Invalid verification code.' });
    }

    const res = await this.db.withTenantTransaction(params.tenantId, async (client) => {
      const { hasSelfGrant } = await this.resolveActiveGrantScopes(
        client,
        params.tenantId,
        params.portalAccountId,
        params.patientId,
      );
      if (!hasSelfGrant) {
        throw new ForbiddenException({
          code: 'SELF_GRANT_REQUIRED',
          message: 'Self-access grant is required to confirm profile email update.',
        });
      }

      const chRes = await client.query(
        `SELECT id, otp_hash, attempt_count, max_attempts, provider_accepted, expires_at_utc, metadata_json
           FROM portal_otp_challenges
          WHERE tenant_id = $1
            AND portal_account_id = $2
            AND purpose = 'CONTACT_CHANGE'
            AND channel = 'EMAIL'
            AND destination_normalized = $3
            AND consumed_at_utc IS NULL
          ORDER BY created_at_utc DESC
          LIMIT 1
          FOR UPDATE`,
        [params.tenantId, params.portalAccountId, newEmailNorm],
      );
      if (chRes.rowCount === 0) return { kind: 'invalid' as const };
      const ch = chRes.rows[0];
      const meta = (ch.metadata_json || {}) as { patientId?: string };
      if (
        meta.patientId !== params.patientId ||
        !ch.provider_accepted ||
        new Date(ch.expires_at_utc).getTime() <= Date.now() ||
        Number(ch.attempt_count) >= Number(ch.max_attempts)
      ) {
        return { kind: 'invalid' as const };
      }

      const expectedHash = this.hashOtp(ch.id as string, cleanCode);
      const match = timingSafeEqual(
        Buffer.from(expectedHash, 'utf8'),
        Buffer.from(ch.otp_hash as string, 'utf8'),
      );
      if (!match) {
        await client.query(
          'UPDATE portal_otp_challenges SET attempt_count = attempt_count + 1 WHERE tenant_id = $1 AND id = $2',
          [params.tenantId, ch.id],
        );
        return { kind: 'invalid' as const };
      }

      await client.query(
        `UPDATE portal_otp_challenges
            SET consumed_at_utc = now(), attempt_count = attempt_count + 1
          WHERE tenant_id = $1 AND id = $2`,
        [params.tenantId, ch.id],
      );

      await client.query(
        `UPDATE patients
            SET primary_email_display = $3,
                primary_email_normalized = $4,
                no_email_confirmed = FALSE,
                updated_at_utc = now()
          WHERE tenant_id = $1 AND id = $2`,
        [params.tenantId, params.patientId, newEmailDisplay, newEmailNorm],
      );

      await client.query(
        `UPDATE patient_contacts
            SET is_primary = FALSE
          WHERE tenant_id = $1 AND patient_id = $2 AND contact_type = 'EMAIL'`,
        [params.tenantId, params.patientId],
      );

      await client.query(
        `INSERT INTO patient_contacts (
           tenant_id, patient_id, contact_type, display_value, normalized_value,
           is_primary, is_verified, verified_at_utc
         ) VALUES ($1, $2, 'EMAIL', $3, $4, TRUE, TRUE, now())`,
        [params.tenantId, params.patientId, newEmailDisplay, newEmailNorm],
      );

      await this.audit.record(client, {
        tenantId: params.tenantId,
        actorId: params.portalAccountId,
        actorRole: 'PATIENT_PORTAL',
        requestId: params.requestId,
        entityType: 'patient_contact',
        entityId: params.patientId,
        operation: 'PORTAL_CONTACT_EMAIL_UPDATED',
        change: { patientId: params.patientId, newEmailNormalized: newEmailNorm },
      });

      return { kind: 'ok' as const, updatedEmail: newEmailDisplay };
    });

    if (res.kind !== 'ok') {
      throw new UnauthorizedException({
        code: 'INVALID_OTP_CODE',
        message: 'Verification code is invalid, expired, or exceeded maximum attempts.',
      });
    }

    return {
      patientId: params.patientId,
      email: res.updatedEmail,
      verified: true,
      grantsUnchanged: true,
    };
  }

  private async dispatchOtpCode(params: {
    tenantId: string;
    clinicName: string;
    challengeId: string;
    channel: PortalChannel;
    destination: string;
    otpCode: string;
    locale: 'en' | 'ne';
    requestId: string;
  }): Promise<boolean> {
    const rendered = renderLocalizedNotification({
      templateKey: 'OTP_VERIFICATION',
      locale: params.locale,
      clinicName: params.clinicName,
      patientName: 'Patient',
      variables: { otpCode: params.otpCode },
    });

    if (params.channel === 'EMAIL') {
      try {
        const outcome = await this.emailAdapter.sendEmail({
          tenantId: params.tenantId,
          deliveryId: `portal-otp-${params.challengeId}`,
          toEmail: params.destination,
          subject: rendered.subject,
          textBody: rendered.emailTextBody,
        });
        return outcome.outcome === 'PROVIDER_ACCEPTED';
      } catch {
        return false;
      }
    }

    // SMS OTP reserves CRITICAL_OTP credits atomically via UsageMeterService
    let reservation: Awaited<ReturnType<UsageMeterService['reserveSmsCredits']>>;
    try {
      reservation = await this.usageMeter.reserveSmsCredits({
        tenantId: params.tenantId,
        channel: 'SMS',
        messageBody: rendered.smsTextBody,
        priorityClass: 'CRITICAL_OTP',
        idempotencyKey: `portal-otp:${params.challengeId}`,
        requestId: params.requestId,
      });
    } catch {
      return false;
    }

    try {
      const outcome = await this.smsAdapter.sendSms({
        tenantId: params.tenantId,
        deliveryId: `portal-otp-${params.challengeId}`,
        toPhone: params.destination,
        senderId: 'DPMS',
        messageBody: rendered.smsTextBody,
        isUnicode: reservation.encoding === 'UCS_2_UNICODE',
        billableSegments: reservation.billableSegments,
      });
      if (outcome.outcome === 'PROVIDER_ACCEPTED') {
        if (reservation.reservationId) {
          await this.usageMeter.commitSmsReservation({
            tenantId: params.tenantId,
            reservationId: reservation.reservationId,
            providerMessageRef: outcome.providerMessageId,
            actualBillableSegments: reservation.billableSegments,
            billingPeriod: reservation.billingPeriod,
          });
        }
        return true;
      }
      if (reservation.reservationId) {
        await this.usageMeter.releaseSmsReservation(
          params.tenantId,
          reservation.reservationId,
          reservation.billingPeriod,
        );
      }
      return false;
    } catch {
      if (reservation.reservationId) {
        await this.usageMeter.releaseSmsReservation(
          params.tenantId,
          reservation.reservationId,
          reservation.billingPeriod,
        );
      }
      return false;
    }
  }
}
