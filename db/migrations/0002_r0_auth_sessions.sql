-- DPMS V4.1 R0 Authentication, Rotating Refresh Sessions & Mandatory Admin MFA (Migration 0002)
-- Implements docs/v4.1/SECURITY-AND-OFFLINE.md §2 & DATA-MODEL.md (Sessions / Platform / Staff).

BEGIN;

-- 1. TOTP replay protection & platform revocation version
ALTER TABLE staff_accounts
  ADD COLUMN IF NOT EXISTS mfa_last_used_step BIGINT NULL;

ALTER TABLE platform_accounts
  ALTER COLUMN mfa_secret_enc DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS mfa_last_used_step BIGINT NULL,
  ADD COLUMN IF NOT EXISTS revocation_version INTEGER NOT NULL DEFAULT 1;

-- 2. Platform Control-Plane Sessions & Recovery Codes (ZERO privileges for dpms_runtime)
CREATE TABLE IF NOT EXISTS platform_sessions (
  id                         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  platform_account_id        UUID NOT NULL REFERENCES platform_accounts(id),
  token_family_id            UUID NOT NULL,
  refresh_token_hash         VARCHAR(64) NOT NULL UNIQUE,
  revocation_version_at_issue INTEGER NOT NULL,
  mfa_verified               BOOLEAN NOT NULL DEFAULT FALSE,
  rotated_at_utc             TIMESTAMPTZ NULL,
  replaced_by_session_id     UUID NULL REFERENCES platform_sessions(id),
  revoked_at_utc             TIMESTAMPTZ NULL,
  revoked_reason             VARCHAR(64) NULL,
  ip_address                 INET NULL,
  user_agent                 VARCHAR(256) NULL,
  expires_at_utc             TIMESTAMPTZ NOT NULL,
  created_at_utc             TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_platform_sessions_family
  ON platform_sessions (token_family_id);

CREATE TABLE IF NOT EXISTS platform_mfa_recovery_codes (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  platform_account_id UUID NOT NULL REFERENCES platform_accounts(id),
  code_hash           VARCHAR(64) NOT NULL,
  used_at_utc         TIMESTAMPTZ NULL,
  created_at_utc      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (platform_account_id, code_hash)
);

-- 3. Tenant-Scoped Staff Sessions & Recovery Codes (Composite FKs + FORCE RLS)
CREATE TABLE IF NOT EXISTS staff_sessions (
  id                         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                  UUID NOT NULL REFERENCES tenants(id),
  staff_account_id           UUID NOT NULL,
  membership_id              UUID NOT NULL,
  token_family_id            UUID NOT NULL,
  refresh_token_hash         VARCHAR(64) NOT NULL UNIQUE,
  revocation_version_at_issue INTEGER NOT NULL,
  mfa_verified               BOOLEAN NOT NULL DEFAULT FALSE,
  rotated_at_utc             TIMESTAMPTZ NULL,
  replaced_by_session_id     UUID NULL,
  revoked_at_utc             TIMESTAMPTZ NULL,
  revoked_reason             VARCHAR(64) NULL,
  ip_address                 INET NULL,
  user_agent                 VARCHAR(256) NULL,
  expires_at_utc             TIMESTAMPTZ NOT NULL,
  created_at_utc             TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CONSTRAINT fk_staff_sessions_account
    FOREIGN KEY (tenant_id, staff_account_id) REFERENCES staff_accounts (tenant_id, id),
  CONSTRAINT fk_staff_sessions_membership
    FOREIGN KEY (tenant_id, membership_id) REFERENCES staff_memberships (tenant_id, id),
  CONSTRAINT fk_staff_sessions_replaced_by
    FOREIGN KEY (tenant_id, replaced_by_session_id) REFERENCES staff_sessions (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_staff_sessions_family
  ON staff_sessions (tenant_id, token_family_id);

CREATE INDEX IF NOT EXISTS idx_staff_sessions_membership
  ON staff_sessions (tenant_id, membership_id)
  WHERE revoked_at_utc IS NULL;

CREATE TABLE IF NOT EXISTS staff_mfa_recovery_codes (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        UUID NOT NULL REFERENCES tenants(id),
  staff_account_id UUID NOT NULL,
  code_hash        VARCHAR(64) NOT NULL,
  used_at_utc      TIMESTAMPTZ NULL,
  created_at_utc   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, staff_account_id, code_hash),
  CONSTRAINT fk_staff_recovery_account
    FOREIGN KEY (tenant_id, staff_account_id) REFERENCES staff_accounts (tenant_id, id)
);

-- 4. Shared Auth Attempt Throttling / Lockout Store (Platform-managed, ZERO privileges for dpms_runtime)
CREATE TABLE IF NOT EXISTS auth_rate_limits (
  bucket_key             VARCHAR(64) PRIMARY KEY, -- SHA-256 hex of scope + identifier
  attempt_count          INTEGER NOT NULL DEFAULT 0,
  window_started_at_utc  TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_until_utc       TIMESTAMPTZ NULL,
  updated_at_utc         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_auth_rate_limits_updated
  ON auth_rate_limits (updated_at_utc);

-- 5. Apply ENABLE + FORCE RLS to the new tenant-scoped auth tables
DO $$
DECLARE
  tbl TEXT;
  auth_tenant_tables TEXT[] := ARRAY['staff_sessions', 'staff_mfa_recovery_codes'];
BEGIN
  FOREACH tbl IN ARRAY auth_tenant_tables LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY;', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY;', tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I;', tbl || '_tenant_isolation', tbl);
    EXECUTE format(
      'CREATE POLICY %I ON %I USING (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid);',
      tbl || '_tenant_isolation',
      tbl
    );
  END LOOP;
END $$;

COMMIT;
