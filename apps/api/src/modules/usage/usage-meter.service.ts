import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { getClinicBusinessDateAd } from '@dpms/bs-calendar';
import { DatabaseService } from '../../common/db/database.service';
import { AuditService } from '../audit/audit.service';

/**
 * Consumable Usage Meters Service (FR-PLAT-01, FR-COM-03, US-P0-004 / #6).
 *
 * - Tracks per-tenant S3 storage (`STORAGE_BYTES`) and monthly outbound SMS (`SMS_SEGMENTS`).
 * - Counts GSM-7 vs Unicode (UCS-2 / Nepali Devanagari) multipart billable SMS segments accurately.
 * - Keeps Email and WhatsApp/Viber deep-links completely unmetered (0 SMS credits).
 * - Protects critical OTP / operational confirmation SMS capacity via an explicit reserve.
 * - Emits 80% (`QUOTA_80_PERCENT`) and 95% (`QUOTA_95_PERCENT`) soft-threshold warnings.
 * - Enforces retention-hold precedence on storage reclaim (`FR-PLAT-01`).
 */

export type QuotaWarningLevel = 'QUOTA_80_PERCENT' | 'QUOTA_95_PERCENT' | null;
export type DeliveryChannelType = 'SMS' | 'EMAIL' | 'WHATSAPP_DEEPLINK' | 'VIBER_DEEPLINK';
export type SmsPriorityClass = 'CRITICAL_OTP' | 'OPERATIONAL_CONFIRM' | 'PROMOTIONAL_RECALL';

export interface SmsSegmentCalculation {
  encoding: 'GSM_7' | 'UCS_2_UNICODE' | 'UNMETERED';
  billableSegments: number;
  charUnits: number;
}

export interface TenantUsageSummary {
  tenantId: string;
  billingPeriod: string;
  billingTimezone: 'Asia/Kathmandu';
  storage: {
    usedBytes: number;
    reservedBytes: number;
    quotaBytes: number;
    quotaGb: number;
    utilizationPct: number;
    warning: QuotaWarningLevel;
  };
  sms: {
    usedSegments: number;
    reservedSegments: number;
    monthlyQuota: number;
    criticalReserveSegments: number;
    utilizationPct: number;
    warning: QuotaWarningLevel;
  };
  unmeteredChannels: ReadonlyArray<'EMAIL' | 'WHATSAPP_DEEPLINK' | 'VIBER_DEEPLINK'>;
}

const BYTES_PER_GB = 1024 * 1024 * 1024;

// Standard GSM 03.38 basic + extended character sets
const GSM7_BASIC = new Set(
  Array.from(
    '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞ ÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà',
  ),
);
const GSM7_EXTENDED = new Set(Array.from('^{}\\[~]|€'));

/**
 * Computes provider-billable SMS segments for GSM-7 vs Unicode/Nepali Devanagari (UCS-2).
 * Email and WhatsApp/Viber deep-links always return 0 billable SMS segments.
 */
export function calculateBillableSmsSegments(
  body: string,
  channel: DeliveryChannelType = 'SMS',
): SmsSegmentCalculation {
  if (channel !== 'SMS') {
    return { encoding: 'UNMETERED', billableSegments: 0, charUnits: body.length };
  }
  if (!body || body.length === 0) {
    return { encoding: 'GSM_7', billableSegments: 0, charUnits: 0 };
  }

  let isGsm7 = true;
  let gsmSeptets = 0;
  for (const ch of body) {
    if (GSM7_BASIC.has(ch)) {
      gsmSeptets += 1;
    } else if (GSM7_EXTENDED.has(ch)) {
      gsmSeptets += 2;
    } else {
      isGsm7 = false;
      break;
    }
  }

  if (isGsm7) {
    const billableSegments = gsmSeptets <= 160 ? 1 : Math.ceil(gsmSeptets / 153);
    return { encoding: 'GSM_7', billableSegments, charUnits: gsmSeptets };
  }

  // Unicode (Nepali Devanagari, emojis, etc.) uses UCS-2 / UTF-16 code units: 70 single / 67 multipart
  const codeUnits = body.length;
  const billableSegments = codeUnits <= 70 ? 1 : Math.ceil(codeUnits / 67);
  return { encoding: 'UCS_2_UNICODE', billableSegments, charUnits: codeUnits };
}

export function computeQuotaWarning(used: number, quota: number): {
  utilizationPct: number;
  warning: QuotaWarningLevel;
} {
  if (quota <= 0) {
    return { utilizationPct: used > 0 ? 100 : 0, warning: used > 0 ? 'QUOTA_95_PERCENT' : null };
  }
  const ratio = used / quota;
  const utilizationPct = Math.round(ratio * 10000) / 100;
  const warning: QuotaWarningLevel =
    ratio >= 0.95 ? 'QUOTA_95_PERCENT' : ratio >= 0.8 ? 'QUOTA_80_PERCENT' : null;
  return { utilizationPct, warning };
}

/**
 * Reserves 10% (min 50 when quota >= 100) of monthly SMS credits strictly for critical OTP & confirmation messages (FR-COM-03).
 */
export function computeCriticalSmsReserve(monthlyQuota: number): number {
  if (monthlyQuota < 100) return Math.floor(monthlyQuota * 0.1);
  return Math.min(monthlyQuota, Math.max(50, Math.floor(monthlyQuota * 0.1)));
}

@Injectable()
export class UsageMeterService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  currentBillingPeriod(now = new Date()): string {
    return getClinicBusinessDateAd(now).slice(0, 7);
  }

  private async getTenantQuotaConfig(tenantId: string): Promise<{
    storageQuotaGb: number;
    monthlySmsCredits: number;
  }> {
    return this.db.withPlatformTransaction(async (client) => {
      const res = await client.query(
        'SELECT storage_quota_gb, monthly_sms_credits FROM tenant_licenses WHERE tenant_id = $1',
        [tenantId],
      );
      if (res.rowCount === 0) {
        throw new ForbiddenException({
          code: 'LICENSE_MISSING',
          message: 'Tenant license record is missing.',
        });
      }
      return {
        storageQuotaGb: Number(res.rows[0].storage_quota_gb),
        monthlySmsCredits: Number(res.rows[0].monthly_sms_credits),
      };
    });
  }

  async getTenantUsageSummary(tenantId: string, now = new Date()): Promise<TenantUsageSummary> {
    const billingPeriod = this.currentBillingPeriod(now);
    const quotas = await this.getTenantQuotaConfig(tenantId);
    const quotaBytes = quotas.storageQuotaGb * BYTES_PER_GB;

    const counters = await this.db.withTenantTransaction(tenantId, async (client) => {
      const [storageEv, storageRes, smsEv, smsRes] = await Promise.all([
        client.query(
          `SELECT COALESCE(SUM(delta_quantity), 0)::bigint AS total
             FROM usage_events
            WHERE tenant_id = $1 AND meter_type = 'STORAGE_BYTES'`,
          [tenantId],
        ),
        client.query(
          `SELECT COALESCE(SUM(quantity), 0)::bigint AS total
             FROM usage_reservations
            WHERE tenant_id = $1 AND meter_type = 'STORAGE_BYTES'
              AND status = 'RESERVED' AND expires_at_utc > now()`,
          [tenantId],
        ),
        client.query(
          `SELECT COALESCE(SUM(delta_quantity), 0)::bigint AS total
             FROM usage_events
            WHERE tenant_id = $1 AND meter_type = 'SMS_SEGMENTS' AND billing_period = $2`,
          [tenantId, billingPeriod],
        ),
        client.query(
          `SELECT COALESCE(SUM(quantity), 0)::bigint AS total
             FROM usage_reservations
            WHERE tenant_id = $1 AND meter_type = 'SMS_SEGMENTS'
              AND status = 'RESERVED' AND expires_at_utc > now()`,
          [tenantId],
        ),
      ]);

      return {
        storageUsedBytes: Math.max(0, Number(storageEv.rows[0]?.total ?? 0)),
        storageReservedBytes: Math.max(0, Number(storageRes.rows[0]?.total ?? 0)),
        smsUsedSegments: Math.max(0, Number(smsEv.rows[0]?.total ?? 0)),
        smsReservedSegments: Math.max(0, Number(smsRes.rows[0]?.total ?? 0)),
      };
    });

    const storageMetrics = computeQuotaWarning(
      counters.storageUsedBytes + counters.storageReservedBytes,
      quotaBytes,
    );
    const smsMetrics = computeQuotaWarning(
      counters.smsUsedSegments + counters.smsReservedSegments,
      quotas.monthlySmsCredits,
    );

    return {
      tenantId,
      billingPeriod,
      billingTimezone: 'Asia/Kathmandu',
      storage: {
        usedBytes: counters.storageUsedBytes,
        reservedBytes: counters.storageReservedBytes,
        quotaBytes,
        quotaGb: quotas.storageQuotaGb,
        utilizationPct: storageMetrics.utilizationPct,
        warning: storageMetrics.warning,
      },
      sms: {
        usedSegments: counters.smsUsedSegments,
        reservedSegments: counters.smsReservedSegments,
        monthlyQuota: quotas.monthlySmsCredits,
        criticalReserveSegments: computeCriticalSmsReserve(quotas.monthlySmsCredits),
        utilizationPct: smsMetrics.utilizationPct,
        warning: smsMetrics.warning,
      },
      unmeteredChannels: ['EMAIL', 'WHATSAPP_DEEPLINK', 'VIBER_DEEPLINK'] as const,
    };
  }

  /**
   * Atomically reserves billable SMS segments for an outbound dispatch (FR-COM-03).
   * Unmetered channels (EMAIL, WHATSAPP_DEEPLINK, VIBER_DEEPLINK) consume 0 credits and return immediately.
   * Promotional/recall SMS cannot dip into the critical OTP/operational reserve.
   */
  async reserveSmsCredits(params: {
    tenantId: string;
    channel: DeliveryChannelType;
    messageBody: string;
    priorityClass: SmsPriorityClass;
    idempotencyKey?: string;
    requestId: string;
    now?: Date;
  }): Promise<{
    unmetered: boolean;
    reservationId: string | null;
    billableSegments: number;
    encoding: SmsSegmentCalculation['encoding'];
    billingPeriod: string;
    warning: QuotaWarningLevel;
  }> {
    const billingPeriod = this.currentBillingPeriod(params.now);
    const seg = calculateBillableSmsSegments(params.messageBody, params.channel);

    if (params.channel !== 'SMS' || seg.billableSegments === 0) {
      return {
        unmetered: true,
        reservationId: null,
        billableSegments: 0,
        encoding: seg.encoding,
        billingPeriod,
        warning: null,
      };
    }

    const quotas = await this.getTenantQuotaConfig(params.tenantId);
    const criticalReserve = computeCriticalSmsReserve(quotas.monthlySmsCredits);
    const effectiveLimit =
      params.priorityClass === 'PROMOTIONAL_RECALL'
        ? Math.max(0, quotas.monthlySmsCredits - criticalReserve)
        : quotas.monthlySmsCredits;
    const reservationKey = params.idempotencyKey || `sms-${randomUUID()}`;

    const reserved = await this.db.withTenantTransaction(params.tenantId, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `dpms:sms_quota:${params.tenantId}:${billingPeriod}`,
      ]);

      const existing = await client.query(
        `SELECT id, status, expires_at_utc
           FROM usage_reservations
          WHERE tenant_id = $1 AND meter_type = 'SMS_SEGMENTS' AND idempotency_key = $2`,
        [params.tenantId, reservationKey],
      );
      if (existing.rowCount) {
        const ex = existing.rows[0];
        if (ex.status === 'COMMITTED') {
          throw new ConflictException({
            code: 'IDEMPOTENCY_KEY_REUSED',
            message: 'SMS reservation idempotency key already committed.',
          });
        }
        if (ex.status === 'RESERVED' && new Date(ex.expires_at_utc).getTime() > Date.now()) {
          throw new ConflictException({
            code: 'SMS_RESERVATION_IN_PROGRESS',
            message: 'SMS reservation with this idempotency key is already active.',
          });
        }
      }

      // Single combined statement snapshot under dpms:sms_quota:<tenantId>:<period> lock
      const smsSnapshot = await client.query(
        `SELECT
           (SELECT COALESCE(SUM(delta_quantity), 0)::bigint
              FROM usage_events
             WHERE tenant_id = $1 AND meter_type = 'SMS_SEGMENTS' AND billing_period = $2) AS used_total,
           (SELECT COALESCE(SUM(quantity), 0)::bigint
              FROM usage_reservations
             WHERE tenant_id = $1 AND meter_type = 'SMS_SEGMENTS'
               AND status = 'RESERVED' AND expires_at_utc > now()) AS reserved_total`,
        [params.tenantId, billingPeriod],
      );

      const used = Number(smsSnapshot.rows[0]?.used_total ?? 0);
      const pending = Number(smsSnapshot.rows[0]?.reserved_total ?? 0);
      const projected = used + pending + seg.billableSegments;

      if (projected > effectiveLimit) {
        await this.audit.record(client, {
          tenantId: params.tenantId,
          actorId: null,
          actorRole: 'SYSTEM',
          requestId: params.requestId,
          entityType: 'usage_meter',
          operation: 'RESERVE_SMS_CREDITS',
          outcome: 'DENIED',
          change: {
            priorityClass: params.priorityClass,
            requestedSegments: seg.billableSegments,
            projected,
            effectiveLimit,
            monthlyQuota: quotas.monthlySmsCredits,
          },
        });
        return { allowed: false as const, projected };
      }

      const ins = await client.query(
        `INSERT INTO usage_reservations
           (tenant_id, meter_type, quantity, idempotency_key, status, expires_at_utc)
         VALUES ($1, 'SMS_SEGMENTS', $2, $3, 'RESERVED', now() + interval '10 minutes')
         ON CONFLICT (tenant_id, meter_type, idempotency_key) DO UPDATE SET
           quantity = EXCLUDED.quantity,
           status = 'RESERVED',
           expires_at_utc = EXCLUDED.expires_at_utc
         RETURNING id`,
        [params.tenantId, seg.billableSegments, reservationKey],
      );
      return {
        allowed: true as const,
        reservationId: ins.rows[0].id as string,
        projected,
      };
    });

    if (!reserved.allowed) {
      throw new ForbiddenException({
        code:
          params.priorityClass === 'PROMOTIONAL_RECALL'
            ? 'SMS_PROMOTIONAL_RESERVE_PROTECTED'
            : 'SMS_QUOTA_EXCEEDED',
        message:
          params.priorityClass === 'PROMOTIONAL_RECALL'
            ? 'Remaining monthly SMS credits are reserved for critical OTP and operational visit confirmations.'
            : 'Monthly SMS credit quota exceeded.',
        details: { projected: reserved.projected, effectiveLimit, monthlyQuota: quotas.monthlySmsCredits },
      });
    }

    const { warning } = computeQuotaWarning(reserved.projected, quotas.monthlySmsCredits);
    return {
      unmetered: false,
      reservationId: reserved.reservationId,
      billableSegments: seg.billableSegments,
      encoding: seg.encoding,
      billingPeriod,
      warning,
    };
  }

  async commitSmsReservation(params: {
    tenantId: string;
    reservationId: string;
    providerMessageRef: string;
    actualBillableSegments?: number;
    billingPeriod?: string;
  }): Promise<void> {
    const period = params.billingPeriod || this.currentBillingPeriod();
    await this.db.withTenantTransaction(params.tenantId, async (client) => {
      // Serialize finalization under the exact same advisory lock as reservation checks
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `dpms:sms_quota:${params.tenantId}:${period}`,
      ]);
      const res = await client.query(
        `UPDATE usage_reservations
            SET status = 'COMMITTED'
          WHERE tenant_id = $1 AND id = $2 AND meter_type = 'SMS_SEGMENTS' AND status = 'RESERVED'
          RETURNING quantity`,
        [params.tenantId, params.reservationId],
      );
      if (res.rowCount === 0) return;
      const qty = params.actualBillableSegments ?? Number(res.rows[0].quantity);
      await client.query(
        `INSERT INTO usage_events
           (tenant_id, meter_type, delta_quantity, source_ref, billing_period)
         VALUES ($1, 'SMS_SEGMENTS', $2, $3, $4)`,
        [params.tenantId, qty, params.providerMessageRef, period],
      );
    });
  }

  async releaseSmsReservation(tenantId: string, reservationId: string, billingPeriod?: string): Promise<void> {
    const period = billingPeriod || this.currentBillingPeriod();
    await this.db.withTenantTransaction(tenantId, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `dpms:sms_quota:${tenantId}:${period}`,
      ]);
      await client.query(
        `UPDATE usage_reservations
            SET status = 'RELEASED'
          WHERE tenant_id = $1 AND id = $2 AND meter_type = 'SMS_SEGMENTS' AND status = 'RESERVED'`,
        [tenantId, reservationId],
      );
    });
  }

  /**
   * Decrements billable storage usage ONLY when bytes are actually purged under retention policy (FR-PLAT-01).
   * Rejects decrement attempts when an active retention hold applies.
   */
  async recordStorageReclaim(params: {
    tenantId: string;
    actorId: string | null;
    bytesReclaimed: number;
    sourceRef: string;
    retentionHoldActive: boolean;
    requestId: string;
  }): Promise<{ decrementedBytes: number }> {
    if (params.retentionHoldActive) {
      throw new ForbiddenException({
        code: 'RETENTION_HOLD_ACTIVE',
        message: 'Retention holds take precedence over deletion; storage usage cannot be decremented until actual purge.',
      });
    }
    if (!Number.isInteger(params.bytesReclaimed) || params.bytesReclaimed <= 0) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'bytesReclaimed must be a positive integer.',
      });
    }

    const period = this.currentBillingPeriod();
    await this.db.withTenantTransaction(params.tenantId, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `dpms:storage_quota:${params.tenantId}`,
      ]);
      await client.query(
        `INSERT INTO usage_events
           (tenant_id, meter_type, delta_quantity, source_ref, billing_period)
         VALUES ($1, 'STORAGE_BYTES', $2, $3, $4)`,
        [params.tenantId, -params.bytesReclaimed, params.sourceRef, period],
      );
      await this.audit.record(client, {
        tenantId: params.tenantId,
        actorId: params.actorId,
        actorRole: 'CLINIC_OWNER_ADMIN',
        requestId: params.requestId,
        entityType: 'usage_meter',
        operation: 'STORAGE_BYTES_RECLAIMED',
        change: { bytesReclaimed: params.bytesReclaimed, sourceRef: params.sourceRef },
      });
    });

    return { decrementedBytes: params.bytesReclaimed };
  }
}
