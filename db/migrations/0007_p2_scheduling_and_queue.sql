-- DPMS V4.1 Phase 2: Dual-Resource BS/AD Scheduling, Doctor Rosters, 2-Way Confirmation FSM,
-- Short-Notice Waitlist Recovery & Live 5-Stage Patient Workflow Board
-- Covers: PRD-P2-01..03, EPIC-P2-01..05, US-P2-001..010, FR-SCH-01..05, AT-SCH-01..05

CREATE EXTENSION IF NOT EXISTS btree_gist;

-- ---------------------------------------------------------------------------
-- 1. Physical Dental Chair Quota Trigger & Cleanup Buffer (US-P2-001 / FR-SCH-01)
-- ---------------------------------------------------------------------------
ALTER TABLE dental_chairs
  ADD COLUMN IF NOT EXISTS cleanup_buffer_minutes INTEGER NOT NULL DEFAULT 10
    CHECK (cleanup_buffer_minutes >= 0 AND cleanup_buffer_minutes <= 60),
  ADD COLUMN IF NOT EXISTS notes TEXT NULL;

CREATE OR REPLACE FUNCTION fn_enforce_chair_quota()
RETURNS TRIGGER AS $$
DECLARE
  v_max_chairs INTEGER;
  v_active_count INTEGER;
BEGIN
  IF NEW.is_active = TRUE AND (TG_OP = 'INSERT' OR COALESCE(OLD.is_active, FALSE) = FALSE) THEN
    SELECT max_dental_chairs
      INTO v_max_chairs
      FROM tenant_licenses
     WHERE tenant_id = NEW.tenant_id
       FOR UPDATE;

    IF v_max_chairs IS NULL THEN
      RAISE EXCEPTION 'LICENSE_MISSING: Tenant license not found for %', NEW.tenant_id;
    END IF;

    SELECT COUNT(*)::INTEGER
      INTO v_active_count
      FROM dental_chairs
     WHERE tenant_id = NEW.tenant_id
       AND is_active = TRUE
       AND id <> COALESCE(NEW.id, '00000000-0000-0000-0000-000000000000'::uuid);

    IF (v_active_count + 1) > v_max_chairs THEN
      RAISE EXCEPTION 'CHAIR_QUOTA_EXCEEDED: Tenant license allows % active dental chairs (current: %).',
        v_max_chairs, v_active_count;
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

DROP TRIGGER IF EXISTS trg_enforce_chair_quota ON dental_chairs;
CREATE TRIGGER trg_enforce_chair_quota
  BEFORE INSERT OR UPDATE ON dental_chairs
  FOR EACH ROW EXECUTE FUNCTION fn_enforce_chair_quota();

-- ---------------------------------------------------------------------------
-- 2. Doctor Shift Templates, Leaves/Holidays, Attendance & Specialist Contracts
--    (US-P2-002 / FR-SCH-01)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS doctor_shift_templates (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             UUID NOT NULL REFERENCES tenants(id),
  branch_id             UUID NOT NULL,
  staff_account_id      UUID NOT NULL,
  day_of_week           SMALLINT NOT NULL CHECK (day_of_week BETWEEN 0 AND 6), -- 0=Sun..6=Sat
  start_time_local      TIME NOT NULL,
  end_time_local        TIME NOT NULL,
  break_start_local     TIME NULL,
  break_end_local       TIME NULL,
  travel_buffer_minutes INTEGER NOT NULL DEFAULT 0 CHECK (travel_buffer_minutes >= 0 AND travel_buffer_minutes <= 120),
  is_active             BOOLEAN NOT NULL DEFAULT TRUE,
  created_at_utc        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at_utc        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (end_time_local > start_time_local),
  CHECK (
    (break_start_local IS NULL AND break_end_local IS NULL) OR
    (break_start_local IS NOT NULL AND break_end_local IS NOT NULL
      AND break_end_local > break_start_local
      AND break_start_local >= start_time_local
      AND break_end_local <= end_time_local)
  ),
  UNIQUE (tenant_id, branch_id, staff_account_id, day_of_week),
  CONSTRAINT fk_shift_branch
    FOREIGN KEY (tenant_id, branch_id) REFERENCES branches (tenant_id, id),
  CONSTRAINT fk_shift_staff
    FOREIGN KEY (tenant_id, staff_account_id) REFERENCES staff_accounts (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS doctor_leave_and_holidays (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES tenants(id),
  branch_id           UUID NULL,
  staff_account_id    UUID NULL,
  dental_chair_id     UUID NULL,
  block_type          VARCHAR(24) NOT NULL CHECK (
    block_type IN ('DOCTOR_LEAVE', 'CLINIC_HOLIDAY', 'CHAIR_MAINTENANCE')
  ),
  start_at_utc        TIMESTAMPTZ NOT NULL,
  end_at_utc          TIMESTAMPTZ NOT NULL,
  bs_date_formatted   VARCHAR(10) NOT NULL,
  reason              TEXT NOT NULL,
  created_by_staff_id UUID NULL,
  created_at_utc      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (end_at_utc > start_at_utc),
  CONSTRAINT fk_block_branch
    FOREIGN KEY (tenant_id, branch_id) REFERENCES branches (tenant_id, id),
  CONSTRAINT fk_block_staff
    FOREIGN KEY (tenant_id, staff_account_id) REFERENCES staff_accounts (tenant_id, id),
  CONSTRAINT fk_block_chair
    FOREIGN KEY (tenant_id, dental_chair_id) REFERENCES dental_chairs (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_leave_holidays_tenant_window
  ON doctor_leave_and_holidays (tenant_id, start_at_utc, end_at_utc);

CREATE TABLE IF NOT EXISTS staff_attendance_logs (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          UUID NOT NULL REFERENCES tenants(id),
  branch_id          UUID NOT NULL,
  staff_account_id   UUID NOT NULL,
  business_date_ad   DATE NOT NULL,
  bs_date_formatted  VARCHAR(10) NOT NULL,
  checked_in_at_utc  TIMESTAMPTZ NOT NULL DEFAULT now(),
  checked_out_at_utc TIMESTAMPTZ NULL,
  notes              TEXT NULL,
  created_at_utc     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (checked_out_at_utc IS NULL OR checked_out_at_utc >= checked_in_at_utc),
  CONSTRAINT fk_attendance_branch
    FOREIGN KEY (tenant_id, branch_id) REFERENCES branches (tenant_id, id),
  CONSTRAINT fk_attendance_staff
    FOREIGN KEY (tenant_id, staff_account_id) REFERENCES staff_accounts (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_attendance_tenant_date
  ON staff_attendance_logs (tenant_id, branch_id, business_date_ad);

CREATE TABLE IF NOT EXISTS specialist_contracts (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            UUID NOT NULL REFERENCES tenants(id),
  branch_id            UUID NOT NULL,
  staff_account_id     UUID NOT NULL,
  specialty            VARCHAR(80) NOT NULL,
  effective_from_ad    DATE NOT NULL,
  effective_to_ad      DATE NULL,
  schedule_summary     VARCHAR(160) NULL,
  commission_reference VARCHAR(120) NULL,
  is_active            BOOLEAN NOT NULL DEFAULT TRUE,
  created_at_utc       TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (effective_to_ad IS NULL OR effective_to_ad >= effective_from_ad),
  CONSTRAINT fk_contract_branch
    FOREIGN KEY (tenant_id, branch_id) REFERENCES branches (tenant_id, id),
  CONSTRAINT fk_contract_staff
    FOREIGN KEY (tenant_id, staff_account_id) REFERENCES staff_accounts (tenant_id, id)
);

-- ---------------------------------------------------------------------------
-- 3. Dual-Resource Appointments & 2-Way Confirmation FSM (US-P2-003..007)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS appointments (
  id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                UUID NOT NULL REFERENCES tenants(id),
  branch_id                UUID NOT NULL,
  patient_id               UUID NOT NULL,
  doctor_id                UUID NOT NULL,
  dental_chair_id          UUID NOT NULL,
  procedure_code           VARCHAR(48) NOT NULL DEFAULT 'CONSULT',
  procedure_label          VARCHAR(140) NOT NULL DEFAULT 'Dental Consultation',
  duration_minutes         INTEGER NOT NULL CHECK (duration_minutes >= 5 AND duration_minutes <= 480),
  cleanup_buffer_minutes   INTEGER NOT NULL DEFAULT 10 CHECK (cleanup_buffer_minutes >= 0 AND cleanup_buffer_minutes <= 60),
  start_at_utc             TIMESTAMPTZ NOT NULL,
  end_at_utc               TIMESTAMPTZ NOT NULL,
  chair_reserved_until_utc TIMESTAMPTZ NOT NULL,
  bs_date_formatted        VARCHAR(10) NOT NULL,
  -- Confirmation state machine (FR-SCH-02 / FR-SCH-03)
  confirm_status           VARCHAR(32) NOT NULL DEFAULT 'ACKNOWLEDGED_PENDING' CHECK (
    confirm_status IN (
      'SLOT_REQUESTED',
      'ACKNOWLEDGED_PENDING',
      'CONFIRMED_BY_PATIENT',
      'RESCHEDULE_REQUESTED',
      'UNCONFIRMED_AT_RISK',
      'RELEASED_TO_WAITLIST',
      'CANCELLED'
    )
  ),
  -- Separate attendance state machine (FR-SCH-03: confirmation never implies attendance)
  attendance_status        VARCHAR(24) NOT NULL DEFAULT 'SCHEDULED' CHECK (
    attendance_status IN ('SCHEDULED', 'ARRIVED', 'COMPLETED', 'NO_SHOW', 'CANCELLED')
  ),
  confirmed_channel        VARCHAR(24) NULL CHECK (
    confirmed_channel IS NULL OR confirmed_channel IN (
      'EMAIL_LINK', 'SMS_LINK', 'WHATSAPP_LINK', 'PORTAL', 'VERBAL_PHONE'
    )
  ),
  confirmed_at_utc         TIMESTAMPTZ NULL,
  confirmed_by_staff_id    UUID NULL,
  confirm_token_hash       VARCHAR(64) NULL,
  confirm_token_version    INTEGER NOT NULL DEFAULT 1,
  confirm_token_expires_at_utc TIMESTAMPTZ NULL,
  confirm_token_nonce      VARCHAR(64) NULL,
  t24_reminder_sent_at_utc TIMESTAMPTZ NULL,
  t4_at_risk_flagged_at_utc TIMESTAMPTZ NULL,
  cancel_or_release_reason TEXT NULL,
  series_id                UUID NULL,
  series_calendar          VARCHAR(8) NULL CHECK (series_calendar IS NULL OR series_calendar IN ('BS', 'AD')),
  notes                    TEXT NULL,
  created_by_staff_id      UUID NULL,
  created_at_utc           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at_utc           TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (end_at_utc > start_at_utc),
  CHECK (chair_reserved_until_utc >= end_at_utc),
  UNIQUE (tenant_id, id),
  CONSTRAINT fk_appt_branch
    FOREIGN KEY (tenant_id, branch_id) REFERENCES branches (tenant_id, id),
  CONSTRAINT fk_appt_patient
    FOREIGN KEY (tenant_id, patient_id) REFERENCES patients (tenant_id, id),
  CONSTRAINT fk_appt_doctor
    FOREIGN KEY (tenant_id, doctor_id) REFERENCES staff_accounts (tenant_id, id),
  CONSTRAINT fk_appt_chair
    FOREIGN KEY (tenant_id, dental_chair_id) REFERENCES dental_chairs (tenant_id, id),
  -- Atomic DB-level cross-branch Doctor overlap exclusion (only active held/confirmed reservations)
  CONSTRAINT ex_appt_doctor_overlap
    EXCLUDE USING gist (
      tenant_id WITH =,
      doctor_id WITH =,
      tstzrange(start_at_utc, end_at_utc, '[)') WITH &&
    ) WHERE (
      confirm_status IN ('ACKNOWLEDGED_PENDING', 'CONFIRMED_BY_PATIENT', 'UNCONFIRMED_AT_RISK')
      AND attendance_status NOT IN ('CANCELLED', 'NO_SHOW')
    ),
  -- Atomic DB-level Physical Dental Chair overlap exclusion (includes cleanup buffer interval!)
  CONSTRAINT ex_appt_chair_overlap
    EXCLUDE USING gist (
      tenant_id WITH =,
      dental_chair_id WITH =,
      tstzrange(start_at_utc, chair_reserved_until_utc, '[)') WITH &&
    ) WHERE (
      confirm_status IN ('ACKNOWLEDGED_PENDING', 'CONFIRMED_BY_PATIENT', 'UNCONFIRMED_AT_RISK')
      AND attendance_status NOT IN ('CANCELLED', 'NO_SHOW')
    )
);

CREATE INDEX IF NOT EXISTS idx_appointments_branch_window
  ON appointments (tenant_id, branch_id, start_at_utc, end_at_utc);
CREATE INDEX IF NOT EXISTS idx_appointments_confirm_status
  ON appointments (tenant_id, confirm_status, start_at_utc);
CREATE INDEX IF NOT EXISTS idx_appointments_token_hash
  ON appointments (confirm_token_hash)
  WHERE confirm_token_hash IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 4. Short-Notice Waitlist, Reschedule Follow-Up & Atomic Slot Recovery Offers
--    (US-P2-008 / FR-SCH-04)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS waitlist_entries (
  id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                UUID NOT NULL REFERENCES tenants(id),
  branch_id                UUID NOT NULL,
  patient_id               UUID NOT NULL,
  preferred_doctor_id      UUID NULL,
  procedure_label          VARCHAR(140) NOT NULL DEFAULT 'Dental Consultation',
  desired_duration_minutes INTEGER NOT NULL DEFAULT 30 CHECK (desired_duration_minutes >= 5 AND desired_duration_minutes <= 480),
  entry_source             VARCHAR(24) NOT NULL DEFAULT 'WAITLIST' CHECK (
    entry_source IN ('WAITLIST', 'RESCHEDULE_FOLLOWUP')
  ),
  source_appointment_id    UUID NULL,
  status                   VARCHAR(24) NOT NULL DEFAULT 'ACTIVE' CHECK (
    status IN ('ACTIVE', 'CLAIMED', 'EXPIRED', 'CANCELLED')
  ),
  notes                    TEXT NULL,
  created_at_utc           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at_utc           TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CONSTRAINT fk_waitlist_branch
    FOREIGN KEY (tenant_id, branch_id) REFERENCES branches (tenant_id, id),
  CONSTRAINT fk_waitlist_patient
    FOREIGN KEY (tenant_id, patient_id) REFERENCES patients (tenant_id, id),
  CONSTRAINT fk_waitlist_doctor
    FOREIGN KEY (tenant_id, preferred_doctor_id) REFERENCES staff_accounts (tenant_id, id),
  CONSTRAINT fk_waitlist_source_appt
    FOREIGN KEY (tenant_id, source_appointment_id) REFERENCES appointments (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS waitlist_slot_offers (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id               UUID NOT NULL REFERENCES tenants(id),
  branch_id               UUID NOT NULL,
  released_appointment_id UUID NOT NULL,
  doctor_id               UUID NOT NULL,
  dental_chair_id         UUID NOT NULL,
  start_at_utc            TIMESTAMPTZ NOT NULL,
  end_at_utc              TIMESTAMPTZ NOT NULL,
  bs_date_formatted       VARCHAR(10) NOT NULL,
  procedure_label         VARCHAR(140) NOT NULL,
  duration_minutes        INTEGER NOT NULL,
  waitlist_entry_id       UUID NOT NULL,
  patient_id              UUID NOT NULL,
  claim_token_hash        VARCHAR(64) NOT NULL UNIQUE,
  status                  VARCHAR(24) NOT NULL DEFAULT 'OPEN' CHECK (
    status IN ('OPEN', 'CLAIMED', 'SUPERSEDED', 'EXPIRED')
  ),
  expires_at_utc          TIMESTAMPTZ NOT NULL,
  claimed_appointment_id  UUID NULL,
  claimed_at_utc          TIMESTAMPTZ NULL,
  created_at_utc          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT fk_offer_branch
    FOREIGN KEY (tenant_id, branch_id) REFERENCES branches (tenant_id, id),
  CONSTRAINT fk_offer_released_appt
    FOREIGN KEY (tenant_id, released_appointment_id) REFERENCES appointments (tenant_id, id),
  CONSTRAINT fk_offer_waitlist_entry
    FOREIGN KEY (tenant_id, waitlist_entry_id) REFERENCES waitlist_entries (tenant_id, id),
  CONSTRAINT fk_offer_patient
    FOREIGN KEY (tenant_id, patient_id) REFERENCES patients (tenant_id, id),
  CONSTRAINT fk_offer_claimed_appt
    FOREIGN KEY (tenant_id, claimed_appointment_id) REFERENCES appointments (tenant_id, id)
);

-- Atomic guarantee: at most ONE claimant can ever win a released slot!
CREATE UNIQUE INDEX IF NOT EXISTS ux_waitlist_single_winner
  ON waitlist_slot_offers (tenant_id, released_appointment_id)
  WHERE status = 'CLAIMED';

-- ---------------------------------------------------------------------------
-- 5. Extend arrival_episodes for Full 5-Stage Workflow Board & Chair Assignment
--    (US-P2-009 & US-P2-010 / FR-SCH-05)
-- ---------------------------------------------------------------------------
ALTER TABLE arrival_episodes
  ADD COLUMN IF NOT EXISTS appointment_id UUID NULL,
  ADD COLUMN IF NOT EXISTS assigned_doctor_id UUID NULL,
  ADD COLUMN IF NOT EXISTS assigned_chair_id UUID NULL,
  ADD COLUMN IF NOT EXISTS chief_complaint TEXT NULL,
  ADD COLUMN IF NOT EXISTS overrun_conflict_alert BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS triage_at_utc TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS waiting_at_utc TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS in_chair_at_utc TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS checkout_ready_at_utc TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS checked_out_at_utc TIMESTAMPTZ NULL;

-- ---------------------------------------------------------------------------
-- 6. Strict Row-Level Security (RLS) on All New Phase 2 Tables
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'doctor_shift_templates',
    'doctor_leave_and_holidays',
    'staff_attendance_logs',
    'specialist_contracts',
    'appointments',
    'waitlist_entries',
    'waitlist_slot_offers'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I;', tbl || '_tenant_isolation', tbl);
    EXECUTE format(
      'CREATE POLICY %I ON %I USING (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid);',
      tbl || '_tenant_isolation',
      tbl
    );
  END LOOP;
END $$;
