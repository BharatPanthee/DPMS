#!/usr/bin/env node
/**
 * Runs PostgreSQL 16 migrations as the migration owner (DATABASE_ADMIN_URL)
 * and ensures the non-owner, non-BYPASSRLS runtime role (dpms_runtime) has least-privilege grants.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(__dirname, '../migrations');

const adminUrl = process.env.DATABASE_ADMIN_URL || process.env.DATABASE_URL;
const runtimePassword = process.env.DPMS_RUNTIME_PASSWORD;

if (!adminUrl) {
  console.error('DATABASE_ADMIN_URL is required');
  process.exit(1);
}

const client = new pg.Client({ connectionString: adminUrl });
await client.connect();

try {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename       TEXT PRIMARY KEY,
      applied_at_utc TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);

  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  for (const file of files) {
    const existing = await client.query('SELECT 1 FROM schema_migrations WHERE filename = $1', [file]);
    if (existing.rowCount > 0) {
      console.log(`Already applied: ${file}`);
      continue;
    }
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    console.log(`Applying migration: ${file}`);
    await client.query(sql);
    await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [file]);
  }

  // Provision least-privilege non-owner runtime role (cannot bypass RLS or mutate immutable tables)
  const createRoleSql = runtimePassword
    ? `CREATE ROLE dpms_runtime LOGIN PASSWORD '${runtimePassword.replace(/'/g, "''")}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`
    : 'CREATE ROLE dpms_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS';

  await client.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dpms_runtime') THEN
        EXECUTE '${createRoleSql.replace(/'/g, "''")}';
      END IF;
    END $$;
  `);

  // Explicit deny-by-default least-privilege grants for dpms_runtime:
  // ZERO privileges on control-plane tables (platform_accounts, platform_sessions, platform_mfa_recovery_codes,
  // auth_rate_limits, tenants, tenant_licenses, license_versions, schema_migrations).
  await client.query(`
    REVOKE ALL ON ALL TABLES IN SCHEMA public FROM dpms_runtime;
    REVOKE ALL ON SCHEMA public FROM dpms_runtime;
    GRANT USAGE ON SCHEMA public TO dpms_runtime;

    -- Read/write strictly on RLS-protected tenant-scoped operational tables
    GRANT SELECT, INSERT, UPDATE, DELETE ON
      legal_entities,
      branches,
      dental_chairs,
      staff_accounts,
      staff_memberships,
      membership_roles,
      membership_branches,
      staff_invitations,
      staff_sessions,
      staff_mfa_recovery_codes,
      registered_devices,
      offline_leases,
      offline_drafts,
      opd_counters,
      patients,
      patient_contacts,
      patient_identifiers,
      patient_relationships,
      communication_authorizations,
      notification_suppressions,
      notification_intents,
      notification_channel_deliveries,
      provider_webhook_events,
      staging_qr_checkins,
      daily_token_counters,
      arrival_episodes,
      portal_accounts,
      portal_otp_challenges,
      portal_sessions,
      patient_access_grants,
      patient_assets,
      portal_shared_records,
      doctor_shift_templates,
      doctor_leave_and_holidays,
      staff_attendance_logs,
      specialist_contracts,
      appointments,
      waitlist_entries,
      waitlist_slot_offers,
      command_results,
      outbox_events,
      consumer_inbox,
      usage_reservations,
      usage_events
    TO dpms_runtime;

    -- Append-only RLS-protected tenant tables (SELECT + INSERT only; no UPDATE/DELETE/TRUNCATE)
    GRANT SELECT, INSERT ON
      audit_events,
      tenant_settings_versions,
      patient_demographic_versions,
      notification_attempts,
      portal_document_issuances
    TO dpms_runtime;
  `);

  console.log('Migrations and dpms_runtime least-privilege grants complete.');
} finally {
  await client.end();
}
