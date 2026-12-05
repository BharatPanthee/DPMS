-- DPMS V4.1 Phase 1 (R1) Migration 0005:
-- Event-Driven Parallel Multi-Channel Notification Dispatcher, Bounce Suppression & Provider Webhooks
-- Implements EPIC-P1-05 (#34), US-P1-008 (#35), US-P1-009 (#36) and
-- docs/v4.1/FRD.md (FR-COM-01, FR-COM-03) + INTEGRATIONS.md §§2–3 + DATA-MODEL.md §2.

BEGIN;

-- 1. Notification Enums
DO $$ BEGIN
  CREATE TYPE notification_channel_enum AS ENUM (
    'EMAIL',
    'SMS',
    'WHATSAPP_DEEPLINK',
    'VIBER_DEEPLINK'
  );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE notification_delivery_status_enum AS ENUM (
    'QUEUED',
    'PROVIDER_ACCEPTED',
    'DELIVERED',
    'FAILED',
    'BOUNCED',
    'SUPPRESSED',
    'MANUAL_SHARE',
    'UNKNOWN_OUTCOME'
  );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE notification_attempt_outcome_enum AS ENUM (
    'PROVIDER_ACCEPTED',
    'DELIVERED',
    'TRANSIENT_FAILURE',
    'PERMANENT_FAILURE',
    'BOUNCED',
    'TIMEOUT_UNKNOWN',
    'SUPPRESSED',
    'MANUAL_OFFERED'
  );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- 2. Per-Tenant Bounce / Complaint / Opt-Out Suppression List (FR-COM-01 / AT-COM-01)
CREATE TABLE IF NOT EXISTS notification_suppressions (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id              UUID NOT NULL REFERENCES tenants(id),
  channel                notification_channel_enum NOT NULL,
  normalized_destination VARCHAR(160) NOT NULL,
  reason_code            VARCHAR(32) NOT NULL CHECK (reason_code IN ('HARD_BOUNCE', 'COMPLAINT', 'UNSUBSCRIBED')),
  source_provider        VARCHAR(48) NOT NULL,
  suppressed_at_utc      TIMESTAMPTZ NOT NULL DEFAULT now(),
  cleared_at_utc         TIMESTAMPTZ NULL,
  cleared_by_id          UUID NULL,
  UNIQUE (tenant_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_notification_suppressions_active
  ON notification_suppressions (tenant_id, channel, normalized_destination)
  WHERE cleared_at_utc IS NULL;

-- 3. Durable Notification Intents (FR-COM-01 / INTEGRATIONS.md §2)
CREATE TABLE IF NOT EXISTS notification_intents (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          UUID NOT NULL REFERENCES tenants(id),
  branch_id          UUID NOT NULL,
  patient_id         UUID NOT NULL,
  source_event_type  VARCHAR(64) NOT NULL,
  source_entity_id   VARCHAR(128) NULL,
  category           VARCHAR(32) NOT NULL CHECK (
    category IN ('APPOINTMENT_REMINDERS', 'BILLING_RECEIPTS', 'CLINICAL_DOCUMENTS')
  ),
  template_key       VARCHAR(64) NOT NULL,
  template_version   SMALLINT NOT NULL DEFAULT 1 CHECK (template_version >= 1),
  locale             VARCHAR(8) NOT NULL DEFAULT 'en' CHECK (locale IN ('en', 'ne')),
  requested_channels TEXT[] NOT NULL CHECK (
    cardinality(requested_channels) >= 1
    AND requested_channels <@ ARRAY['EMAIL', 'SMS', 'WHATSAPP_DEEPLINK', 'VIBER_DEEPLINK']::text[]
  ),
  priority_class     VARCHAR(24) NOT NULL DEFAULT 'STANDARD' CHECK (
    priority_class IN ('CRITICAL_OTP', 'STANDARD')
  ),
  payload_json       JSONB NOT NULL DEFAULT '{}'::jsonb,
  ics_uid            VARCHAR(160) NULL,
  ics_sequence       INTEGER NULL CHECK (ics_sequence IS NULL OR ics_sequence >= 0),
  idempotency_key    VARCHAR(128) NOT NULL,
  created_by_id      UUID NULL,
  created_at_utc     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, idempotency_key),
  CONSTRAINT fk_notif_intents_branch
    FOREIGN KEY (tenant_id, branch_id) REFERENCES branches (tenant_id, id),
  CONSTRAINT fk_notif_intents_patient
    FOREIGN KEY (tenant_id, patient_id) REFERENCES patients (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_notif_intents_patient
  ON notification_intents (tenant_id, patient_id, created_at_utc DESC);

-- 4. Independent Per-Channel Delivery State Machine (FR-COM-01 & FR-COM-03)
-- Each channel executes and retries independently so a successful channel is NEVER resent if another fails.
CREATE TABLE IF NOT EXISTS notification_channel_deliveries (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id              UUID NOT NULL REFERENCES tenants(id),
  intent_id              UUID NOT NULL,
  channel                notification_channel_enum NOT NULL,
  status                 notification_delivery_status_enum NOT NULL DEFAULT 'QUEUED',
  recipient_patient_id   UUID NULL,
  destination_normalized VARCHAR(160) NULL,
  suppression_reason     TEXT NULL,
  provider_name          VARCHAR(48) NULL,
  provider_message_id    VARCHAR(160) NULL,
  sms_reservation_id     UUID NULL,
  billable_segments      SMALLINT NOT NULL DEFAULT 0 CHECK (billable_segments >= 0),
  attempt_count          SMALLINT NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts           SMALLINT NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 5),
  claim_token            UUID NULL,
  claimed_until_utc      TIMESTAMPTZ NULL,
  next_retry_at_utc      TIMESTAMPTZ NULL,
  last_error             TEXT NULL,
  deep_link_url          TEXT NULL,
  created_at_utc         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at_utc         TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, intent_id, channel),
  CONSTRAINT fk_notif_deliveries_intent
    FOREIGN KEY (tenant_id, intent_id) REFERENCES notification_intents (tenant_id, id),
  CONSTRAINT fk_notif_deliveries_recipient
    FOREIGN KEY (tenant_id, recipient_patient_id) REFERENCES patients (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_notif_deliveries_queued
  ON notification_channel_deliveries (tenant_id, status, next_retry_at_utc)
  WHERE status IN ('QUEUED', 'UNKNOWN_OUTCOME');

CREATE INDEX IF NOT EXISTS idx_notif_deliveries_provider_msg
  ON notification_channel_deliveries (tenant_id, provider_name, provider_message_id)
  WHERE provider_message_id IS NOT NULL;

-- 5. Append-Only Notification Attempt Log (Immutable Evidence Trail — FR-COM-03)
CREATE TABLE IF NOT EXISTS notification_attempts (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             UUID NOT NULL REFERENCES tenants(id),
  delivery_id           UUID NOT NULL,
  attempt_no            SMALLINT NOT NULL CHECK (attempt_no >= 1),
  provider_name         VARCHAR(48) NOT NULL,
  outcome               notification_attempt_outcome_enum NOT NULL,
  provider_message_id   VARCHAR(160) NULL,
  response_summary_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  occurred_at_utc       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CONSTRAINT fk_notif_attempts_delivery
    FOREIGN KEY (tenant_id, delivery_id) REFERENCES notification_channel_deliveries (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_notif_attempts_delivery
  ON notification_attempts (tenant_id, delivery_id, attempt_no);

DROP TRIGGER IF EXISTS trg_notification_attempts_immutable ON notification_attempts;
CREATE TRIGGER trg_notification_attempts_immutable
  BEFORE UPDATE OR DELETE ON notification_attempts
  FOR EACH ROW EXECUTE FUNCTION fn_reject_immutable_mutation();

-- 6. Deduplicated Provider Callback / Webhook Events (DATA-MODEL.md §2 / INTEGRATIONS.md §2)
CREATE TABLE IF NOT EXISTS provider_webhook_events (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES tenants(id),
  provider_name       VARCHAR(48) NOT NULL,
  provider_event_id   VARCHAR(160) NOT NULL,
  event_type          VARCHAR(48) NOT NULL,
  provider_message_id VARCHAR(160) NULL,
  payload_json        JSONB NOT NULL DEFAULT '{}'::jsonb,
  received_at_utc     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, provider_name, provider_event_id)
);

-- 7. Strict Row-Level Security (ENABLE + FORCE RLS) on All 5 Notification Tables
DO $$
DECLARE
  tbl TEXT;
  notif_tables TEXT[] := ARRAY[
    'notification_suppressions',
    'notification_intents',
    'notification_channel_deliveries',
    'notification_attempts',
    'provider_webhook_events'
  ];
BEGIN
  FOREACH tbl IN ARRAY notif_tables LOOP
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
