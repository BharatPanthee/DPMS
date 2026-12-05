-- DPMS V4.1 Phase 1 (Remaining R2 Stories) Migration 0006:
-- 1. Wall QR Self-Check-In Staging Queue & Daily Arrival Tokens (EPIC-P1-04 #30 / US-P1-006 #31 / US-P1-007 #32 / FR-ID-02 / FR-SCH-05)
-- 2. 24/7 Patient & Family Guardian Portal OTP Auth, Explicit Grants & Document Issuance (EPIC-P1-06 #37 / US-P1-010 #38 / US-P1-011 #39 / FR-ID-04)

BEGIN;

-- ============================================================================
-- 1. Control-Plane Wall QR Standee Directory (ZERO PHI; maps opaque public_code -> tenant/branch)
--    Inaccessible to dpms_runtime; read only via platform transaction like `tenants`.
-- ============================================================================
CREATE TABLE IF NOT EXISTS qr_standee_directory (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  public_code     VARCHAR(48) NOT NULL UNIQUE,
  tenant_id       UUID NOT NULL REFERENCES tenants(id),
  branch_id       UUID NOT NULL,
  standee_title   VARCHAR(160) NOT NULL DEFAULT 'Waiting Room Self Check-In',
  is_active       BOOLEAN NOT NULL DEFAULT TRUE,
  rotated_at_utc  TIMESTAMPTZ NULL,
  created_by_id   UUID NULL,
  created_at_utc  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT fk_qr_standee_branch
    FOREIGN KEY (tenant_id, branch_id) REFERENCES branches (tenant_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_qr_standee_active_branch
  ON qr_standee_directory (tenant_id, branch_id)
  WHERE is_active = TRUE;

-- ============================================================================
-- 2. Wall QR Staging Queue (Tenant-Scoped FORCE RLS; never writes directly to `patients`)
-- ============================================================================
CREATE TABLE IF NOT EXISTS staging_qr_checkins (
  id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                UUID NOT NULL REFERENCES tenants(id),
  branch_id                UUID NOT NULL,
  public_code              VARCHAR(48) NOT NULL,
  status                   VARCHAR(24) NOT NULL DEFAULT 'PENDING_REVIEW' CHECK (
    status IN ('PENDING_REVIEW', 'APPROVED_NEW', 'APPROVED_MATCHED', 'REJECTED', 'EXPIRED')
  ),
  locale                   VARCHAR(8) NOT NULL DEFAULT 'en' CHECK (locale IN ('en', 'ne')),
  full_name_display        VARCHAR(180) NOT NULL,
  gender                   patient_gender_enum NOT NULL DEFAULT 'UNDISCLOSED',
  dob_ad                   DATE NULL,
  estimated_age_value      SMALLINT NULL CHECK (estimated_age_value IS NULL OR (estimated_age_value >= 0 AND estimated_age_value <= 130)),
  estimated_age_unit       age_unit_enum NULL,
  phone_display            VARCHAR(32) NULL,
  phone_normalized         VARCHAR(24) NULL,
  email_display            VARCHAR(160) NULL,
  email_normalized         VARCHAR(160) NULL,
  tole_display             VARCHAR(120) NULL,
  medical_history_status   medical_history_status_enum NOT NULL DEFAULT 'UNKNOWN',
  triage_red_flags_json    JSONB NOT NULL DEFAULT '{}'::jsonb,
  chief_complaint          TEXT NULL,
  pain_score               SMALLINT NULL CHECK (pain_score IS NULL OR pain_score BETWEEN 0 AND 10),
  submitted_ip_hash        VARCHAR(64) NULL,
  expires_at_utc           TIMESTAMPTZ NOT NULL,
  reviewed_by_id           UUID NULL,
  reviewed_at_utc          TIMESTAMPTZ NULL,
  review_decision_reason   TEXT NULL,
  approved_patient_id      UUID NULL,
  approved_arrival_id      UUID NULL,
  payload_purged_at_utc    TIMESTAMPTZ NULL,
  created_at_utc           TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CONSTRAINT fk_staging_qr_branch
    FOREIGN KEY (tenant_id, branch_id) REFERENCES branches (tenant_id, id),
  CONSTRAINT fk_staging_qr_patient
    FOREIGN KEY (tenant_id, approved_patient_id) REFERENCES patients (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_staging_qr_pending
  ON staging_qr_checkins (tenant_id, branch_id, status, created_at_utc DESC);

-- ============================================================================
-- 3. Daily Branch Token Counters & Arrival Episodes (FR-SCH-05 / US-P1-007 / AT-ID-02)
-- ============================================================================
CREATE TABLE IF NOT EXISTS daily_token_counters (
  tenant_id        UUID NOT NULL REFERENCES tenants(id),
  branch_id        UUID NOT NULL,
  business_date_ad DATE NOT NULL,
  last_token_no    INTEGER NOT NULL DEFAULT 0 CHECK (last_token_no >= 0),
  updated_at_utc   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, branch_id, business_date_ad),
  CONSTRAINT fk_daily_token_branch
    FOREIGN KEY (tenant_id, branch_id) REFERENCES branches (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS arrival_episodes (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          UUID NOT NULL REFERENCES tenants(id),
  branch_id          UUID NOT NULL,
  patient_id         UUID NOT NULL,
  staging_checkin_id UUID NULL,
  business_date_ad   DATE NOT NULL,
  token_number       INTEGER NOT NULL CHECK (token_number >= 1),
  token_display      VARCHAR(24) NOT NULL,
  stage              VARCHAR(32) NOT NULL DEFAULT 'ARRIVED' CHECK (
    stage IN (
      'ARRIVED',
      'TRIAGE',
      'WAITING',
      'IN_CHAIR',
      'READY_FOR_CHECKOUT',
      'CHECKED_OUT',
      'LEFT_WITHOUT_BEING_SEEN',
      'CANCELLED'
    )
  ),
  priority_flag      BOOLEAN NOT NULL DEFAULT FALSE,
  priority_reason    TEXT NULL,
  chief_complaint    TEXT NULL,
  pain_score         SMALLINT NULL CHECK (pain_score IS NULL OR pain_score BETWEEN 0 AND 10),
  created_by_id      UUID NULL,
  created_at_utc     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at_utc     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, branch_id, business_date_ad, token_number),
  CONSTRAINT fk_arrival_branch
    FOREIGN KEY (tenant_id, branch_id) REFERENCES branches (tenant_id, id),
  CONSTRAINT fk_arrival_patient
    FOREIGN KEY (tenant_id, patient_id) REFERENCES patients (tenant_id, id),
  CONSTRAINT fk_arrival_staging
    FOREIGN KEY (tenant_id, staging_checkin_id) REFERENCES staging_qr_checkins (tenant_id, id)
);

-- DB-level AT-ID-02 guarantee: replaying QR approval twice can NEVER create two arrival episodes
CREATE UNIQUE INDEX IF NOT EXISTS idx_arrival_episodes_unique_staging
  ON arrival_episodes (tenant_id, staging_checkin_id)
  WHERE staging_checkin_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_arrival_episodes_board
  ON arrival_episodes (tenant_id, branch_id, business_date_ad, token_number);

-- ============================================================================
-- 4. Patient Portal Accounts, OTP Challenges, Sessions & Explicit Grants (FR-ID-04 / AT-ID-04)
--    Consumes ZERO clinic staff user seats.
-- ============================================================================
CREATE TABLE IF NOT EXISTS portal_accounts (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES tenants(id),
  primary_channel     VARCHAR(8) NOT NULL CHECK (primary_channel IN ('SMS', 'EMAIL')),
  contact_normalized  VARCHAR(160) NOT NULL,
  contact_display     VARCHAR(160) NOT NULL,
  is_active           BOOLEAN NOT NULL DEFAULT TRUE,
  revocation_version  INTEGER NOT NULL DEFAULT 1 CHECK (revocation_version >= 1),
  created_by_staff_id UUID NULL,
  created_at_utc      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at_utc      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, primary_channel, contact_normalized)
);

CREATE TABLE IF NOT EXISTS portal_otp_challenges (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id              UUID NOT NULL REFERENCES tenants(id),
  portal_account_id      UUID NULL,
  purpose                VARCHAR(24) NOT NULL DEFAULT 'LOGIN' CHECK (purpose IN ('LOGIN', 'CONTACT_CHANGE')),
  channel                VARCHAR(8) NOT NULL CHECK (channel IN ('SMS', 'EMAIL')),
  destination_normalized VARCHAR(160) NOT NULL,
  otp_hash               VARCHAR(128) NOT NULL,
  attempt_count          SMALLINT NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts           SMALLINT NOT NULL DEFAULT 5 CHECK (max_attempts BETWEEN 1 AND 10),
  provider_accepted      BOOLEAN NOT NULL DEFAULT FALSE,
  expires_at_utc         TIMESTAMPTZ NOT NULL,
  consumed_at_utc        TIMESTAMPTZ NULL,
  request_ip_hash        VARCHAR(64) NULL,
  metadata_json          JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at_utc         TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CONSTRAINT fk_portal_otp_account
    FOREIGN KEY (tenant_id, portal_account_id) REFERENCES portal_accounts (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_portal_otp_active_lookup
  ON portal_otp_challenges (tenant_id, purpose, channel, destination_normalized, created_at_utc DESC)
  WHERE consumed_at_utc IS NULL;

CREATE TABLE IF NOT EXISTS portal_sessions (
  id                          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                   UUID NOT NULL REFERENCES tenants(id),
  portal_account_id           UUID NOT NULL,
  token_family_id             UUID NOT NULL,
  refresh_token_hash          VARCHAR(128) NOT NULL,
  revocation_version_at_issue INTEGER NOT NULL DEFAULT 1,
  expires_at_utc              TIMESTAMPTZ NOT NULL,
  revoked_at_utc              TIMESTAMPTZ NULL,
  revoked_reason              VARCHAR(64) NULL,
  created_at_utc              TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CONSTRAINT fk_portal_sessions_account
    FOREIGN KEY (tenant_id, portal_account_id) REFERENCES portal_accounts (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS patient_access_grants (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES tenants(id),
  portal_account_id   UUID NOT NULL,
  patient_id          UUID NOT NULL,
  grant_basis         VARCHAR(32) NOT NULL CHECK (grant_basis IN ('SELF', 'GUARDIAN', 'DELEGATE')),
  allowed_scopes      TEXT[] NOT NULL CHECK (
    cardinality(allowed_scopes) >= 1
    AND allowed_scopes <@ ARRAY['PROFILE_VIEW', 'APPOINTMENTS', 'FINANCE_RECEIPTS', 'CLINICAL_DOCUMENTS', 'SHARED_IMAGING']::text[]
  ),
  evidence_reference  TEXT NOT NULL,
  granted_by_staff_id UUID NOT NULL,
  effective_from_utc  TIMESTAMPTZ NOT NULL DEFAULT now(),
  effective_to_utc    TIMESTAMPTZ NULL,
  revoked_at_utc      TIMESTAMPTZ NULL,
  revoked_by_id       UUID NULL,
  revoked_reason      TEXT NULL,
  version             INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at_utc      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CONSTRAINT fk_portal_grant_account
    FOREIGN KEY (tenant_id, portal_account_id) REFERENCES portal_accounts (tenant_id, id),
  CONSTRAINT fk_portal_grant_patient
    FOREIGN KEY (tenant_id, patient_id) REFERENCES patients (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_portal_grants_account
  ON patient_access_grants (tenant_id, portal_account_id, patient_id)
  WHERE revoked_at_utc IS NULL;

-- ============================================================================
-- 5. Authorized Patient Assets, Portal Shared Records & Append-Only Issuance Log (US-P1-011 / FR-ID-04)
--    Server-owned asset records bind object keys strictly to (tenant_id, branch_id, patient_id).
-- ============================================================================
CREATE TABLE IF NOT EXISTS patient_assets (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES tenants(id),
  branch_id           UUID NOT NULL,
  patient_id          UUID NOT NULL,
  object_key          TEXT NOT NULL,
  mime_type           VARCHAR(64) NOT NULL,
  size_bytes          INTEGER NOT NULL CHECK (size_bytes > 0),
  sha256_hex          CHAR(64) NOT NULL,
  uploaded_by_staff_id UUID NULL,
  created_at_utc      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, patient_id, id),
  UNIQUE (tenant_id, object_key),
  CONSTRAINT fk_patient_assets_branch
    FOREIGN KEY (tenant_id, branch_id) REFERENCES branches (tenant_id, id),
  CONSTRAINT fk_patient_assets_patient
    FOREIGN KEY (tenant_id, patient_id) REFERENCES patients (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS portal_shared_records (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            UUID NOT NULL REFERENCES tenants(id),
  branch_id            UUID NOT NULL,
  patient_id           UUID NOT NULL,
  asset_id             UUID NULL,
  record_type          VARCHAR(32) NOT NULL CHECK (
    record_type IN ('CONSENT_PDF', 'RX_PDF', 'IRD_RECEIPT_PDF', 'SHARED_IMAGE')
  ),
  title                VARCHAR(200) NOT NULL,
  shared_with_patient  BOOLEAN NOT NULL DEFAULT FALSE,
  summary_json         JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by_staff_id  UUID NULL,
  created_at_utc       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at_utc       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CONSTRAINT fk_portal_shared_branch
    FOREIGN KEY (tenant_id, branch_id) REFERENCES branches (tenant_id, id),
  CONSTRAINT fk_portal_shared_patient
    FOREIGN KEY (tenant_id, patient_id) REFERENCES patients (tenant_id, id),
  CONSTRAINT fk_portal_shared_asset
    FOREIGN KEY (tenant_id, patient_id, asset_id) REFERENCES patient_assets (tenant_id, patient_id, id)
);

CREATE INDEX IF NOT EXISTS idx_portal_shared_patient
  ON portal_shared_records (tenant_id, patient_id, record_type, shared_with_patient);

CREATE TABLE IF NOT EXISTS portal_document_issuances (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         UUID NOT NULL REFERENCES tenants(id),
  patient_id        UUID NOT NULL,
  portal_account_id UUID NULL,
  shared_record_id  UUID NOT NULL,
  document_type     VARCHAR(32) NOT NULL CHECK (
    document_type IN ('CONSENT_PDF', 'RX_PDF', 'IRD_RECEIPT_PDF', 'SHARED_IMAGE')
  ),
  issuance_number   INTEGER NOT NULL CHECK (issuance_number >= 1),
  watermark_label   VARCHAR(32) NOT NULL CHECK (watermark_label IN ('ORIGINAL', 'COPY OF ORIGINAL')),
  issued_by_role    VARCHAR(32) NOT NULL,
  issued_at_utc     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, shared_record_id, issuance_number),
  CONSTRAINT fk_doc_issuance_patient
    FOREIGN KEY (tenant_id, patient_id) REFERENCES patients (tenant_id, id),
  CONSTRAINT fk_doc_issuance_account
    FOREIGN KEY (tenant_id, portal_account_id) REFERENCES portal_accounts (tenant_id, id),
  CONSTRAINT fk_doc_issuance_record
    FOREIGN KEY (tenant_id, shared_record_id) REFERENCES portal_shared_records (tenant_id, id)
);

DROP TRIGGER IF EXISTS trg_portal_document_issuances_immutable ON portal_document_issuances;
CREATE TRIGGER trg_portal_document_issuances_immutable
  BEFORE UPDATE OR DELETE ON portal_document_issuances
  FOR EACH ROW EXECUTE FUNCTION fn_reject_immutable_mutation();

-- ============================================================================
-- 6. Strict Row-Level Security (ENABLE + FORCE RLS) on All 9 Tenant-Scoped Tables
-- ============================================================================
DO $$
DECLARE
  tbl TEXT;
  p1_tables TEXT[] := ARRAY[
    'staging_qr_checkins',
    'daily_token_counters',
    'arrival_episodes',
    'portal_accounts',
    'portal_otp_challenges',
    'portal_sessions',
    'patient_access_grants',
    'patient_assets',
    'portal_shared_records',
    'portal_document_issuances'
  ];
BEGIN
  FOREACH tbl IN ARRAY p1_tables LOOP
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
