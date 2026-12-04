# DPMS V4.1 Disaster Recovery, WAL Archiving & External Reconciliation Runbook

Covers **US-P0-012** (`#19`), **FR-PLAT-05**, and **AT-PLAT-05** (`RPO < 5 min`, `RTO < 30 min`).

## 1. Continuous Backup Architecture
- **PostgreSQL 16 PITR / WAL Archiving** ([postgresql-wal.conf](postgresql-wal.conf)):
  - `wal_level = replica`, `archive_mode = on`, `archive_timeout = 240` (4 minutes, enforcing `< 5 min` RPO).
  - WAL segments and daily physical base backups ship encrypted (`AES-256` + KMS envelope keys) to private multi-AZ object storage (`S3` / `R2`) with object versioning and retention locks.
- **Object Storage (Logos, Clinical Imaging, Signed PDFs):**
  - Cross-region / multi-AZ bucket replication with immutable object versioning for issued fiscal/clinical renditions (`FR-PLAT-01`, `INTEGRATIONS.md §6`).
- **Cryptographic Key Custody:**
  - `JWT_ACCESS_SECRET`, `MFA_ENCRYPTION_KEY`, `OFFLINE_LEASE_SIGNING_SECRET`, and backup KMS keys are stored in cloud secret management with audited recovery custody — never in source control or beside ciphertext.

## 2. Daily Automated Restore Drill
- Executed daily at **02:00 Asia/Kathmandu** (`15 20 * * *` UTC) via [dr-drill.yml](../../.github/workflows/dr-drill.yml) and on every CI run via `npm run dr:drill` ([dr-drill.mjs](../../db/scripts/dr-drill.mjs)).
- Each drill verifies:
  1. **Encrypted Snapshot Integrity:** Captures critical table checksums, encrypts with AES-256-GCM, verifies tamper detection (auth-tag failure on modified ciphertext), decrypts, and confirms SHA-256 parity.
  2. **Clean Database Restore:** Creates an isolated ephemeral restore DB, applies all migrations and least-privilege `dpms_runtime` grants (`db/scripts/migrate.mjs`), and replays snapshot validation.
  3. **Security & RLS Parity:** Confirms every tenant-scoped table has `ENABLE + FORCE ROW LEVEL SECURITY`, `dpms_runtime` has **zero** access to control-plane tables (`platform_*`, `auth_rate_limits`, `tenants`, `tenant_licenses`, `license_versions`, `schema_migrations`), and append-only immutability triggers are active on `audit_events`, `license_versions`, and `tenant_settings_versions`.
  4. **RTO Budget:** Asserts total drill recovery time `< 30 minutes` (`1,800,000 ms`) and emits a structured JSON evidence report.

## 3. Post-Restore External Financial & Operational Reconciliation (V4.1 Expansion)
After any real PITR restore (where up to `< 5 minutes` of committed transactions near the failure window could diverge from external providers):
1. **Pause outbound workers** (BullMQ notification/payment dispatchers) until reconciliation finishes.
2. **Payment Gateways (Khalti / eSewa / Fonepay):** Pull provider settlement & transaction logs covering `[restore_timestamp - 15m, now]` and reconcile against `outbox_events` / payment receipts so no confirmed patient payment is lost or double-credited (`INTEGRATIONS.md §1`).
3. **IRD / CBMS Fiscal Reporting (when enabled under D02):** Reconcile issued invoice/credit sequence numbers and CBMS acknowledgement IDs against the restored ledger before resuming invoice issuance (`INTEGRATIONS.md §7`).
4. **Object Storage Parity:** Verify referenced `tenant_settings_versions.branding_json` and document object keys exist in S3/R2 and match stored SHA-256 checksums; release any stale `RESERVED` rows in `usage_reservations`.
5. **Audit & Postmortem:** Record the restore drill or incident outcome with operator identity, RTO/RPO measurements, and reconciliation sign-off.
