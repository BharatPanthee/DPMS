import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { adToBs, getClinicBusinessDateAd } from '@dpms/bs-calendar';
import { PoolClient } from 'pg';
import { DatabaseService } from '../../common/db/database.service';
import { IdempotencyService } from '../../common/idempotency/idempotency.service';
import { AuditService } from '../audit/audit.service';
import {
  PatientAgeSummary,
  computeEstimatedBirthYearBs,
  computeNepaliPhoneticKey,
  computePatientAgeSummary,
  getCurrentBsYear,
  normalizeEmail,
  normalizeIdentifier,
  normalizeNepalPhone,
  normalizeNepaliRomanizedText,
  parseFiveWaySearchQuery,
} from './patient-search.util';

/**
 * DPMS V4.1 Phase 1 (R1) Patient Identity, Auto-Aging, 5-Way Phonetic Search & Household Controls
 * (US-P1-001..005 / #22, #23, #25, #28, #29 / FR-ID-01..03 / AT-ID-01, AT-ID-03).
 */

export type PatientGender = 'MALE' | 'FEMALE' | 'OTHER' | 'UNDISCLOSED';
export type AgeUnit = 'YEARS' | 'MONTHS';
export type MedicalHistoryStatus = 'UNKNOWN' | 'RECORDED';
export type PatientIdentifierType = 'NATIONAL_ID' | 'CITIZENSHIP' | 'STUDENT_ID' | 'PASSPORT';
export type RelationshipType =
  | 'PARENT'
  | 'CHILD'
  | 'SPOUSE'
  | 'GUARDIAN'
  | 'DEPENDENT'
  | 'SIBLING'
  | 'OTHER';
export type CommunicationCategory =
  | 'APPOINTMENT_REMINDERS'
  | 'BILLING_RECEIPTS'
  | 'CLINICAL_DOCUMENTS';
export type CommunicationChannel = 'SMS' | 'EMAIL';

export interface TriageRedFlags {
  bp?: boolean;
  diabetes?: boolean;
  bloodThinners?: boolean;
  allergies?: boolean;
  pregnancy?: boolean;
  notes?: string;
}

export interface DuplicateCandidate {
  patientId: string;
  opdId: string;
  fullName: string;
  gender: PatientGender;
  age: PatientAgeSummary;
  phonePrimary: string | null;
  email: string | null;
  tole: string | null;
  score: number;
  matchReasons: string[];
}

export interface PatientSearchHit {
  patientId: string;
  opdId: string;
  branchId: string;
  fullName: string;
  gender: PatientGender;
  age: PatientAgeSummary;
  phonePrimary: string | null;
  email: string | null;
  noPhoneConfirmed: boolean;
  noEmailConfirmed: boolean;
  address: {
    province: string | null;
    district: string | null;
    municipality: string | null;
    wardNo: number | null;
    tole: string | null;
  };
  medicalHistoryStatus: MedicalHistoryStatus;
  triageRedFlags: TriageRedFlags;
  initialPainScore: number | null;
  lastVisitDateAd: string | null;
  score: number;
  matchMethods: string[];
  linkedVia?: {
    relationshipType: RelationshipType;
    relatedPatientId: string;
    relatedOpdId: string;
    relatedFullName: string;
  };
}

export interface RegisterPatientInput {
  tenantId: string;
  branchId: string;
  actorId: string;
  actorRole: string;
  actorBranchIds?: string[];
  idempotencyKey: string;
  requestId: string;
  fullName: string;
  gender: PatientGender;
  dobAd?: string | null;
  estimatedAgeValue?: number | null;
  estimatedAgeUnit?: AgeUnit | null;
  phonePrimary?: string | null;
  email?: string | null;
  noPhoneConfirmed?: boolean;
  noEmailConfirmed?: boolean;
  province?: string | null;
  district?: string | null;
  municipality?: string | null;
  wardNo?: number | null;
  tole?: string | null;
  identifiers?: Array<{ type: PatientIdentifierType; value: string }>;
  medicalHistoryStatus?: MedicalHistoryStatus;
  triageRedFlags?: TriageRedFlags;
  chiefComplaint?: string | null;
  painScore?: number | null;
  primaryDoctorId?: string | null;
  duplicateReviewDecision?: 'NONE' | 'CONFIRMED_NEW_PATIENT';
  duplicateOverrideReason?: string | null;
  now?: Date;
}

function toDateOnlyString(val: unknown): string | null {
  if (!val) return null;
  if (val instanceof Date) {
    // Use UTC date components for pg DATE values parsed at midnight
    const y = val.getFullYear();
    const m = String(val.getMonth() + 1).padStart(2, '0');
    const d = String(val.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const s = String(val);
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null;
}

function deriveBsBirthYearForExactDob(dobAd: string, now: Date): number {
  try {
    const bs = adToBs(dobAd);
    return Number(bs.slice(0, 4));
  } catch {
    // Fallback for historical dates before BS 1975 dataset floor (~1918 AD)
    const todayAd = getClinicBusinessDateAd(now);
    const dobYear = Number(dobAd.slice(0, 4));
    const curAdYear = Number(todayAd.slice(0, 4));
    return getCurrentBsYear(now) - Math.max(0, curAdYear - dobYear);
  }
}

function mapPatientRowToSummary(row: Record<string, any>, now: Date) {
  const dobAd = toDateOnlyString(row.dob_ad);
  const age = computePatientAgeSummary(
    {
      dobAd,
      isAgeEstimated: Boolean(row.is_age_estimated),
      estimatedBirthYearBs:
        row.estimated_birth_year_bs !== null && row.estimated_birth_year_bs !== undefined
          ? Number(row.estimated_birth_year_bs)
          : null,
      estimatedAgeValue:
        row.estimated_age_value !== null && row.estimated_age_value !== undefined
          ? Number(row.estimated_age_value)
          : null,
      estimatedAgeUnit: (row.estimated_age_unit as AgeUnit | null) ?? null,
    },
    now,
  );
  return {
    patientId: row.id as string,
    opdId: row.opd_id as string,
    branchId: row.branch_id as string,
    fullName: row.full_name_display as string,
    gender: row.gender as PatientGender,
    dobAd,
    isAgeEstimated: Boolean(row.is_age_estimated),
    age,
    phonePrimary: (row.primary_phone_display as string | null) ?? null,
    email: (row.primary_email_display as string | null) ?? null,
    noPhoneConfirmed: Boolean(row.no_phone_confirmed),
    noEmailConfirmed: Boolean(row.no_email_confirmed),
    address: {
      province: (row.province as string | null) ?? null,
      district: (row.district as string | null) ?? null,
      municipality: (row.municipality as string | null) ?? null,
      wardNo: row.ward_no !== null && row.ward_no !== undefined ? Number(row.ward_no) : null,
      tole: (row.tole_display as string | null) ?? null,
    },
    medicalHistoryStatus: row.medical_history_status as MedicalHistoryStatus,
    triageRedFlags: (row.triage_red_flags_json as TriageRedFlags) || {},
    initialChiefComplaint: (row.initial_chief_complaint as string | null) ?? null,
    initialPainScore:
      row.initial_pain_score !== null && row.initial_pain_score !== undefined
        ? Number(row.initial_pain_score)
        : null,
    primaryDoctorId: (row.primary_doctor_id as string | null) ?? null,
    lastVisitDateAd: toDateOnlyString(row.last_visit_date_ad),
    version: Number(row.version),
    createdAtUtc: new Date(row.created_at_utc).toISOString(),
  };
}

function normalizeBranchScope(actorBranchIds?: string[] | null): string[] | null {
  return actorBranchIds && actorBranchIds.length > 0 ? actorBranchIds : null;
}

function assertBranchAllowed(actorBranchIds: string[] | undefined | null, targetBranchId: string): void {
  const scope = normalizeBranchScope(actorBranchIds);
  if (scope && !scope.includes(targetBranchId)) {
    throw new ForbiddenException({
      code: 'BRANCH_SCOPE_DENIED',
      message: 'Caller is not authorized to access or modify patient records in this branch.',
    });
  }
}

function normalizeTriageRedFlags(flags?: TriageRedFlags | null) {
  return {
    bp: Boolean(flags?.bp),
    diabetes: Boolean(flags?.diabetes),
    bloodThinners: Boolean(flags?.bloodThinners),
    allergies: Boolean(flags?.allergies),
    pregnancy: Boolean(flags?.pregnancy),
    notes: flags?.notes?.trim() || null,
  };
}

@Injectable()
export class PatientsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly idempotency: IdempotencyService,
    private readonly audit: AuditService,
  ) {}

  private async findDuplicateCandidatesInTx(
    client: PoolClient,
    params: {
      tenantId: string;
      actorBranchIds?: string[] | null;
      fullName?: string | null;
      phonePrimary?: string | null;
      email?: string | null;
      estimatedBirthYearBs?: number | null;
      tole?: string | null;
      identifiers?: Array<{ type: PatientIdentifierType; value: string }>;
      now: Date;
    },
  ): Promise<DuplicateCandidate[]> {
    const branchScope = normalizeBranchScope(params.actorBranchIds);
    const phoneNorm = normalizeNepalPhone(params.phonePrimary);
    const emailNorm = normalizeEmail(params.email);
    const nameNorm = normalizeNepaliRomanizedText(params.fullName);
    const namePhon = computeNepaliPhoneticKey(params.fullName);
    const toleNorm = normalizeNepaliRomanizedText(params.tole);
    const tolePhon = computeNepaliPhoneticKey(params.tole);
    const idNorms = (params.identifiers || [])
      .map((i) => normalizeIdentifier(i.value))
      .filter((v): v is string => Boolean(v));

    const scored = new Map<string, { row: Record<string, any>; score: number; reasons: Set<string> }>();
    const addScore = (row: Record<string, any>, delta: number, reason: string) => {
      const existing = scored.get(row.id);
      if (existing) {
        existing.score = Math.min(100, existing.score + delta);
        existing.reasons.add(reason);
      } else {
        scored.set(row.id, { row, score: Math.min(100, delta), reasons: new Set([reason]) });
      }
    };

    if (phoneNorm) {
      const res = await client.query(
        `SELECT DISTINCT p.*
           FROM patients p
           LEFT JOIN patient_contacts pc
             ON pc.tenant_id = p.tenant_id AND pc.patient_id = p.id AND pc.contact_type = 'PHONE'
          WHERE p.tenant_id = $1
            AND ($3::uuid[] IS NULL OR p.branch_id = ANY($3::uuid[]))
            AND (p.primary_phone_normalized = $2 OR pc.normalized_value = $2)
          LIMIT 15`,
        [params.tenantId, phoneNorm, branchScope],
      );
      for (const r of res.rows) addScore(r, 65, 'PHONE_MATCH');
    }

    if (emailNorm) {
      const res = await client.query(
        `SELECT DISTINCT p.*
           FROM patients p
           LEFT JOIN patient_contacts pc
             ON pc.tenant_id = p.tenant_id AND pc.patient_id = p.id AND pc.contact_type = 'EMAIL'
          WHERE p.tenant_id = $1
            AND ($3::uuid[] IS NULL OR p.branch_id = ANY($3::uuid[]))
            AND (p.primary_email_normalized = $2 OR pc.normalized_value = $2)
          LIMIT 15`,
        [params.tenantId, emailNorm, branchScope],
      );
      for (const r of res.rows) addScore(r, 65, 'EMAIL_MATCH');
    }

    if (idNorms.length > 0) {
      const res = await client.query(
        `SELECT DISTINCT p.*
           FROM patients p
           JOIN patient_identifiers pi
             ON pi.tenant_id = p.tenant_id AND pi.patient_id = p.id
          WHERE p.tenant_id = $1
            AND ($3::uuid[] IS NULL OR p.branch_id = ANY($3::uuid[]))
            AND pi.normalized_value = ANY($2::text[])
          LIMIT 15`,
        [params.tenantId, idNorms, branchScope],
      );
      for (const r of res.rows) addScore(r, 85, 'IDENTIFIER_MATCH');
    }

    if (nameNorm.length >= 2) {
      const birthYear = params.estimatedBirthYearBs ?? null;
      const res = await client.query(
        `SELECT p.*,
                similarity(p.full_name_normalized, $2) AS name_sim,
                similarity(p.full_name_metaphone, $3) AS phon_sim,
                CASE
                  WHEN $4::text <> '' AND p.tole_normalized IS NOT NULL
                    THEN similarity(p.tole_normalized, $4)
                  ELSE 0
                END AS tole_sim
           FROM patients p
          WHERE p.tenant_id = $1
            AND ($6::uuid[] IS NULL OR p.branch_id = ANY($6::uuid[]))
            AND (
              p.full_name_normalized = $2
              OR similarity(p.full_name_normalized, $2) >= 0.35
              OR similarity(p.full_name_metaphone, $3) >= 0.55
              OR (length($2) >= 3 AND dmetaphone(p.full_name_normalized) = dmetaphone($2))
            )
            AND (
              $5::int IS NULL
              OR p.estimated_birth_year_bs IS NULL
              OR p.estimated_birth_year_bs BETWEEN ($5::int - 5) AND ($5::int + 5)
            )
          ORDER BY name_sim DESC, phon_sim DESC
          LIMIT 15`,
        [params.tenantId, nameNorm, namePhon, toleNorm, birthYear, branchScope],
      );

      for (const r of res.rows) {
        const nameSim = Number(r.name_sim || 0);
        const phonSim = Number(r.phon_sim || 0);
        const toleSim = Number(r.tole_sim || 0);
        const exactNameOrPhon = nameSim >= 0.65 || phonSim >= 0.85;
        let pts = exactNameOrPhon ? 55 : 40;
        if (birthYear !== null && r.estimated_birth_year_bs !== null) {
          pts += 15;
        }
        const toleMatches =
          Boolean(toleNorm) &&
          (toleSim >= 0.35 || (Boolean(tolePhon) && r.tole_metaphone === tolePhon));
        if (toleMatches) {
          pts += 15;
        }
        addScore(r, pts, birthYear !== null ? 'PHONETIC_NAME_AGE_MATCH' : 'PHONETIC_NAME_MATCH');
        if (toleMatches) {
          addScore(r, 0, 'TOLE_MATCH');
        }
      }
    }

    return [...scored.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, 10)
      .map(({ row, score, reasons }) => {
        const summary = mapPatientRowToSummary(row, params.now);
        return {
          patientId: summary.patientId,
          opdId: summary.opdId,
          fullName: summary.fullName,
          gender: summary.gender,
          age: summary.age,
          phonePrimary: summary.phonePrimary,
          email: summary.email,
          tole: summary.address.tole,
          score,
          matchReasons: [...reasons],
        };
      });
  }

  /**
   * Pre-flight duplicate review check (FR-ID-02 / US-P1-004). Never auto-merges charts.
   */
  async checkDuplicates(params: {
    tenantId: string;
    actorBranchIds?: string[];
    fullName?: string | null;
    dobAd?: string | null;
    estimatedAgeValue?: number | null;
    estimatedAgeUnit?: AgeUnit | null;
    phonePrimary?: string | null;
    email?: string | null;
    tole?: string | null;
    identifiers?: Array<{ type: PatientIdentifierType; value: string }>;
    now?: Date;
  }): Promise<{ candidates: DuplicateCandidate[] }> {
    const now = params.now ?? new Date();
    let estimatedBirthYearBs: number | null = null;
    if (params.dobAd) {
      estimatedBirthYearBs = deriveBsBirthYearForExactDob(params.dobAd, now);
    } else if (typeof params.estimatedAgeValue === 'number') {
      estimatedBirthYearBs = computeEstimatedBirthYearBs(
        params.estimatedAgeValue,
        params.estimatedAgeUnit || 'YEARS',
        now,
      );
    }

    return this.db.withTenantTransaction(params.tenantId, async (client) => {
      const candidates = await this.findDuplicateCandidatesInTx(client, {
        tenantId: params.tenantId,
        actorBranchIds: params.actorBranchIds,
        fullName: params.fullName,
        phonePrimary: params.phonePrimary,
        email: params.email,
        estimatedBirthYearBs,
        tole: params.tole,
        identifiers: params.identifiers,
        now,
      });
      return { candidates };
    });
  }

  /**
   * 60-Second Express Walk-In & Standard Patient Registration (US-P1-001, US-P1-002, US-P1-004).
   * - Generates immutable tenant-prefixed `<OPD_PREFIX>-<BS_YEAR>-<SEQ>` atomically.
   * - Supports exact DOB or approximate age (auto-aging every Baisakh 1 via `estimated_birth_year_bs`).
   * - Allows phone-less / email-less urgent intake without inventing fake placeholder values.
   * - Enforces mandatory duplicate candidate review before creating a duplicate-looking chart.
   */
  async registerPatient(input: RegisterPatientInput) {
    return this.db.withTenantTransaction(input.tenantId, (client) =>
      this.registerPatientInTx(client, input),
    );
  }

  /**
   * Transactional patient registration body that can participate in a caller's existing
   * tenant-scoped PostgreSQL transaction (e.g. atomic Wall QR staging approval + arrival issuance).
   */
  async registerPatientInTx(client: PoolClient, input: RegisterPatientInput) {
    const now = input.now ?? new Date();
    const todayAd = getClinicBusinessDateAd(now);
    const currentBsYear = getCurrentBsYear(now);

    const fullName = input.fullName.trim();
    if (fullName.length < 2) {
      throw new BadRequestException({ code: 'INVALID_NAME', message: 'Patient full name is required.' });
    }

    const hasExactDob = Boolean(input.dobAd && input.dobAd.trim());
    const hasEstimatedAge =
      input.estimatedAgeValue !== null && input.estimatedAgeValue !== undefined;
    if (!hasExactDob && !hasEstimatedAge) {
      throw new BadRequestException({
        code: 'AGE_OR_DOB_REQUIRED',
        message: 'Provide either an exact Date of Birth (dobAd) or an approximate age.',
      });
    }
    if (hasExactDob) {
      const dob = input.dobAd!.trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dob) || dob > todayAd) {
        throw new BadRequestException({
          code: 'INVALID_DOB',
          message: 'dobAd must be a valid YYYY-MM-DD date not in the future.',
        });
      }
    }

    if (
      input.actorBranchIds &&
      input.actorBranchIds.length > 0 &&
      !input.actorBranchIds.includes(input.branchId)
    ) {
      throw new ForbiddenException({
        code: 'BRANCH_SCOPE_DENIED',
        message: 'Caller is not authorized to register patients in this branch.',
      });
    }

    const phoneDisplay = input.phonePrimary?.trim() || null;
    const phoneNorm = normalizeNepalPhone(phoneDisplay);
    if (phoneDisplay && !phoneNorm) {
      throw new BadRequestException({
        code: 'INVALID_PHONE',
        message: 'Provided phone number must contain 7 to 15 digits.',
      });
    }
    const emailDisplay = input.email?.trim() || null;
    const emailNorm = normalizeEmail(emailDisplay);
    if (emailDisplay && !emailNorm) {
      throw new BadRequestException({
        code: 'INVALID_EMAIL',
        message: 'Provided email address is invalid.',
      });
    }

    const isAgeEstimated = !hasExactDob;
    const estUnit: AgeUnit | null = isAgeEstimated ? input.estimatedAgeUnit || 'YEARS' : null;
    const estValue: number | null = isAgeEstimated ? Number(input.estimatedAgeValue) : null;
    const estimatedBirthYearBs = isAgeEstimated
      ? computeEstimatedBirthYearBs(estValue!, estUnit!, now)
      : deriveBsBirthYearForExactDob(input.dobAd!.trim(), now);

    const nameNorm = normalizeNepaliRomanizedText(fullName);
    const namePhon = computeNepaliPhoneticKey(fullName);
    const toleDisplay = input.tole?.trim() || null;
    const toleNorm = toleDisplay ? normalizeNepaliRomanizedText(toleDisplay) : null;
    const tolePhon = toleDisplay ? computeNepaliPhoneticKey(toleDisplay) : null;

    // Verify branch exists and is active in this tenant
    const brRes = await client.query(
      'SELECT id FROM branches WHERE tenant_id = $1 AND id = $2 AND is_active = TRUE',
      [input.tenantId, input.branchId],
    );
    if (brRes.rowCount === 0) {
      throw new NotFoundException({ code: 'BRANCH_NOT_FOUND', message: 'Active branch not found.' });
    }

      const normalizedIdentifiers = (input.identifiers || [])
        .map((ident) => ({
          type: ident.type,
          displayValue: ident.value.trim(),
          normalizedValue: normalizeIdentifier(ident.value),
        }))
        .filter((i): i is { type: PatientIdentifierType; displayValue: string; normalizedValue: string } =>
          Boolean(i.normalizedValue),
        )
        .sort((a, b) =>
          `${a.type}:${a.normalizedValue}`.localeCompare(`${b.type}:${b.normalizedValue}`),
        );

      const normalizedRedFlags = normalizeTriageRedFlags(input.triageRedFlags);
      const effectiveNoPhone = Boolean(input.noPhoneConfirmed || !phoneNorm);
      const effectiveNoEmail = Boolean(input.noEmailConfirmed || !emailNorm);
      const effectiveMedicalHistoryStatus = input.medicalHistoryStatus ?? 'UNKNOWN';
      const normalizedProvince = input.province?.trim() || null;
      const normalizedDistrict = input.district?.trim() || null;
      const normalizedMunicipality = input.municipality?.trim() || null;
      const normalizedWardNo = input.wardNo ?? null;
      const normalizedChiefComplaint = input.chiefComplaint?.trim() || null;
      const normalizedPainScore = input.painScore ?? null;
      const normalizedPrimaryDoctorId = input.primaryDoctorId ?? null;
      const normalizedOverrideReason = input.duplicateOverrideReason?.trim() || null;

      const idempRes = await this.idempotency.execute(
        client,
        {
          tenantId: input.tenantId,
          principalId: input.actorId,
          routeKey: 'POST /api/v1/patients',
          idempotencyKey: input.idempotencyKey,
          // P2 fix: fingerprint the COMPLETE normalized registration payload including clinical/triage/address/identifier fields
          requestPayload: {
            branchId: input.branchId,
            fullName,
            gender: input.gender,
            dobAd: hasExactDob ? input.dobAd!.trim() : null,
            estimatedAgeValue: estValue,
            estimatedAgeUnit: estUnit,
            phoneDisplay,
            phoneNorm,
            emailDisplay,
            emailNorm,
            noPhoneConfirmed: effectiveNoPhone,
            noEmailConfirmed: effectiveNoEmail,
            province: normalizedProvince,
            district: normalizedDistrict,
            municipality: normalizedMunicipality,
            wardNo: normalizedWardNo,
            toleDisplay,
            toleNorm,
            identifiers: normalizedIdentifiers.map((i) => ({
              type: i.type,
              normalizedValue: i.normalizedValue,
            })),
            medicalHistoryStatus: effectiveMedicalHistoryStatus,
            triageRedFlags: normalizedRedFlags,
            chiefComplaint: normalizedChiefComplaint,
            painScore: normalizedPainScore,
            primaryDoctorId: normalizedPrimaryDoctorId,
            duplicateReviewDecision: input.duplicateReviewDecision ?? 'NONE',
            duplicateOverrideReason: normalizedOverrideReason,
          },
        },
        async () => {
          // Mandatory duplicate candidate check before creating a new patient (FR-ID-02)
          const candidates = await this.findDuplicateCandidatesInTx(client, {
            tenantId: input.tenantId,
            actorBranchIds: input.actorBranchIds,
            fullName,
            phonePrimary: phoneDisplay,
            email: emailDisplay,
            estimatedBirthYearBs,
            tole: toleDisplay,
            identifiers: input.identifiers,
            now,
          });
          const highConfidence = candidates.filter((c) => c.score >= 55);
          if (highConfidence.length > 0) {
            const confirmedNew =
              input.duplicateReviewDecision === 'CONFIRMED_NEW_PATIENT' &&
              Boolean(input.duplicateOverrideReason && input.duplicateOverrideReason.trim().length >= 3);
            if (!confirmedNew) {
              throw new ConflictException({
                code: 'DUPLICATE_CANDIDATES_FOUND',
                message:
                  'Potential duplicate patient record(s) found. Review candidates to open an existing chart or re-submit with duplicateReviewDecision=CONFIRMED_NEW_PATIENT and a duplicateOverrideReason.',
                candidates: highConfidence,
              });
            }
          }

          // Resolve tenant's configured OPD prefix (default 'OPD'; existing patients never change when prefix changes)
          const setRes = await client.query(
            `SELECT settings_json->>'opdPrefix' AS opd_prefix
               FROM tenant_settings_versions
              WHERE tenant_id = $1
              ORDER BY settings_version DESC
              LIMIT 1`,
            [input.tenantId],
          );
          const rawPrefix = String(setRes.rows[0]?.opd_prefix || 'OPD')
            .toUpperCase()
            .replace(/[^A-Z0-9]/g, '')
            .slice(0, 12);
          const opdPrefix = rawPrefix.length >= 2 ? rawPrefix : 'OPD';

          // Atomic per-tenant BS-year OPD sequence increment
          const seqRes = await client.query(
            `INSERT INTO opd_counters (tenant_id, bs_year, last_seq, updated_at_utc)
             VALUES ($1, $2, 1, now())
             ON CONFLICT (tenant_id, bs_year)
             DO UPDATE SET last_seq = opd_counters.last_seq + 1, updated_at_utc = now()
             RETURNING last_seq`,
            [input.tenantId, currentBsYear],
          );
          const seq = Number(seqRes.rows[0].last_seq);
          const opdId = `${opdPrefix}-${currentBsYear}-${String(seq).padStart(4, '0')}`;

          const ins = await client.query(
            `INSERT INTO patients (
               tenant_id, branch_id, opd_id,
               full_name_display, full_name_normalized, full_name_metaphone,
               gender, dob_ad, is_age_estimated, estimated_age_value, estimated_age_unit,
               age_observed_on_ad, estimated_birth_year_bs,
               primary_phone_display, primary_phone_normalized,
               primary_email_display, primary_email_normalized,
               no_phone_confirmed, no_email_confirmed,
               province, district, municipality, ward_no,
               tole_display, tole_normalized, tole_metaphone,
               medical_history_status, triage_red_flags_json,
               initial_chief_complaint, initial_pain_score,
               primary_doctor_id, duplicate_override_reason, created_by_id
             ) VALUES (
               $1,$2,$3,$4,$5,$6,
               $7,$8,$9,$10,$11,$12,$13,
               $14,$15,$16,$17,$18,$19,
               $20,$21,$22,$23,$24,$25,$26,
               $27,$28::jsonb,$29,$30,$31,$32,$33
             )
             RETURNING *`,
            [
              input.tenantId,
              input.branchId,
              opdId,
              fullName,
              nameNorm,
              namePhon,
              input.gender,
              hasExactDob ? input.dobAd!.trim() : null,
              isAgeEstimated,
              estValue,
              estUnit,
              isAgeEstimated ? todayAd : null,
              estimatedBirthYearBs,
              phoneDisplay,
              phoneNorm,
              emailDisplay,
              emailNorm,
              Boolean(input.noPhoneConfirmed || !phoneNorm),
              Boolean(input.noEmailConfirmed || !emailNorm),
              input.province?.trim() || null,
              input.district?.trim() || null,
              input.municipality?.trim() || null,
              input.wardNo ?? null,
              toleDisplay,
              toleNorm,
              tolePhon,
              input.medicalHistoryStatus ?? 'UNKNOWN',
              JSON.stringify(input.triageRedFlags ?? {}),
              input.chiefComplaint?.trim() || null,
              input.painScore ?? null,
              input.primaryDoctorId ?? null,
              input.duplicateOverrideReason?.trim() || null,
              input.actorId,
            ],
          );
          const pRow = ins.rows[0];

          const createdContacts: Array<{
            id: string;
            type: string;
            value: string;
            isPrimary: boolean;
            isVerified: boolean;
          }> = [];
          if (phoneNorm && phoneDisplay) {
            const cRes = await client.query(
              `INSERT INTO patient_contacts (tenant_id, patient_id, contact_type, display_value, normalized_value, is_primary)
               VALUES ($1,$2,'PHONE',$3,$4,TRUE)
               RETURNING id`,
              [input.tenantId, pRow.id, phoneDisplay, phoneNorm],
            );
            createdContacts.push({
              id: cRes.rows[0].id as string,
              type: 'PHONE',
              value: phoneDisplay,
              isPrimary: true,
              isVerified: false,
            });
          }
          if (emailNorm && emailDisplay) {
            const cRes = await client.query(
              `INSERT INTO patient_contacts (tenant_id, patient_id, contact_type, display_value, normalized_value, is_primary)
               VALUES ($1,$2,'EMAIL',$3,$4,TRUE)
               RETURNING id`,
              [input.tenantId, pRow.id, emailDisplay, emailNorm],
            );
            createdContacts.push({
              id: cRes.rows[0].id as string,
              type: 'EMAIL',
              value: emailDisplay,
              isPrimary: true,
              isVerified: false,
            });
          }
          const createdIdentifiers: Array<{
            id: string;
            type: PatientIdentifierType;
            value: string;
          }> = [];
          for (const ident of normalizedIdentifiers) {
            const iRes = await client.query(
              `INSERT INTO patient_identifiers (tenant_id, patient_id, identifier_type, display_value, normalized_value)
               VALUES ($1,$2,$3,$4,$5)
               RETURNING id`,
              [input.tenantId, pRow.id, ident.type, ident.displayValue, ident.normalizedValue],
            );
            createdIdentifiers.push({
              id: iRes.rows[0].id as string,
              type: ident.type,
              value: ident.displayValue,
            });
          }

          const summary = mapPatientRowToSummary(pRow, now);
          const fullDetail = {
            ...summary,
            contacts: createdContacts,
            identifiers: createdIdentifiers,
            relationships: [],
            communicationAuthorizations: [],
          };

          await client.query(
            `INSERT INTO patient_demographic_versions (tenant_id, patient_id, version, snapshot_json, changed_by_id, change_reason)
             VALUES ($1,$2,1,$3::jsonb,$4,$5)`,
            [
              input.tenantId,
              pRow.id,
              JSON.stringify({
                opdId: summary.opdId,
                fullName: summary.fullName,
                gender: summary.gender,
                dobAd: summary.dobAd,
                isAgeEstimated: summary.isAgeEstimated,
                estimatedBirthYearBs,
                phonePrimary: summary.phonePrimary,
                email: summary.email,
                address: summary.address,
              }),
              input.actorId,
              input.duplicateOverrideReason
                ? `Initial registration (duplicate override: ${input.duplicateOverrideReason.trim()})`
                : 'Initial registration',
            ],
          );

          await client.query(
            `INSERT INTO outbox_events (tenant_id, aggregate_type, aggregate_id, aggregate_version, event_type, payload_json)
             VALUES ($1, 'patient', $2, 1, 'patient.registered', $3::jsonb)`,
            [
              input.tenantId,
              pRow.id,
              JSON.stringify({
                patientId: summary.patientId,
                opdId: summary.opdId,
                branchId: summary.branchId,
                isAgeEstimated: summary.isAgeEstimated,
              }),
            ],
          );

          await this.audit.record(client, {
            tenantId: input.tenantId,
            branchId: input.branchId,
            actorId: input.actorId,
            actorRole: input.actorRole,
            requestId: input.requestId,
            entityType: 'patient',
            entityId: pRow.id,
            operation: 'REGISTER_PATIENT',
            change: {
              opdId: summary.opdId,
              isAgeEstimated: summary.isAgeEstimated,
              duplicateOverrideReason: input.duplicateOverrideReason?.trim() || null,
            },
          });

          return {
            statusCode: 201,
            body: fullDetail,
          };
        },
      );

      return idempRes.body as ReturnType<typeof mapPatientRowToSummary> & {
        contacts: Array<{ id: string; type: string; value: string; isPrimary: boolean; isVerified: boolean }>;
        identifiers: Array<{ id: string; type: PatientIdentifierType; value: string }>;
        relationships: unknown[];
        communicationAuthorizations: unknown[];
      };
  }

  /**
   * Unified 5-Way Sub-Second Patient Lookup Engine (US-P1-003 / #25 / FR-ID-01 / AT-ID-01).
   * Supports:
   *  1. Mobile / Email (including explicitly linked household dependents via `patient_relationships`)
   *  2. Exact OPD Card ID (`OPD-2083-0412`)
   *  3. Phonetic Name + Approx Age (±5 yrs) + Tole/Ward (with broad fallback when age/Tole omitted)
   *  4. Family / Guardian association (surfaces linked dependents clearly labeled, never merged)
   *  5. Doctor + Recent Visit Date OR National / Citizenship / Student ID
   */
  async searchPatients(params: {
    tenantId: string;
    actorBranchIds?: string[];
    q?: string;
    approxAge?: number;
    tole?: string;
    nationalId?: string;
    doctorId?: string;
    visitDateAd?: string;
    limit?: number;
    now?: Date;
  }): Promise<{ queryKind: string; results: PatientSearchHit[] }> {
    const now = params.now ?? new Date();
    const currentBsYear = getCurrentBsYear(now);
    const limit = Math.max(1, Math.min(params.limit ?? 20, 25));
    const branchScope = normalizeBranchScope(params.actorBranchIds);

    const parsed = parseFiveWaySearchQuery(params.q || '');
    const explicitIdNorm = normalizeIdentifier(params.nationalId);
    const effectiveApproxAge =
      typeof params.approxAge === 'number' ? params.approxAge : parsed.extractedApproxAge;
    const effectiveToleNorm = params.tole
      ? normalizeNepaliRomanizedText(params.tole)
      : parsed.locationNormalized || '';
    const effectiveTolePhon = params.tole
      ? computeNepaliPhoneticKey(params.tole)
      : parsed.locationPhonetic || '';

    const hasAnyFilter = Boolean(
      (parsed.raw && parsed.raw.length >= 2) ||
        explicitIdNorm ||
        params.doctorId ||
        params.visitDateAd ||
        effectiveToleNorm.length >= 2,
    );
    if (!hasAnyFilter) {
      throw new BadRequestException({
        code: 'SEARCH_QUERY_TOO_BROAD',
        message: 'Provide at least 2 characters of query text, an ID, Tole, or doctor/visit filter.',
      });
    }

    return this.db.withTenantTransaction(params.tenantId, async (client) => {
      const hits = new Map<
        string,
        {
          row: Record<string, any>;
          score: number;
          methods: Set<string>;
          linkedVia?: PatientSearchHit['linkedVia'];
        }
      >();

      const recordHit = (
        row: Record<string, any>,
        score: number,
        method: string,
        linkedVia?: PatientSearchHit['linkedVia'],
      ) => {
        const cur = hits.get(row.id);
        if (cur) {
          cur.score = Math.max(cur.score, score);
          cur.methods.add(method);
          if (!cur.linkedVia && linkedVia) {
            cur.linkedVia = linkedVia;
          }
        } else {
          hits.set(row.id, { row, score, methods: new Set([method]), linkedVia });
        }
      };

      // Method 2: Exact OPD Card ID
      if (parsed.kind === 'OPD_ID' && parsed.opdId) {
        const res = await client.query(
          `SELECT * FROM patients
            WHERE tenant_id = $1
              AND upper(opd_id) = $2
              AND ($3::uuid[] IS NULL OR branch_id = ANY($3::uuid[]))
            LIMIT 5`,
          [params.tenantId, parsed.opdId, branchScope],
        );
        for (const r of res.rows) recordHit(r, 100, 'OPD_EXACT');
      }

      // Method 1a: Mobile / Phone
      if (parsed.kind === 'PHONE' && parsed.normalizedPhone) {
        const res = await client.query(
          `SELECT DISTINCT p.*
             FROM patients p
             LEFT JOIN patient_contacts pc
               ON pc.tenant_id = p.tenant_id AND pc.patient_id = p.id AND pc.contact_type = 'PHONE'
            WHERE p.tenant_id = $1
              AND ($4::uuid[] IS NULL OR p.branch_id = ANY($4::uuid[]))
              AND (p.primary_phone_normalized = $2 OR pc.normalized_value = $2)
            LIMIT $3`,
          [params.tenantId, parsed.normalizedPhone, limit, branchScope],
        );
        for (const r of res.rows) recordHit(r, 95, 'PHONE_DIRECT');
      }

      // Method 1b: Email
      if (parsed.kind === 'EMAIL' && parsed.normalizedEmail) {
        const res = await client.query(
          `SELECT DISTINCT p.*
             FROM patients p
             LEFT JOIN patient_contacts pc
               ON pc.tenant_id = p.tenant_id AND pc.patient_id = p.id AND pc.contact_type = 'EMAIL'
            WHERE p.tenant_id = $1
              AND ($4::uuid[] IS NULL OR p.branch_id = ANY($4::uuid[]))
              AND (p.primary_email_normalized = $2 OR pc.normalized_value = $2)
            LIMIT $3`,
          [params.tenantId, parsed.normalizedEmail, limit, branchScope],
        );
        for (const r of res.rows) recordHit(r, 95, 'EMAIL_DIRECT');
      }

      // Method 5b: National / Citizenship / Student ID
      const idToSearch = explicitIdNorm || (parsed.kind === 'IDENTIFIER' ? parsed.normalizedIdentifier : null);
      if (idToSearch) {
        const res = await client.query(
          `SELECT DISTINCT p.*
             FROM patients p
             JOIN patient_identifiers pi
               ON pi.tenant_id = p.tenant_id AND pi.patient_id = p.id
            WHERE p.tenant_id = $1
              AND ($4::uuid[] IS NULL OR p.branch_id = ANY($4::uuid[]))
              AND pi.normalized_value = $2
            LIMIT $3`,
          [params.tenantId, idToSearch, limit, branchScope],
        );
        for (const r of res.rows) recordHit(r, 98, 'IDENTIFIER_EXACT');
      }

      // Method 5a: Doctor + Recent Visit Date
      if (params.doctorId || params.visitDateAd) {
        const res = await client.query(
          `SELECT *
             FROM patients
            WHERE tenant_id = $1
              AND ($5::uuid[] IS NULL OR branch_id = ANY($5::uuid[]))
              AND ($2::uuid IS NULL OR primary_doctor_id = $2::uuid)
              AND ($3::date IS NULL OR last_visit_date_ad = $3::date)
            ORDER BY last_visit_date_ad DESC NULLS LAST, created_at_utc DESC
            LIMIT $4`,
          [params.tenantId, params.doctorId ?? null, params.visitDateAd ?? null, limit, branchScope],
        );
        for (const r of res.rows) recordHit(r, 85, 'DOCTOR_VISIT_FILTER');
      }

      // Method 3: Phonetic Name + Approx Age (±5 yrs) + Tole/Ward (with graceful broad fallback)
      if (parsed.kind === 'FREE_TEXT' && (parsed.nameNormalized || effectiveToleNorm)) {
        const nameNorm = parsed.nameNormalized || '';
        const namePhon = parsed.namePhonetic || '';
        const targetBirthYear =
          typeof effectiveApproxAge === 'number' ? currentBsYear - effectiveApproxAge : null;

        const res = await client.query(
          `SELECT p.*,
                  CASE WHEN $2::text <> '' THEN similarity(p.full_name_normalized, $2) ELSE 0 END AS name_sim,
                  CASE WHEN $3::text <> '' THEN similarity(p.full_name_metaphone, $3) ELSE 0 END AS phon_sim,
                  CASE
                    WHEN $4::text <> '' AND p.tole_normalized IS NOT NULL THEN similarity(p.tole_normalized, $4)
                    ELSE 0
                  END AS tole_sim
             FROM patients p
            WHERE p.tenant_id = $1
              AND ($7::uuid[] IS NULL OR p.branch_id = ANY($7::uuid[]))
              AND (
                ($2::text <> '' AND (
                  p.full_name_normalized ILIKE '%' || $2 || '%'
                  OR similarity(p.full_name_normalized, $2) >= 0.25
                  OR similarity(p.full_name_metaphone, $3) >= 0.40
                  OR (length($2) >= 3 AND dmetaphone(p.full_name_normalized) = dmetaphone($2))
                ))
                OR ($2::text = '' AND $4::text <> '' AND p.tole_normalized IS NOT NULL AND (
                  p.tole_normalized ILIKE '%' || $4 || '%'
                  OR similarity(p.tole_normalized, $4) >= 0.30
                ))
              )
              AND (
                $5::int IS NULL
                OR p.estimated_birth_year_bs IS NULL
                OR p.estimated_birth_year_bs BETWEEN ($5::int - 5) AND ($5::int + 5)
              )
            ORDER BY
              (CASE WHEN $2::text <> '' THEN similarity(p.full_name_normalized, $2) * 55 + similarity(p.full_name_metaphone, $3) * 35 ELSE 0 END)
              + (CASE WHEN $4::text <> '' AND p.tole_normalized IS NOT NULL THEN similarity(p.tole_normalized, $4) * 30 ELSE 0 END)
              DESC,
              p.created_at_utc DESC
            LIMIT $6`,
          [params.tenantId, nameNorm, namePhon, effectiveToleNorm, targetBirthYear, limit, branchScope],
        );

        for (const r of res.rows) {
          const nameSim = Number(r.name_sim || 0);
          const phonSim = Number(r.phon_sim || 0);
          const toleSim = Number(r.tole_sim || 0);
          let score = Math.round(Math.max(nameSim * 70, phonSim * 65));
          if (nameNorm && String(r.full_name_normalized).includes(nameNorm)) {
            score = Math.max(score, 72);
          }
          if (targetBirthYear !== null && r.estimated_birth_year_bs !== null) {
            score += 12;
          }
          const toleMatched =
            Boolean(effectiveToleNorm) &&
            (toleSim >= 0.30 ||
              (Boolean(effectiveTolePhon) && r.tole_metaphone === effectiveTolePhon) ||
              (r.tole_normalized && String(r.tole_normalized).includes(effectiveToleNorm)));
          if (toleMatched) {
            score += 18;
          }
          recordHit(r, Math.min(96, Math.max(score, 35)), 'PHONETIC_NAME_SEARCH');
          if (targetBirthYear !== null && r.estimated_birth_year_bs !== null) {
            recordHit(r, 0, 'BS_BIRTH_YEAR_WINDOW');
          }
          if (toleMatched) {
            recordHit(r, 0, 'TOLE_PHONETIC_MATCH');
          }
        }
      }

      // Method 4: Expand active Family / Guardian links for direct matches within caller's permitted branches (never merging charts!)
      const directMatchedIds = [...hits.keys()];
      if (directMatchedIds.length > 0 && directMatchedIds.length <= 15) {
        const relRes = await client.query(
          `SELECT r.relationship_type,
                  r.subject_patient_id,
                  r.related_patient_id,
                  subj.opd_id AS subj_opd_id,
                  subj.full_name_display AS subj_name,
                  relp.opd_id AS rel_opd_id,
                  relp.full_name_display AS rel_name,
                  CASE
                    WHEN r.related_patient_id = ANY($2::uuid[]) THEN subj.id
                    ELSE relp.id
                  END AS linked_id
             FROM patient_relationships r
             JOIN patients subj ON subj.tenant_id = r.tenant_id AND subj.id = r.subject_patient_id
             JOIN patients relp ON relp.tenant_id = r.tenant_id AND relp.id = r.related_patient_id
            WHERE r.tenant_id = $1
              AND r.revoked_at_utc IS NULL
              AND (r.effective_to_utc IS NULL OR r.effective_to_utc > now())
              AND (r.related_patient_id = ANY($2::uuid[]) OR r.subject_patient_id = ANY($2::uuid[]))
              AND ($3::uuid[] IS NULL OR (subj.branch_id = ANY($3::uuid[]) AND relp.branch_id = ANY($3::uuid[])))
            LIMIT 20`,
          [params.tenantId, directMatchedIds, branchScope],
        );

        const missingLinkedIds = [
          ...new Set(relRes.rows.map((r) => r.linked_id as string).filter((id) => !hits.has(id))),
        ];
        if (missingLinkedIds.length > 0) {
          const linkedPatientsRes = await client.query(
            `SELECT * FROM patients
              WHERE tenant_id = $1
                AND id = ANY($2::uuid[])
                AND ($3::uuid[] IS NULL OR branch_id = ANY($3::uuid[]))`,
            [params.tenantId, missingLinkedIds, branchScope],
          );
          const byId = new Map(linkedPatientsRes.rows.map((p) => [p.id as string, p]));
          for (const rel of relRes.rows) {
            const linkedId = rel.linked_id as string;
            const pRow = byId.get(linkedId);
            if (!pRow) continue;
            const matchedGuardian = directMatchedIds.includes(rel.related_patient_id);
            const anchorId = matchedGuardian ? rel.related_patient_id : rel.subject_patient_id;
            const anchorOpd = matchedGuardian ? rel.rel_opd_id : rel.subj_opd_id;
            const anchorName = matchedGuardian ? rel.rel_name : rel.subj_name;
            const anchorScore = hits.get(anchorId)?.score ?? 60;
            recordHit(pRow, Math.max(30, anchorScore - 15), 'FAMILY_LINKED', {
              relationshipType: rel.relationship_type as RelationshipType,
              relatedPatientId: anchorId,
              relatedOpdId: anchorOpd,
              relatedFullName: anchorName,
            });
          }
        }
      }

      const results: PatientSearchHit[] = [...hits.values()]
        .sort((a, b) => b.score - a.score)
        .slice(0, limit)
        .map(({ row, score, methods, linkedVia }) => {
          const s = mapPatientRowToSummary(row, now);
          return {
            patientId: s.patientId,
            opdId: s.opdId,
            branchId: s.branchId,
            fullName: s.fullName,
            gender: s.gender,
            age: s.age,
            phonePrimary: s.phonePrimary,
            email: s.email,
            noPhoneConfirmed: s.noPhoneConfirmed,
            noEmailConfirmed: s.noEmailConfirmed,
            address: s.address,
            medicalHistoryStatus: s.medicalHistoryStatus,
            triageRedFlags: s.triageRedFlags,
            initialPainScore: s.initialPainScore,
            lastVisitDateAd: s.lastVisitDateAd,
            score,
            matchMethods: [...methods],
            ...(linkedVia ? { linkedVia } : {}),
          };
        });

      return { queryKind: parsed.kind, results };
    });
  }

  async getPatientDetail(
    tenantId: string,
    patientId: string,
    actorBranchIds?: string[],
    now: Date = new Date(),
  ) {
    return this.db.withTenantTransaction(tenantId, async (client) => {
      const pRes = await client.query(
        'SELECT * FROM patients WHERE tenant_id = $1 AND id = $2',
        [tenantId, patientId],
      );
      if (pRes.rowCount === 0) {
        throw new NotFoundException({ code: 'PATIENT_NOT_FOUND', message: 'Patient not found.' });
      }
      assertBranchAllowed(actorBranchIds, pRes.rows[0].branch_id as string);
      const branchScope = normalizeBranchScope(actorBranchIds);
      const patient = mapPatientRowToSummary(pRes.rows[0], now);

      const [contactsRes, idsRes, relsRes, authsRes] = await Promise.all([
        client.query(
          'SELECT id, contact_type, display_value, is_primary, is_verified FROM patient_contacts WHERE tenant_id = $1 AND patient_id = $2 ORDER BY is_primary DESC, created_at_utc ASC',
          [tenantId, patientId],
        ),
        client.query(
          'SELECT id, identifier_type, display_value FROM patient_identifiers WHERE tenant_id = $1 AND patient_id = $2 ORDER BY created_at_utc ASC',
          [tenantId, patientId],
        ),
        client.query(
          `SELECT r.*,
                  subj.opd_id AS subject_opd_id, subj.full_name_display AS subject_full_name,
                  relp.opd_id AS related_opd_id, relp.full_name_display AS related_full_name
             FROM patient_relationships r
             JOIN patients subj ON subj.tenant_id = r.tenant_id AND subj.id = r.subject_patient_id
             JOIN patients relp ON relp.tenant_id = r.tenant_id AND relp.id = r.related_patient_id
            WHERE r.tenant_id = $1
              AND (r.subject_patient_id = $2 OR r.related_patient_id = $2)
              AND ($3::uuid[] IS NULL OR (subj.branch_id = ANY($3::uuid[]) AND relp.branch_id = ANY($3::uuid[])))
            ORDER BY r.created_at_utc DESC`,
          [tenantId, patientId, branchScope],
        ),
        client.query(
          `SELECT ca.*,
                  rec.opd_id AS recipient_opd_id, rec.full_name_display AS recipient_full_name
             FROM communication_authorizations ca
             JOIN patients rec ON rec.tenant_id = ca.tenant_id AND rec.id = ca.recipient_patient_id
            WHERE ca.tenant_id = $1
              AND ca.patient_id = $2
              AND ($3::uuid[] IS NULL OR rec.branch_id = ANY($3::uuid[]))
            ORDER BY ca.created_at_utc DESC`,
          [tenantId, patientId, branchScope],
        ),
      ]);

      return {
        ...patient,
        contacts: contactsRes.rows.map((c) => ({
          id: c.id as string,
          type: c.contact_type as string,
          value: c.display_value as string,
          isPrimary: Boolean(c.is_primary),
          isVerified: Boolean(c.is_verified),
        })),
        identifiers: idsRes.rows.map((i) => ({
          id: i.id as string,
          type: i.identifier_type as PatientIdentifierType,
          value: i.display_value as string,
        })),
        relationships: relsRes.rows.map((r) => ({
          relationshipId: r.id as string,
          subjectPatientId: r.subject_patient_id as string,
          subjectOpdId: r.subject_opd_id as string,
          subjectFullName: r.subject_full_name as string,
          relatedPatientId: r.related_patient_id as string,
          relatedOpdId: r.related_opd_id as string,
          relatedFullName: r.related_full_name as string,
          relationshipType: r.relationship_type as RelationshipType,
          isFinancialResponsible: Boolean(r.is_financial_responsible),
          effectiveFromUtc: new Date(r.effective_from_utc).toISOString(),
          effectiveToUtc: r.effective_to_utc ? new Date(r.effective_to_utc).toISOString() : null,
          revokedAtUtc: r.revoked_at_utc ? new Date(r.revoked_at_utc).toISOString() : null,
          revokedReason: (r.revoked_reason as string | null) ?? null,
        })),
        communicationAuthorizations: authsRes.rows.map((a) => ({
          authorizationId: a.id as string,
          patientId: a.patient_id as string,
          recipientPatientId: a.recipient_patient_id as string,
          recipientOpdId: a.recipient_opd_id as string,
          recipientFullName: a.recipient_full_name as string,
          relationshipId: (a.relationship_id as string | null) ?? null,
          allowedCategories: a.allowed_categories as CommunicationCategory[],
          allowedChannels: a.allowed_channels as CommunicationChannel[],
          effectiveFromUtc: new Date(a.effective_from_utc).toISOString(),
          effectiveToUtc: a.effective_to_utc ? new Date(a.effective_to_utc).toISOString() : null,
          revokedAtUtc: a.revoked_at_utc ? new Date(a.revoked_at_utc).toISOString() : null,
          revokedReason: (a.revoked_reason as string | null) ?? null,
        })),
      };
    });
  }

  /**
   * Links a household relationship (`subjectPatientId` -> `relatedPatientId`, e.g. dependent -> guardian)
   * with strict cycle prevention and optional explicit category-scoped communication authorization
   * (US-P1-005 / FR-ID-03 / AT-ID-03).
   */
  async linkFamilyRelationship(params: {
    tenantId: string;
    subjectPatientId: string;
    relatedPatientId: string;
    relationshipType: RelationshipType;
    isFinancialResponsible?: boolean;
    effectiveToUtc?: string | null;
    communicationAuthorization?: {
      allowedCategories: CommunicationCategory[];
      allowedChannels?: CommunicationChannel[];
    };
    actorId: string;
    actorRole: string;
    actorBranchIds?: string[];
    requestId: string;
  }) {
    if (params.subjectPatientId === params.relatedPatientId) {
      throw new BadRequestException({
        code: 'SELF_RELATIONSHIP_DISALLOWED',
        message: 'A patient cannot be linked to themselves.',
      });
    }

    return this.db.withTenantTransaction(params.tenantId, async (client) => {
      // Serialize household graph edits per tenant to prevent concurrent cycle races
      await client.query("SELECT pg_advisory_xact_lock(hashtext('dpms:patient_rel:' || $1))", [
        params.tenantId,
      ]);

      // Verify both patients exist in this tenant AND caller is authorized for both branches
      const bothRes = await client.query(
        'SELECT id, branch_id FROM patients WHERE tenant_id = $1 AND id = ANY($2::uuid[])',
        [params.tenantId, [params.subjectPatientId, params.relatedPatientId]],
      );
      if (bothRes.rowCount !== 2) {
        throw new NotFoundException({
          code: 'PATIENT_NOT_FOUND',
          message: 'Both subject and related patients must exist in the same tenant.',
        });
      }
      for (const row of bothRes.rows) {
        assertBranchAllowed(params.actorBranchIds, row.branch_id as string);
      }

      // Cycle prevention: verify `subjectPatientId` is NOT already reachable from `relatedPatientId`
      const cycleRes = await client.query(
        `WITH RECURSIVE reach(node_id) AS (
           SELECT $2::uuid
           UNION
           SELECT r.related_patient_id
             FROM patient_relationships r
             JOIN reach ON reach.node_id = r.subject_patient_id
            WHERE r.tenant_id = $1
              AND r.revoked_at_utc IS NULL
              AND (r.effective_to_utc IS NULL OR r.effective_to_utc > now())
         )
         SELECT 1 FROM reach WHERE node_id = $3::uuid LIMIT 1`,
        [params.tenantId, params.relatedPatientId, params.subjectPatientId],
      );
      if ((cycleRes.rowCount ?? 0) > 0) {
        throw new BadRequestException({
          code: 'CYCLIC_RELATIONSHIP_DISALLOWED',
          message: 'Linking these patients would create a cyclic household relationship.',
        });
      }

      const relIns = await client.query(
        `INSERT INTO patient_relationships (
           tenant_id, subject_patient_id, related_patient_id, relationship_type,
           is_financial_responsible, effective_to_utc, created_by_id
         ) VALUES ($1,$2,$3,$4,$5,$6,$7)
         RETURNING id, effective_from_utc, effective_to_utc`,
        [
          params.tenantId,
          params.subjectPatientId,
          params.relatedPatientId,
          params.relationshipType,
          Boolean(params.isFinancialResponsible),
          params.effectiveToUtc ?? null,
          params.actorId,
        ],
      );
      const relationshipId = relIns.rows[0].id as string;

      let authorizationId: string | null = null;
      if (params.communicationAuthorization && params.communicationAuthorization.allowedCategories.length > 0) {
        const channels =
          params.communicationAuthorization.allowedChannels &&
          params.communicationAuthorization.allowedChannels.length > 0
            ? params.communicationAuthorization.allowedChannels
            : (['SMS', 'EMAIL'] as CommunicationChannel[]);

        const authIns = await client.query(
          `INSERT INTO communication_authorizations (
             tenant_id, patient_id, recipient_patient_id, relationship_id,
             allowed_categories, allowed_channels, effective_to_utc, granted_by_id
           ) VALUES ($1,$2,$3,$4,$5::text[],$6::text[],$7,$8)
           RETURNING id`,
          [
            params.tenantId,
            params.subjectPatientId,
            params.relatedPatientId,
            relationshipId,
            params.communicationAuthorization.allowedCategories,
            channels,
            params.effectiveToUtc ?? null,
            params.actorId,
          ],
        );
        authorizationId = authIns.rows[0].id as string;
      }

      await this.audit.record(client, {
        tenantId: params.tenantId,
        actorId: params.actorId,
        actorRole: params.actorRole,
        requestId: params.requestId,
        entityType: 'patient_relationship',
        entityId: relationshipId,
        operation: 'LINK_FAMILY_RELATIONSHIP',
        change: {
          subjectPatientId: params.subjectPatientId,
          relatedPatientId: params.relatedPatientId,
          relationshipType: params.relationshipType,
          authorizationId,
          allowedCategories: params.communicationAuthorization?.allowedCategories ?? [],
        },
      });

      return {
        relationshipId,
        authorizationId,
        subjectPatientId: params.subjectPatientId,
        relatedPatientId: params.relatedPatientId,
        relationshipType: params.relationshipType,
        isFinancialResponsible: Boolean(params.isFinancialResponsible),
      };
    });
  }

  async grantCommunicationAuthorization(params: {
    tenantId: string;
    patientId: string;
    recipientPatientId: string;
    relationshipId?: string | null;
    allowedCategories: CommunicationCategory[];
    allowedChannels?: CommunicationChannel[];
    effectiveToUtc?: string | null;
    actorId: string;
    actorRole: string;
    actorBranchIds?: string[];
    requestId: string;
  }) {
    if (params.patientId === params.recipientPatientId) {
      throw new BadRequestException({
        code: 'SELF_AUTHORIZATION_UNNECESSARY',
        message: 'A patient does not require a delegated communication authorization to themselves.',
      });
    }
    if (params.allowedCategories.length === 0) {
      throw new BadRequestException({
        code: 'CATEGORIES_REQUIRED',
        message: 'At least one communication category must be explicitly granted.',
      });
    }

    const channels =
      params.allowedChannels && params.allowedChannels.length > 0
        ? params.allowedChannels
        : (['SMS', 'EMAIL'] as CommunicationChannel[]);

    return this.db.withTenantTransaction(params.tenantId, async (client) => {
      const bothRes = await client.query(
        'SELECT id, branch_id FROM patients WHERE tenant_id = $1 AND id = ANY($2::uuid[])',
        [params.tenantId, [params.patientId, params.recipientPatientId]],
      );
      if (bothRes.rowCount !== 2) {
        throw new NotFoundException({
          code: 'PATIENT_NOT_FOUND',
          message: 'Both patient and recipient must exist in the same tenant.',
        });
      }
      for (const row of bothRes.rows) {
        assertBranchAllowed(params.actorBranchIds, row.branch_id as string);
      }

      const ins = await client.query(
        `INSERT INTO communication_authorizations (
           tenant_id, patient_id, recipient_patient_id, relationship_id,
           allowed_categories, allowed_channels, effective_to_utc, granted_by_id
         ) VALUES ($1,$2,$3,$4,$5::text[],$6::text[],$7,$8)
         RETURNING id, effective_from_utc, effective_to_utc`,
        [
          params.tenantId,
          params.patientId,
          params.recipientPatientId,
          params.relationshipId ?? null,
          params.allowedCategories,
          channels,
          params.effectiveToUtc ?? null,
          params.actorId,
        ],
      );
      const authId = ins.rows[0].id as string;

      await this.audit.record(client, {
        tenantId: params.tenantId,
        actorId: params.actorId,
        actorRole: params.actorRole,
        requestId: params.requestId,
        entityType: 'communication_authorization',
        entityId: authId,
        operation: 'GRANT_COMMUNICATION_AUTHORIZATION',
        change: {
          patientId: params.patientId,
          recipientPatientId: params.recipientPatientId,
          allowedCategories: params.allowedCategories,
          allowedChannels: channels,
        },
      });

      return {
        authorizationId: authId,
        patientId: params.patientId,
        recipientPatientId: params.recipientPatientId,
        allowedCategories: params.allowedCategories,
        allowedChannels: channels,
      };
    });
  }

  /**
   * Immediately revokes a household relationship (and cascades revocation to all linked
   * `communication_authorizations` so queued/future dispatches are immediately blocked per AT-ID-03).
   */
  async revokeFamilyRelationship(params: {
    tenantId: string;
    patientId: string;
    relationshipId: string;
    reason: string;
    actorId: string;
    actorRole: string;
    actorBranchIds?: string[];
    requestId: string;
  }) {
    return this.db.withTenantTransaction(params.tenantId, async (client) => {
      const checkRes = await client.query(
        `SELECT r.id, subj.branch_id AS subj_branch_id, relp.branch_id AS relp_branch_id
           FROM patient_relationships r
           JOIN patients subj ON subj.tenant_id = r.tenant_id AND subj.id = r.subject_patient_id
           JOIN patients relp ON relp.tenant_id = r.tenant_id AND relp.id = r.related_patient_id
          WHERE r.tenant_id = $1
            AND r.id = $2
            AND (r.subject_patient_id = $3 OR r.related_patient_id = $3)
            AND r.revoked_at_utc IS NULL`,
        [params.tenantId, params.relationshipId, params.patientId],
      );
      if (checkRes.rowCount === 0) {
        throw new NotFoundException({
          code: 'RELATIONSHIP_NOT_FOUND',
          message: 'Active household relationship not found.',
        });
      }
      assertBranchAllowed(params.actorBranchIds, checkRes.rows[0].subj_branch_id as string);
      assertBranchAllowed(params.actorBranchIds, checkRes.rows[0].relp_branch_id as string);

      await client.query(
        `UPDATE patient_relationships
            SET revoked_at_utc = now(), revoked_reason = $3
          WHERE tenant_id = $1 AND id = $2`,
        [params.tenantId, params.relationshipId, params.reason.trim()],
      );

      const authRev = await client.query(
        `UPDATE communication_authorizations
            SET revoked_at_utc = now(), revoked_reason = $3
          WHERE tenant_id = $1
            AND relationship_id = $2
            AND revoked_at_utc IS NULL`,
        [params.tenantId, params.relationshipId, `Relationship revoked: ${params.reason.trim()}`],
      );

      await this.audit.record(client, {
        tenantId: params.tenantId,
        actorId: params.actorId,
        actorRole: params.actorRole,
        requestId: params.requestId,
        entityType: 'patient_relationship',
        entityId: params.relationshipId,
        operation: 'REVOKE_FAMILY_RELATIONSHIP',
        change: { reason: params.reason.trim(), cascadedAuthorizationsRevoked: authRev.rowCount ?? 0 },
      });

      return {
        relationshipId: params.relationshipId,
        revoked: true,
        cascadedAuthorizationsRevoked: authRev.rowCount ?? 0,
      };
    });
  }

  async revokeCommunicationAuthorization(params: {
    tenantId: string;
    patientId: string;
    authorizationId: string;
    reason: string;
    actorId: string;
    actorRole: string;
    actorBranchIds?: string[];
    requestId: string;
  }) {
    return this.db.withTenantTransaction(params.tenantId, async (client) => {
      const checkRes = await client.query(
        `SELECT ca.id, p.branch_id AS patient_branch_id, rec.branch_id AS recipient_branch_id
           FROM communication_authorizations ca
           JOIN patients p ON p.tenant_id = ca.tenant_id AND p.id = ca.patient_id
           JOIN patients rec ON rec.tenant_id = ca.tenant_id AND rec.id = ca.recipient_patient_id
          WHERE ca.tenant_id = $1 AND ca.id = $2 AND ca.patient_id = $3 AND ca.revoked_at_utc IS NULL`,
        [params.tenantId, params.authorizationId, params.patientId],
      );
      if (checkRes.rowCount === 0) {
        throw new NotFoundException({
          code: 'AUTHORIZATION_NOT_FOUND',
          message: 'Active communication authorization not found.',
        });
      }
      assertBranchAllowed(params.actorBranchIds, checkRes.rows[0].patient_branch_id as string);
      assertBranchAllowed(params.actorBranchIds, checkRes.rows[0].recipient_branch_id as string);

      await client.query(
        `UPDATE communication_authorizations
            SET revoked_at_utc = now(), revoked_reason = $3
          WHERE tenant_id = $1 AND id = $2`,
        [params.tenantId, params.authorizationId, params.reason.trim()],
      );

      await this.audit.record(client, {
        tenantId: params.tenantId,
        actorId: params.actorId,
        actorRole: params.actorRole,
        requestId: params.requestId,
        entityType: 'communication_authorization',
        entityId: params.authorizationId,
        operation: 'REVOKE_COMMUNICATION_AUTHORIZATION',
        change: { reason: params.reason.trim() },
      });

      return { authorizationId: params.authorizationId, revoked: true };
    });
  }

  /**
   * Explicitly marks a patient's phone/email contact as verified (e.g. after OTP or desk verification)
   * so it can serve as a verified destination for `CLINICAL_DOCUMENTS` under FR-ID-03 / FR-COM-01.
   */
  async verifyPatientContact(params: {
    tenantId: string;
    patientId: string;
    contactId: string;
    actorId: string;
    actorRole: string;
    actorBranchIds?: string[];
    requestId: string;
  }) {
    return this.db.withTenantTransaction(params.tenantId, async (client) => {
      const checkRes = await client.query(
        `SELECT pc.id, pc.contact_type, pc.normalized_value, p.branch_id
           FROM patient_contacts pc
           JOIN patients p ON p.tenant_id = pc.tenant_id AND p.id = pc.patient_id
          WHERE pc.tenant_id = $1 AND pc.patient_id = $2 AND pc.id = $3`,
        [params.tenantId, params.patientId, params.contactId],
      );
      if (checkRes.rowCount === 0) {
        throw new NotFoundException({
          code: 'CONTACT_NOT_FOUND',
          message: 'Patient contact not found.',
        });
      }
      assertBranchAllowed(params.actorBranchIds, checkRes.rows[0].branch_id as string);

      const upd = await client.query(
        `UPDATE patient_contacts
            SET is_verified = TRUE, verified_at_utc = now()
          WHERE tenant_id = $1 AND id = $2
          RETURNING id, contact_type, display_value, is_verified, verified_at_utc`,
        [params.tenantId, params.contactId],
      );
      const row = upd.rows[0];

      await this.audit.record(client, {
        tenantId: params.tenantId,
        branchId: checkRes.rows[0].branch_id as string,
        actorId: params.actorId,
        actorRole: params.actorRole,
        requestId: params.requestId,
        entityType: 'patient_contact',
        entityId: row.id as string,
        operation: 'VERIFY_PATIENT_CONTACT',
        change: { patientId: params.patientId, contactType: row.contact_type },
      });

      return {
        contactId: row.id as string,
        patientId: params.patientId,
        contactType: row.contact_type as string,
        value: row.display_value as string,
        isVerified: Boolean(row.is_verified),
        verifiedAtUtc: new Date(row.verified_at_utc).toISOString(),
      };
    });
  }

  /**
   * Resolves the authorized communication destination for a patient, category, and channel (FR-ID-03 / AT-ID-03).
   * - Enforces branch scope for branch-restricted callers.
   * - For `CLINICAL_DOCUMENTS`, STRICTLY requires a verified destination contact (`patient_contacts.is_verified = TRUE`)
   *   alongside an active category grant (for guardians) or verified self contact (for the patient).
   * - Adult shared contacts without explicit authorization NEVER grant cross-patient routing.
   * - Guardians authorized only for reminders/receipts NEVER receive `CLINICAL_DOCUMENTS`.
   */
  async resolveCommunicationDestination(params: {
    tenantId: string;
    patientId: string;
    category: CommunicationCategory;
    channel: CommunicationChannel;
    actorBranchIds?: string[];
  }): Promise<
    | {
        allowed: true;
        source: 'PATIENT_SELF';
        destination: string;
        recipientPatientId: string;
        contactVerified: boolean;
      }
    | {
        allowed: true;
        source: 'AUTHORIZED_GUARDIAN';
        destination: string;
        recipientPatientId: string;
        authorizationId: string;
        contactVerified: boolean;
      }
    | {
        allowed: false;
        source: 'NONE';
        fallback: 'MANUAL_PRINT_FOLLOWUP';
        reason: string;
      }
  > {
    const contactType = params.channel === 'SMS' ? 'PHONE' : 'EMAIL';
    const requireVerified = params.category === 'CLINICAL_DOCUMENTS';

    return this.db.withTenantTransaction(params.tenantId, async (client) => {
      const pRes = await client.query(
        `SELECT id, branch_id
           FROM patients
          WHERE tenant_id = $1 AND id = $2`,
        [params.tenantId, params.patientId],
      );
      if (pRes.rowCount === 0) {
        throw new NotFoundException({ code: 'PATIENT_NOT_FOUND', message: 'Patient not found.' });
      }
      assertBranchAllowed(params.actorBranchIds, pRes.rows[0].branch_id as string);
      const branchScope = normalizeBranchScope(params.actorBranchIds);

      // 1. Check patient's own contacts in `patient_contacts` (strictly requiring `is_verified = TRUE` for CLINICAL_DOCUMENTS)
      const selfContactsRes = await client.query(
        `SELECT normalized_value, is_verified
           FROM patient_contacts
          WHERE tenant_id = $1
            AND patient_id = $2
            AND contact_type = $3
          ORDER BY is_verified DESC, is_primary DESC, created_at_utc ASC`,
        [params.tenantId, params.patientId, contactType],
      );

      let sawUnverifiedSelf = false;
      for (const c of selfContactsRes.rows) {
        if (requireVerified && !c.is_verified) {
          sawUnverifiedSelf = true;
          continue;
        }
        return {
          allowed: true as const,
          source: 'PATIENT_SELF' as const,
          destination: c.normalized_value as string,
          recipientPatientId: params.patientId,
          contactVerified: Boolean(c.is_verified),
        };
      }

      // 2. Check ONLY active, non-revoked, category- & channel-scoped communication authorizations
      //    joined against `patients rec` (enforcing caller branch scope) and `patient_contacts` (enforcing FR-ID-03 verification)
      const authRes = await client.query(
        `SELECT ca.id AS authorization_id,
                ca.recipient_patient_id,
                pc.normalized_value,
                pc.is_verified
           FROM communication_authorizations ca
           JOIN patients rec
             ON rec.tenant_id = ca.tenant_id AND rec.id = ca.recipient_patient_id
           JOIN patient_contacts pc
             ON pc.tenant_id = ca.tenant_id
            AND pc.patient_id = ca.recipient_patient_id
            AND pc.contact_type = $5
           LEFT JOIN patient_relationships pr
             ON pr.tenant_id = ca.tenant_id AND pr.id = ca.relationship_id
          WHERE ca.tenant_id = $1
            AND ca.patient_id = $2
            AND ca.revoked_at_utc IS NULL
            AND ca.effective_from_utc <= now()
            AND (ca.effective_to_utc IS NULL OR ca.effective_to_utc > now())
            AND $3::text = ANY(ca.allowed_categories)
            AND $4::text = ANY(ca.allowed_channels)
            AND ($6::uuid[] IS NULL OR rec.branch_id = ANY($6::uuid[]))
            AND (
              ca.relationship_id IS NULL
              OR (
                pr.revoked_at_utc IS NULL
                AND pr.effective_from_utc <= now()
                AND (pr.effective_to_utc IS NULL OR pr.effective_to_utc > now())
              )
            )
          ORDER BY pc.is_verified DESC, pc.is_primary DESC, ca.created_at_utc DESC`,
        [params.tenantId, params.patientId, params.category, params.channel, contactType, branchScope],
      );

      let sawUnverifiedGuardian = false;
      for (const row of authRes.rows) {
        if (requireVerified && !row.is_verified) {
          sawUnverifiedGuardian = true;
          continue;
        }
        return {
          allowed: true as const,
          source: 'AUTHORIZED_GUARDIAN' as const,
          destination: row.normalized_value as string,
          recipientPatientId: row.recipient_patient_id as string,
          authorizationId: row.authorization_id as string,
          contactVerified: Boolean(row.is_verified),
        };
      }

      if (requireVerified && (sawUnverifiedSelf || sawUnverifiedGuardian)) {
        return {
          allowed: false as const,
          source: 'NONE' as const,
          fallback: 'MANUAL_PRINT_FOLLOWUP' as const,
          reason: `UNVERIFIED_RECIPIENT_CONTACT: Sending ${params.category} via ${params.channel} requires a verified recipient contact (FR-ID-03).`,
        };
      }

      return {
        allowed: false as const,
        source: 'NONE' as const,
        fallback: 'MANUAL_PRINT_FOLLOWUP' as const,
        reason: `No verified personal contact or active ${params.category} (${params.channel}) communication authorization found.`,
      };
    });
  }
}
