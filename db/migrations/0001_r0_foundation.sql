-- DPMS V4.1 R0 Foundation Migration (PostgreSQL 16)
-- Implements docs/v4.1/DATA-MODEL.md, FR-PLAT-01..05, and ADR-04/05.
-- Designed to run as migration owner (dpms_admin); application executes under non-owner role (dpms_runtime).

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS fuzzystrmatch;
CREATE EXTENSION IF NOT EXISTS btree_gist;

-- ============================================================================
-- 1. Enums
-- ============================================================================
DO $$ BEGIN
  CREATE TYPE license_status_enum AS ENUM (
    'ACTIVE',
    'GRACE',
    'RESTRICTED',
    'SUSPENDED_SECURITY',
    'CLOSED'
  );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE staff_role_enum AS ENUM (
    'CLINIC_OWNER_ADMIN',
    'DENTIST_SPECIALIST',
    'HYGIENIST',
    'RECEPTIONIST'
  );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE outbox_status_enum AS ENUM (
    'PENDING',
    'CLAIMED',
    'PUBLISHED',
    'PROCESSED',
    'DEAD_LETTER'
  );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ============================================================================
-- 2. Platform Control Plane Tables (Isolated from Clinic Tenant RLS)
-- ============================================================================
CREATE TABLE IF NOT EXISTS platform_accounts (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email          VARCHAR(160) NOT NULL,
  full_name      VARCHAR(140) NOT NULL,
  password_hash  VARCHAR(255) NOT NULL,
  mfa_secret_enc TEXT NOT NULL,
  mfa_enabled    BOOLEAN NOT NULL DEFAULT TRUE,
  is_active      BOOLEAN NOT NULL DEFAULT TRUE,
  created_at_utc TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS platform_accounts_email_uniq
  ON platform_accounts (lower(email));

CREATE TABLE IF NOT EXISTS tenants (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug           VARCHAR(64) UNIQUE NOT NULL,
  name           VARCHAR(160) NOT NULL,
  created_at_utc TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS tenant_licenses (
  tenant_id                 UUID PRIMARY KEY REFERENCES tenants(id),
  plan_tier                 VARCHAR(32) NOT NULL DEFAULT 'CLINIC_STARTER',
  license_status            license_status_enum NOT NULL DEFAULT 'ACTIVE',
  license_version           INTEGER NOT NULL DEFAULT 1 CHECK (license_version >= 1),
  max_active_users          SMALLINT NOT NULL CHECK (max_active_users >= 1),
  role_seat_limits          JSONB NULL, -- NULL or '{}' = Flexible Pool; non-empty = Per-Role Seat Cap Mode
  max_branches              SMALLINT NOT NULL DEFAULT 1 CHECK (max_branches >= 1),
  max_dental_chairs         SMALLINT NOT NULL DEFAULT 2 CHECK (max_dental_chairs >= 1),
  max_external_lab_partners SMALLINT NOT NULL DEFAULT 2 CHECK (max_external_lab_partners >= 0),
  storage_quota_gb          NUMERIC(10,2) NOT NULL DEFAULT 25.00 CHECK (storage_quota_gb >= 0),
  monthly_sms_credits       INTEGER NOT NULL DEFAULT 1000 CHECK (monthly_sms_credits >= 0),
  feature_flags             JSONB NOT NULL DEFAULT '{"FEAT_CORE_PMS_5WAY_LOOKUP": true}'::jsonb,
  updated_at_utc            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS license_versions (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        UUID NOT NULL REFERENCES tenants(id),
  license_version  INTEGER NOT NULL,
  snapshot_json    JSONB NOT NULL,
  changed_by_id    UUID NULL REFERENCES platform_accounts(id),
  reason           TEXT NOT NULL,
  effective_at_utc TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at_utc   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, license_version)
);

-- ============================================================================
-- 3. Tenant-Scoped Foundation Tables (Composite FKs + FORCE RLS)
-- ============================================================================
CREATE TABLE IF NOT EXISTS legal_entities (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          UUID NOT NULL REFERENCES tenants(id),
  legal_name         VARCHAR(200) NOT NULL,
  tax_identifier     VARCHAR(64) NULL,
  tax_profile_status VARCHAR(32) NOT NULL DEFAULT 'PENDING_D01_D02_APPROVAL',
  is_active          BOOLEAN NOT NULL DEFAULT TRUE,
  version            INTEGER NOT NULL DEFAULT 1,
  created_at_utc     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS branches (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL REFERENCES tenants(id),
  legal_entity_id UUID NOT NULL,
  name            VARCHAR(140) NOT NULL,
  code            VARCHAR(24) NOT NULL,
  timezone        VARCHAR(64) NOT NULL DEFAULT 'Asia/Kathmandu',
  address_text    TEXT NULL,
  branch_config   JSONB NOT NULL DEFAULT '{}'::jsonb,
  is_active       BOOLEAN NOT NULL DEFAULT TRUE,
  version         INTEGER NOT NULL DEFAULT 1,
  created_at_utc  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, code),
  CONSTRAINT fk_branches_legal_entity
    FOREIGN KEY (tenant_id, legal_entity_id) REFERENCES legal_entities (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS dental_chairs (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      UUID NOT NULL REFERENCES tenants(id),
  branch_id      UUID NOT NULL,
  chair_label    VARCHAR(48) NOT NULL,
  is_active      BOOLEAN NOT NULL DEFAULT TRUE,
  version        INTEGER NOT NULL DEFAULT 1,
  created_at_utc TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, branch_id, chair_label),
  CONSTRAINT fk_chairs_branch
    FOREIGN KEY (tenant_id, branch_id) REFERENCES branches (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS tenant_settings_versions (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        UUID NOT NULL REFERENCES tenants(id),
  settings_version INTEGER NOT NULL CHECK (settings_version >= 1),
  settings_json    JSONB NOT NULL,
  branding_json    JSONB NOT NULL DEFAULT '{}'::jsonb,
  changed_by_id    UUID NULL,
  created_at_utc   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, settings_version)
);

-- Separate staff accounts & memberships (ADR-05 / F11):
-- One person holds one active staff_membership per tenant (= 1 seat),
-- while membership_roles and membership_branches grant multi-role / multi-branch scopes.
CREATE TABLE IF NOT EXISTS staff_accounts (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      UUID NOT NULL REFERENCES tenants(id),
  email          VARCHAR(160) NULL,
  full_name      VARCHAR(140) NOT NULL,
  phone          VARCHAR(24) NULL,
  password_hash  VARCHAR(255) NOT NULL,
  mfa_secret_enc TEXT NULL,
  mfa_enabled    BOOLEAN NOT NULL DEFAULT FALSE,
  created_at_utc TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);

-- Expression uniqueness MUST use CREATE UNIQUE INDEX in PostgreSQL (fixes V4 F11)
CREATE UNIQUE INDEX IF NOT EXISTS staff_accounts_tenant_email_uniq
  ON staff_accounts (tenant_id, lower(email))
  WHERE email IS NOT NULL;

CREATE TABLE IF NOT EXISTS staff_memberships (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          UUID NOT NULL REFERENCES tenants(id),
  staff_account_id   UUID NOT NULL,
  is_active          BOOLEAN NOT NULL DEFAULT FALSE,
  kiosk_pin_hash     VARCHAR(255) NULL,
  revocation_version INTEGER NOT NULL DEFAULT 1,
  version            INTEGER NOT NULL DEFAULT 1,
  activated_at_utc   TIMESTAMPTZ NULL,
  deactivated_at_utc TIMESTAMPTZ NULL,
  created_at_utc     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, staff_account_id),
  CONSTRAINT fk_membership_account
    FOREIGN KEY (tenant_id, staff_account_id) REFERENCES staff_accounts (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS membership_roles (
  tenant_id     UUID NOT NULL REFERENCES tenants(id),
  membership_id UUID NOT NULL,
  role          staff_role_enum NOT NULL,
  assigned_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, membership_id, role),
  CONSTRAINT fk_membership_roles_membership
    FOREIGN KEY (tenant_id, membership_id) REFERENCES staff_memberships (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS membership_branches (
  tenant_id     UUID NOT NULL REFERENCES tenants(id),
  membership_id UUID NOT NULL,
  branch_id     UUID NOT NULL,
  PRIMARY KEY (tenant_id, membership_id, branch_id),
  CONSTRAINT fk_membership_branches_membership
    FOREIGN KEY (tenant_id, membership_id) REFERENCES staff_memberships (tenant_id, id),
  CONSTRAINT fk_membership_branches_branch
    FOREIGN KEY (tenant_id, branch_id) REFERENCES branches (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS staff_invitations (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        UUID NOT NULL REFERENCES tenants(id),
  email            VARCHAR(160) NOT NULL,
  full_name        VARCHAR(140) NOT NULL,
  intended_roles   staff_role_enum[] NOT NULL,
  intended_branches UUID[] NOT NULL DEFAULT '{}',
  token_hash       VARCHAR(64) NOT NULL,
  status           VARCHAR(24) NOT NULL DEFAULT 'PENDING', -- PENDING | ACCEPTED | REVOKED | EXPIRED
  expires_at_utc   TIMESTAMPTZ NOT NULL,
  invited_by_id    UUID NULL,
  created_at_utc   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS registered_devices (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        UUID NOT NULL REFERENCES tenants(id),
  branch_id        UUID NOT NULL,
  chair_id         UUID NULL,
  device_name      VARCHAR(120) NOT NULL,
  device_key_hash  VARCHAR(128) NOT NULL,
  bound_by_id      UUID NOT NULL,
  expires_at_utc   TIMESTAMPTZ NOT NULL,
  revoked_at_utc   TIMESTAMPTZ NULL,
  created_at_utc   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CONSTRAINT fk_device_branch
    FOREIGN KEY (tenant_id, branch_id) REFERENCES branches (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS offline_leases (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      UUID NOT NULL REFERENCES tenants(id),
  branch_id      UUID NOT NULL,
  device_id      UUID NOT NULL,
  membership_id  UUID NOT NULL,
  policy_version INTEGER NOT NULL DEFAULT 1,
  issued_at_utc  TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at_utc TIMESTAMPTZ NOT NULL,
  revoked_at_utc TIMESTAMPTZ NULL,
  CHECK (expires_at_utc > issued_at_utc AND expires_at_utc <= issued_at_utc + INTERVAL '8 hours'),
  CONSTRAINT fk_lease_device
    FOREIGN KEY (tenant_id, device_id) REFERENCES registered_devices (tenant_id, id),
  CONSTRAINT fk_lease_membership
    FOREIGN KEY (tenant_id, membership_id) REFERENCES staff_memberships (tenant_id, id)
);

-- ============================================================================
-- 4. Durable Commands, Outbox, Inbox, Usage Meters & Append-Only Audit
-- ============================================================================
CREATE TABLE IF NOT EXISTS command_results (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES tenants(id),
  principal_id        UUID NOT NULL,
  idempotency_key     VARCHAR(128) NOT NULL,
  route_key           VARCHAR(160) NOT NULL,
  request_fingerprint VARCHAR(64) NOT NULL,
  status_code         SMALLINT NOT NULL,
  response_body_json  JSONB NOT NULL,
  created_at_utc      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, principal_id, route_key, idempotency_key)
);

CREATE TABLE IF NOT EXISTS outbox_events (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         UUID NOT NULL REFERENCES tenants(id),
  aggregate_type    VARCHAR(64) NOT NULL,
  aggregate_id      UUID NOT NULL,
  aggregate_version INTEGER NOT NULL DEFAULT 1,
  event_type        VARCHAR(96) NOT NULL,
  schema_version    SMALLINT NOT NULL DEFAULT 1,
  payload_json      JSONB NOT NULL,
  status            outbox_status_enum NOT NULL DEFAULT 'PENDING',
  attempt_count     SMALLINT NOT NULL DEFAULT 0,
  max_attempts      SMALLINT NOT NULL DEFAULT 10,
  claimed_until_utc TIMESTAMPTZ NULL,
  dispatched_at_utc TIMESTAMPTZ NULL,
  processed_at_utc  TIMESTAMPTZ NULL,
  last_error        TEXT NULL,
  occurred_at_utc   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_outbox_pending
  ON outbox_events (status, claimed_until_utc, occurred_at_utc)
  WHERE status IN ('PENDING', 'CLAIMED', 'PUBLISHED');

CREATE TABLE IF NOT EXISTS consumer_inbox (
  tenant_id        UUID NOT NULL REFERENCES tenants(id),
  consumer_name    VARCHAR(96) NOT NULL,
  event_id         UUID NOT NULL,
  processed_at_utc TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, consumer_name, event_id)
);

CREATE TABLE IF NOT EXISTS usage_reservations (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL REFERENCES tenants(id),
  meter_type      VARCHAR(32) NOT NULL, -- STORAGE_BYTES | SMS_SEGMENTS
  quantity        BIGINT NOT NULL CHECK (quantity > 0),
  idempotency_key VARCHAR(128) NOT NULL,
  status          VARCHAR(24) NOT NULL DEFAULT 'RESERVED', -- RESERVED | COMMITTED | RELEASED
  expires_at_utc  TIMESTAMPTZ NOT NULL,
  created_at_utc  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, meter_type, idempotency_key)
);

CREATE TABLE IF NOT EXISTS usage_events (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      UUID NOT NULL REFERENCES tenants(id),
  meter_type     VARCHAR(32) NOT NULL, -- STORAGE_BYTES | SMS_SEGMENTS
  delta_quantity BIGINT NOT NULL,
  source_ref     VARCHAR(160) NOT NULL,
  billing_period VARCHAR(16) NOT NULL, -- e.g., '2083-01' or '2026-12'
  created_at_utc TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS audit_events (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      UUID NOT NULL REFERENCES tenants(id),
  branch_id      UUID NULL,
  actor_id       UUID NULL,
  actor_role     VARCHAR(48) NOT NULL,
  device_id      UUID NULL,
  request_id     VARCHAR(96) NOT NULL,
  entity_type    VARCHAR(64) NOT NULL,
  entity_id      UUID NULL,
  operation      VARCHAR(64) NOT NULL,
  outcome        VARCHAR(24) NOT NULL DEFAULT 'SUCCESS', -- SUCCESS | DENIED | FAILED
  change_json    JSONB NULL,
  created_at_utc TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ============================================================================
-- 5. Append-Only Immutability & Atomic Quota Triggers
-- ============================================================================
CREATE OR REPLACE FUNCTION fn_reject_immutable_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'IMMUTABLE_RECORD: Table % is strictly append-only; UPDATE and DELETE are prohibited.', TG_TABLE_NAME;
END;
$$;

DROP TRIGGER IF EXISTS trg_audit_events_immutable ON audit_events;
CREATE TRIGGER trg_audit_events_immutable
  BEFORE UPDATE OR DELETE ON audit_events
  FOR EACH ROW EXECUTE FUNCTION fn_reject_immutable_mutation();

DROP TRIGGER IF EXISTS trg_license_versions_immutable ON license_versions;
CREATE TRIGGER trg_license_versions_immutable
  BEFORE UPDATE OR DELETE ON license_versions
  FOR EACH ROW EXECUTE FUNCTION fn_reject_immutable_mutation();

DROP TRIGGER IF EXISTS trg_settings_versions_immutable ON tenant_settings_versions;
CREATE TRIGGER trg_settings_versions_immutable
  BEFORE UPDATE OR DELETE ON tenant_settings_versions
  FOR EACH ROW EXECUTE FUNCTION fn_reject_immutable_mutation();

-- FR-PLAT-01: Atomic active staff seat quota & last-owner deactivation guard
-- Runs as SECURITY DEFINER so dpms_runtime needs ZERO direct privileges on tenant_licenses.
CREATE OR REPLACE FUNCTION fn_enforce_staff_seat_quota()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp AS $$
DECLARE
  v_license          RECORD;
  v_active_count     INTEGER;
  v_remaining_owners INTEGER;
  v_is_owner         BOOLEAN;
  v_role_row         RECORD;
  v_role_cap         INTEGER;
  v_role_count       INTEGER;
BEGIN
  -- Acquire row-level lock on parent tenant_licenses to serialize concurrent activations/deactivations
  SELECT * INTO v_license
    FROM tenant_licenses
   WHERE tenant_id = NEW.tenant_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'LICENSE_MISSING: No tenant_licenses record found for tenant %.', NEW.tenant_id;
  END IF;

  -- Activating or inserting an active staff membership
  IF NEW.is_active = TRUE AND (TG_OP = 'INSERT' OR OLD.is_active = FALSE) THEN
    IF v_license.license_status IN ('SUSPENDED_SECURITY', 'CLOSED', 'RESTRICTED') THEN
      RAISE EXCEPTION 'LICENSE_RESTRICTED: Cannot activate staff while license status is %.', v_license.license_status;
    END IF;

    SELECT COUNT(*) INTO v_active_count
      FROM staff_memberships
     WHERE tenant_id = NEW.tenant_id
       AND is_active = TRUE
       AND id <> NEW.id;

    IF v_active_count >= v_license.max_active_users THEN
      RAISE EXCEPTION 'SEAT_QUOTA_EXCEEDED: Tenant license allows % active staff users (current: %).',
        v_license.max_active_users, v_active_count;
    END IF;

    -- Also verify Per-Role Seat Caps if configured (for existing roles on reactivated membership)
    IF v_license.role_seat_limits IS NOT NULL AND v_license.role_seat_limits <> '{}'::jsonb THEN
      FOR v_role_row IN
        SELECT role FROM membership_roles WHERE tenant_id = NEW.tenant_id AND membership_id = NEW.id
      LOOP
        IF NOT (v_license.role_seat_limits ? v_role_row.role::text) THEN
          RAISE EXCEPTION 'ROLE_DISALLOWED_BY_LICENSE: Role % is not permitted in tenant role_seat_limits.', v_role_row.role;
        END IF;
        v_role_cap := (v_license.role_seat_limits ->> v_role_row.role::text)::integer;
        SELECT COUNT(DISTINCT sm.id) INTO v_role_count
          FROM staff_memberships sm
          JOIN membership_roles mr ON mr.tenant_id = sm.tenant_id AND mr.membership_id = sm.id
         WHERE sm.tenant_id = NEW.tenant_id
           AND sm.is_active = TRUE
           AND mr.role = v_role_row.role
           AND sm.id <> NEW.id;
        IF v_role_count >= v_role_cap THEN
          RAISE EXCEPTION 'ROLE_SEAT_QUOTA_EXCEEDED: Role % allows % active users (current: %).',
            v_role_row.role, v_role_cap, v_role_count;
        END IF;
      END LOOP;
    END IF;
  END IF;

  -- Last-owner protection on deactivation (FR-PLAT-01)
  IF TG_OP = 'UPDATE' AND OLD.is_active = TRUE AND NEW.is_active = FALSE THEN
    SELECT EXISTS (
      SELECT 1 FROM membership_roles
       WHERE tenant_id = NEW.tenant_id
         AND membership_id = NEW.id
         AND role = 'CLINIC_OWNER_ADMIN'
    ) INTO v_is_owner;

    IF v_is_owner THEN
      SELECT COUNT(DISTINCT sm.id) INTO v_remaining_owners
        FROM staff_memberships sm
        JOIN membership_roles mr ON mr.tenant_id = sm.tenant_id AND mr.membership_id = sm.id
       WHERE sm.tenant_id = NEW.tenant_id
         AND sm.is_active = TRUE
         AND mr.role = 'CLINIC_OWNER_ADMIN'
         AND sm.id <> NEW.id;

      IF v_remaining_owners < 1 THEN
        RAISE EXCEPTION 'LAST_OWNER_CANNOT_DEACTIVATE: Cannot deactivate the last active CLINIC_OWNER_ADMIN.';
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_enforce_staff_seat_quota ON staff_memberships;
CREATE TRIGGER trg_enforce_staff_seat_quota
  BEFORE INSERT OR UPDATE OF is_active ON staff_memberships
  FOR EACH ROW EXECUTE FUNCTION fn_enforce_staff_seat_quota();

-- Enforce per-role seat caps when assigning a role to an active membership
-- Runs as SECURITY DEFINER so dpms_runtime needs ZERO direct privileges on tenant_licenses.
CREATE OR REPLACE FUNCTION fn_enforce_role_seat_cap()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp AS $$
DECLARE
  v_license       RECORD;
  v_is_active     BOOLEAN;
  v_role_cap      INTEGER;
  v_current_count INTEGER;
BEGIN
  SELECT is_active INTO v_is_active
    FROM staff_memberships
   WHERE tenant_id = NEW.tenant_id AND id = NEW.membership_id;

  IF COALESCE(v_is_active, FALSE) = FALSE THEN
    RETURN NEW;
  END IF;

  SELECT * INTO v_license
    FROM tenant_licenses
   WHERE tenant_id = NEW.tenant_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'LICENSE_MISSING: No tenant_licenses record found for tenant %.', NEW.tenant_id;
  END IF;

  IF v_license.role_seat_limits IS NOT NULL AND v_license.role_seat_limits <> '{}'::jsonb THEN
    IF NOT (v_license.role_seat_limits ? NEW.role::text) THEN
      RAISE EXCEPTION 'ROLE_DISALLOWED_BY_LICENSE: Role % is not permitted in tenant role_seat_limits.', NEW.role;
    END IF;
    v_role_cap := (v_license.role_seat_limits ->> NEW.role::text)::integer;
    SELECT COUNT(DISTINCT sm.id) INTO v_current_count
      FROM staff_memberships sm
      JOIN membership_roles mr ON mr.tenant_id = sm.tenant_id AND mr.membership_id = sm.id
     WHERE sm.tenant_id = NEW.tenant_id
       AND sm.is_active = TRUE
       AND mr.role = NEW.role
       AND sm.id <> NEW.membership_id;

    IF v_current_count >= v_role_cap THEN
      RAISE EXCEPTION 'ROLE_SEAT_QUOTA_EXCEEDED: Role % allows % active users (current: %).',
        NEW.role, v_role_cap, v_current_count;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_enforce_role_seat_cap ON membership_roles;
CREATE TRIGGER trg_enforce_role_seat_cap
  BEFORE INSERT OR UPDATE ON membership_roles
  FOR EACH ROW EXECUTE FUNCTION fn_enforce_role_seat_cap();

-- FR-PLAT-01: Prevent removing or demoting CLINIC_OWNER_ADMIN from the last active owner
CREATE OR REPLACE FUNCTION fn_enforce_last_owner_role()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp AS $$
DECLARE
  v_is_active        BOOLEAN;
  v_remaining_owners INTEGER;
BEGIN
  IF OLD.role = 'CLINIC_OWNER_ADMIN' AND (TG_OP = 'DELETE' OR NEW.role <> 'CLINIC_OWNER_ADMIN') THEN
    -- Serialize against tenant_licenses lock (same lock order as membership activation/deactivation)
    PERFORM 1 FROM tenant_licenses WHERE tenant_id = OLD.tenant_id FOR UPDATE;

    SELECT is_active INTO v_is_active
      FROM staff_memberships
     WHERE tenant_id = OLD.tenant_id
       AND id = OLD.membership_id;

    IF COALESCE(v_is_active, FALSE) = TRUE THEN
      SELECT COUNT(DISTINCT sm.id) INTO v_remaining_owners
        FROM staff_memberships sm
        JOIN membership_roles mr
          ON mr.tenant_id = sm.tenant_id AND mr.membership_id = sm.id
       WHERE sm.tenant_id = OLD.tenant_id
         AND sm.is_active = TRUE
         AND mr.role = 'CLINIC_OWNER_ADMIN'
         AND sm.id <> OLD.membership_id;

      IF v_remaining_owners < 1 THEN
        RAISE EXCEPTION 'LAST_OWNER_CANNOT_DEMOTE: Cannot remove or change CLINIC_OWNER_ADMIN on the last active owner.';
      END IF;
    END IF;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_enforce_last_owner_role ON membership_roles;
CREATE TRIGGER trg_enforce_last_owner_role
  BEFORE DELETE OR UPDATE OF role ON membership_roles
  FOR EACH ROW EXECUTE FUNCTION fn_enforce_last_owner_role();

-- Enforce active dental chair quota
-- Runs as SECURITY DEFINER so dpms_runtime needs ZERO direct privileges on tenant_licenses.
CREATE OR REPLACE FUNCTION fn_enforce_chair_quota()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp AS $$
DECLARE
  v_max_chairs SMALLINT;
  v_active     INTEGER;
BEGIN
  IF NEW.is_active = TRUE AND (TG_OP = 'INSERT' OR OLD.is_active = FALSE) THEN
    SELECT max_dental_chairs INTO v_max_chairs
      FROM tenant_licenses
     WHERE tenant_id = NEW.tenant_id
       FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'LICENSE_MISSING: No tenant_licenses record found for tenant %.', NEW.tenant_id;
    END IF;

    SELECT COUNT(*) INTO v_active
      FROM dental_chairs
     WHERE tenant_id = NEW.tenant_id
       AND is_active = TRUE
       AND id <> NEW.id;

    IF v_active >= v_max_chairs THEN
      RAISE EXCEPTION 'CHAIR_QUOTA_EXCEEDED: Tenant license allows % active chairs (current: %).',
        v_max_chairs, v_active;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_enforce_chair_quota ON dental_chairs;
CREATE TRIGGER trg_enforce_chair_quota
  BEFORE INSERT OR UPDATE OF is_active ON dental_chairs
  FOR EACH ROW EXECUTE FUNCTION fn_enforce_chair_quota();

-- ============================================================================
-- 6. Strict Row-Level Security (ENABLE + FORCE RLS) on All Tenant Tables
-- ============================================================================
DO $$
DECLARE
  tbl TEXT;
  tenant_tables TEXT[] := ARRAY[
    'legal_entities',
    'branches',
    'dental_chairs',
    'tenant_settings_versions',
    'staff_accounts',
    'staff_memberships',
    'membership_roles',
    'membership_branches',
    'staff_invitations',
    'registered_devices',
    'offline_leases',
    'command_results',
    'outbox_events',
    'consumer_inbox',
    'usage_reservations',
    'usage_events',
    'audit_events'
  ];
BEGIN
  FOREACH tbl IN ARRAY tenant_tables LOOP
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
