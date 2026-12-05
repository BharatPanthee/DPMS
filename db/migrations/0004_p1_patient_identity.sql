-- DPMS V4.1 Phase 1 (R1) Migration 0004:
-- Permanent OPD Identity, Auto-Aged Demographics, 5-Way Phonetic Search & Household Controls
-- Implements US-P1-001 (#22), US-P1-002 (#23), US-P1-003 (#25), US-P1-004 (#28), US-P1-005 (#29)
-- and docs/v4.1/FRD.md (FR-ID-01, FR-ID-02, FR-ID-03) + DATA-MODEL.md §§2–3, 6–7.

BEGIN;

-- 1. Enums for Patient Identity & Household Controls
DO $$ BEGIN
  CREATE TYPE patient_gender_enum AS ENUM ('MALE', 'FEMALE', 'OTHER', 'UNDISCLOSED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE age_unit_enum AS ENUM ('YEARS', 'MONTHS');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE medical_history_status_enum AS ENUM ('UNKNOWN', 'RECORDED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE patient_contact_type_enum AS ENUM ('PHONE', 'EMAIL');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE patient_identifier_type_enum AS ENUM ('NATIONAL_ID', 'CITIZENSHIP', 'STUDENT_ID', 'PASSPORT');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE patient_relationship_type_enum AS ENUM ('PARENT', 'CHILD', 'SPOUSE', 'GUARDIAN', 'DEPENDENT', 'SIBLING', 'OTHER');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- 2. Per-Tenant Atomic OPD Sequence Counters (FR-ID-01 / US-P1-001)
CREATE TABLE IF NOT EXISTS opd_counters (
  tenant_id      UUID NOT NULL REFERENCES tenants(id),
  bs_year        SMALLINT NOT NULL CHECK (bs_year BETWEEN 1975 AND 2100),
  last_seq       INTEGER NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
  updated_at_utc TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, bs_year)
);

-- 3. Patients Core Aggregate (Immutable OPD ID, Non-Unique Contacts, Phonetic & Trigram Indexes)
CREATE TABLE IF NOT EXISTS patients (
  id                        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                 UUID NOT NULL REFERENCES tenants(id),
  branch_id                 UUID NOT NULL,
  opd_id                    VARCHAR(40) NOT NULL,
  full_name_display         VARCHAR(180) NOT NULL,
  full_name_normalized      VARCHAR(180) NOT NULL,
  full_name_metaphone       VARCHAR(180) NOT NULL,
  gender                    patient_gender_enum NOT NULL,
  -- Exact DOB vs Estimated Age (DATA-MODEL.md §3 / US-P1-002)
  dob_ad                    DATE NULL,
  is_age_estimated          BOOLEAN NOT NULL DEFAULT FALSE,
  estimated_age_value       SMALLINT NULL CHECK (estimated_age_value IS NULL OR (estimated_age_value >= 0 AND estimated_age_value <= 130)),
  estimated_age_unit        age_unit_enum NULL,
  age_observed_on_ad        DATE NULL,
  estimated_birth_year_bs   SMALLINT NULL CHECK (estimated_birth_year_bs IS NULL OR estimated_birth_year_bs BETWEEN 1850 AND 2150),
  -- Non-unique searchable primary contacts (nullable; never unique per FR-ID-01)
  primary_phone_display     VARCHAR(32) NULL,
  primary_phone_normalized  VARCHAR(24) NULL,
  primary_email_display     VARCHAR(160) NULL,
  primary_email_normalized  VARCHAR(160) NULL,
  no_phone_confirmed        BOOLEAN NOT NULL DEFAULT FALSE,
  no_email_confirmed        BOOLEAN NOT NULL DEFAULT FALSE,
  -- Nepal structured address (incomplete address allowed per FR-ID-01)
  province                  VARCHAR(80) NULL,
  district                  VARCHAR(80) NULL,
  municipality              VARCHAR(120) NULL,
  ward_no                   SMALLINT NULL CHECK (ward_no IS NULL OR ward_no BETWEEN 1 AND 35),
  tole_display              VARCHAR(120) NULL,
  tole_normalized           VARCHAR(120) NULL,
  tole_metaphone            VARCHAR(120) NULL,
  -- Walk-in triage & medical-history status (FR-ID-01 / US-P1-004)
  medical_history_status    medical_history_status_enum NOT NULL DEFAULT 'UNKNOWN',
  triage_red_flags_json     JSONB NOT NULL DEFAULT '{}'::jsonb,
  initial_chief_complaint   TEXT NULL,
  initial_pain_score        SMALLINT NULL CHECK (initial_pain_score IS NULL OR initial_pain_score BETWEEN 0 AND 10),
  -- Method 5 lookup support (doctor + recent visit date)
  primary_doctor_id         UUID NULL,
  last_visit_date_ad        DATE NULL,
  duplicate_override_reason TEXT NULL,
  created_by_id             UUID NULL,
  version                   INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at_utc            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at_utc            TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, opd_id),
  CONSTRAINT fk_patients_branch
    FOREIGN KEY (tenant_id, branch_id) REFERENCES branches (tenant_id, id),
  CONSTRAINT chk_patients_dob_or_estimate
    CHECK (
      (is_age_estimated = FALSE AND dob_ad IS NOT NULL)
      OR (is_age_estimated = TRUE AND estimated_age_value IS NOT NULL AND estimated_age_unit IS NOT NULL AND age_observed_on_ad IS NOT NULL AND estimated_birth_year_bs IS NOT NULL)
    )
);

-- Exact & partial B-tree indexes (DATA-MODEL.md §7)
CREATE INDEX IF NOT EXISTS idx_patients_tenant_opd_upper
  ON patients (tenant_id, upper(opd_id));

CREATE INDEX IF NOT EXISTS idx_patients_tenant_phone
  ON patients (tenant_id, primary_phone_normalized)
  WHERE primary_phone_normalized IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_patients_tenant_email
  ON patients (tenant_id, primary_email_normalized)
  WHERE primary_email_normalized IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_patients_tenant_birth_year_bs
  ON patients (tenant_id, estimated_birth_year_bs)
  WHERE estimated_birth_year_bs IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_patients_tenant_doctor_visit
  ON patients (tenant_id, primary_doctor_id, last_visit_date_ad DESC)
  WHERE primary_doctor_id IS NOT NULL;

-- Trigram & phonetic GIN indexes for Nepali Romanized variants (pg_trgm installed in 0001)
CREATE INDEX IF NOT EXISTS idx_patients_name_trgm
  ON patients USING gin (full_name_normalized gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_patients_tole_trgm
  ON patients USING gin (tole_normalized gin_trgm_ops)
  WHERE tole_normalized IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_patients_name_metaphone_trgm
  ON patients USING gin (full_name_metaphone gin_trgm_ops);

-- 4. Non-Unique Searchable Patient Contacts (Multiple Phones/Emails per Patient)
CREATE TABLE IF NOT EXISTS patient_contacts (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        UUID NOT NULL REFERENCES tenants(id),
  patient_id       UUID NOT NULL,
  contact_type     patient_contact_type_enum NOT NULL,
  display_value    VARCHAR(160) NOT NULL,
  normalized_value VARCHAR(160) NOT NULL,
  is_primary       BOOLEAN NOT NULL DEFAULT FALSE,
  is_verified      BOOLEAN NOT NULL DEFAULT FALSE,
  verified_at_utc  TIMESTAMPTZ NULL,
  created_at_utc   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CONSTRAINT fk_patient_contacts_patient
    FOREIGN KEY (tenant_id, patient_id) REFERENCES patients (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_patient_contacts_lookup
  ON patient_contacts (tenant_id, contact_type, normalized_value);

CREATE INDEX IF NOT EXISTS idx_patient_contacts_patient
  ON patient_contacts (tenant_id, patient_id);

-- 5. Non-Unique Searchable Patient Identifiers (National ID / Citizenship / Student ID)
CREATE TABLE IF NOT EXISTS patient_identifiers (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        UUID NOT NULL REFERENCES tenants(id),
  patient_id       UUID NOT NULL,
  identifier_type  patient_identifier_type_enum NOT NULL,
  display_value    VARCHAR(96) NOT NULL,
  normalized_value VARCHAR(96) NOT NULL,
  created_at_utc   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CONSTRAINT fk_patient_identifiers_patient
    FOREIGN KEY (tenant_id, patient_id) REFERENCES patients (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_patient_identifiers_lookup
  ON patient_identifiers (tenant_id, normalized_value);

CREATE INDEX IF NOT EXISTS idx_patient_identifiers_patient
  ON patient_identifiers (tenant_id, patient_id);

-- 6. Append-Only Demographic Version History (FR-ID-01 / DATA-MODEL.md §2)
CREATE TABLE IF NOT EXISTS patient_demographic_versions (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        UUID NOT NULL REFERENCES tenants(id),
  patient_id       UUID NOT NULL,
  version          INTEGER NOT NULL CHECK (version >= 1),
  snapshot_json    JSONB NOT NULL,
  changed_by_id    UUID NULL,
  change_reason    TEXT NOT NULL,
  created_at_utc   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, patient_id, version),
  CONSTRAINT fk_patient_demo_versions_patient
    FOREIGN KEY (tenant_id, patient_id) REFERENCES patients (tenant_id, id)
);

-- 7. Household Relationships (Distinct from Communication & Clinical Access Grants — FR-ID-03)
CREATE TABLE IF NOT EXISTS patient_relationships (
  id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                UUID NOT NULL REFERENCES tenants(id),
  subject_patient_id       UUID NOT NULL,
  related_patient_id       UUID NOT NULL,
  relationship_type        patient_relationship_type_enum NOT NULL,
  is_financial_responsible BOOLEAN NOT NULL DEFAULT FALSE,
  effective_from_utc       TIMESTAMPTZ NOT NULL DEFAULT now(),
  effective_to_utc         TIMESTAMPTZ NULL,
  revoked_at_utc           TIMESTAMPTZ NULL,
  revoked_reason           TEXT NULL,
  created_by_id            UUID NULL,
  created_at_utc           TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CONSTRAINT chk_relationship_no_self_link
    CHECK (subject_patient_id <> related_patient_id),
  CONSTRAINT chk_relationship_effective_range
    CHECK (effective_to_utc IS NULL OR effective_to_utc > effective_from_utc),
  CONSTRAINT fk_relationship_subject
    FOREIGN KEY (tenant_id, subject_patient_id) REFERENCES patients (tenant_id, id),
  CONSTRAINT fk_relationship_related
    FOREIGN KEY (tenant_id, related_patient_id) REFERENCES patients (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_patient_relationships_subject
  ON patient_relationships (tenant_id, subject_patient_id)
  WHERE revoked_at_utc IS NULL;

CREATE INDEX IF NOT EXISTS idx_patient_relationships_related
  ON patient_relationships (tenant_id, related_patient_id)
  WHERE revoked_at_utc IS NULL;

-- 8. Explicit Scoped Communication Authorizations (FR-ID-03 / AT-ID-03)
-- Adult shared phones NEVER grant implicit clinical document routing; explicit, revocable
-- category-scoped authorization is required.
CREATE TABLE IF NOT EXISTS communication_authorizations (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            UUID NOT NULL REFERENCES tenants(id),
  patient_id           UUID NOT NULL,
  recipient_patient_id UUID NOT NULL,
  relationship_id      UUID NULL,
  allowed_categories   TEXT[] NOT NULL CHECK (
    cardinality(allowed_categories) >= 1
    AND allowed_categories <@ ARRAY['APPOINTMENT_REMINDERS', 'BILLING_RECEIPTS', 'CLINICAL_DOCUMENTS']::text[]
  ),
  allowed_channels     TEXT[] NOT NULL DEFAULT ARRAY['SMS', 'EMAIL']::text[] CHECK (
    cardinality(allowed_channels) >= 1
    AND allowed_channels <@ ARRAY['SMS', 'EMAIL']::text[]
  ),
  effective_from_utc   TIMESTAMPTZ NOT NULL DEFAULT now(),
  effective_to_utc     TIMESTAMPTZ NULL,
  revoked_at_utc       TIMESTAMPTZ NULL,
  revoked_reason       TEXT NULL,
  granted_by_id        UUID NULL,
  created_at_utc       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CONSTRAINT chk_comm_auth_no_self
    CHECK (patient_id <> recipient_patient_id),
  CONSTRAINT chk_comm_auth_effective_range
    CHECK (effective_to_utc IS NULL OR effective_to_utc > effective_from_utc),
  CONSTRAINT fk_comm_auth_patient
    FOREIGN KEY (tenant_id, patient_id) REFERENCES patients (tenant_id, id),
  CONSTRAINT fk_comm_auth_recipient
    FOREIGN KEY (tenant_id, recipient_patient_id) REFERENCES patients (tenant_id, id),
  CONSTRAINT fk_comm_auth_relationship
    FOREIGN KEY (tenant_id, relationship_id) REFERENCES patient_relationships (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_comm_auth_patient
  ON communication_authorizations (tenant_id, patient_id)
  WHERE revoked_at_utc IS NULL;

-- 9. Triggers: Immutable OPD ID on patients & Append-Only patient_demographic_versions
CREATE OR REPLACE FUNCTION fn_protect_patient_opd_immutable()
RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.opd_id IS DISTINCT FROM OLD.opd_id THEN
    RAISE EXCEPTION 'IMMUTABLE_OPD_ID: Patient opd_id % cannot be modified once issued.', OLD.opd_id;
  END IF;
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id THEN
    RAISE EXCEPTION 'IMMUTABLE_TENANT_ID: Patient tenant_id cannot be modified.';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_patients_opd_immutable ON patients;
CREATE TRIGGER trg_patients_opd_immutable
  BEFORE UPDATE ON patients
  FOR EACH ROW EXECUTE FUNCTION fn_protect_patient_opd_immutable();

DROP TRIGGER IF EXISTS trg_patient_demo_versions_immutable ON patient_demographic_versions;
CREATE TRIGGER trg_patient_demo_versions_immutable
  BEFORE UPDATE OR DELETE ON patient_demographic_versions
  FOR EACH ROW EXECUTE FUNCTION fn_reject_immutable_mutation();

-- 10. Strict Row-Level Security (ENABLE + FORCE RLS) on All 7 Phase 1 Patient Tables
DO $$
DECLARE
  tbl TEXT;
  p1_tenant_tables TEXT[] := ARRAY[
    'opd_counters',
    'patients',
    'patient_contacts',
    'patient_identifiers',
    'patient_demographic_versions',
    'patient_relationships',
    'communication_authorizations'
  ];
BEGIN
  FOREACH tbl IN ARRAY p1_tenant_tables LOOP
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
