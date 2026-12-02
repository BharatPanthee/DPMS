> **Historical V4 engineering source.** The [proposed V4.1 TRD](../v4.1/TRD.md) and [data contracts](../v4.1/DATA-MODEL.md) replace the partial schema and conflicting rules below when accepted. Do not treat this V4 DDL as a production migration.

# Technology Requirements Document (TRD): Unified Cloud Dental Practice Management System (Nepal Edition — V4)

**Document Version:** 4.0 (Engineering Implementation Baseline)  
**Target Audience:** Backend, Frontend, Database, QA, Security & DevOps Engineering Teams  
**Source Baselines:**
- [Functional Specification & Operational Use Cases V4 (PDF)](../../Unified%20Cloud%20Dental%20PMS%20%20Functional%20Specification%20%20Use%20CasesV4.pdf)
- [Technical Requirements Document V4 (PDF)](../../Unified%20Cloud%20Dental%20PMS%20%20Technical%20Requirements%20Document%20TRDV4.pdf)
- [Phase-Grouped PRDs, Epics & User Stories (Phases 0–5)](../product/README.md) · [GitHub Milestones](https://github.com/BharatPanthee/DPMS/milestones)

---

## 1. Executive Architecture & Technology Stack

The **Unified Cloud Dental Practice Management System (Nepal Edition)** is engineered as a **configurable multi-tenant, offline-tolerant cloud SaaS platform** tailored for single-chair neighborhood dental clinics and multi-branch polyclinics across Nepal.

Tenant isolation is enforced logically at the database engine layer via **PostgreSQL 16 Row-Level Security (RLS)** on `tenant_id` and segmented operationally by `branch_id`. Every tenant's active staff seat quota, physical chair/branch caps, consumable usage meters, and modular capabilities (`FEAT_*`) are governed in real time by a centralized **SaaS Control Plane** cached in Redis.

### 1.1 High-Level System Architecture

```mermaid
flowchart LR
    subgraph EDGE["Clinic Edge & Client Workstations"]
        PWA["Feature-Gated Clinic PWA<br/>(React 18, Next.js/Vite, Tailwind)<br/>Dexie.js IndexedDB • 2D FDI SVG • 4-Digit Kiosk PIN"]
        RVG["Local RVG Watched-Folder Bridge<br/>USB Sensor -> TWAIN Export -> WebP/DICOM"]
        PRINT["Tenant Print & Wall QR<br/>Per-Tenant Letterhead CSS • 80mm Thermal IRD"]
        PORTALS["Patient Portal & Zero-PII Lab Portal<br/>1-Tap Confirm (/confirm/:jwt) • OTP Auth"]
    end

    subgraph CORE["Multi-Tenant Cloud Core & Control Plane"]
        CP["SaaS Control Plane<br/>Seat Quota Guard • 11 FEAT_* Flags • Chair/Branch Limits"]
        API["API Gateway & Socket.io Hub<br/>Node.js 20 LTS (NestJS/Fastify, TS)<br/>@RequireFeature • @EnforceQuota • 7-Role RBAC • Zero-PII DTO"]
        PG["PostgreSQL 16 (Tenant RLS + Triggers)<br/>pg_trgm + dmetaphone • BS 1970-2100 • GiST Overlap<br/>Append-Only IRD Invoices/Credit Notes • Seat Lock Trigger"]
        REDIS["Redis 7 + BullMQ Workers<br/>O(1) Entitlement Cache (<1.5ms) • T-24h/T-4h Crons<br/>Parallel Notification Fan-Out • Usage Meters"]
        S3["AWS S3 / Cloudflare R2<br/>Encrypted RVG X-Rays, Photos, Consents, Rx & IRD PDFs"]
    end

    subgraph NEPAL["External Gateways (Nepal & Transactional)"]
        EMAIL["Parallel Email Dispatcher<br/>AWS SES / Resend SMTP<br/>RFC 5545 .ics + 1-Tap Confirm + PDFs"]
        SMS["Nepal SMS & Messaging<br/>Sparrow SMS / Aakash SMS<br/>wa.me / viber:// Deep Links + WA Cloud API"]
        QR["Nepal QR Payment Gateways<br/>Tier 1: Static QR + Ref/Photo Log<br/>Tier 2: Fonepay Socket & eSewa/Khalti Webhooks"]
    end

    PWA <--> API
    RVG --> PWA
    RVG --> API
    PRINT --- PWA
    PORTALS <--> API
    CP <--> PG
    CP <--> REDIS
    API <--> PG
    API <--> REDIS
    API <--> S3
    REDIS --> EMAIL
    REDIS --> SMS
    API <--> QR
```

### 1.2 Selected Technology Stack

| Architectural Layer | Selected Technology | Engineering Rationale & Capability Mapping |
| :--- | :--- | :--- |
| **SaaS Control Plane & Entitlement Engine** | NestJS Control Plane Module + Redis 7 Entitlement Cache + PostgreSQL Row-Lock Triggers | Enforces per-tenant active staff seat limits (e.g., 5 vs. 10 seats), flexible pool vs. per-role seat caps, branch/chair limits, 11 `FEAT_*` flags (`< 1.5 ms` P95), and clinic settings (`PAN/VAT`, letterhead offsets, SMS/SMTP branding). |
| **Clinic Web Application (Reception, Surgery, Owner)** | React 18 + Next.js / Vite (TypeScript), Tailwind CSS, Zustand + TanStack Query, Dexie.js (IndexedDB PWA) | Dynamic UI menu gating from tenant feature flags, 60 fps SVG 2D FDI odontogram (Adult/Child/Mixed), `< 80 ms` 4-digit Kiosk PIN context switching, and offline-tolerant IndexedDB caching during 2–15 min Nepal ISP drops. |
| **Patient Portal & External Lab Portal** | Next.js SSR / Edge Routes with Mobile/Email OTP & Scoped RBAC Guards | Public 1-tap visit confirmation landing pages (`/confirm/:token`), 24/7 family-linked patient records (0 staff seats), and strictly isolated Zero-PII portal for external dental labs. |
| **Backend API & Real-Time Gateway** | Node.js 20 LTS (NestJS / Fastify with TypeScript) + Socket.io WebSockets + OpenAPI 3.1 | Dual-layer `@RequireFeature()` + `@EnforceQuota()` + 7-Role RBAC guards, `ZeroPiiLabOrderDto` allowlist serialization, live Waiting Room Token Board updates, and RVG X-ray push. |
| **Primary Database & Phonetic Search** | PostgreSQL 16 (`pg_trgm`, `fuzzystrmatch`/`dmetaphone`, `pgcrypto`, `btree_gist`, RLS) | Sub-50 ms 5-Way Patient Lookup across Romanized Nepali spellings (`Baneshwor`/`Baneswor`, `Shrestha`/`Srestha`) + auto-aged BS birth-year range filter, GiST dual-resource overlap exclusion, and ACID IRD ledger triggers. |
| **Async Job Queue & Cron Scheduler** | Redis 7 + BullMQ Workers | Orchestrates parallel SMS/WhatsApp/Email fan-out (`< 5 s` SLA), RFC 5545 `.ics` generation, PDF generation, `T-24h` confirmation reminders, `T-4h` `UNCONFIRMED_AT_RISK` evaluators, and Baisakh 1 annual age-rollover jobs. |
| **Object Storage & Clinic Hardware Bridge** | AWS S3 / Cloudflare R2 + Chrome File System Access API / Local Folder Watcher | Watches local TWAIN/RVG sensor export directory (Woodpecker, Vatech, Carestream, Acteon), compresses images to lossless WebP/DICOM, enforces `storage_quota_gb`, and pushes images to the open tooth chart via WebSocket. |

---

## 2. Multi-Tenant SaaS Control Plane, Seat Licensing & Feature-Flag Engine

### 2.1 Tenant Isolation Strategy
- **Shared Database, Row-Level Security (RLS) Isolation:** Every tenant-scoped table contains `tenant_id UUID NOT NULL`. Every authenticated request sets the PostgreSQL transaction-local GUC `SET LOCAL app.tenant_id = '<uuid>';` inside a middleware-wrapped transaction/connection context.
- **Operational Segmentation:** Polyclinic workflows (cash drawers, physical dental chairs, inventory warehouses, print offsets, sequential IRD invoice counters) are further scoped by `branch_id UUID NOT NULL`.
- **Super-Admin Control Plane Isolation:** `SAAS_SUPER_ADMIN` manages tenant provisioning, seat quotas, and feature flags with **zero access to unencrypted clinical PII** unless explicitly granted a time-boxed, audited support token.

### 2.2 Per-Tenant Seat Quotas & Resource Entitlements (Hard Enforcement)
1. **Named Active Staff Seat License (`max_active_users`):**
   - **Counts toward quota:** `users.is_active = TRUE AND role IN ('RECEPTIONIST', 'HYGIENIST', 'DENTIST_SPECIALIST', 'CLINIC_OWNER_ADMIN')`.
   - **Excluded from staff seat quota:**
     - `PATIENT_PORTAL` accounts (unlimited free access).
     - `EXTERNAL_LAB_PARTNER` accounts (governed separately by `max_external_lab_partners`).
     - Deactivated/historical staff (`users.is_active = FALSE`), freeing the seat immediately while preserving immutable audit history on clinical encounters, prescriptions, and IRD invoices.
   - **Allocation Modes:**
     - **Flexible Pool Mode (`role_seat_limits IS NULL` or empty):** Enforces total `max_active_users` across any role mix (e.g., `1 Owner + 2 Receptionists + 2 Dentists = 5`).
     - **Per-Role Seat Cap Mode (`role_seat_limits` JSONB set):** Enforces both total `max_active_users` AND individual role maximums (e.g., `{"CLINIC_OWNER_ADMIN":1,"RECEPTIONIST":2,"DENTIST_SPECIALIST":2,"HYGIENIST":0}`).
2. **Physical Infrastructure Quotas:** `max_dental_chairs` (caps active bookable chairs on Dual-Resource Calendar) and `max_branches` (caps active branches).
3. **Consumable Usage Meters:** `storage_quota_gb` (S3/R2 imaging + attachments) and `monthly_sms_credits` (Sparrow/Aakash outbound SMS; parallel Email & `wa.me`/`viber://` deep links are unmetered).

### 2.3 Granular Per-Tenant Feature-Flag Matrix (`feature_flags` JSONB)

Cached in Redis at `tenant:entitlements:{tenant_id}` and invalidated in `< 1 second` via Redis Pub/Sub whenever `PUT /api/v1/admin/tenants/:id/license` executes.

| Feature Flag Key | Gated Capability & API Scope | Starter (e.g., 5-Seat Clinic) | Polyclinic Pro (e.g., 10-Seat) | Target Phase |
| :--- | :--- | :---: | :---: | :---: |
| `FEAT_CORE_PMS_5WAY_LOOKUP` | 5-Way Phonetic Lookup, OPD ID, BS/AD Calendar, Token Queue, 2D FDI Chart, 1-Click Rx, Stage 1/2 Cash & Static QR Billing | **ENABLED** (Base) | **ENABLED** (Base) | Phases 0–4 |
| `FEAT_2WAY_VISIT_CONFIRM` | 2-Way Visit Ack & 1-Tap Confirm FSM + `T-24h`/`T-4h` At-Risk Waitlist Recovery | **ENABLED** | **ENABLED** | Phase 2 |
| `FEAT_PARALLEL_EMAIL_ENGINE` | Automatic Parallel Email Dispatch (`.ics`, confirm buttons, signed consents, Rx & IRD PDFs) | **ENABLED** | **ENABLED** | Phases 1–4 |
| `FEAT_WALL_QR_SELF_CHECKIN` | Lobby Wall QR Standee Self-Check-In & Reception Approval Staging Queue | Configurable Add-On | **ENABLED** | Phase 1 |
| `FEAT_CLIENT_PATIENT_PORTAL` | 24/7 Patient & Family Guardian Portal via Mobile/Email OTP | Configurable Add-On | **ENABLED** | Phase 1 |
| `FEAT_RVG_FOLDER_BRIDGE` | Local Surgery PC Watched-Folder RVG X-Ray Auto-Compression & WebSocket Push | **ENABLED** | **ENABLED** | Phase 3 |
| `FEAT_EXTERNAL_LAB_PORTAL` | Zero-PII External Dental Lab Partner Portal, CAD Previews & Digital Lab Invoices | Disabled / Add-On | **ENABLED** | Phase 5 |
| `FEAT_SPECIALIST_COMMISSIONS` | Visiting Specialist Contracts, Lab-Cost Reserve Escrow, GRN True-Up & Payout Sheets | Disabled / Add-On | **ENABLED** | Phase 5 |
| `FEAT_FIFO_INVENTORY_PO_GRN` | Supplier PO/GRN, Batch Expiry, Chairside BOM + Wastage Deduction & FIFO Valuation | Disabled / Add-On | **ENABLED** | Phase 5 |
| `FEAT_DYNAMIC_QR_WEBHOOKS` | Tier 2 Dynamic Merchant QR APIs (Fonepay WebSocket / eSewa / Khalti webhooks) | Tier 1 Static Only | **ENABLED** | Phase 4 |
| `FEAT_MULTI_BRANCH_ROLLUP` | Multi-Branch Warehouses, Inter-Branch Stock Transfers & Owner Roll-Up BI | Disabled (1 Branch) | **ENABLED** | Phase 5 |

### 2.4 Per-Tenant Clinic Configuration (`tenants.tenant_settings` JSONB)
```json
{
  "opd_prefix": "OPD",
  "calendar_primary_mode": "BS_PRIMARY_DUAL",
  "default_slot_minutes": 20,
  "legal_name": "Smile Care Dental Clinic Pvt. Ltd.",
  "branding": {
    "logo_s3_key": "tenants/7f3c.../branding/logo-print.png",
    "logo_web_url": "https://cdn.dpms.np/tenants/7f3c.../branding/logo-web.webp",
    "logo_thermal_mono_s3_key": "tenants/7f3c.../branding/logo-thermal-mono.png",
    "primary_color_hex": "#0F4C81"
  },
  "ird_pan_vat_number": "601234567",
  "tax_mode": "PAN_EXEMPT",
  "receipt_paper_size": "80MM_THERMAL",
  "rx_print_mode": "PREPRINTED_LETTERHEAD_OVERLAY",
  "letterhead_offsets_by_branch": {
    "default": { "top_margin_mm": 38, "bottom_margin_mm": 22 }
  },
  "sms_sender_id": "SMILECARE",
  "reply_to_email": "care@smilecare.com.np",
  "confirm_reminder_lead_hours": 24,
  "unconfirmed_at_risk_cutoff_hours": 4
}
```
*Multi-branch logo overrides:* Optional `branches.branch_config.branding` overrides tenant defaults per branch; all documents and portals fall back to `tenants.tenant_settings.branding` when unset.

### 2.5 Runtime Entitlement Guard & Atomic Seat Enforcement
```typescript
// NestJS Guard: @RequireFeature('FEAT_EXTERNAL_LAB_PORTAL')
async canActivate(context: ExecutionContext): Promise<boolean> {
  const requiredFlag = this.reflector.get<string>('feature_flag', context.getHandler());
  const req = context.switchToHttp().getRequest();
  const key = `tenant:entitlements:${req.user.tenant_id}`;
  const entitlements = await this.redisCache.getOrHydrate(key, () =>
    this.licenseRepo.findByTenantId(req.user.tenant_id)
  ); // O(1) Redis lookup: P95 < 1.5 ms

  if (!entitlements || entitlements.license_status !== 'ACTIVE' || !entitlements.feature_flags?.[requiredFlag]) {
    throw new ForbiddenException({
      code: 'FEATURE_DISABLED',
      message: `Feature ${requiredFlag} is not enabled for your clinic subscription.`,
    });
  }
  return true;
}
```

---

## 3. Security, 7-Role RBAC & Shared Chairside Kiosk Fast-PIN Protocol

### 3.1 Authentication & Credential Standards
- **Password Hashing:** Argon2id (`memoryCost: 65536`, `timeCost: 3`, `parallelism: 1`).
- **Mandatory MFA:** TOTP (RFC 6238) or verified SMS/Email OTP required for `CLINIC_OWNER_ADMIN` and `SAAS_SUPER_ADMIN`, and required when binding a shared surgery workstation.
- **Session Tokens:** Short-lived access JWTs (`RS256` / `ES256`) carrying `{ sub, tenant_id, branch_id, role, jti }` + rotating HTTP-only refresh tokens; immediate revocation via Redis blocklist when `users.is_active` becomes `FALSE`.
- **Patient Portal Auth:** Passwordless 6-digit OTP via SMS or Email (`5 min` TTL, max 5 attempts, rate-limited per IP and target contact).

### 3.2 Dual-Token Shared Surgery Workstation Kiosk Protocol (Rule 5.1.13)

```mermaid
sequenceDiagram
    actor Owner as Clinic Owner (MFA)
    actor Hyg as Dental Hygienist
    actor Dent as General Dentist
    participant PWA as Surgery Monitor PWA
    participant API as Backend Auth API
    participant DB as PostgreSQL (Audit + Users)

    Owner->>API: POST /api/v1/auth/workstation/bind (MFA verified)
    API-->>PWA: Set HTTP-only Workstation_Device_JWT (30d, tenant+branch+chair)
    Hyg->>PWA: Enters 4-Digit Quick PIN (e.g., 1420)
    PWA->>API: POST /api/v1/auth/kiosk-switch {pin, encounter_id} + Device Cookie
    API->>DB: Verify Argon2id PIN hash (active branch clinician) & log KIOSK_CONTEXT_SWITCH
    API-->>PWA: Active_Clinician_JWT (Hygienist, 15m idle TTL)
    Note over Hyg,PWA: Hygienist records BPE & 6-pt Perio, clicks "Chairside Handoff"
    Dent->>PWA: Taps personal 4-Digit Quick PIN (e.g., 4829)
    PWA->>API: POST /api/v1/auth/kiosk-switch {pin, encounter_id} + Device Cookie
    API->>DB: Verify Argon2id PIN hash & log KIOSK_CONTEXT_SWITCH
    API-->>PWA: Active_Clinician_JWT (Dentist, < 80 ms context swap)
    Note over Dent,PWA: React tree stays mounted (unsaved odontogram/vitals preserved);<br/>all subsequent charting & Rx sign-offs attributed to Dentist
```

- **PIN Uniqueness:** 4-digit numeric PIN unique per `(tenant_id, branch_id)`, stored exclusively as an Argon2id hash in `users.kiosk_pin_hash`.
- **Idle & Brute-Force Protection:** `Active_Clinician_JWT` expires after 15 minutes of inactivity (sliding renewal on pointer/keyboard activity). `5` consecutive failed PIN attempts lock the workstation PIN pad for `120 seconds` and require full password authentication to reset.

### 3.3 Seven-Role RBAC & Zero-PII Lab Serializer
Every endpoint enforces `@RequireRoles(...)` in addition to `@RequireFeature(...)`:

| Role Enum | Seat Impact | Access Scope |
| :--- | :--- | :--- |
| `SAAS_SUPER_ADMIN` | Platform (0 clinic seats) | Provision tenants, quotas, feature flags; zero unencrypted clinical PII access. |
| `CLINIC_OWNER_ADMIN` | 1 Active Staff Seat | Full clinic config, staff seat management, IRD Credit Note approval, Stage 2 bank verification, EOD ledger lock, specialist commissions, BI, audit logs. |
| `DENTIST_SPECIALIST` | 1 Active Staff Seat | 4-digit PIN switch, full Adult/Child/Mixed FDI + Perio charting, encounters, RVG, lab orders, BOM wastage tap, Rx authoring/signing, own commission statements. |
| `HYGIENIST` | 1 Active Staff Seat | 4-digit PIN switch, vitals, Perio/BPE/scaling charting, chairside handoff, queue hygiene fees, view-only Rx, own summary. |
| `RECEPTIONIST` | 1 Active Staff Seat | 5-Way lookup, walk-in intake, Wall QR staging approval, BS/AD scheduling, 2-way ack/verbal confirm, token queue, Proforma/Final IRD billing, Stage 1 EOD count, lab delivery verification. |
| `PATIENT_PORTAL` | Unlimited (0 seats) | Self & linked dependent view/confirm appointments, treatment plans, consents, Rx PDFs, receipts, clinician-shared X-rays, edit own email. |
| `EXTERNAL_LAB_PARTNER` | Lab Partner Quota (0 staff seats) | Strictly scoped by `WHERE tenant_id = $tenant_id AND lab_vendor_id = current_user.lab_vendor_id`; serialized via `ZeroPiiLabOrderDto` ONLY. |

**Strict `ZeroPiiLabOrderDto` Allowlist (TRD Section 3.2):**
Permitted fields ONLY: `lab_order_id`, `clinic_name`, `opd_id`, `patient_age_years`, `patient_gender`, `doctor_name`, `fdi_tooth_numbers`, `prosthesis_type`, `shade_code`, `margin_bite_notes`, `clinical_attachment_urls`, `status`, `expected_delivery_at_utc`, `lab_invoice_npr`.  
*Never joined or serialized:* `full_name`, `phone_primary`, `email`, `tole_neighborhood`, `medical_red_flags`, `guardian_patient_id`.

---

## 4. Relational Database Schema & DDL Specification (PostgreSQL 16)

### 4.1 Required PostgreSQL Extensions
```sql
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS fuzzystrmatch;
CREATE EXTENSION IF NOT EXISTS btree_gist;
```

### 4.2 Core DDL — Control Plane, Users & Audit (Phase 0)
```sql
CREATE TYPE user_role_enum AS ENUM (
  'SAAS_SUPER_ADMIN',
  'CLINIC_OWNER_ADMIN',
  'DENTIST_SPECIALIST',
  'HYGIENIST',
  'RECEPTIONIST',
  'PATIENT_PORTAL',
  'EXTERNAL_LAB_PARTNER'
);

CREATE TABLE tenants (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug            VARCHAR(64) UNIQUE NOT NULL,
  name            VARCHAR(160) NOT NULL,
  tenant_settings JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at_utc  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE tenant_licenses (
  tenant_id                 UUID PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  plan_tier                 VARCHAR(32) NOT NULL DEFAULT 'CLINIC_STARTER',
  license_status            VARCHAR(24) NOT NULL DEFAULT 'ACTIVE',
  max_active_users          SMALLINT NOT NULL CHECK (max_active_users >= 1),
  role_seat_limits          JSONB NULL, -- Optional per-role caps; NULL = Flexible Pool Mode
  max_branches              SMALLINT NOT NULL DEFAULT 1 CHECK (max_branches >= 1),
  max_dental_chairs         SMALLINT NOT NULL DEFAULT 2 CHECK (max_dental_chairs >= 1),
  max_external_lab_partners SMALLINT NOT NULL DEFAULT 3 CHECK (max_external_lab_partners >= 0),
  storage_quota_gb          NUMERIC(10,2) NOT NULL DEFAULT 25.00,
  storage_used_bytes        BIGINT NOT NULL DEFAULT 0,
  monthly_sms_credits       INTEGER NOT NULL DEFAULT 1000,
  monthly_sms_used          INTEGER NOT NULL DEFAULT 0,
  feature_flags             JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at_utc            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE branches (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      UUID NOT NULL REFERENCES tenants(id),
  name           VARCHAR(120) NOT NULL,
  code           VARCHAR(24) NOT NULL,
  address        TEXT,
  branch_config  JSONB NOT NULL DEFAULT '{}'::jsonb,
  is_active      BOOLEAN NOT NULL DEFAULT TRUE,
  created_at_utc TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, code)
);

CREATE TABLE dental_chairs (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID NOT NULL REFERENCES tenants(id),
  branch_id   UUID NOT NULL REFERENCES branches(id),
  chair_label VARCHAR(48) NOT NULL,
  is_active   BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE users (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      UUID NOT NULL REFERENCES tenants(id),
  branch_id      UUID NULL REFERENCES branches(id),
  lab_vendor_id  UUID NULL,
  full_name      VARCHAR(140) NOT NULL,
  email          VARCHAR(160) NOT NULL,
  phone          VARCHAR(20),
  password_hash  VARCHAR(255) NOT NULL,
  mfa_secret_enc TEXT NULL,
  mfa_enabled    BOOLEAN NOT NULL DEFAULT FALSE,
  role           user_role_enum NOT NULL,
  kiosk_pin_hash VARCHAR(128) NULL,
  is_active      BOOLEAN NOT NULL DEFAULT TRUE,
  created_at_utc TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, lower(email))
);

CREATE TABLE audit_logs (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      UUID NOT NULL REFERENCES tenants(id),
  branch_id      UUID NULL REFERENCES branches(id),
  actor_user_id  UUID NULL REFERENCES users(id),
  action_type    VARCHAR(64) NOT NULL,
  entity_type    VARCHAR(64) NOT NULL,
  entity_id      UUID NULL,
  before_json    JSONB NULL,
  after_json     JSONB NULL,
  ip_address     INET NULL,
  created_at_utc TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

### 4.3 Atomic Seat-Quota Trigger & RLS Template (Phase 0)
```sql
CREATE OR REPLACE FUNCTION fn_enforce_active_seat_quota()
RETURNS TRIGGER AS $$
DECLARE
  v_max_seats       SMALLINT;
  v_role_caps       JSONB;
  v_role_cap        INTEGER;
  v_current_active  INTEGER;
  v_current_role    INTEGER;
BEGIN
  IF NEW.is_active = TRUE AND NEW.role IN ('RECEPTIONIST', 'HYGIENIST', 'DENTIST_SPECIALIST', 'CLINIC_OWNER_ADMIN') THEN
    -- Acquire row-level lock on parent tenant_licenses to prevent concurrent over-allocation
    SELECT max_active_users, role_seat_limits
      INTO v_max_seats, v_role_caps
      FROM tenant_licenses
     WHERE tenant_id = NEW.tenant_id
       FOR UPDATE;

    SELECT COUNT(*) INTO v_current_active
      FROM users
     WHERE tenant_id = NEW.tenant_id
       AND is_active = TRUE
       AND role IN ('RECEPTIONIST', 'HYGIENIST', 'DENTIST_SPECIALIST', 'CLINIC_OWNER_ADMIN')
       AND id <> COALESCE(NEW.id, '00000000-0000-0000-0000-000000000000'::uuid);

    IF v_current_active >= v_max_seats THEN
      RAISE EXCEPTION 'SEAT_QUOTA_EXCEEDED: Tenant license allows % active staff users (current: %).',
        v_max_seats, v_current_active;
    END IF;

    -- Optional Per-Role Seat Cap Mode enforcement
    IF v_role_caps IS NOT NULL AND v_role_caps ? NEW.role::text THEN
      v_role_cap := (v_role_caps ->> NEW.role::text)::integer;
      SELECT COUNT(*) INTO v_current_role
        FROM users
       WHERE tenant_id = NEW.tenant_id
         AND is_active = TRUE
         AND role = NEW.role
         AND id <> COALESCE(NEW.id, '00000000-0000-0000-0000-000000000000'::uuid);

      IF v_current_role >= v_role_cap THEN
        RAISE EXCEPTION 'ROLE_SEAT_QUOTA_EXCEEDED: Role % allows % active users (current: %).',
          NEW.role, v_role_cap, v_current_role;
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_enforce_active_seat_quota
BEFORE INSERT OR UPDATE OF is_active, role ON users
FOR EACH ROW EXECUTE FUNCTION fn_enforce_active_seat_quota();

-- Apply RLS to every tenant-scoped table:
-- ALTER TABLE <table_name> ENABLE ROW LEVEL SECURITY;
-- CREATE POLICY tenant_isolation ON <table_name>
--   USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
--   WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);
```

### 4.4 Patients, 5-Way Phonetic Lookup & Wall QR Staging (Phase 1)
```sql
CREATE TABLE patients (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id               UUID NOT NULL REFERENCES tenants(id),
  opd_id                  VARCHAR(24) NOT NULL,
  full_name               VARCHAR(140) NOT NULL,
  phonetic_name_code      VARCHAR(32) GENERATED ALWAYS AS (dmetaphone(full_name)) STORED,
  gender                  VARCHAR(16) NOT NULL,
  phone_primary           VARCHAR(20) NULL,
  email                   VARCHAR(160) NULL,
  dob_ad                  DATE NULL,
  estimated_bs_birth_year SMALLINT NOT NULL,
  is_age_estimated        BOOLEAN NOT NULL DEFAULT FALSE,
  province                VARCHAR(64),
  district                VARCHAR(64),
  municipality            VARCHAR(96),
  ward_no                 SMALLINT,
  tole_neighborhood       VARCHAR(120) NOT NULL,
  phonetic_tole_code      VARCHAR(32) GENERATED ALWAYS AS (dmetaphone(tole_neighborhood)) STORED,
  national_or_student_id  VARCHAR(64) NULL,
  guardian_patient_id     UUID NULL REFERENCES patients(id),
  guardian_relationship   VARCHAR(32) NULL,
  medical_red_flags       JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at_utc          TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, opd_id)
);

CREATE INDEX idx_patients_name_trgm ON patients USING GIN (full_name gin_trgm_ops);
CREATE INDEX idx_patients_tole_trgm ON patients USING GIN (tole_neighborhood gin_trgm_ops);
CREATE INDEX idx_patients_phonetic_age ON patients (tenant_id, estimated_bs_birth_year, phonetic_name_code, phonetic_tole_code);
CREATE INDEX idx_patients_phone ON patients (tenant_id, phone_primary) WHERE phone_primary IS NOT NULL;
CREATE INDEX idx_patients_email ON patients (tenant_id, lower(email)) WHERE email IS NOT NULL;
CREATE INDEX idx_patients_guardian ON patients (tenant_id, guardian_patient_id) WHERE guardian_patient_id IS NOT NULL;

CREATE TABLE staging_qr_checkins (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             UUID NOT NULL REFERENCES tenants(id),
  branch_id             UUID NOT NULL REFERENCES branches(id),
  submitted_payload     JSONB NOT NULL,
  matched_patient_id    UUID NULL REFERENCES patients(id),
  status                VARCHAR(24) NOT NULL DEFAULT 'PENDING_APPROVAL', -- APPROVED | MERGED | REJECTED
  reviewed_by_user_id   UUID NULL REFERENCES users(id),
  created_at_utc        TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

### 4.5 Dual-Resource Scheduling, 2-Way Confirmation & Live Token Queue (Phase 2)
```sql
CREATE TYPE appt_confirm_status AS ENUM (
  'SLOT_REQUESTED',
  'ACKNOWLEDGED_PENDING',
  'CONFIRMED_BY_PATIENT',
  'RESCHEDULE_REQUESTED',
  'UNCONFIRMED_AT_RISK',
  'RELEASED_TO_WAITLIST',
  'CANCELLED'
);

CREATE TYPE queue_stage_enum AS ENUM (
  'ARRIVED',
  'TRIAGE',
  'WAITING',
  'IN_CHAIR',
  'READY_FOR_CHECKOUT',
  'CHECKED_OUT'
);

CREATE TABLE appointments (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             UUID NOT NULL REFERENCES tenants(id),
  branch_id             UUID NOT NULL REFERENCES branches(id),
  patient_id            UUID NOT NULL REFERENCES patients(id),
  doctor_id             UUID NOT NULL REFERENCES users(id),
  dental_chair_id       UUID NOT NULL REFERENCES dental_chairs(id),
  treatment_package_id  UUID NULL,
  start_at_utc          TIMESTAMPTZ NOT NULL,
  end_at_utc            TIMESTAMPTZ NOT NULL,
  bs_date_formatted     CHAR(10) NOT NULL, -- e.g. '2083-01-15'
  confirm_status        appt_confirm_status NOT NULL DEFAULT 'ACKNOWLEDGED_PENDING',
  confirmed_channel     VARCHAR(24) NULL,  -- EMAIL_LINK | SMS_LINK | WHATSAPP_LINK | PORTAL | VERBAL_PHONE
  confirmed_at_utc      TIMESTAMPTZ NULL,
  confirm_token_hash    VARCHAR(64) NULL,
  lab_case_ready_badge  BOOLEAN NOT NULL DEFAULT FALSE,
  created_at_utc        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (end_at_utc > start_at_utc),
  -- Atomic DB-level dual-resource overlap protection for active slots
  EXCLUDE USING gist (
    tenant_id WITH =,
    doctor_id WITH =,
    tstzrange(start_at_utc, end_at_utc, '[)') WITH &&
  ) WHERE (confirm_status NOT IN ('CANCELLED', 'RELEASED_TO_WAITLIST')),
  EXCLUDE USING gist (
    tenant_id WITH =,
    dental_chair_id WITH =,
    tstzrange(start_at_utc, end_at_utc, '[)') WITH &&
  ) WHERE (confirm_status NOT IN ('CANCELLED', 'RELEASED_TO_WAITLIST'))
);

CREATE TABLE queue_tokens (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             UUID NOT NULL REFERENCES tenants(id),
  branch_id             UUID NOT NULL REFERENCES branches(id),
  patient_id            UUID NOT NULL REFERENCES patients(id),
  appointment_id        UUID NULL REFERENCES appointments(id),
  token_number          VARCHAR(16) NOT NULL,
  queue_stage           queue_stage_enum NOT NULL DEFAULT 'ARRIVED',
  pain_score            SMALLINT NULL CHECK (pain_score BETWEEN 1 AND 10),
  is_emergency_override BOOLEAN NOT NULL DEFAULT FALSE,
  arrived_at_utc        TIMESTAMPTZ NOT NULL DEFAULT now(),
  waiting_at_utc        TIMESTAMPTZ NULL,
  in_chair_at_utc       TIMESTAMPTZ NULL,
  checkout_ready_at_utc TIMESTAMPTZ NULL
);
```

### 4.6 Clinical Encounters, Longitudinal Odontogram, Packages & IRD Financial Ledger (Phases 3–5)
```sql
CREATE TYPE odontogram_layer_enum AS ENUM (
  'BASELINE',
  'ACTIVE_PATHOLOGY',
  'PLANNED_TREATMENT',
  'CHRONOLOGICAL_HISTORY'
);

CREATE TABLE clinical_encounters (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             UUID NOT NULL REFERENCES tenants(id),
  branch_id             UUID NOT NULL REFERENCES branches(id),
  patient_id            UUID NOT NULL REFERENCES patients(id),
  clinician_id          UUID NOT NULL REFERENCES users(id),
  status                VARCHAR(24) NOT NULL DEFAULT 'IN_PROGRESS', -- IN_PROGRESS | READY_FOR_CHECKOUT | SIGNED
  is_invasive_procedure BOOLEAN NOT NULL DEFAULT FALSE,
  bp_systolic           SMALLINT NULL,
  bp_diastolic          SMALLINT NULL,
  pulse_bpm             SMALLINT NULL,
  temperature_c         NUMERIC(4,1) NULL,
  spo2_pct              SMALLINT NULL,
  random_blood_sugar    SMALLINT NULL,
  consent_record_id     UUID NULL,
  chief_complaint       TEXT,
  examination_json      JSONB NOT NULL DEFAULT '{}'::jsonb,
  diagnosis_json        JSONB NOT NULL DEFAULT '{}'::jsonb,
  clinical_notes_ver    JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at_utc        TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Rule 5.1.9: Invasive procedures cannot finalize/checkout without baseline vitals & signed consent
  CONSTRAINT chk_invasive_safety_gate CHECK (
    NOT (is_invasive_procedure = TRUE AND status IN ('READY_FOR_CHECKOUT', 'SIGNED'))
    OR (bp_systolic IS NOT NULL AND bp_diastolic IS NOT NULL AND pulse_bpm IS NOT NULL AND consent_record_id IS NOT NULL)
  )
);

CREATE TABLE odontogram_events (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        UUID NOT NULL REFERENCES tenants(id),
  patient_id       UUID NOT NULL REFERENCES patients(id),
  encounter_id     UUID NOT NULL REFERENCES clinical_encounters(id),
  clinician_id     UUID NOT NULL REFERENCES users(id),
  fdi_tooth_number SMALLINT NOT NULL CHECK ((fdi_tooth_number BETWEEN 11 AND 48) OR (fdi_tooth_number BETWEEN 51 AND 85)),
  clinical_layer   odontogram_layer_enum NOT NULL,
  surfaces_json    JSONB NOT NULL DEFAULT '{}'::jsonb, -- {M, O, D, B, L, crown, root}
  condition_code   VARCHAR(48) NOT NULL,
  created_at_utc   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE treatment_packages (
  id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                UUID NOT NULL REFERENCES tenants(id),
  branch_id                UUID NOT NULL REFERENCES branches(id),
  patient_id               UUID NOT NULL REFERENCES patients(id),
  primary_doctor_id        UUID NOT NULL REFERENCES users(id),
  package_name             VARCHAR(160) NOT NULL,
  master_fee_npr           NUMERIC(12,2) NOT NULL,
  total_collected_npr      NUMERIC(12,2) NOT NULL DEFAULT 0.00,
  standard_lab_reserve_npr NUMERIC(12,2) NOT NULL DEFAULT 0.00,
  verified_lab_cost_npr    NUMERIC(12,2) NULL,
  is_lab_reserve_trued_up  BOOLEAN NOT NULL DEFAULT FALSE,
  specialist_split_pct     NUMERIC(5,4) NOT NULL DEFAULT 0.0000,
  status                   VARCHAR(24) NOT NULL DEFAULT 'ACTIVE', -- ACTIVE | COMPLETED | CANCELLED
  created_at_utc           TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE ird_invoices (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          UUID NOT NULL REFERENCES tenants(id),
  branch_id          UUID NOT NULL REFERENCES branches(id),
  patient_id         UUID NOT NULL REFERENCES patients(id),
  fiscal_year_bs     VARCHAR(16) NOT NULL, -- e.g., '2082-83' (Shrawan-Ashadh)
  invoice_seq_number VARCHAR(32) NOT NULL, -- e.g., 'INV-2083-000412'
  gross_amount_npr   NUMERIC(12,2) NOT NULL,
  discount_npr       NUMERIC(12,2) NOT NULL DEFAULT 0.00,
  tax_amount_npr     NUMERIC(12,2) NOT NULL DEFAULT 0.00,
  net_amount_npr     NUMERIC(12,2) NOT NULL,
  line_items_json    JSONB NOT NULL,
  print_count        SMALLINT NOT NULL DEFAULT 0,
  issued_by_user_id  UUID NOT NULL REFERENCES users(id),
  issued_at_utc      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, branch_id, fiscal_year_bs, invoice_seq_number)
);

CREATE TABLE ird_credit_notes (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             UUID NOT NULL REFERENCES tenants(id),
  branch_id             UUID NOT NULL REFERENCES branches(id),
  original_invoice_id   UUID NOT NULL REFERENCES ird_invoices(id),
  fiscal_year_bs        VARCHAR(16) NOT NULL,
  credit_note_number    VARCHAR(32) NOT NULL, -- e.g., 'CN-2083-000019'
  refund_amount_npr     NUMERIC(12,2) NOT NULL,
  reason                TEXT NOT NULL,
  approved_by_owner_id  UUID NOT NULL REFERENCES users(id),
  issued_at_utc         TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, branch_id, fiscal_year_bs, credit_note_number)
);

CREATE TABLE payment_transactions (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            UUID NOT NULL REFERENCES tenants(id),
  branch_id            UUID NOT NULL REFERENCES branches(id),
  invoice_id           UUID NOT NULL REFERENCES ird_invoices(id),
  treatment_package_id UUID NULL REFERENCES treatment_packages(id),
  payment_mode         VARCHAR(24) NOT NULL, -- CASH | FONEPAY_QR | ESEWA_QR | KHALTI_QR | CARD_POS | BANK_TRANSFER
  amount_npr           NUMERIC(12,2) NOT NULL,
  gateway_ref_id       VARCHAR(128) NULL,
  screenshot_s3_key    TEXT NULL,
  reconciliation_stage VARCHAR(24) NOT NULL DEFAULT 'STAGE_1_DESK_RECORDED', -- STAGE_2_BANK_VERIFIED
  bank_batch_ref       VARCHAR(128) NULL,
  verified_by_owner_id UUID NULL REFERENCES users(id),
  created_at_utc       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Append-Only IRD Immutability Trigger (allows ONLY print_count increment on ird_invoices)
CREATE OR REPLACE FUNCTION fn_prevent_ird_mutation()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'IRD_IMMUTABLE_RECORD: Deletion of finalized IRD billing records is prohibited.';
  END IF;
  IF TG_TABLE_NAME = 'ird_invoices' THEN
    IF NEW.invoice_seq_number <> OLD.invoice_seq_number
       OR NEW.gross_amount_npr <> OLD.gross_amount_npr
       OR NEW.discount_npr <> OLD.discount_npr
       OR NEW.tax_amount_npr <> OLD.tax_amount_npr
       OR NEW.net_amount_npr <> OLD.net_amount_npr
       OR NEW.line_items_json <> OLD.line_items_json
       OR NEW.print_count < OLD.print_count THEN
      RAISE EXCEPTION 'IRD_IMMUTABLE_RECORD: Finalized IRD invoices cannot be modified; issue an IRD Credit Note.';
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'IRD_IMMUTABLE_RECORD: IRD Credit Notes are strictly append-only.';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_ird_invoices_immutable
BEFORE UPDATE OR DELETE ON ird_invoices
FOR EACH ROW EXECUTE FUNCTION fn_prevent_ird_mutation();

CREATE TRIGGER trg_ird_credit_notes_immutable
BEFORE UPDATE OR DELETE ON ird_credit_notes
FOR EACH ROW EXECUTE FUNCTION fn_prevent_ird_mutation();
```

*Phase 5 Supporting Tables:* `lab_vendors`, `lab_orders` (linked to `treatment_packages`), `suppliers`, `inventory_items`, `inventory_batches` (lot/expiry/FIFO cost), `purchase_orders`, `grns`, `procedure_boms`, `stock_movements` (BOM auto-deduction, `+1 Repeat/Wastage`, stock-take variances, inter-branch transfers), `specialist_commission_rules`, and `specialist_commission_ledger` — all enforcing `tenant_id` RLS and `branch_id` scoping.

---

## 5. Core Domain Algorithms & Functional Engines

### 5.1 Sub-50 ms 5-Way Phonetic & Auto-Aged Patient Search (Phase 1)
For Method 3 (No-Phone Returning Patient: Name + Approximate Age + Tole), the query uses PostgreSQL `pg_trgm` trigram similarity, stored `dmetaphone()` phonetic codes, and integer range filtering on `estimated_bs_birth_year`:

```sql
SELECT p.id, p.opd_id, p.full_name, p.phone_primary, p.email, p.tole_neighborhood,
       ($current_bs_year - p.estimated_bs_birth_year) AS current_aged_years,
       p.medical_red_flags,
       GREATEST(
         similarity(p.full_name, $name_query),
         CASE WHEN p.phonetic_name_code = dmetaphone($name_query) THEN 0.85 ELSE 0 END
       ) AS score
FROM patients p
WHERE p.tenant_id = $tenant_id
  AND p.estimated_bs_birth_year BETWEEN ($current_bs_year - $approx_age - 5)
                                    AND ($current_bs_year - $approx_age + 5)
  AND (p.full_name % $name_query OR p.phonetic_name_code = dmetaphone($name_query))
  AND (p.tole_neighborhood % $tole_query OR p.phonetic_tole_code = dmetaphone($tole_query))
ORDER BY score DESC, ABS(($current_bs_year - p.estimated_bs_birth_year) - $approx_age) ASC
LIMIT 15;
```

### 5.2 Deterministic Bikram Sambat (BS 1970–2100) ↔ UTC Engine (Phase 0)
- **Storage Rule:** Every database timestamp is strictly UTC (`TIMESTAMPTZ` / ISO-8601).
- **Lookup Table:** A shared deterministic BS month-length lookup table covering **BS 1970–2100** is packaged into a shared `@dpms/bs-calendar` workspace module used identically by NestJS backend, BullMQ workers, and React frontend.
- **Driven Workflows:** Shrawan–Ashadh IRD fiscal year derivation, Baisakh 1 estimated birth-year age rollover, 6-month hygiene recall date calculation, and dual BS/AD calendar projections (`bs_date_formatted`).

### 5.3 Two-Way Visit Confirmation FSM & Parallel Notification Dispatcher (Phases 1 & 2)

```mermaid
stateDiagram-v2
    [*] --> SLOT_REQUESTED: Patient requests via Portal/Web/WA
    [*] --> ACKNOWLEDGED_PENDING: Reception books directly via Phone
    SLOT_REQUESTED --> ACKNOWLEDGED_PENDING: Reception clicks "Acknowledge & Hold"<br/>(Dispatches Signed 1-Tap SMS + WA + Email/.ics)
    ACKNOWLEDGED_PENDING --> CONFIRMED_BY_PATIENT: Patient 1-Tap Confirm OR Verbal Log<br/>(Solid Green via WebSocket + Final .ics)
    ACKNOWLEDGED_PENDING --> RESCHEDULE_REQUESTED: Patient taps "Request Reschedule"
    ACKNOWLEDGED_PENDING --> UNCONFIRMED_AT_RISK: BullMQ T-4h Cutoff (Unconfirmed)
    UNCONFIRMED_AT_RISK --> CONFIRMED_BY_PATIENT: Reception calls & logs Verbal Confirm
    UNCONFIRMED_AT_RISK --> RELEASED_TO_WAITLIST: Reception releases slot to Short-Notice Waitlist
    RELEASED_TO_WAITLIST --> CONFIRMED_BY_PATIENT: Waitlisted patient claims slot (atomic lock)
    ACKNOWLEDGED_PENDING --> CANCELLED: Clinic/Patient cancels
```

- **Signed 1-Tap Token:** `token = Base64Url(payload) + "." + HMAC_SHA256(payload, SECRET)` where `payload = { appt_id, tenant_id, exp: start_at_utc }`; SHA-256 digest persisted in `appointments.confirm_token_hash`.
- **Parallel Email Inheritance:** Resolved via `COALESCE(patient.email, guardian.email)`. When non-null and `FEAT_PARALLEL_EMAIL_ENGINE` is enabled, BullMQ fans out `EmailDeliveryJob` alongside `SmsDeliveryJob` with 3x exponential backoff retries (`< 5 s` trigger SLA).

### 5.4 Age-Driven Unified Mixed-Dentition FDI Odontogram & 3-Tier RVG Bridge (Phase 3)
- **Odontogram View Selector:** Computes `patient_age = Current_BS_Year - estimated_bs_birth_year`:
  - `age < 5`: 20-Tooth Deciduous (`FDI 51–85`).
  - `5 <= age <= 13`: **Unified Mixed-Dentition View** (32-tooth permanent outer arch `11–48` + 20-tooth deciduous inner arch `51–85` on one 60 fps SVG canvas).
  - `age > 13`: 32-Tooth Adult (`FDI 11–48`) with 1-click retained deciduous toggle.
- **3-Tier RVG X-Ray Pipeline:**
  1. *Watched-Folder Bridge (`FEAT_RVG_FOLDER_BRIDGE`):* Chrome File System Access API / local watcher observes Windows TWAIN export folder, compresses new captures to lossless WebP/DICOM, uploads to S3/R2, and pushes via WebSocket to the active encounter's selected tooth.
  2. *Clipboard Paste (`Ctrl+V`):* Instant upload of pasted sensor screenshots.
  3. *Mobile QR Camera Companion:* Short-lived encounter QR opens smartphone camera uploader for intraoral photos.

### 5.5 Visiting Specialist Commission & Lab-Cost Reserve Escrow Engine (Phase 5)
```typescript
// Deterministic Installment Allocation (Rule 5.1.5)
const effectiveLabCost = pkg.is_lab_reserve_trued_up
  ? pkg.verified_lab_cost_npr
  : pkg.standard_lab_reserve_npr;

const unrecoveredLabBefore = Math.max(0, effectiveLabCost - pkg.total_collected_npr);
const labRecoveredNow = Math.min(newPaymentAmount, unrecoveredLabBefore);
const netCommissionableNow = newPaymentAmount - labRecoveredNow;
const specialistCommissionAccrued = roundNPR(netCommissionableNow * pkg.specialist_split_pct);

// Automatic GRN True-Up when Reception clicks "Verify Lab Case Received" (Rule 5.1.10)
const deltaLabCost = verifiedLabInvoiceAmount - pkg.standard_lab_reserve_npr;
const commissionTrueUpAdjustment = roundNPR(-1 * deltaLabCost * pkg.specialist_split_pct);
```

---

## 6. RESTful API & Real-Time WebSocket Specification

### 6.1 Conventions & Standard Envelopes
- **Base Path:** `/api/v1` (OpenAPI 3.1 auto-generated spec).
- **Auth Header:** `Authorization: Bearer <JWT>` (plus `Workstation_Device_JWT` cookie on Kiosk endpoints).
- **Idempotency:** All mutating endpoints (especially offline PWA queue replays and billing finalization) accept `X-Idempotency-Key: <UUID>` backed by Redis/PostgreSQL deduplication.
- **Response Envelope:** `{ "data": ..., "meta": { "request_id", "timestamp_utc" }, "error": null | { "code", "message", "details" } }`.

### 6.2 Core Endpoint Catalog (Phases 0–5)

| Phase | Method & Path | Role & Feature Guards | Contract & Side Effects |
| :---: | :--- | :--- | :--- |
| **P0** | `PUT /api/v1/admin/tenants/:id/license` | `SAAS_SUPER_ADMIN` | Updates seat quotas, role caps, chair/branch caps & `feature_flags`; publishes Redis Pub/Sub invalidation. |
| **P0** | `POST /api/v1/users` | `CLINIC_OWNER_ADMIN` + `@EnforceQuota('ACTIVE_USERS')` | Creates/activates staff; atomic DB trigger rejects over-quota with `403 SEAT_LICENSE_LIMIT_REACHED`. |
| **P0** | `PATCH /api/v1/tenant/settings` | `CLINIC_OWNER_ADMIN` | Updates OPD prefix, BS/AD default, PAN/VAT mode, Rx letterhead margin offsets, SMS/email configs. |
| **P0** | `POST / DELETE /api/v1/tenant/branding/logo` | `CLINIC_OWNER_ADMIN` | Uploads (`PNG`/`JPEG`/`WebP`/sanitized `SVG`, max `2 MB`) or resets per-tenant (or optional `?branch_id=`) logo; generates web, `300 DPI` print, and `80mm` thermal monochrome variants in S3/R2 & updates `tenant_settings.branding`. |
| **P1** | `GET /api/v1/patients/lookup` | `RECEPTIONIST`, `HYGIENIST`, `DENTIST_SPECIALIST`, `CLINIC_OWNER_ADMIN` | Params: `q`, `mode` (`PHONE_EMAIL\|OPD_ID\|NAME_AGE_TOLE\|FAMILY\|DOCTOR_DATE`); `< 50 ms` P95. |
| **P1** | `POST /api/v1/patients` | `RECEPTIONIST`, `CLINIC_OWNER_ADMIN` | 60s intake with duplicate check, `opd_id` generation, `estimated_bs_birth_year`, optional `guardian_patient_id`. |
| **P1** | `POST /api/v1/public/wall-qr/:branchSlug` | `PUBLIC` + `FEAT_WALL_QR_SELF_CHECKIN` | Writes to `staging_qr_checkins` and broadcasts WebSocket alert to reception queue. |
| **P2** | `POST /api/v1/appointments/:id/acknowledge` | `RECEPTIONIST`, `CLINIC_OWNER_ADMIN` + `FEAT_2WAY_VISIT_CONFIRM` | Verifies doctor+chair availability, sets `ACKNOWLEDGED_PENDING`, dispatches SMS/WA/Email + `.ics`. |
| **P2** | `POST /api/v1/public/appointments/confirm` | `PUBLIC` (Signed HMAC) / `PATIENT_PORTAL` | `{ token, action: "CONFIRM" \| "RESCHEDULE" }` → atomic transition + WebSocket Green badge + confirmed `.ics`. |
| **P2** | `POST /api/v1/queue/tokens` & `PATCH /:id/stage` | `RECEPTIONIST`, `HYGIENIST`, `DENTIST_SPECIALIST` | Manages `ARRIVED -> TRIAGE -> WAITING -> IN_CHAIR -> READY_FOR_CHECKOUT` + Emergency Override. |
| **P3** | `POST /api/v1/auth/workstation/bind` | `CLINIC_OWNER_ADMIN` (MFA) | Issues 30-day HTTP-only `Workstation_Device_JWT` for surgery chair monitor. |
| **P3** | `POST /api/v1/auth/kiosk-switch` | `HYGIENIST`, `DENTIST_SPECIALIST` | Verifies 4-digit Argon2id PIN (`< 80 ms`), issues `Active_Clinician_JWT`, logs `KIOSK_CONTEXT_SWITCH`. |
| **P3** | `POST /api/v1/encounters/:id/odontogram` | `HYGIENIST` (Perio), `DENTIST_SPECIALIST` (Full) | Appends immutable `odontogram_events`; blocks invasive sign-off if vitals or consent missing (Rule 5.1.9). |
| **P3** | `POST /api/v1/encounters/:id/prescriptions` | `DENTIST_SPECIALIST` | Runs allergy/red-flag cross-check, renders A4/A5 branded or letterhead PDF, auto-emails PDF if email present. |
| **P4** | `POST /api/v1/billing/invoices/finalize` | `RECEPTIONIST`, `CLINIC_OWNER_ADMIN` | Converts Proforma to immutable sequential `ird_invoices`, records split payments, allocates Lab Reserve Escrow, prints & auto-emails PDF. |
| **P4** | `POST /api/v1/billing/credit-notes` | `CLINIC_OWNER_ADMIN` | Issues immutable sequential `CN-YYYY-XXXX`, reverses specialist commissions proportionally, logs Owner Audit. |
| **P4** | `POST /api/v1/eod/stage1` & `POST /eod/stage2-lock` | `RECEPTIONIST` (Stage 1), `CLINIC_OWNER_ADMIN` (Stage 2) | Stage 1 desk cash/QR count; Stage 2 owner bank verification (`STAGE_2_BANK_VERIFIED`) & daily ledger lock. |
| **P5** | `GET / PATCH /api/v1/lab-portal/orders/:id` | `EXTERNAL_LAB_PARTNER` + `FEAT_EXTERNAL_LAB_PORTAL` | Strictly returns `ZeroPiiLabOrderDto`; updates fabrication status, uploads CAD/photos & digital lab invoice. |
| **P5** | `POST /api/v1/lab-orders/:id/verify-delivery` | `RECEPTIONIST`, `CLINIC_OWNER_ADMIN` | Posts lab AP, trues up Specialist Commission Escrow, sets green fitting badge, sends patient fitting confirm alert. |
| **P5** | `POST /api/v1/inventory/grns` & `POST /stock-takes` | `CLINIC_OWNER_ADMIN`, `RECEPTIONIST` + `FEAT_FIFO_INVENTORY_PO_GRN` | Logs batch/expiry GRNs, reconciles stock-take variances, computes FIFO/Weighted Average valuation. |
| **P5** | `POST /api/v1/commissions/statements` | `CLINIC_OWNER_ADMIN` + `FEAT_SPECIALIST_COMMISSIONS` | Generates & emails itemized specialist commission payout statement for BS/AD date range. |

### 6.3 WebSocket Events (Socket.io)
Rooms are isolated per tenant and branch: `tenant:{tenant_id}:branch:{branch_id}`.
- `entitlements.updated` — live UI menu/seat refresh when Super-Admin changes tenant license
- `queue.updated` — real-time Waiting Room Token Board transitions & Emergency Overrides
- `staging_qr.received` — new Wall QR self-check-in awaiting reception verification
- `appointment.status_changed` — live badge transition (`Blue -> Amber -> Green` / `Flashing At-Risk`)
- `rvg.image_pushed` — auto-compressed X-ray/photo attached to active surgery tooth chart
- `qr.payment_verified` — Tier 2 Dynamic Merchant QR webhook settlement confirmation

---

## 7. Offline-Tolerant PWA & Per-Tenant Print Architecture

### 7.1 IndexedDB (Dexie.js) Offline Cache & Mutation Queue
To survive 2–15 minute Nepal fiber ISP outages or inverter/generator switchovers:
- **Cached Local Stores:** (1) Today's confirmed appointments & live waiting queue, (2) tenant `feature_flags`, `tenant_settings` & tenant/branch logo blob snapshot, (3) clinic medicine formulary & procedure fee catalog, (4) in-progress chairside encounter, odontogram, and vital-sign drafts.
- **Write-Local-First:** Chairside edits commit to IndexedDB immediately (`0 ms` UI latency) and enqueue idempotent API payloads (`X-Idempotency-Key: UUID`) that flush sequentially upon reconnect.
- **Online-Only Guardrail:** Finalizing sequential Nepal IRD tax invoices (`POST /api/v1/billing/invoices/finalize`) and IRD Credit Notes requires online database lock to guarantee gapless fiscal-year sequence numbers; Proforma bills draft offline and finalize once online.

### 7.2 Print Engine (Tenant Logo, Letterhead Offsets, 80mm Thermal & IRD Watermarking)
- **A4/A5 Prescription & Document Print:** Reads `rx_print_mode` (`FULL_BRANDED_HEADER` vs. `PREPRINTED_LETTERHEAD_OVERLAY`), embeds the tenant/branch `300 DPI` logo (`tenants.tenant_settings.branding.logo_s3_key`) when `FULL_BRANDED_HEADER` is active (and on Bilingual Consents, Wall QR Standees, A4/A5 IRD Invoices/Credit Notes, Emails, and Specialist Payout Statements), and injects per-branch CSS custom properties (`--letterhead-top-offset-mm`, `--letterhead-bottom-offset-mm`) into `@media print` for pre-printed overlays.
- **80mm Thermal ESC/POS Receipts & OPD Slips:** Compact monochrome receipt layout optionally printing the pre-dithered `logo_thermal_mono_s3_key` header alongside Clinic PAN/VAT, BS & AD date, `opd_id`, itemized fees, split payment details, and remaining installment balance.
- **IRD Reprint Watermarking:** `print_count = 1` prints `ORIGINAL TAX RECEIPT`; `print_count > 1` renders diagonal watermark `COPY OF ORIGINAL (REPRINT #N)` on both thermal/A5 prints and Patient Portal PDF downloads.

---

## 8. Non-Functional Requirements (NFRs), Verification & Disaster Recovery

### 8.1 Production SLA Verification Matrix

| NFR Category | Target Production SLA | Automated Engineering Verification Method |
| :--- | :--- | :--- |
| **Feature Flag & Seat Quota Evaluation** | `P95 < 1.5 ms` (Redis) / Atomic DB lock | Parallel k6/Artillery concurrency test verifying Tenant A (5 seats) rejects a 6th concurrent staff activation (`403 SEAT_LICENSE_LIMIT_REACHED`). |
| **5-Way Patient Lookup Latency** | `P95 < 50 ms` / `P99 < 120 ms` (500k rows) | Automated PostgreSQL `EXPLAIN ANALYZE` benchmark suite on `pg_trgm` GIN and composite phonetic + BS birth-year indexes. |
| **Chairside 4-Digit Quick PIN Switch** | `P95 < 80 ms` context switch | E2E Playwright timing test asserting in-memory React context swap with zero component unmount or unsaved-form loss. |
| **2-Way Confirmation & Parallel Email** | `< 5 seconds` end-to-end dispatch trigger | BullMQ queue latency metric + integration tests verifying parallel Email (`.ics` + PDF) & SMS fan-out with 3x exponential backoff. |
| **Tenant RLS & Zero-PII Lab Isolation** | `100%` cross-tenant & lab PII isolation | Automated CI security suite asserting cross-tenant queries return 0 rows and `ZeroPiiLabOrderDto` contains 0 PII keys. |
| **IRD Financial Immutability** | `100%` block on post-finalization edits/deletes | DB integration tests attempting raw `UPDATE`/`DELETE` on `ird_invoices` & `ird_credit_notes` asserting trigger exception. |
| **Backup, RPO & RTO Disaster Recovery** | `RPO < 5 mins` / `RTO < 30 mins` | Continuous PostgreSQL WAL archiving to encrypted multi-AZ object storage + daily automated snapshot restoration drills. |

### 8.2 Observability, CI/CD & Environments
- **Environments:** `dev` (local Docker Compose: Postgres 16 + Redis 7 + MinIO), `staging` (mirrors multi-tenant RLS & Nepal sandbox gateways), `production` (Multi-AZ managed Postgres 16, Redis cluster, autoscaling stateless Node.js API pods, CDN-backed Next.js/PWA frontend).
- **Telemetry:** OpenTelemetry traces across API/BullMQ/PostgreSQL, structured JSON logs with `tenant_id` & `request_id` (zero PHI/PII logged in plaintext), Prometheus/Grafana SLA dashboards alerting on `P95` latency breaches, dead-letter BullMQ jobs, and backup drill failures.

---

## 9. Phase-by-Phase Technical Implementation Map

| Delivery Phase | Primary Engineering Subsystems | Linked GitHub Milestone & Issue Range |
| :--- | :--- | :--- |
| **Phase 0** | Multi-Tenant RLS, `tenant_licenses` + Atomic Seat Trigger, Redis Entitlement Cache, MFA & 7-Role RBAC, Immutable Audit Log, `@dpms/bs-calendar` (1970–2100), PWA/Dexie.js Shell, WAL DR | [Phase 0 Milestone](https://github.com/BharatPanthee/DPMS/milestone/1) (`#1`–`#19`) |
| **Phase 1** | `patients` + `pg_trgm`/`dmetaphone` 5-Way Search, Auto-Aging Job, Family Guardian Fallback, `staging_qr_checkins`, Mobile/Email OTP Patient Portal, BullMQ Parallel Email/SMS/WA Dispatcher | [Phase 1 Milestone](https://github.com/BharatPanthee/DPMS/milestone/2) (`#20`–`#39`) |
| **Phase 2** | `dental_chairs` & Doctor Shift/Leave Rosters, `appointments` GiST Dual-Resource Exclusion, HMAC 1-Tap Confirmation FSM, T-24h/T-4h Crons & Waitlist Lock, Socket.io `queue_tokens` Board | [Phase 2 Milestone](https://github.com/BharatPanthee/DPMS/milestone/3) (`#40`–`#57`) |
| **Phase 3** | Dual-Token Workstation Kiosk (`Workstation_Device_JWT` + 4-Digit Argon2id PIN Switch), Invasive Vitals/Consent DB Gate, 60 fps Mixed-Dentition SVG Odontogram, 6-Pt Perio, 3-Tier RVG Bridge, Bilingual Consent & Letterhead Rx Print | [Phase 3 Milestone](https://github.com/BharatPanthee/DPMS/milestone/4) (`#58`–`#77`) |
| **Phase 4** | Proforma vs. Append-Only Sequential `ird_invoices` & `ird_credit_notes`, Reprint Watermarks, Split Cash/Tier-1 Static QR/Tier-2 Dynamic QR Webhooks, Emailed Receipts & 6-Mo Recalls, 2-Stage EOD Reconciliation | [Phase 4 Milestone](https://github.com/BharatPanthee/DPMS/milestone/5) (`#78`–`#96`) |
| **Phase 5** | `ZeroPiiLabOrderDto` External Lab Portal & Delivery Verification, PO/GRN + Batch/Expiry + Chairside BOM/Wastage + FIFO Valuation, Specialist Commission Reserve Escrow & GRN True-Up, Multi-Branch Roll-Up & Owner BI | [Phase 5 Milestone](https://github.com/BharatPanthee/DPMS/milestone/6) (`#97`–`#116`) |

