#!/usr/bin/env node
/**
 * DPMS V4.1 Automated PostgreSQL 16 Full-Schema Encrypted Backup, Data Restore & RLS Integrity Drill
 * (US-P0-012 / FR-PLAT-05 / AT-PLAT-05).
 *
 * Verifies:
 *  1. Seeds a deterministic multi-table DR canary tenant (covering tenant control-plane, org/branches/chairs,
 *     staff/memberships/roles, registered devices, offline leases/drafts, command_results, outbox/inbox,
 *     usage reservations/events, and audit_events).
 *  2. Dynamically asserts that `RESTORE_TABLES` covers 100% of every base application table in `public`
 *     (excluding only `schema_migrations`) so no table can ever be silently omitted from DR coverage.
 *  3. Extracts full row data for all 27 application tables in strict FK dependency order, serializes an
 *     AES-256-GCM encrypted backup archive, verifies tamper detection, and decrypts cleanly.
 *  4. Creates an isolated ephemeral restore database, runs schema migrations + least-privilege grants,
 *     and RESTORES every backed-up row across all 27 tables (including two-pass restore for self-referencing
 *     session tables).
 *  5. Verifies exact row-for-row SHA-256 content parity between source DB and restored DB on all 27 tables,
 *     canary tenant data & RLS isolation under `dpms_runtime`, ENABLE + FORCE RLS on all 20 tenant tables,
 *     ZERO control-plane privileges for `dpms_runtime`, and append-only immutability triggers.
 *  6. Verifies WAL archiving config (`archive_timeout < 300s`) and RTO < 30 minutes.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RTO_BUDGET_MS = 30 * 60 * 1000; // 30 minutes
const RPO_TARGET_SECONDS = 300; // 5 minutes (wal archive_timeout = 240s)

const EXPECTED_RLS_TABLES = [
  'legal_entities',
  'branches',
  'dental_chairs',
  'tenant_settings_versions',
  'staff_accounts',
  'staff_memberships',
  'membership_roles',
  'membership_branches',
  'staff_invitations',
  'staff_sessions',
  'staff_mfa_recovery_codes',
  'registered_devices',
  'offline_leases',
  'offline_drafts',
  'opd_counters',
  'patients',
  'patient_contacts',
  'patient_identifiers',
  'patient_demographic_versions',
  'patient_relationships',
  'communication_authorizations',
  'notification_suppressions',
  'notification_intents',
  'notification_channel_deliveries',
  'notification_attempts',
  'provider_webhook_events',
  'staging_qr_checkins',
  'daily_token_counters',
  'arrival_episodes',
  'portal_accounts',
  'portal_otp_challenges',
  'portal_sessions',
  'patient_access_grants',
  'patient_assets',
  'portal_shared_records',
  'portal_document_issuances',
  'doctor_shift_templates',
  'doctor_leave_and_holidays',
  'staff_attendance_logs',
  'specialist_contracts',
  'appointments',
  'waitlist_entries',
  'waitlist_slot_offers',
  'command_results',
  'outbox_events',
  'consumer_inbox',
  'usage_reservations',
  'usage_events',
  'audit_events',
];

const FORBIDDEN_RUNTIME_TABLES = [
  'platform_accounts',
  'platform_sessions',
  'platform_mfa_recovery_codes',
  'auth_rate_limits',
  'tenants',
  'tenant_licenses',
  'license_versions',
  'qr_standee_directory',
  'schema_migrations',
];

const EXPECTED_IMMUTABLE_TRIGGERS = [
  { table: 'audit_events', trigger: 'trg_audit_events_immutable' },
  { table: 'license_versions', trigger: 'trg_license_versions_immutable' },
  { table: 'tenant_settings_versions', trigger: 'trg_settings_versions_immutable' },
  { table: 'patient_demographic_versions', trigger: 'trg_patient_demo_versions_immutable' },
  { table: 'notification_attempts', trigger: 'trg_notification_attempts_immutable' },
  { table: 'portal_document_issuances', trigger: 'trg_portal_document_issuances_immutable' },
];

// ALL 48 application tables backed up & restored in strict FK dependency order
const RESTORE_TABLES = [
  // Control-plane tables
  { name: 'platform_accounts', orderBy: ['id'], tenantScoped: false },
  { name: 'platform_sessions', orderBy: ['id'], tenantScoped: false, selfRefCol: 'replaced_by_session_id' },
  { name: 'platform_mfa_recovery_codes', orderBy: ['id'], tenantScoped: false },
  { name: 'auth_rate_limits', orderBy: ['bucket_key'], tenantScoped: false },
  { name: 'tenants', orderBy: ['id'], tenantScoped: false },
  { name: 'tenant_licenses', orderBy: ['tenant_id'], tenantScoped: false },
  { name: 'license_versions', orderBy: ['id'], tenantScoped: false },
  // Tenant-scoped tables (ENABLE + FORCE RLS)
  { name: 'legal_entities', orderBy: ['id'], tenantScoped: true },
  { name: 'branches', orderBy: ['id'], tenantScoped: true },
  { name: 'qr_standee_directory', orderBy: ['id'], tenantScoped: false },
  { name: 'dental_chairs', orderBy: ['id'], tenantScoped: true },
  { name: 'tenant_settings_versions', orderBy: ['id'], tenantScoped: true },
  { name: 'staff_accounts', orderBy: ['id'], tenantScoped: true },
  { name: 'staff_memberships', orderBy: ['id'], tenantScoped: true },
  { name: 'membership_roles', orderBy: ['tenant_id', 'membership_id', 'role'], tenantScoped: true },
  { name: 'membership_branches', orderBy: ['tenant_id', 'membership_id', 'branch_id'], tenantScoped: true },
  { name: 'staff_invitations', orderBy: ['id'], tenantScoped: true },
  { name: 'staff_sessions', orderBy: ['id'], tenantScoped: true, selfRefCol: 'replaced_by_session_id' },
  { name: 'staff_mfa_recovery_codes', orderBy: ['id'], tenantScoped: true },
  { name: 'registered_devices', orderBy: ['id'], tenantScoped: true },
  { name: 'offline_leases', orderBy: ['id'], tenantScoped: true },
  { name: 'offline_drafts', orderBy: ['id'], tenantScoped: true },
  { name: 'opd_counters', orderBy: ['tenant_id', 'bs_year'], tenantScoped: true },
  { name: 'patients', orderBy: ['id'], tenantScoped: true },
  { name: 'patient_contacts', orderBy: ['id'], tenantScoped: true },
  { name: 'patient_identifiers', orderBy: ['id'], tenantScoped: true },
  { name: 'patient_demographic_versions', orderBy: ['id'], tenantScoped: true },
  { name: 'patient_relationships', orderBy: ['id'], tenantScoped: true },
  { name: 'communication_authorizations', orderBy: ['id'], tenantScoped: true },
  { name: 'notification_suppressions', orderBy: ['id'], tenantScoped: true },
  { name: 'notification_intents', orderBy: ['id'], tenantScoped: true },
  { name: 'notification_channel_deliveries', orderBy: ['id'], tenantScoped: true },
  { name: 'notification_attempts', orderBy: ['id'], tenantScoped: true },
  { name: 'provider_webhook_events', orderBy: ['id'], tenantScoped: true },
  { name: 'staging_qr_checkins', orderBy: ['id'], tenantScoped: true },
  { name: 'daily_token_counters', orderBy: ['tenant_id', 'branch_id', 'business_date_ad'], tenantScoped: true },
  { name: 'arrival_episodes', orderBy: ['id'], tenantScoped: true },
  { name: 'portal_accounts', orderBy: ['id'], tenantScoped: true },
  { name: 'portal_otp_challenges', orderBy: ['id'], tenantScoped: true },
  { name: 'portal_sessions', orderBy: ['id'], tenantScoped: true },
  { name: 'patient_access_grants', orderBy: ['id'], tenantScoped: true },
  { name: 'patient_assets', orderBy: ['id'], tenantScoped: true },
  { name: 'portal_shared_records', orderBy: ['id'], tenantScoped: true },
  { name: 'portal_document_issuances', orderBy: ['id'], tenantScoped: true },
  { name: 'doctor_shift_templates', orderBy: ['id'], tenantScoped: true },
  { name: 'doctor_leave_and_holidays', orderBy: ['id'], tenantScoped: true },
  { name: 'staff_attendance_logs', orderBy: ['id'], tenantScoped: true },
  { name: 'specialist_contracts', orderBy: ['id'], tenantScoped: true },
  { name: 'appointments', orderBy: ['id'], tenantScoped: true },
  { name: 'waitlist_entries', orderBy: ['id'], tenantScoped: true },
  { name: 'waitlist_slot_offers', orderBy: ['id'], tenantScoped: true },
  { name: 'command_results', orderBy: ['id'], tenantScoped: true },
  { name: 'outbox_events', orderBy: ['id'], tenantScoped: true },
  { name: 'consumer_inbox', orderBy: ['tenant_id', 'consumer_name', 'event_id'], tenantScoped: true },
  { name: 'usage_reservations', orderBy: ['id'], tenantScoped: true },
  { name: 'usage_events', orderBy: ['id'], tenantScoped: true },
  { name: 'audit_events', orderBy: ['id'], tenantScoped: true },
];

function encryptBackupEnvelope(plaintext, keyBuf) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyBuf, iv);
  const enc = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]);
}

function decryptBackupEnvelope(envelope, keyBuf) {
  const iv = envelope.subarray(0, 12);
  const tag = envelope.subarray(12, 28);
  const ct = envelope.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuf, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

function replaceDbInUrl(connStr, newDbName) {
  const u = new URL(connStr);
  u.pathname = `/${newDbName}`;
  return u.toString();
}

function normalizeRow(row) {
  const out = {};
  for (const key of Object.keys(row).sort()) {
    const val = row[key];
    out[key] = val instanceof Date ? val.toISOString() : val;
  }
  return out;
}

function compareByCols(a, b, cols) {
  for (const col of cols) {
    const cmp = String(a[col] ?? '').localeCompare(String(b[col] ?? ''));
    if (cmp !== 0) return cmp;
  }
  return 0;
}

function hashRows(rows) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(rows.map(normalizeRow)))
    .digest('hex');
}

/**
 * Queries all rows of a table using admin client.
 * For FORCE-RLS tenant tables, iterates tenant IDs with transaction-local `app.tenant_id`.
 */
async function dumpTableRows(client, tableMeta, tenantIds) {
  const orderSql = tableMeta.orderBy.map((c) => `"${c}"`).join(', ');
  if (!tableMeta.tenantScoped) {
    const res = await client.query(`SELECT * FROM ${tableMeta.name} ORDER BY ${orderSql}`);
    return res.rows.map(normalizeRow);
  }
  const collected = [];
  for (const tid of tenantIds) {
    await client.query('BEGIN');
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tid]);
      const res = await client.query(
        `SELECT * FROM ${tableMeta.name} WHERE tenant_id = $1 ORDER BY ${orderSql}`,
        [tid],
      );
      collected.push(...res.rows.map(normalizeRow));
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }
  }
  collected.sort((a, b) => compareByCols(a, b, tableMeta.orderBy));
  return collected;
}

async function restoreTableRows(client, tableMeta, rows) {
  if (rows.length === 0) return;

  const colTypesRes = await client.query(
    `SELECT column_name, data_type
       FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1`,
    [tableMeta.name],
  );
  const jsonCols = new Set(
    colTypesRes.rows
      .filter((c) => c.data_type === 'json' || c.data_type === 'jsonb')
      .map((c) => c.column_name),
  );

  // Pass 1: Insert all rows (with self-referencing FK column nulled temporarily if present)
  const deferredSelfRefs = [];
  for (const row of rows) {
    const cols = Object.keys(row);
    const colList = cols.map((c) => `"${c}"`).join(', ');
    const placeholders = cols.map((_, idx) => `$${idx + 1}`).join(', ');
    const values = cols.map((c) => {
      if (tableMeta.selfRefCol && c === tableMeta.selfRefCol && row[c] !== null && row[c] !== undefined) {
        deferredSelfRefs.push({ id: row.id, tenant_id: row.tenant_id, refVal: row[c] });
        return null;
      }
      const v = row[c];
      if (v === null || v === undefined) return null;
      if (jsonCols.has(c)) return JSON.stringify(v);
      return v;
    });

    await client.query('BEGIN');
    try {
      if (tableMeta.tenantScoped && row.tenant_id) {
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [row.tenant_id]);
      }
      await client.query(
        `INSERT INTO ${tableMeta.name} (${colList}) VALUES (${placeholders})`,
        values,
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }
  }

  // Pass 2: Restore self-referential FK pointers (e.g. replaced_by_session_id)
  if (tableMeta.selfRefCol && deferredSelfRefs.length > 0) {
    for (const ref of deferredSelfRefs) {
      await client.query('BEGIN');
      try {
        if (tableMeta.tenantScoped && ref.tenant_id) {
          await client.query("SELECT set_config('app.tenant_id', $1, true)", [ref.tenant_id]);
        }
        await client.query(
          `UPDATE ${tableMeta.name} SET "${tableMeta.selfRefCol}" = $1 WHERE id = $2`,
          [ref.refVal, ref.id],
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }
  }
}

async function seedDrCanaryTenant(adminClient) {
  const canaryId = crypto.randomUUID();
  const canarySlug = `dr-canary-${crypto.randomBytes(4).toString('hex')}`;
  const leId = crypto.randomUUID();
  const branchId = crypto.randomUUID();
  const chairId = crypto.randomUUID();
  const staffAccId = crypto.randomUUID();
  const staffMemId = crypto.randomUUID();
  const deviceId = crypto.randomUUID();
  const leaseId = crypto.randomUUID();
  const draftId = crypto.randomUUID();
  const cmdId = crypto.randomUUID();
  const outboxId = crypto.randomUUID();
  const reservationId = crypto.randomUUID();
  const usageId = crypto.randomUUID();
  const auditId = crypto.randomUUID();
  const canaryMarker = `canary-checksum-${crypto.randomBytes(6).toString('hex')}`;

  await adminClient.query('BEGIN');
  try {
    await adminClient.query(
      'INSERT INTO tenants (id, slug, name) VALUES ($1, $2, $3)',
      [canaryId, canarySlug, `DR Canary Clinic ${canarySlug}`],
    );
    await adminClient.query(
      `INSERT INTO tenant_licenses
         (tenant_id, plan_tier, max_active_users, max_branches, max_dental_chairs, storage_quota_gb, monthly_sms_credits)
       VALUES ($1, 'CLINIC_STARTER', 5, 2, 4, 25, 1000)`,
      [canaryId],
    );
    await adminClient.query(
      `INSERT INTO license_versions (tenant_id, license_version, snapshot_json, reason)
       VALUES ($1, 1, $2, 'DR drill canary seed')`,
      [canaryId, JSON.stringify({ canaryMarker })],
    );

    await adminClient.query("SELECT set_config('app.tenant_id', $1, true)", [canaryId]);
    await adminClient.query(
      `INSERT INTO legal_entities (id, tenant_id, legal_name, tax_identifier)
       VALUES ($1, $2, $3, '309876543')`,
      [leId, canaryId, 'DR Canary Dental Pvt. Ltd.'],
    );
    await adminClient.query(
      `INSERT INTO branches (id, tenant_id, legal_entity_id, name, code)
       VALUES ($1, $2, $3, 'Canary Main', 'MAIN')`,
      [branchId, canaryId, leId],
    );
    await adminClient.query(
      `INSERT INTO dental_chairs (id, tenant_id, branch_id, chair_label)
       VALUES ($1, $2, $3, 'Chair 1')`,
      [chairId, canaryId, branchId],
    );
    await adminClient.query(
      `INSERT INTO tenant_settings_versions (tenant_id, settings_version, settings_json, branding_json)
       VALUES ($1, 1, $2, $3)`,
      [canaryId, JSON.stringify({ opdPrefix: 'DRT', canaryMarker }), JSON.stringify({ primaryColorHex: '#0F4C81' })],
    );
    await adminClient.query(
      `INSERT INTO staff_accounts (id, tenant_id, email, full_name, password_hash)
       VALUES ($1, $2, $3, 'Dr Canary Owner', 'argon2id$canary')`,
      [staffAccId, canaryId, `owner@${canarySlug}.np`],
    );
    await adminClient.query(
      `INSERT INTO staff_memberships (id, tenant_id, staff_account_id, is_active, activated_at_utc)
       VALUES ($1, $2, $3, TRUE, now())`,
      [staffMemId, canaryId, staffAccId],
    );
    await adminClient.query(
      `INSERT INTO membership_roles (tenant_id, membership_id, role)
       VALUES ($1, $2, 'CLINIC_OWNER_ADMIN')`,
      [canaryId, staffMemId],
    );
    await adminClient.query(
      `INSERT INTO membership_branches (tenant_id, membership_id, branch_id)
       VALUES ($1, $2, $3)`,
      [canaryId, staffMemId, branchId],
    );
    await adminClient.query(
      `INSERT INTO registered_devices (id, tenant_id, branch_id, chair_id, device_name, device_key_hash, bound_by_id, expires_at_utc)
       VALUES ($1, $2, $3, $4, 'Canary Workstation', $5, $6, now() + interval '30 days')`,
      [
        deviceId,
        canaryId,
        branchId,
        chairId,
        crypto.createHash('sha256').update(canaryMarker).digest('hex'),
        staffAccId,
      ],
    );
    await adminClient.query(
      `INSERT INTO offline_leases (id, tenant_id, branch_id, device_id, membership_id, policy_version, issued_at_utc, expires_at_utc)
       VALUES ($1, $2, $3, $4, $5, 1, now(), now() + interval '8 hours')`,
      [leaseId, canaryId, branchId, deviceId, staffMemId],
    );
    await adminClient.query(
      `INSERT INTO offline_drafts (
         id, tenant_id, branch_id, device_id, entity_type, entity_id,
         original_author_id, last_mutation_uuid, operation, schema_version,
         server_version, payload_json, observed_at_local
       ) VALUES ($1,$2,$3,$4,'ENCOUNTER_DRAFT','dr-canary-enc-1',$5,$6,'SAVE_UNSIGNED_ENCOUNTER_DRAFT',1,1,$7::jsonb,$8)`,
      [
        draftId,
        canaryId,
        branchId,
        deviceId,
        staffAccId,
        crypto.randomUUID(),
        JSON.stringify({ note: 'Canary clinical draft note', canaryMarker }),
        new Date().toISOString(),
      ],
    );
    const guardianPatientId = crypto.randomUUID();
    const dependentPatientId = crypto.randomUUID();
    const relationshipId = crypto.randomUUID();

    await adminClient.query(
      `INSERT INTO opd_counters (tenant_id, bs_year, last_seq) VALUES ($1, 2083, 2)`,
      [canaryId],
    );
    await adminClient.query(
      `INSERT INTO patients (
         id, tenant_id, branch_id, opd_id, full_name_display, full_name_normalized, full_name_metaphone,
         gender, is_age_estimated, estimated_age_value, estimated_age_unit, age_observed_on_ad, estimated_birth_year_bs,
         primary_phone_display, primary_phone_normalized, tole_display, tole_normalized, tole_metaphone
       ) VALUES ($1,$2,$3,'DRT-2083-0001','Hari Thapa','hari thapa','HR TP','MALE',TRUE,68,'YEARS','2026-12-04',2015,'9841000001','9841000001','Koteshwor','koteshwor','KTXR')`,
      [guardianPatientId, canaryId, branchId],
    );
    await adminClient.query(
      `INSERT INTO patients (
         id, tenant_id, branch_id, opd_id, full_name_display, full_name_normalized, full_name_metaphone,
         gender, dob_ad, is_age_estimated, no_phone_confirmed
       ) VALUES ($1,$2,$3,'DRT-2083-0002','Aarav Thapa','aarav thapa','ARF TP','MALE','2018-05-10',FALSE,TRUE)`,
      [dependentPatientId, canaryId, branchId],
    );
    await adminClient.query(
      `INSERT INTO patient_contacts (tenant_id, patient_id, contact_type, display_value, normalized_value, is_primary, is_verified)
       VALUES ($1,$2,'PHONE','9841000001','9841000001',TRUE,TRUE)`,
      [canaryId, guardianPatientId],
    );
    await adminClient.query(
      `INSERT INTO patient_identifiers (tenant_id, patient_id, identifier_type, display_value, normalized_value)
       VALUES ($1,$2,'CITIZENSHIP','27-01-75-01234','27017501234')`,
      [canaryId, guardianPatientId],
    );
    await adminClient.query(
      `INSERT INTO patient_demographic_versions (tenant_id, patient_id, version, snapshot_json, changed_by_id, change_reason)
       VALUES ($1,$2,1,$3::jsonb,$4,'DR canary registration')`,
      [canaryId, guardianPatientId, JSON.stringify({ opdId: 'DRT-2083-0001', canaryMarker }), staffAccId],
    );
    await adminClient.query(
      `INSERT INTO patient_relationships (id, tenant_id, subject_patient_id, related_patient_id, relationship_type, is_financial_responsible, created_by_id)
       VALUES ($1,$2,$3,$4,'GUARDIAN',TRUE,$5)`,
      [relationshipId, canaryId, dependentPatientId, guardianPatientId, staffAccId],
    );
    await adminClient.query(
      `INSERT INTO communication_authorizations (tenant_id, patient_id, recipient_patient_id, relationship_id, allowed_categories, allowed_channels, granted_by_id)
       VALUES ($1,$2,$3,$4,ARRAY['APPOINTMENT_REMINDERS','BILLING_RECEIPTS']::text[],ARRAY['SMS']::text[],$5)`,
      [canaryId, dependentPatientId, guardianPatientId, relationshipId, staffAccId],
    );
    const notifIntentId = crypto.randomUUID();
    const notifDeliveryId = crypto.randomUUID();
    await adminClient.query(
      `INSERT INTO notification_intents (id, tenant_id, branch_id, patient_id, source_event_type, category, template_key, locale, requested_channels, idempotency_key, created_by_id)
       VALUES ($1,$2,$3,$4,'appointment.acknowledged','APPOINTMENT_REMINDERS','APPOINTMENT_ACK','en',ARRAY['SMS']::text[],$5,$6)`,
      [notifIntentId, canaryId, branchId, dependentPatientId, `dr-notif-${canaryMarker}`, staffAccId],
    );
    await adminClient.query(
      `INSERT INTO notification_channel_deliveries (id, tenant_id, intent_id, channel, status, recipient_patient_id, destination_normalized, provider_name, provider_message_id, billable_segments, attempt_count)
       VALUES ($1,$2,$3,'SMS','PROVIDER_ACCEPTED',$4,'9841000001','sparrow_sms',$5,1,1)`,
      [notifDeliveryId, canaryId, notifIntentId, guardianPatientId, `msg-${canaryMarker}`],
    );
    await adminClient.query(
      `INSERT INTO notification_attempts (tenant_id, delivery_id, attempt_no, provider_name, outcome, provider_message_id, response_summary_json)
       VALUES ($1,$2,1,'sparrow_sms','PROVIDER_ACCEPTED',$3,'{"accepted":true}'::jsonb)`,
      [canaryId, notifDeliveryId, `msg-${canaryMarker}`],
    );
    await adminClient.query(
      `INSERT INTO notification_suppressions (tenant_id, channel, normalized_destination, reason_code, source_provider)
       VALUES ($1,'EMAIL',$2,'HARD_BOUNCE','aws_ses')`,
      [canaryId, `bounced-${canaryMarker}@example.np`],
    );
    await adminClient.query(
      `INSERT INTO provider_webhook_events (tenant_id, provider_name, provider_event_id, event_type, provider_message_id, payload_json)
       VALUES ($1,'sparrow_sms',$2,'DELIVERED',$3,'{"status":"DELIVERED"}'::jsonb)`,
      [canaryId, `evt-${canaryMarker}`, `msg-${canaryMarker}`],
    );
    const qrPublicCode = `qr-${canaryMarker}`;
    const stagingId = crypto.randomUUID();
    const arrivalId = crypto.randomUUID();
    const portalAccountId = crypto.randomUUID();
    const patientAssetId = crypto.randomUUID();
    const sharedRecordId = crypto.randomUUID();
    await adminClient.query(
      `INSERT INTO qr_standee_directory (public_code, tenant_id, branch_id, standee_title, is_active, created_by_id)
       VALUES ($1,$2,$3,'Canary Wall QR',TRUE,$4)`,
      [qrPublicCode, canaryId, branchId, staffAccId],
    );
    await adminClient.query(
      `INSERT INTO staging_qr_checkins (id, tenant_id, branch_id, public_code, status, locale, full_name_display, gender, phone_display, phone_normalized, expires_at_utc, approved_patient_id, approved_arrival_id)
       VALUES ($1,$2,$3,$4,'APPROVED_MATCHED','en','DR Canary Guardian','FEMALE','9841000001','9841000001',now() + interval '12 hours',$5,$6)`,
      [stagingId, canaryId, branchId, qrPublicCode, guardianPatientId, arrivalId],
    );
    await adminClient.query(
      `INSERT INTO daily_token_counters (tenant_id, branch_id, business_date_ad, last_token_no)
       VALUES ($1,$2,'2026-12-04',1)`,
      [canaryId, branchId],
    );
    await adminClient.query(
      `INSERT INTO arrival_episodes (id, tenant_id, branch_id, patient_id, staging_checkin_id, business_date_ad, token_number, token_display, stage, created_by_id)
       VALUES ($1,$2,$3,$4,$5,'2026-12-04',1,'T-001','WAITING',$6)`,
      [arrivalId, canaryId, branchId, guardianPatientId, stagingId, staffAccId],
    );
    await adminClient.query(
      `INSERT INTO portal_accounts (id, tenant_id, primary_channel, contact_normalized, contact_display, created_by_staff_id)
       VALUES ($1,$2,'SMS','9841000001','9841000001',$3)`,
      [portalAccountId, canaryId, staffAccId],
    );
    await adminClient.query(
      `INSERT INTO portal_otp_challenges (tenant_id, portal_account_id, purpose, channel, destination_normalized, otp_hash, provider_accepted, expires_at_utc, consumed_at_utc)
       VALUES ($1,$2,'LOGIN','SMS','9841000001',$3,TRUE,now() + interval '5 minutes',now())`,
      [canaryId, portalAccountId, crypto.createHash('sha256').update(canaryMarker).digest('hex')],
    );
    await adminClient.query(
      `INSERT INTO portal_sessions (tenant_id, portal_account_id, token_family_id, refresh_token_hash, expires_at_utc)
       VALUES ($1,$2,$3,$4,now() + interval '14 days')`,
      [canaryId, portalAccountId, crypto.randomUUID(), crypto.createHash('sha256').update(`ps-${canaryMarker}`).digest('hex')],
    );
    await adminClient.query(
      `INSERT INTO patient_access_grants (tenant_id, portal_account_id, patient_id, grant_basis, allowed_scopes, evidence_reference, granted_by_staff_id)
       VALUES ($1,$2,$3,'SELF',ARRAY['PROFILE_VIEW','APPOINTMENTS','FINANCE_RECEIPTS','CLINICAL_DOCUMENTS','SHARED_IMAGING']::text[],'Desk ID Verified',$4)`,
      [canaryId, portalAccountId, guardianPatientId, staffAccId],
    );
    await adminClient.query(
      `INSERT INTO patient_assets (id, tenant_id, branch_id, patient_id, object_key, mime_type, size_bytes, sha256_hex, uploaded_by_staff_id)
       VALUES ($1,$2,$3,$4,$5,'application/pdf',2048,$6,$7)`,
      [
        patientAssetId,
        canaryId,
        branchId,
        guardianPatientId,
        `tenants/${canaryId}/branches/${branchId}/patients/${guardianPatientId}/assets/${patientAssetId}.pdf`,
        crypto.createHash('sha256').update(`asset-${canaryMarker}`).digest('hex'),
        staffAccId,
      ],
    );
    await adminClient.query(
      `INSERT INTO portal_shared_records (id, tenant_id, branch_id, patient_id, asset_id, record_type, title, shared_with_patient, summary_json, created_by_staff_id)
       VALUES ($1,$2,$3,$4,$5,'IRD_RECEIPT_PDF','Receipt #1',TRUE,'{"amountPaisa":150000}'::jsonb,$6)`,
      [sharedRecordId, canaryId, branchId, guardianPatientId, patientAssetId, staffAccId],
    );
    await adminClient.query(
      `INSERT INTO portal_document_issuances (tenant_id, patient_id, portal_account_id, shared_record_id, document_type, issuance_number, watermark_label, issued_by_role)
       VALUES ($1,$2,$3,$4,'IRD_RECEIPT_PDF',1,'ORIGINAL','PATIENT_PORTAL')`,
      [canaryId, guardianPatientId, portalAccountId, sharedRecordId],
    );

    await adminClient.query(
      `INSERT INTO command_results (id, tenant_id, principal_id, idempotency_key, route_key, request_fingerprint, status_code, response_body_json)
       VALUES ($1, $2, $3, $4, 'POST /api/v1/offline/commands/replay:ENCOUNTER_DRAFT', $5, 200, $6::jsonb)`,
      [
        cmdId,
        canaryId,
        staffAccId,
        `dr-cmd-${canaryMarker}`,
        crypto.createHash('sha256').update(canaryMarker).digest('hex'),
        JSON.stringify({ status: 'APPLIED', canaryMarker }),
      ],
    );
    await adminClient.query(
      `INSERT INTO outbox_events (id, tenant_id, aggregate_type, aggregate_id, aggregate_version, event_type, payload_json, status)
       VALUES ($1, $2, 'dr_canary', $3, 1, 'dr.canary.seeded', $4, 'PROCESSED')`,
      [outboxId, canaryId, canaryId, JSON.stringify({ canaryMarker })],
    );
    await adminClient.query(
      `INSERT INTO consumer_inbox (tenant_id, consumer_name, event_id)
       VALUES ($1, 'dr_canary_consumer', $2)`,
      [canaryId, outboxId],
    );
    await adminClient.query(
      `INSERT INTO usage_reservations (id, tenant_id, meter_type, quantity, idempotency_key, status, expires_at_utc)
       VALUES ($1, $2, 'STORAGE_BYTES', 4096, $3, 'COMMITTED', now() + interval '15 minutes')`,
      [reservationId, canaryId, `dr-res-${canaryMarker}`],
    );
    await adminClient.query(
      `INSERT INTO usage_events (id, tenant_id, meter_type, delta_quantity, source_ref, billing_period)
       VALUES ($1, $2, 'STORAGE_BYTES', 4096, $3, '2026-12')`,
      [usageId, canaryId, `tenants/${canaryId}/branding/canary.png`],
    );
    await adminClient.query(
      `INSERT INTO audit_events (id, tenant_id, branch_id, actor_id, actor_role, device_id, request_id, entity_type, entity_id, operation, outcome, change_json)
       VALUES ($1, $2, $3, $4, 'CLINIC_OWNER_ADMIN', $5, $6, 'dr_canary', $2, 'DR_CANARY_SEED', 'SUCCESS', $7)`,
      [auditId, canaryId, branchId, staffAccId, deviceId, `req-${canaryMarker}`, JSON.stringify({ canaryMarker })],
    );

    await adminClient.query('COMMIT');
    return { canaryId, canarySlug, branchId, staffAccId, draftId, auditId, canaryMarker };
  } catch (err) {
    await adminClient.query('ROLLBACK');
    throw err;
  }
}

async function runDrill() {
  const adminUrl = process.env.DATABASE_ADMIN_URL;
  const runtimeUrl = process.env.DATABASE_URL;
  if (!adminUrl || !runtimeUrl) {
    console.error('DATABASE_ADMIN_URL and DATABASE_URL are required to execute the DR drill.');
    process.exit(1);
  }

  const startedAt = Date.now();
  const drillDbName = `dpms_dr_drill_${crypto.randomBytes(4).toString('hex')}`;
  const adminClient = new pg.Client({ connectionString: adminUrl });
  await adminClient.connect();

  let drillAdminClient = null;
  let drillRuntimeClient = null;

  try {
    // 0. Assert RESTORE_TABLES covers 100% of every base application table in schema `public`
    const allPublicTablesRes = await adminClient.query(
      `SELECT table_name
         FROM information_schema.tables
        WHERE table_schema = 'public'
          AND table_type = 'BASE TABLE'
          AND table_name <> 'schema_migrations'
        ORDER BY table_name`,
    );
    const actualTables = allPublicTablesRes.rows.map((r) => r.table_name);
    const coveredSet = new Set(RESTORE_TABLES.map((t) => t.name));
    const omittedTables = actualTables.filter((t) => !coveredSet.has(t));
    assert.deepEqual(
      omittedTables,
      [],
      `DR drill RESTORE_TABLES is missing application tables: ${omittedTables.join(', ')}`,
    );

    // 1. Seed a real multi-table DR canary tenant in the source DB so all key application tables have rows
    const canary = await seedDrCanaryTenant(adminClient);

    // 2. Capture full logical backup of ALL 27 application tables
    const tenantRows = await adminClient.query('SELECT id FROM tenants ORDER BY id');
    const sourceTenantIds = tenantRows.rows.map((r) => r.id);

    const backupTables = {};
    const sourceChecksums = {};
    const sourceCounts = {};
    for (const tbl of RESTORE_TABLES) {
      const rows = await dumpTableRows(adminClient, tbl, sourceTenantIds);
      backupTables[tbl.name] = rows;
      sourceCounts[tbl.name] = rows.length;
      sourceChecksums[tbl.name] = hashRows(rows);
    }

    const backupPayload = {
      capturedAtUtc: new Date().toISOString(),
      canary,
      tables: backupTables,
      sourceChecksums,
    };
    const backupBytes = Buffer.from(JSON.stringify(backupPayload), 'utf8');
    const backupSha256 = crypto.createHash('sha256').update(backupBytes).digest('hex');

    // 3. Encrypt full backup archive with AES-256-GCM, verify tamper detection, and decrypt
    const backupKey = crypto
      .createHash('sha256')
      .update(process.env.DR_BACKUP_ENCRYPTION_KEY || `ephemeral-drill-key-${crypto.randomUUID()}`)
      .digest();
    const encryptedArchive = encryptBackupEnvelope(backupBytes, backupKey);

    const tampered = Buffer.from(encryptedArchive);
    tampered[tampered.length - 1] ^= 0xff;
    assert.throws(() => decryptBackupEnvelope(tampered, backupKey), 'Tampered backup archive must fail decryption');

    const decryptedBytes = decryptBackupEnvelope(encryptedArchive, backupKey);
    assert.equal(
      crypto.createHash('sha256').update(decryptedBytes).digest('hex'),
      backupSha256,
      'Decrypted backup archive SHA-256 mismatch',
    );
    const restoredArchive = JSON.parse(decryptedBytes.toString('utf8'));

    // 4. Create clean ephemeral restore DB, apply schema migrations & runtime grants, and RESTORE every table
    await adminClient.query(`CREATE DATABASE ${drillDbName}`);
    const drillAdminUrl = replaceDbInUrl(adminUrl, drillDbName);
    const drillRuntimeUrl = replaceDbInUrl(runtimeUrl, drillDbName);

    execFileSync(process.execPath, [path.join(__dirname, 'migrate.mjs')], {
      env: { ...process.env, DATABASE_ADMIN_URL: drillAdminUrl },
      stdio: 'pipe',
    });

    drillAdminClient = new pg.Client({ connectionString: drillAdminUrl });
    await drillAdminClient.connect();

    for (const tbl of RESTORE_TABLES) {
      await restoreTableRows(drillAdminClient, tbl, restoredArchive.tables[tbl.name] || []);
    }

    // 5. Verify exact row-for-row SHA-256 content parity across ALL 27 tables
    const restoredTenantIds = (await drillAdminClient.query('SELECT id FROM tenants ORDER BY id')).rows.map(
      (r) => r.id,
    );
    assert.deepEqual(restoredTenantIds, sourceTenantIds, 'Restored tenant IDs do not match source DB');

    const restoredCounts = {};
    let totalRestoredRows = 0;
    for (const tbl of RESTORE_TABLES) {
      const restoredRows = await dumpTableRows(drillAdminClient, tbl, restoredTenantIds);
      restoredCounts[tbl.name] = restoredRows.length;
      totalRestoredRows += restoredRows.length;
      assert.equal(
        restoredRows.length,
        sourceCounts[tbl.name],
        `Restored row count mismatch on ${tbl.name}`,
      );
      assert.equal(
        hashRows(restoredRows),
        sourceChecksums[tbl.name],
        `Restored content SHA-256 mismatch on ${tbl.name}`,
      );
    }

    // 6. Verify ENABLE + FORCE ROW LEVEL SECURITY on all 20 tenant-scoped tables in restored DB
    const rlsRes = await drillAdminClient.query(
      `SELECT relname, relrowsecurity, relforcerowsecurity
         FROM pg_class
        WHERE relnamespace = 'public'::regnamespace
          AND relname = ANY($1::text[])`,
      [EXPECTED_RLS_TABLES],
    );
    const rlsByTable = new Map(rlsRes.rows.map((r) => [r.relname, r]));
    for (const tbl of EXPECTED_RLS_TABLES) {
      const row = rlsByTable.get(tbl);
      assert.ok(row, `Missing table ${tbl} in restored DR database`);
      assert.equal(row.relrowsecurity, true, `RLS not enabled on ${tbl} in restored DB`);
      assert.equal(row.relforcerowsecurity, true, `FORCE RLS not enabled on ${tbl} in restored DB`);
    }

    // 7. Verify immutability triggers exist AND actively reject UPDATE on restored audit_events
    const trigRes = await drillAdminClient.query(
      `SELECT c.relname AS tbl, t.tgname AS trg
         FROM pg_trigger t
         JOIN pg_class c ON c.oid = t.tgrelid
        WHERE NOT t.tgisinternal`,
    );
    const trigSet = new Set(trigRes.rows.map((r) => `${r.tbl}:${r.trg}`));
    for (const { table, trigger } of EXPECTED_IMMUTABLE_TRIGGERS) {
      assert.ok(trigSet.has(`${table}:${trigger}`), `Missing immutability trigger ${trigger} on ${table}`);
    }
    await drillAdminClient.query('BEGIN');
    await drillAdminClient.query("SELECT set_config('app.tenant_id', $1, true)", [canary.canaryId]);
    await assert.rejects(
      drillAdminClient.query("UPDATE audit_events SET outcome = 'FAILED' WHERE id = $1", [canary.auditId]),
      /IMMUTABLE_RECORD/,
      'Restored audit_events must reject UPDATE via immutability trigger',
    );
    await drillAdminClient.query('ROLLBACK');

    // 8. Verify dpms_runtime RLS isolation on restored canary tenant + zero control-plane access
    drillRuntimeClient = new pg.Client({ connectionString: drillRuntimeUrl });
    await drillRuntimeClient.connect();
    for (const tbl of FORBIDDEN_RUNTIME_TABLES) {
      await assert.rejects(
        drillRuntimeClient.query(`SELECT 1 FROM ${tbl} LIMIT 1`),
        /permission denied/,
        `dpms_runtime must NOT be able to read ${tbl} in restored DR database`,
      );
    }

    await drillRuntimeClient.query('BEGIN');
    await drillRuntimeClient.query("SELECT set_config('app.tenant_id', $1, true)", [canary.canaryId]);
    const restoredCanaryDraft = await drillRuntimeClient.query(
      'SELECT payload_json FROM offline_drafts WHERE id = $1',
      [canary.draftId],
    );
    assert.equal(restoredCanaryDraft.rowCount, 1);
    assert.equal(restoredCanaryDraft.rows[0].payload_json.canaryMarker, canary.canaryMarker);
    await drillRuntimeClient.query('COMMIT');

    await drillRuntimeClient.query('BEGIN');
    await drillRuntimeClient.query("SELECT set_config('app.tenant_id', $1, true)", [crypto.randomUUID()]);
    const wrongTenantRead = await drillRuntimeClient.query(
      'SELECT id FROM offline_drafts WHERE id = $1',
      [canary.draftId],
    );
    assert.equal(wrongTenantRead.rowCount, 0, 'Restored canary draft must be invisible to other tenants under RLS');
    await drillRuntimeClient.query('COMMIT');

    // 9. Verify WAL archiving config documents archive_timeout < 300s (< 5 min RPO)
    const walConfPath = path.resolve(__dirname, '../../ops/dr/postgresql-wal.conf');
    const walConf = fs.readFileSync(walConfPath, 'utf8');
    const timeoutMatch = /archive_timeout\s*=\s*(\d+)/.exec(walConf);
    assert.ok(timeoutMatch && Number(timeoutMatch[1]) < RPO_TARGET_SECONDS, 'WAL archive_timeout must be < 300s');

    const rtoMs = Date.now() - startedAt;
    assert.ok(rtoMs < RTO_BUDGET_MS, `DR drill exceeded RTO budget: ${rtoMs}ms >= ${RTO_BUDGET_MS}ms`);

    const report = {
      status: 'PASS',
      drillType: 'ENCRYPTED_FULL_SCHEMA_LOGICAL_BACKUP_RESTORE_AND_RLS_VERIFICATION',
      drilledAtUtc: new Date().toISOString(),
      drillDatabase: drillDbName,
      canaryTenantId: canary.canaryId,
      rtoMs,
      rtoBudgetMs: RTO_BUDGET_MS,
      walArchiveTimeoutSeconds: Number(timeoutMatch[1]),
      encryptedBackupSha256: backupSha256,
      encryptedBackupBytes: encryptedArchive.length,
      schemaCompletenessVerified: true,
      restoredTables: RESTORE_TABLES.length,
      totalRestoredRows,
      restoredRowCounts: restoredCounts,
      contentParitySha256Verified: true,
      rlsTablesVerified: EXPECTED_RLS_TABLES.length,
      rlsCanaryIsolationVerified: true,
      controlPlaneTablesIsolated: FORBIDDEN_RUNTIME_TABLES.length,
      immutabilityTriggersVerified: EXPECTED_IMMUTABLE_TRIGGERS.length,
      note: 'Physical WAL PITR replay requires a live archive target in staging/prod; this drill verifies full-schema encrypted backup, row-for-row restore parity across 100% of application tables, RLS isolation, and immutability.',
    };

    const reportPath = process.env.DR_REPORT_PATH;
    if (reportPath) {
      fs.mkdirSync(path.dirname(reportPath), { recursive: true });
      fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
    }
    console.log(JSON.stringify(report, null, 2));
  } finally {
    if (drillRuntimeClient) await drillRuntimeClient.end().catch(() => {});
    if (drillAdminClient) await drillAdminClient.end().catch(() => {});
    await adminClient
      .query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [drillDbName],
      )
      .catch(() => {});
    await adminClient.query(`DROP DATABASE IF EXISTS ${drillDbName}`).catch(() => {});
    await adminClient.end();
  }
}

runDrill().catch((err) => {
  console.error('DR DRILL FAILED:', err);
  process.exit(1);
});
