-- DPMS V4.1 R0 Offline Draft Persistence (Migration 0003)
-- Stores server-persisted unsigned drafts replayed from offline PWA queues with
-- optimistic concurrency (`server_version`), author attribution, and strict FORCE RLS.

BEGIN;

CREATE TABLE IF NOT EXISTS offline_drafts (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          UUID NOT NULL REFERENCES tenants(id),
  branch_id          UUID NOT NULL,
  device_id          UUID NOT NULL,
  entity_type        VARCHAR(32) NOT NULL,
  entity_id          VARCHAR(128) NOT NULL,
  original_author_id UUID NOT NULL,
  last_mutation_uuid UUID NOT NULL,
  operation          VARCHAR(64) NOT NULL,
  schema_version     SMALLINT NOT NULL DEFAULT 1,
  server_version     INTEGER NOT NULL DEFAULT 1 CHECK (server_version >= 1),
  payload_json       JSONB NOT NULL,
  observed_at_local  VARCHAR(64) NOT NULL,
  created_at_utc     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at_utc     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, entity_type, entity_id),
  CONSTRAINT fk_offline_drafts_branch
    FOREIGN KEY (tenant_id, branch_id) REFERENCES branches (tenant_id, id),
  CONSTRAINT fk_offline_drafts_device
    FOREIGN KEY (tenant_id, device_id) REFERENCES registered_devices (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_offline_drafts_tenant_entity
  ON offline_drafts (tenant_id, entity_type, entity_id);

ALTER TABLE offline_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE offline_drafts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS offline_drafts_tenant_isolation ON offline_drafts;
CREATE POLICY offline_drafts_tenant_isolation ON offline_drafts
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

COMMIT;
