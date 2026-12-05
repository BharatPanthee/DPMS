import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { getClinicBusinessDateAd } from '@dpms/bs-calendar';
import { evaluateEntitlement } from '@dpms/shared';
import { EntitlementCacheService } from '../../common/cache/entitlement-cache.service';
import { DatabaseService } from '../../common/db/database.service';
import { OutboxService } from '../../common/outbox/outbox.service';
import { AuditService } from '../audit/audit.service';
import { AuthService } from '../auth/auth.service';
import { sha256Hex } from '../auth/crypto.util';
import { normalizeNepalPhone } from '../patients/patient-search.util';
import {
  PatientsService,
  PatientGender,
  MedicalHistoryStatus,
  TriageRedFlags,
} from '../patients/patients.service';

export type StagingCheckinStatus =
  | 'PENDING_REVIEW'
  | 'APPROVED_NEW'
  | 'APPROVED_MATCHED'
  | 'REJECTED'
  | 'EXPIRED';

export type ArrivalStage =
  | 'ARRIVED'
  | 'TRIAGE'
  | 'WAITING'
  | 'IN_CHAIR'
  | 'READY_FOR_CHECKOUT'
  | 'CHECKED_OUT'
  | 'LEFT_WITHOUT_BEING_SEEN'
  | 'CANCELLED';

const TERMINAL_ARRIVAL_STAGES = new Set<ArrivalStage>([
  'CHECKED_OUT',
  'LEFT_WITHOUT_BEING_SEEN',
  'CANCELLED',
]);

function normalizeBranchScope(actorBranchIds?: string[]): string[] | null {
  if (!actorBranchIds || actorBranchIds.length === 0) return null;
  return Array.from(new Set(actorBranchIds));
}

function assertBranchAllowed(actorBranchIds: string[] | undefined, targetBranchId: string): void {
  const scope = normalizeBranchScope(actorBranchIds);
  if (scope && !scope.includes(targetBranchId)) {
    throw new ForbiddenException({
      code: 'BRANCH_SCOPE_DENIED',
      message: 'Your role is not authorized to access QR check-ins or waiting board for this branch.',
    });
  }
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function buildPrintableStandeeHtml(params: {
  clinicName: string;
  branchName: string;
  standeeTitle: string;
  publicCode: string;
  intakeUrl: string;
}): string {
  const clinic = escapeHtml(params.clinicName);
  const branch = escapeHtml(params.branchName);
  const title = escapeHtml(params.standeeTitle);
  const url = escapeHtml(params.intakeUrl);
  const code = escapeHtml(params.publicCode);

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${clinic} — Wall QR Standee</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 2rem auto; max-width: 540px; text-align: center; color: #0f172a; }
    .card { border: 2px solid #0f4c81; border-radius: 16px; padding: 2rem; }
    .code-box { margin: 1.5rem auto; padding: 1.25rem; border: 2px dashed #0f4c81; border-radius: 12px; background: #f8fafc; }
    code { font-size: 1rem; word-break: break-all; }
    .ne { color: #334155; font-size: 1.05rem; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${clinic}</h1>
    <h2>${branch} — ${title}</h2>
    <p>Scan the QR code below on your phone to submit your check-in details (no app or login required).</p>
    <p class="ne">लाइन नबसी आफ्नो विवरण भर्न मोबाइलबाट QR स्क्यान गर्नुहोस् (कुनै एप वा लगइन आवश्यक छैन)।</p>
    <div class="code-box">
      <p><strong>Check-In Link</strong></p>
      <code>${url}</code>
      <p><small>Standee Code: ${code}</small></p>
    </div>
    <p><small>Submitted entries are reviewed at Reception before your waiting token is issued.</small></p>
  </div>
</body>
</html>`;
}

@Injectable()
export class QrCheckinService {
  constructor(
    private readonly db: DatabaseService,
    private readonly outbox: OutboxService,
    private readonly audit: AuditService,
    private readonly authService: AuthService,
    private readonly entitlements: EntitlementCacheService,
    private readonly patients: PatientsService,
  ) {}

  private async assertWallQrEnabled(tenantId: string): Promise<void> {
    const ent = await this.entitlements.getEntitlements(tenantId);
    const decision = evaluateEntitlement(ent, 'FEAT_WALL_QR_SELF_CHECKIN', 'NEW_WORK');
    if (!decision.allowed) {
      throw new ForbiddenException({
        code: decision.code || 'FEATURE_DISABLED',
        message: decision.reason || 'FEAT_WALL_QR_SELF_CHECKIN is not enabled for this clinic.',
      });
    }
  }

  /**
   * Generates or rotates a branch-scoped Wall QR Standee (US-P1-006 / #31).
   * Uses an opaque public code so internal tenant/branch UUIDs are never exposed in printed QRs.
   */
  async generateOrRotateStandee(params: {
    tenantId: string;
    branchId: string;
    standeeTitle?: string;
    publicBaseUrl?: string;
    actorId: string;
    actorRole: string;
    actorBranchIds?: string[];
    requestId: string;
  }) {
    await this.assertWallQrEnabled(params.tenantId);
    assertBranchAllowed(params.actorBranchIds, params.branchId);

    const branchInfo = await this.db.withTenantTransaction(params.tenantId, async (client) => {
      const bRes = await client.query(
        'SELECT id, name FROM branches WHERE tenant_id = $1 AND id = $2 AND is_active = TRUE',
        [params.tenantId, params.branchId],
      );
      if (bRes.rowCount === 0) {
        throw new NotFoundException({ code: 'BRANCH_NOT_FOUND', message: 'Active branch not found.' });
      }
      return { branchId: bRes.rows[0].id as string, branchName: bRes.rows[0].name as string };
    });

    const publicCode = `qr_${randomBytes(15).toString('base64url')}`;
    const title = (params.standeeTitle?.trim() || 'Waiting Room Self Check-In').slice(0, 160);

    const created = await this.db.withPlatformTransaction(async (client) => {
      const tRes = await client.query('SELECT name FROM tenants WHERE id = $1', [params.tenantId]);
      const clinicName = (tRes.rows[0]?.name as string | undefined) || 'DPMS Clinic';

      await client.query(
        `UPDATE qr_standee_directory
            SET is_active = FALSE, rotated_at_utc = now()
          WHERE tenant_id = $1 AND branch_id = $2 AND is_active = TRUE`,
        [params.tenantId, params.branchId],
      );

      const ins = await client.query(
        `INSERT INTO qr_standee_directory (public_code, tenant_id, branch_id, standee_title, is_active, created_by_id)
         VALUES ($1, $2, $3, $4, TRUE, $5)
         RETURNING id, created_at_utc`,
        [publicCode, params.tenantId, params.branchId, title, params.actorId],
      );

      return {
        standeeId: ins.rows[0].id as string,
        createdAtUtc: new Date(ins.rows[0].created_at_utc).toISOString(),
        clinicName,
      };
    });

    await this.db.withTenantTransaction(params.tenantId, async (client) => {
      await this.audit.record(client, {
        tenantId: params.tenantId,
        branchId: params.branchId,
        actorId: params.actorId,
        actorRole: params.actorRole,
        requestId: params.requestId,
        entityType: 'qr_standee',
        entityId: created.standeeId,
        operation: 'ROTATE_WALL_QR_STANDEE',
        change: { branchId: params.branchId, publicCode, standeeTitle: title },
      });
    });

    const baseUrl = (params.publicBaseUrl || process.env.PUBLIC_PORTAL_BASE_URL || 'https://clinic.dpms.np').replace(
      /\/+$/,
      '',
    );
    const intakeUrl = `${baseUrl}/qr-checkin/${publicCode}`;
    const printableHtml = buildPrintableStandeeHtml({
      clinicName: created.clinicName,
      branchName: branchInfo.branchName,
      standeeTitle: title,
      publicCode,
      intakeUrl,
    });

    return {
      standeeId: created.standeeId,
      publicCode,
      branchId: branchInfo.branchId,
      branchName: branchInfo.branchName,
      clinicName: created.clinicName,
      standeeTitle: title,
      intakeUrl,
      printableHtml,
      createdAtUtc: created.createdAtUtc,
    };
  }

  async getActiveStandeeForBranch(tenantId: string, branchId: string, actorBranchIds?: string[]) {
    assertBranchAllowed(actorBranchIds, branchId);
    const row = await this.db.withPlatformTransaction(async (client) => {
      const res = await client.query(
        `SELECT q.id, q.public_code, q.standee_title, q.created_at_utc, t.name AS clinic_name
           FROM qr_standee_directory q
           JOIN tenants t ON t.id = q.tenant_id
          WHERE q.tenant_id = $1 AND q.branch_id = $2 AND q.is_active = TRUE
          LIMIT 1`,
        [tenantId, branchId],
      );
      return res.rowCount ? res.rows[0] : null;
    });
    if (!row) return { standee: null };

    const branchName = await this.db.withTenantTransaction(tenantId, async (client) => {
      const b = await client.query('SELECT name FROM branches WHERE tenant_id = $1 AND id = $2', [
        tenantId,
        branchId,
      ]);
      return (b.rows[0]?.name as string | undefined) || 'Branch';
    });
    const baseUrl = (process.env.PUBLIC_PORTAL_BASE_URL || 'https://clinic.dpms.np').replace(/\/+$/, '');
    const intakeUrl = `${baseUrl}/qr-checkin/${row.public_code}`;
    return {
      standee: {
        standeeId: row.id as string,
        publicCode: row.public_code as string,
        branchId,
        branchName,
        clinicName: row.clinic_name as string,
        standeeTitle: row.standee_title as string,
        intakeUrl,
        printableHtml: buildPrintableStandeeHtml({
          clinicName: row.clinic_name as string,
          branchName,
          standeeTitle: row.standee_title as string,
          publicCode: row.public_code as string,
          intakeUrl,
        }),
        createdAtUtc: new Date(row.created_at_utc).toISOString(),
      },
    };
  }

  private async resolveActiveStandee(publicCode: string) {
    const row = await this.db.withPlatformTransaction(async (client) => {
      const res = await client.query(
        `SELECT q.id, q.tenant_id, q.branch_id, q.standee_title, t.name AS clinic_name
           FROM qr_standee_directory q
           JOIN tenants t ON t.id = q.tenant_id
          WHERE q.public_code = $1 AND q.is_active = TRUE
          LIMIT 1`,
        [publicCode],
      );
      return res.rowCount ? res.rows[0] : null;
    });
    if (!row) {
      throw new NotFoundException({
        code: 'QR_STANDEE_NOT_FOUND',
        message: 'Wall QR standee code is invalid or has been rotated.',
      });
    }
    return {
      standeeId: row.id as string,
      tenantId: row.tenant_id as string,
      branchId: row.branch_id as string,
      standeeTitle: row.standee_title as string,
      clinicName: row.clinic_name as string,
    };
  }

  /**
   * Public read-only standee metadata (US-P1-006 / FR-ID-02).
   * Returns ZERO tenant/branch UUIDs and ZERO patient records (no public record lookup).
   */
  async getPublicStandeeInfo(publicCode: string) {
    const resolved = await this.resolveActiveStandee(publicCode);
    await this.assertWallQrEnabled(resolved.tenantId);

    const branchMeta = await this.db.withTenantTransaction(resolved.tenantId, async (client) => {
      const res = await client.query(
        'SELECT name, address_text FROM branches WHERE tenant_id = $1 AND id = $2',
        [resolved.tenantId, resolved.branchId],
      );
      return {
        branchName: (res.rows[0]?.name as string | undefined) || 'Clinic Desk',
        branchAddress: (res.rows[0]?.address_text as string | null) ?? null,
      };
    });

    return {
      publicCode,
      clinicName: resolved.clinicName,
      branchName: branchMeta.branchName,
      branchAddress: branchMeta.branchAddress,
      standeeTitle: resolved.standeeTitle,
      supportedLocales: ['en', 'ne'] as const,
      requiresLogin: false,
    };
  }

  /**
   * Public smartphone Wall QR intake submission (US-P1-006 / FR-ID-02).
   * - Rate-limited per IP and per standee to prevent spam flooding.
   * - Writes STRICTLY to `staging_qr_checkins` (NEVER `patients`).
   * - Emits transactional `outbox_events` (`QR_CHECKIN_SUBMITTED`) for realtime reception badge push.
   */
  async submitPublicCheckin(params: {
    publicCode: string;
    locale?: 'en' | 'ne';
    fullName: string;
    gender?: PatientGender;
    dobAd?: string | null;
    estimatedAgeValue?: number | null;
    estimatedAgeUnit?: 'YEARS' | 'MONTHS' | null;
    phone?: string | null;
    email?: string | null;
    tole?: string | null;
    medicalHistoryStatus?: MedicalHistoryStatus;
    triageRedFlags?: TriageRedFlags;
    chiefComplaint?: string | null;
    painScore?: number | null;
    ipAddress?: string;
  }) {
    const ip = params.ipAddress || 'unknown';
    await this.authService.enforceRateLimit([
      {
        key: `qr_submit:ip:${ip}`,
        maxAttempts: 15,
        windowSeconds: 900,
        lockoutSeconds: 900,
      },
      {
        key: `qr_submit:standee:${params.publicCode}`,
        maxAttempts: 60,
        windowSeconds: 3600,
        lockoutSeconds: 300,
      },
    ]);

    const resolved = await this.resolveActiveStandee(params.publicCode);
    await this.assertWallQrEnabled(resolved.tenantId);

    const locale = params.locale === 'ne' ? 'ne' : 'en';
    const fullName = params.fullName.trim();
    if (fullName.length < 2) {
      throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Full name is required.' });
    }
    const hasAgeOrDob =
      Boolean(params.dobAd && params.dobAd.trim()) ||
      (params.estimatedAgeValue !== null && params.estimatedAgeValue !== undefined);
    if (!hasAgeOrDob) {
      throw new BadRequestException({
        code: 'AGE_OR_DOB_REQUIRED',
        message: 'Provide either a Date of Birth or an approximate age.',
      });
    }
    const phoneDisplay = params.phone?.trim() || null;
    const phoneNormalized = phoneDisplay ? normalizeNepalPhone(phoneDisplay) : null;
    const emailDisplay = params.email?.trim() || null;
    const emailNormalized = emailDisplay ? emailDisplay.toLowerCase() : null;
    const ipHash = sha256Hex(ip);

    const inserted = await this.db.withTenantTransaction(resolved.tenantId, async (client) => {
      const ins = await client.query(
        `INSERT INTO staging_qr_checkins (
           tenant_id, branch_id, public_code, status, locale,
           full_name_display, gender, dob_ad, estimated_age_value, estimated_age_unit,
           phone_display, phone_normalized, email_display, email_normalized, tole_display,
           medical_history_status, triage_red_flags_json, chief_complaint, pain_score,
           submitted_ip_hash, expires_at_utc
         ) VALUES (
           $1, $2, $3, 'PENDING_REVIEW', $4,
           $5, $6::patient_gender_enum, $7::date, $8, $9::age_unit_enum,
           $10, $11, $12, $13, $14,
           $15::medical_history_status_enum, $16::jsonb, $17, $18,
           $19, now() + interval '12 hours'
         )
         RETURNING id, created_at_utc, expires_at_utc`,
        [
          resolved.tenantId,
          resolved.branchId,
          params.publicCode,
          locale,
          fullName,
          params.gender ?? 'UNDISCLOSED',
          params.dobAd ?? null,
          params.estimatedAgeValue ?? null,
          params.estimatedAgeUnit ?? null,
          phoneDisplay,
          phoneNormalized,
          emailDisplay,
          emailNormalized,
          params.tole?.trim() || null,
          params.medicalHistoryStatus ?? 'UNKNOWN',
          JSON.stringify(params.triageRedFlags ?? {}),
          params.chiefComplaint?.trim() || null,
          params.painScore ?? null,
          ipHash,
        ],
      );
      const stagingId = ins.rows[0].id as string;

      await this.outbox.append(client, {
        tenantId: resolved.tenantId,
        aggregateType: 'staging_qr_checkin',
        aggregateId: stagingId,
        aggregateVersion: 1,
        eventType: 'QR_CHECKIN_SUBMITTED',
        payload: {
          stagingId,
          branchId: resolved.branchId,
          locale,
          submittedAtUtc: new Date(ins.rows[0].created_at_utc).toISOString(),
        },
      });

      return {
        stagingId,
        submittedAtUtc: new Date(ins.rows[0].created_at_utc).toISOString(),
        expiresAtUtc: new Date(ins.rows[0].expires_at_utc).toISOString(),
      };
    });

    return {
      stagingId: inserted.stagingId,
      status: 'PENDING_REVIEW' as const,
      locale,
      confirmationMessage:
        locale === 'ne'
          ? 'दर्ता भयो — कृपया रिसेप्सनबाट तपाईंको नाम बोलाउन प्रतीक्षा गर्नुहोस्।'
          : 'Submitted — Please wait for reception to call your name.',
      submittedAtUtc: inserted.submittedAtUtc,
      expiresAtUtc: inserted.expiresAtUtc,
    };
  }

  /**
   * Lists branch-scoped Pending Reception Staging Queue with automatic 5-Way duplicate match candidates
   * (US-P1-007 / #32 / FR-ID-02).
   */
  async listStagingQueue(params: {
    tenantId: string;
    branchId?: string;
    status?: StagingCheckinStatus;
    actorBranchIds?: string[];
  }) {
    if (params.branchId) {
      assertBranchAllowed(params.actorBranchIds, params.branchId);
    }
    const branchScope = normalizeBranchScope(params.actorBranchIds);
    const targetStatus = params.status ?? 'PENDING_REVIEW';

    const rows = await this.db.withTenantTransaction(params.tenantId, async (client) => {
      // Automatically mark expired staging items
      await client.query(
        `UPDATE staging_qr_checkins
            SET status = 'EXPIRED'
          WHERE tenant_id = $1
            AND status = 'PENDING_REVIEW'
            AND expires_at_utc <= now()`,
        [params.tenantId],
      );

      const res = await client.query(
        `SELECT id, branch_id, status, locale, full_name_display, gender,
                dob_ad, estimated_age_value, estimated_age_unit,
                phone_display, phone_normalized, email_display, email_normalized, tole_display,
                medical_history_status, triage_red_flags_json, chief_complaint, pain_score,
                approved_patient_id, approved_arrival_id, review_decision_reason,
                expires_at_utc, created_at_utc, payload_purged_at_utc
           FROM staging_qr_checkins
          WHERE tenant_id = $1
            AND ($2::uuid[] IS NULL OR branch_id = ANY($2::uuid[]))
            AND ($3::uuid IS NULL OR branch_id = $3::uuid)
            AND status = $4
          ORDER BY created_at_utc DESC
          LIMIT 50`,
        [params.tenantId, branchScope, params.branchId ?? null, targetStatus],
      );

      const unreadRes = await client.query(
        `SELECT COUNT(*)::int AS cnt
           FROM staging_qr_checkins
          WHERE tenant_id = $1
            AND status = 'PENDING_REVIEW'
            AND ($2::uuid[] IS NULL OR branch_id = ANY($2::uuid[]))
            AND ($3::uuid IS NULL OR branch_id = $3::uuid)`,
        [params.tenantId, branchScope, params.branchId ?? null],
      );

      return {
        unreadCount: Number(unreadRes.rows[0]?.cnt ?? 0),
        rows: res.rows,
      };
    });

    const items = await Promise.all(
      rows.rows.map(async (r) => {
        let duplicateCandidates: unknown[] = [];
        if (r.status === 'PENDING_REVIEW') {
          const dup = await this.patients.checkDuplicates({
            tenantId: params.tenantId,
            fullName: r.full_name_display as string,
            dobAd: r.dob_ad ? new Date(r.dob_ad).toISOString().slice(0, 10) : null,
            estimatedAgeValue:
              r.estimated_age_value !== null && r.estimated_age_value !== undefined
                ? Number(r.estimated_age_value)
                : null,
            estimatedAgeUnit: (r.estimated_age_unit as 'YEARS' | 'MONTHS' | null) ?? null,
            phonePrimary: (r.phone_display as string | null) ?? null,
            email: (r.email_display as string | null) ?? null,
            tole: (r.tole_display as string | null) ?? null,
            actorBranchIds: params.actorBranchIds,
          });
          duplicateCandidates = dup.candidates;
        }

        return {
          stagingId: r.id as string,
          branchId: r.branch_id as string,
          status: r.status as StagingCheckinStatus,
          locale: (r.locale === 'ne' ? 'ne' : 'en') as 'en' | 'ne',
          fullName: r.full_name_display as string,
          gender: r.gender as PatientGender,
          dobAd: r.dob_ad ? new Date(r.dob_ad).toISOString().slice(0, 10) : null,
          estimatedAgeValue:
            r.estimated_age_value !== null && r.estimated_age_value !== undefined
              ? Number(r.estimated_age_value)
              : null,
          estimatedAgeUnit: (r.estimated_age_unit as 'YEARS' | 'MONTHS' | null) ?? null,
          phone: (r.phone_display as string | null) ?? null,
          email: (r.email_display as string | null) ?? null,
          tole: (r.tole_display as string | null) ?? null,
          medicalHistoryStatus: r.medical_history_status as MedicalHistoryStatus,
          triageRedFlags: (r.triage_red_flags_json || {}) as TriageRedFlags,
          chiefComplaint: (r.chief_complaint as string | null) ?? null,
          painScore: r.pain_score !== null && r.pain_score !== undefined ? Number(r.pain_score) : null,
          approvedPatientId: (r.approved_patient_id as string | null) ?? null,
          approvedArrivalId: (r.approved_arrival_id as string | null) ?? null,
          reviewDecisionReason: (r.review_decision_reason as string | null) ?? null,
          payloadPurgedAtUtc: r.payload_purged_at_utc ? new Date(r.payload_purged_at_utc).toISOString() : null,
          expiresAtUtc: new Date(r.expires_at_utc).toISOString(),
          createdAtUtc: new Date(r.created_at_utc).toISOString(),
          duplicateCandidates,
        };
      }),
    );

    return {
      unreadCount: rows.unreadCount,
      items,
    };
  }

  /**
   * Atomically approves a Wall QR staging check-in as either a new patient or a match to an existing patient
   * and issues a unique daily branch waiting token (`AT-ID-02` & `FR-SCH-05`).
   *
   * Replay safety (`AT-ID-02`):
   * - Serializes concurrent approvals via `FOR UPDATE` on `staging_qr_checkins`.
   * - Replaying approval twice (with same or even different idempotency keys) returns the EXACT SAME
   *   `patientId` and `arrivalId` / `tokenNumber`, never creating a second patient or second arrival token.
   */
  async approveStagingCheckin(params: {
    tenantId: string;
    stagingId: string;
    action: 'APPROVE_NEW' | 'MATCH_EXISTING';
    existingPatientId?: string | null;
    reason?: string | null;
    priorityFlag?: boolean;
    priorityReason?: string | null;
    actorId: string;
    actorRole: string;
    actorBranchIds?: string[];
    requestId: string;
  }) {
    // 1. Validate staging state & serialize concurrent approval attempts on this staging item
    const pre = await this.db.withTenantTransaction(params.tenantId, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `dpms:qr_approve:${params.tenantId}:${params.stagingId}`,
      ]);

      const stRes = await client.query(
        `SELECT *
           FROM staging_qr_checkins
          WHERE tenant_id = $1 AND id = $2
          FOR UPDATE`,
        [params.tenantId, params.stagingId],
      );
      if (stRes.rowCount === 0) {
        throw new NotFoundException({
          code: 'STAGING_CHECKIN_NOT_FOUND',
          message: 'QR staging check-in not found.',
        });
      }
      const st = stRes.rows[0];
      assertBranchAllowed(params.actorBranchIds, st.branch_id as string);

      // Replay-safe idempotent return if already approved!
      if (st.status === 'APPROVED_NEW' || st.status === 'APPROVED_MATCHED') {
        const arrRes = await client.query(
          `SELECT id, patient_id, business_date_ad, token_number, token_display, stage, priority_flag
             FROM arrival_episodes
            WHERE tenant_id = $1 AND staging_checkin_id = $2`,
          [params.tenantId, params.stagingId],
        );
        const arr = arrRes.rows[0];
        return {
          kind: 'ALREADY_APPROVED' as const,
          stagingId: st.id as string,
          status: st.status as StagingCheckinStatus,
          patientId: (arr?.patient_id ?? st.approved_patient_id) as string,
          arrivalId: (arr?.id ?? st.approved_arrival_id) as string,
          tokenNumber: arr ? Number(arr.token_number) : 0,
          tokenDisplay: (arr?.token_display as string) || '',
          stage: (arr?.stage as ArrivalStage) || 'ARRIVED',
          priorityFlag: Boolean(arr?.priority_flag),
          alreadyApproved: true,
        };
      }

      if (st.status === 'REJECTED' || st.status === 'EXPIRED' || new Date(st.expires_at_utc).getTime() <= Date.now()) {
        throw new ConflictException({
          code: 'STAGING_NOT_APPROVABLE',
          message: 'Staging check-in is rejected or expired and cannot be approved.',
        });
      }

      if (params.action === 'MATCH_EXISTING') {
        if (!params.existingPatientId) {
          throw new BadRequestException({
            code: 'EXISTING_PATIENT_REQUIRED',
            message: 'existingPatientId is required when action is MATCH_EXISTING.',
          });
        }
        const pRes = await client.query(
          'SELECT id, branch_id FROM patients WHERE tenant_id = $1 AND id = $2',
          [params.tenantId, params.existingPatientId],
        );
        if (pRes.rowCount === 0) {
          throw new NotFoundException({ code: 'PATIENT_NOT_FOUND', message: 'Matched patient not found.' });
        }
        assertBranchAllowed(params.actorBranchIds, pRes.rows[0].branch_id as string);
      }

      return {
        kind: 'PROCEED' as const,
        staging: st,
      };
    });

    if (pre.kind === 'ALREADY_APPROVED') {
      return pre;
    }

    const st = pre.staging;
    let resolvedPatientId: string;

    if (params.action === 'MATCH_EXISTING') {
      resolvedPatientId = params.existingPatientId!;
    } else {
      // Deterministic idempotency key per stagingId ensures even a crash-retry creates at most ONE patient
      const created = await this.patients.registerPatient({
        tenantId: params.tenantId,
        branchId: st.branch_id as string,
        fullName: st.full_name_display as string,
        gender: st.gender as PatientGender,
        dobAd: st.dob_ad ? new Date(st.dob_ad).toISOString().slice(0, 10) : null,
        estimatedAgeValue:
          st.estimated_age_value !== null && st.estimated_age_value !== undefined
            ? Number(st.estimated_age_value)
            : null,
        estimatedAgeUnit: (st.estimated_age_unit as 'YEARS' | 'MONTHS' | null) ?? null,
        phonePrimary: (st.phone_display as string | null) ?? null,
        email: (st.email_display as string | null) ?? null,
        noPhoneConfirmed: !st.phone_display,
        noEmailConfirmed: !st.email_display,
        tole: (st.tole_display as string | null) ?? null,
        medicalHistoryStatus: st.medical_history_status as MedicalHistoryStatus,
        triageRedFlags: (st.triage_red_flags_json || {}) as TriageRedFlags,
        chiefComplaint: (st.chief_complaint as string | null) ?? null,
        painScore: st.pain_score !== null && st.pain_score !== undefined ? Number(st.pain_score) : null,
        duplicateReviewDecision: 'CONFIRMED_NEW_PATIENT',
        duplicateOverrideReason: params.reason?.trim() || 'Approved from Wall QR staging queue',
        idempotencyKey: `qr-staging-patient:${params.stagingId}`,
        actorId: params.actorId,
        actorRole: params.actorRole,
        actorBranchIds: params.actorBranchIds,
        requestId: params.requestId,
      });
      resolvedPatientId = created.patientId;
    }

    // 2. Atomically lock staging row, allocate daily branch token, create arrival_episode & finalize approval
    const businessDateAd = getClinicBusinessDateAd(new Date());
    return this.db.withTenantTransaction(params.tenantId, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `dpms:qr_approve:${params.tenantId}:${params.stagingId}`,
      ]);

      const lockedRes = await client.query(
        'SELECT status, approved_patient_id, approved_arrival_id, branch_id, chief_complaint, pain_score FROM staging_qr_checkins WHERE tenant_id = $1 AND id = $2 FOR UPDATE',
        [params.tenantId, params.stagingId],
      );
      const locked = lockedRes.rows[0];
      if (locked.status === 'APPROVED_NEW' || locked.status === 'APPROVED_MATCHED') {
        const arrRes = await client.query(
          `SELECT id, patient_id, token_number, token_display, stage, priority_flag
             FROM arrival_episodes
            WHERE tenant_id = $1 AND staging_checkin_id = $2`,
          [params.tenantId, params.stagingId],
        );
        const arr = arrRes.rows[0];
        return {
          stagingId: params.stagingId,
          status: locked.status as StagingCheckinStatus,
          patientId: (arr?.patient_id ?? locked.approved_patient_id) as string,
          arrivalId: (arr?.id ?? locked.approved_arrival_id) as string,
          tokenNumber: arr ? Number(arr.token_number) : 0,
          tokenDisplay: (arr?.token_display as string) || '',
          stage: (arr?.stage as ArrivalStage) || 'ARRIVED',
          priorityFlag: Boolean(arr?.priority_flag),
          alreadyApproved: true,
        };
      }

      const branchId = locked.branch_id as string;
      const tokRes = await client.query(
        `INSERT INTO daily_token_counters (tenant_id, branch_id, business_date_ad, last_token_no, updated_at_utc)
         VALUES ($1, $2, $3::date, 1, now())
         ON CONFLICT (tenant_id, branch_id, business_date_ad)
         DO UPDATE SET last_token_no = daily_token_counters.last_token_no + 1, updated_at_utc = now()
         RETURNING last_token_no`,
        [params.tenantId, branchId, businessDateAd],
      );
      const tokenNumber = Number(tokRes.rows[0].last_token_no);
      const tokenDisplay = `T-${String(tokenNumber).padStart(3, '0')}`;
      const painScore =
        locked.pain_score !== null && locked.pain_score !== undefined ? Number(locked.pain_score) : null;
      const severePain = painScore !== null && painScore >= 8;
      const priorityFlag = Boolean(params.priorityFlag) || severePain;
      const priorityReason =
        params.priorityReason?.trim() || (severePain ? `Severe pain score (${painScore}/10) flagged for clinical review` : null);

      const arrIns = await client.query(
        `INSERT INTO arrival_episodes (
           tenant_id, branch_id, patient_id, staging_checkin_id, business_date_ad,
           token_number, token_display, stage, priority_flag, priority_reason,
           chief_complaint, pain_score, created_by_id
         ) VALUES ($1, $2, $3, $4, $5::date, $6, $7, 'ARRIVED', $8, $9, $10, $11, $12)
         RETURNING id`,
        [
          params.tenantId,
          branchId,
          resolvedPatientId,
          params.stagingId,
          businessDateAd,
          tokenNumber,
          tokenDisplay,
          priorityFlag,
          priorityReason,
          locked.chief_complaint ?? null,
          painScore,
          params.actorId,
        ],
      );
      const arrivalId = arrIns.rows[0].id as string;
      const nextStatus: StagingCheckinStatus =
        params.action === 'APPROVE_NEW' ? 'APPROVED_NEW' : 'APPROVED_MATCHED';

      await client.query(
        `UPDATE staging_qr_checkins
            SET status = $3,
                approved_patient_id = $4,
                approved_arrival_id = $5,
                reviewed_by_id = $6,
                reviewed_at_utc = now(),
                review_decision_reason = $7
          WHERE tenant_id = $1 AND id = $2`,
        [
          params.tenantId,
          params.stagingId,
          nextStatus,
          resolvedPatientId,
          arrivalId,
          params.actorId,
          params.reason?.trim() || null,
        ],
      );

      await this.outbox.append(client, {
        tenantId: params.tenantId,
        aggregateType: 'arrival_episode',
        aggregateId: arrivalId,
        aggregateVersion: 1,
        eventType: 'ARRIVAL_TOKEN_ISSUED',
        payload: {
          arrivalId,
          branchId,
          patientId: resolvedPatientId,
          stagingId: params.stagingId,
          tokenNumber,
          tokenDisplay,
          priorityFlag,
        },
      });

      await this.audit.record(client, {
        tenantId: params.tenantId,
        branchId,
        actorId: params.actorId,
        actorRole: params.actorRole,
        requestId: params.requestId,
        entityType: 'staging_qr_checkin',
        entityId: params.stagingId,
        operation: 'APPROVE_QR_CHECKIN',
        change: {
          action: params.action,
          patientId: resolvedPatientId,
          arrivalId,
          tokenDisplay,
          priorityFlag,
        },
      });

      return {
        stagingId: params.stagingId,
        status: nextStatus,
        patientId: resolvedPatientId,
        arrivalId,
        tokenNumber,
        tokenDisplay,
        stage: 'ARRIVED' as const,
        priorityFlag,
        alreadyApproved: false,
      };
    });
  }

  /**
   * Rejects a Wall QR staging check-in while retaining minimum audit evidence (FR-ID-02).
   */
  async rejectStagingCheckin(params: {
    tenantId: string;
    stagingId: string;
    reason: string;
    actorId: string;
    actorRole: string;
    actorBranchIds?: string[];
    requestId: string;
  }) {
    return this.db.withTenantTransaction(params.tenantId, async (client) => {
      const res = await client.query(
        'SELECT id, branch_id, status FROM staging_qr_checkins WHERE tenant_id = $1 AND id = $2 FOR UPDATE',
        [params.tenantId, params.stagingId],
      );
      if (res.rowCount === 0) {
        throw new NotFoundException({ code: 'STAGING_CHECKIN_NOT_FOUND', message: 'QR staging check-in not found.' });
      }
      const row = res.rows[0];
      assertBranchAllowed(params.actorBranchIds, row.branch_id as string);
      if (row.status !== 'PENDING_REVIEW') {
        throw new ConflictException({
          code: 'STAGING_ALREADY_PROCESSED',
          message: `Staging item is already in status ${row.status}.`,
        });
      }

      await client.query(
        `UPDATE staging_qr_checkins
            SET status = 'REJECTED',
                reviewed_by_id = $3,
                reviewed_at_utc = now(),
                review_decision_reason = $4
          WHERE tenant_id = $1 AND id = $2`,
        [params.tenantId, params.stagingId, params.actorId, params.reason.trim()],
      );

      await this.audit.record(client, {
        tenantId: params.tenantId,
        branchId: row.branch_id as string,
        actorId: params.actorId,
        actorRole: params.actorRole,
        requestId: params.requestId,
        entityType: 'staging_qr_checkin',
        entityId: params.stagingId,
        operation: 'REJECT_QR_CHECKIN',
        change: { reason: params.reason.trim() },
      });

      return { stagingId: params.stagingId, status: 'REJECTED' as const };
    });
  }

  /**
   * Scrubs intake PHI on rejected/expired staging rows per FR-ID-02 retention schedule
   * while preserving minimum audit trail.
   */
  async purgeRejectedStagingPayloads(tenantId: string, olderThanDays = 7): Promise<{ purgedCount: number }> {
    return this.db.withTenantTransaction(tenantId, async (client) => {
      const upd = await client.query(
        `UPDATE staging_qr_checkins
            SET full_name_display = '[PURGED]',
                dob_ad = NULL,
                estimated_age_value = NULL,
                estimated_age_unit = NULL,
                phone_display = NULL,
                phone_normalized = NULL,
                email_display = NULL,
                email_normalized = NULL,
                tole_display = NULL,
                triage_red_flags_json = '{}'::jsonb,
                chief_complaint = NULL,
                pain_score = NULL,
                payload_purged_at_utc = now()
          WHERE tenant_id = $1
            AND status IN ('REJECTED', 'EXPIRED')
            AND payload_purged_at_utc IS NULL
            AND COALESCE(reviewed_at_utc, expires_at_utc) <= now() - make_interval(days => $2)
          RETURNING id`,
        [tenantId, Math.max(0, Math.floor(olderThanDays))],
      );
      return { purgedCount: upd.rowCount ?? 0 };
    });
  }

  /**
   * Lists the Live Waiting Board for a branch business date (FR-SCH-05 / US-P1-007).
   */
  async listWaitingBoard(params: {
    tenantId: string;
    branchId?: string;
    businessDateAd?: string;
    actorBranchIds?: string[];
  }) {
    if (params.branchId) {
      assertBranchAllowed(params.actorBranchIds, params.branchId);
    }
    const branchScope = normalizeBranchScope(params.actorBranchIds);
    const businessDate = params.businessDateAd || getClinicBusinessDateAd(new Date());

    return this.db.withTenantTransaction(params.tenantId, async (client) => {
      const res = await client.query(
        `SELECT a.id, a.branch_id, a.patient_id, p.opd_id, p.full_name_display AS patient_name,
                a.business_date_ad, a.token_number, a.token_display, a.stage,
                a.priority_flag, a.priority_reason, a.chief_complaint, a.pain_score,
                a.created_at_utc, a.updated_at_utc
           FROM arrival_episodes a
           JOIN patients p ON p.tenant_id = a.tenant_id AND p.id = a.patient_id
          WHERE a.tenant_id = $1
            AND a.business_date_ad = $2::date
            AND ($3::uuid[] IS NULL OR a.branch_id = ANY($3::uuid[]))
            AND ($4::uuid IS NULL OR a.branch_id = $4::uuid)
          ORDER BY a.priority_flag DESC, a.token_number ASC`,
        [params.tenantId, businessDate, branchScope, params.branchId ?? null],
      );

      return {
        businessDateAd: businessDate,
        arrivals: res.rows.map((r) => ({
          arrivalId: r.id as string,
          branchId: r.branch_id as string,
          patientId: r.patient_id as string,
          opdId: r.opd_id as string,
          patientName: r.patient_name as string,
          tokenNumber: Number(r.token_number),
          tokenDisplay: r.token_display as string,
          stage: r.stage as ArrivalStage,
          priorityFlag: Boolean(r.priority_flag),
          priorityReason: (r.priority_reason as string | null) ?? null,
          chiefComplaint: (r.chief_complaint as string | null) ?? null,
          painScore: r.pain_score !== null && r.pain_score !== undefined ? Number(r.pain_score) : null,
          createdAtUtc: new Date(r.created_at_utc).toISOString(),
          updatedAtUtc: new Date(r.updated_at_utc).toISOString(),
        })),
      };
    });
  }

  /**
   * Transitions an arrival episode stage cleanly with terminal-state protection & audit (FR-SCH-05).
   */
  async transitionArrivalStage(params: {
    tenantId: string;
    arrivalId: string;
    nextStage: ArrivalStage;
    priorityFlag?: boolean;
    priorityReason?: string | null;
    actorId: string;
    actorRole: string;
    actorBranchIds?: string[];
    requestId: string;
  }) {
    return this.db.withTenantTransaction(params.tenantId, async (client) => {
      const res = await client.query(
        'SELECT id, branch_id, stage, priority_flag FROM arrival_episodes WHERE tenant_id = $1 AND id = $2 FOR UPDATE',
        [params.tenantId, params.arrivalId],
      );
      if (res.rowCount === 0) {
        throw new NotFoundException({ code: 'ARRIVAL_NOT_FOUND', message: 'Arrival episode not found.' });
      }
      const row = res.rows[0];
      assertBranchAllowed(params.actorBranchIds, row.branch_id as string);
      const prevStage = row.stage as ArrivalStage;

      if (TERMINAL_ARRIVAL_STAGES.has(prevStage)) {
        throw new ConflictException({
          code: 'ARRIVAL_ALREADY_TERMINAL',
          message: `Cannot transition arrival out of terminal stage ${prevStage}.`,
        });
      }

      const nextPriority =
        params.priorityFlag !== undefined ? Boolean(params.priorityFlag) : Boolean(row.priority_flag);

      await client.query(
        `UPDATE arrival_episodes
            SET stage = $3,
                priority_flag = $4,
                priority_reason = COALESCE($5, priority_reason),
                updated_at_utc = now()
          WHERE tenant_id = $1 AND id = $2`,
        [params.tenantId, params.arrivalId, params.nextStage, nextPriority, params.priorityReason?.trim() ?? null],
      );

      await this.audit.record(client, {
        tenantId: params.tenantId,
        branchId: row.branch_id as string,
        actorId: params.actorId,
        actorRole: params.actorRole,
        requestId: params.requestId,
        entityType: 'arrival_episode',
        entityId: params.arrivalId,
        operation: 'TRANSITION_ARRIVAL_STAGE',
        change: { fromStage: prevStage, toStage: params.nextStage, priorityFlag: nextPriority },
      });

      return {
        arrivalId: params.arrivalId,
        previousStage: prevStage,
        stage: params.nextStage,
        priorityFlag: nextPriority,
      };
    });
  }
}
