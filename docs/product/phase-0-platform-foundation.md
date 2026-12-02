> **Historical V4 source.** See the [proposed V4.1 baseline](../v4.1/README.md) and [story mapping](../v4.1/TRACEABILITY.md) before implementation. The V4.1 contracts supersede conflicting V4 rules when accepted.

# Phase 0: Platform Foundation, Multi-Tenant SaaS Control Plane & Core Infrastructure

**Phase Goal:** Establish a secure, multi-tenant, offline-tolerant SaaS foundation for Nepal dental clinics with atomic user-seat licensing, real-time per-tenant feature-flag gating, strict 6-role clinic RBAC + SaaS Super-Admin isolation, deterministic Bikram Sambat (BS) / Gregorian (AD) date infrastructure, and clinic-level operational configuration.

**Source Traceability:**
- **FRD V4:** Module 1, Section 2 (Roles), Section 3.7 (Super-Admin), Section 4.1 (Phase 0), Section 5.1 (Rule 16), Use Case 10, Section 7 (RBAC Matrix), Section 8 (Guardrails 1, 4, 6)
- **TRD V4:** Sections 1, 2 (2.1–2.4), 3.2, 4.1, 6 (`/api/v1/admin/tenants/:id/license`, `/api/v1/users`), 7.1, 7.3 (NFRs & Backup/RPO/RTO)
- **Feature Flags Governed:** All 11 `FEAT_*` flags (`FEAT_CORE_PMS_5WAY_LOOKUP` enabled as base)

---

## PRD-P0-01: Multi-Tenant SaaS Control Plane, User Seat Licensing & Feature-Flag Engine

### 1. Problem Statement & Business Objective
Dental practices in Nepal range from single-chair neighborhood clinics (5 staff) to multi-branch polyclinics (10–25+ staff). The platform must provision isolated tenants with enforceable active staff seat limits, physical chair/branch quotas, and modular feature toggles so clinics only pay for and see the capabilities they need, and upgrades take effect without downtime or code deployments.

### 2. Scope
- **In-Scope:** Tenant onboarding, subscription tiers (`CLINIC_STARTER`, `POLYCLINIC_PRO`, `ENTERPRISE_CUSTOM`), hard active-staff seat quotas (flexible pool or per-role seat caps), physical chair and branch limits, consumable usage meters (`storage_quota_gb`, `monthly_sms_credits`), 11 modular `FEAT_*` flags, instant Redis entitlement invalidation, and zero-PII control-plane isolation for Super-Admins.
- **Out-of-Scope:** Automated SaaS subscription payment gateway / self-serve billing checkout (handled operationally via Super-Admin provisioning in V4).

### 3. Success Metrics & Production SLAs
- **Feature-Flag Evaluation Latency:** P95 `< 1.5 ms` via Redis entitlement cache (`tenant:entitlements:{tenant_id}`).
- **Seat Enforcement Atomicity:** `0` concurrent over-allocation failures under parallel user-activation load tests.
- **Upgrade Propagation:** `< 1 second` from Super-Admin update to active UI menu & API enforcement.
- **Tenant Isolation:** `100%` cross-tenant isolation enforced via PostgreSQL Row-Level Security (`ENABLE ROW LEVEL SECURITY`).

---

### EPIC-P0-01: Tenant Provisioning & Subscription Entitlement Control Plane

#### US-P0-001: Provision New Clinic Tenant with Quotas & Feature Flags
- **Story:** As a **SaaS Platform Super-Admin**, I want to create a clinic tenant with a unique slug, subscription tier, active staff seat limit, chair/branch caps, external lab partner quota, and modular `FEAT_*` flags, so that each clinic receives a tailored, isolated SaaS environment.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** Control Plane Core
- **Acceptance Criteria:**
  1. Super-Admin can create a tenant (`tenants.id`, unique `tenants.slug`) and configure `tenant_licenses` (`plan_tier`, `max_active_users`, `max_branches`, `max_dental_chairs`, `max_external_lab_partners`, `storage_quota_gb`, `monthly_sms_credits`, `feature_flags` JSONB).
  2. Default `feature_flags` populate from the chosen `plan_tier` and can be individually overridden across all 11 flags (`FEAT_CORE_PMS_5WAY_LOOKUP` through `FEAT_MULTI_BRANCH_ROLLUP`).
  3. Super-Admin has zero access to unencrypted tenant clinical PII unless granted a time-boxed, audited support token.
  4. Creating a tenant seeds an initial Clinic Owner Admin invitation and initializes the Redis cache key `tenant:entitlements:{tenant_id}`.
- **Technical Notes:** `PUT /api/v1/admin/tenants/:id/license` guarded by `SAAS_SUPER_ADMIN`; PostgreSQL `CHECK (max_active_users >= 1)`.

#### US-P0-002: Live Seat & Feature-Flag Upgrade Without Downtime
- **Story:** As a **SaaS Platform Super-Admin**, I want to update a tenant's seat quota, chair/branch quota, or feature flags in real time, so that expanding clinics (e.g., upgrading from 5 to 7 seats or enabling `FEAT_EXTERNAL_LAB_PORTAL`) unlock capabilities within 1 second without redeploying or logging out staff.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** Control Plane Core
- **Acceptance Criteria:**
  1. Updating `tenant_licenses` persists atomically to PostgreSQL and publishes a Redis Pub/Sub invalidation event.
  2. `tenant:entitlements:{tenant_id}` refreshes in Redis within `< 1 second`, and active PWA clients receive updated entitlements to show/hide navigation items dynamically.
  3. Any API call to a disabled module returns HTTP `403 Forbidden` with a clear message: `Feature <FEAT_*> is not enabled for your clinic subscription.`
  4. Feature-flag lookup via `@RequireFeature()` completes in P95 `< 1.5 ms`.
- **Technical Notes:** NestJS `@RequireFeature()` guard checks both `feature_flags[requiredFlag] === true` and `license_status === 'ACTIVE'`.

#### US-P0-003: Atomic Active Staff Seat Quota Enforcement & Role-Cap Modes
- **Story:** As a **Clinic Owner / Practice Manager**, I want the system to enforce our active staff seat license (in either Flexible Pool Mode or Per-Role Seat Cap Mode) while letting me deactivate departing staff to free seats immediately, so that we stay compliant with our subscription without losing historical audit records.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** Control Plane Core
- **Acceptance Criteria:**
  1. Only staff with `is_active = TRUE` and role in (`RECEPTIONIST`, `HYGIENIST`, `DENTIST_SPECIALIST`, `CLINIC_OWNER_ADMIN`) count toward `max_active_users`.
  2. Patient Portal accounts (`PATIENT_PORTAL`) never consume seats (unlimited free access); External Lab Partners are checked separately against `max_external_lab_partners`.
  3. When `role_seat_limits` is configured (Per-Role Seat Cap Mode, e.g., `1 Admin + 1 Receptionist + 2 Dentists + 1 Hygienist`), both per-role cap and total `max_active_users` are enforced; in Flexible Pool Mode, only `max_active_users` is enforced.
  4. Attempting to create or reactivate a staff member beyond the limit returns HTTP `403 SEAT_LICENSE_LIMIT_REACHED` (DB exception `SEAT_QUOTA_EXCEEDED`) and displays `"Seat License Limit Reached (X/X Active Users). Deactivate an inactive staff account or request a seat upgrade."`
  5. Deactivating a staff user (`is_active = FALSE`) immediately frees 1 seat while preserving their name and immutable audit references on all historical encounters, prescriptions, and IRD invoices.
- **Technical Notes:** `POST /api/v1/users` with `@EnforceQuota('ACTIVE_USERS')` backed by a PostgreSQL `BEFORE INSERT OR UPDATE` trigger on `users` acquiring `SELECT ... FROM tenant_licenses WHERE tenant_id = NEW.tenant_id FOR UPDATE`.

#### US-P0-004: Monitor Consumable Usage Meters (S3 Storage & Monthly SMS Credits)
- **Story:** As a **SaaS Super-Admin and Clinic Owner**, I want to monitor per-tenant imaging storage (`storage_quota_gb`) and monthly outbound SMS usage (`monthly_sms_credits`), so that clinics receive proactive warnings before hitting quotas while unlimited parallel email and WhatsApp deep-links remain unaffected.
- **Priority:** `P1 - Should Have`
- **Feature Flag:** Control Plane Core
- **Acceptance Criteria:**
  1. Uploads of RVG X-rays, intraoral photos, and lab CAD previews increment the tenant's S3 storage meter; deletions decrement it.
  2. Outbound Sparrow/Aakash SMS dispatches increment the tenant's monthly SMS counter; Email and `wa.me` / `viber://` deep-links do not consume SMS credits.
  3. Soft-threshold alerts trigger at 80% and 95% utilization on the Owner Dashboard and Super-Admin panel.

---

## PRD-P0-02: Authentication, 6-Role RBAC, Tenant Data Isolation & Clinic Settings

### 1. Problem Statement & Business Objective
Clinics handle sensitive medical histories, X-rays, and Nepal IRD tax records across multiple staff roles. Every user must authenticate individually, see only role- and feature-permitted screens, have all high-risk actions logged immutably, and configure local Nepal clinic defaults (OPD prefix, PAN/VAT tax mode, letterhead print margins) without developer support.

### 2. Scope
- **In-Scope:** Individual staff login, mandatory MFA for Clinic Owners and SaaS Super-Admins, 6-Role Clinic RBAC matrix + Super-Admin, PostgreSQL RLS enforcement, Immutable Owner Accountability Log, and per-tenant operational, branding/logo, print, and communication settings (`tenant_settings` JSONB).
- **Out-of-Scope:** Shared surgery 4-digit Kiosk PIN switching (covered in Phase 3, `PRD-P3-01`).

### 3. Success Metrics & Production SLAs
- **Cross-Tenant Leakage:** `0` unauthorized cross-tenant reads/writes verified in automated CI RLS test suite.
- **Audit Completeness:** `100%` of proforma edits, discounts, credit notes, confirmation updates, and clinical modifications logged with actor ID, UTC timestamp, and before/after JSON diff.

---

### EPIC-P0-02: Security, MFA, 6-Role RBAC & Immutable Audit Trail

#### US-P0-005: Individual Staff Authentication & Mandatory Admin MFA
- **Story:** As a **Clinic Owner / Practice Manager** or **SaaS Super-Admin**, I want individual staff credentials with mandatory Multi-Factor Authentication (MFA) for administrative roles, so that financial ledgers, seat management, and tenant configs are protected against credential theft.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** `FEAT_CORE_PMS_5WAY_LOOKUP`
- **Acceptance Criteria:**
  1. Every clinic staff member logs in with unique email/username and password hashed with Argon2id.
  2. `CLINIC_OWNER_ADMIN` and `SAAS_SUPER_ADMIN` accounts cannot access protected routes until TOTP/OTP MFA is enrolled and verified.
  3. JWTs carry `user_id`, `tenant_id`, `branch_id`, and `role`; deactivated users (`is_active = FALSE`) have active sessions invalidated immediately.
- **Technical Notes:** Enforced via NestJS AuthGuard + Redis token revocation list.

#### US-P0-006: Enforce Dual-Layer Guard (`@RequireFeature` + `@RequireRoles`) & PostgreSQL RLS
- **Story:** As a **Platform Security Engineer**, I want every clinic API endpoint to enforce both tenant feature flags and the 6-Role RBAC matrix while every database query runs under PostgreSQL Row-Level Security, so that role escalation and cross-tenant data leakage are structurally impossible.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** Control Plane Core
- **Acceptance Criteria:**
  1. Every tenant-scoped table includes `tenant_id UUID NOT NULL` with PostgreSQL RLS policy `tenant_id = current_setting('app.tenant_id')::uuid`.
  2. Every endpoint applies `@RequireFeature(...)` and `@RequireRoles(...)` matching the FRD Section 7 7-Role Matrix.
  3. Automated CI integration tests verify Tenant A tokens cannot read or mutate Tenant B rows even if a valid Tenant B UUID is supplied.

#### US-P0-007: Immutable Owner Accountability Log
- **Story:** As a **Clinic Owner / Practice Manager**, I want an immutable audit log recording every proforma bill edit, discount approval, IRD Credit Note issuance, appointment confirmation override, and clinical record update, so that I can prevent revenue leakage and verify accountability.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** `FEAT_CORE_PMS_5WAY_LOOKUP`
- **Acceptance Criteria:**
  1. Audit records store `tenant_id`, `branch_id`, `actor_user_id`, `action_type`, `entity_type`, `entity_id`, `before_json`, `after_json`, `ip_address`, and `created_at_utc`.
  2. Database triggers block `UPDATE` and `DELETE` operations on the audit log table.
  3. Clinic Owners can filter logs by staff member, date range (BS or AD), and action type from the Owner Governance panel.

---

### EPIC-P0-03: Per-Tenant Operational, IRD Tax & Print Configuration

#### US-P0-008: Configure Clinic OPD Prefix, Calendar Mode & Slot Defaults
- **Story:** As a **Clinic Owner / Practice Manager**, I want to configure my clinic's OPD Card ID prefix, primary calendar display (BS vs. AD), and default appointment slot duration, so that the system matches our clinic's workflow and branding.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** `FEAT_CORE_PMS_5WAY_LOOKUP`
- **Acceptance Criteria:**
  1. Owner can configure `opd_prefix` (e.g., `OPD` vs. `KDC` producing `OPD-2083-XXXX`), `calendar_primary_mode` (`BS_PRIMARY_DUAL` or `AD_PRIMARY_DUAL`), and `default_slot_minutes` (`15`, `20`, or `30`).
  2. Settings persist in `tenants.tenant_settings` JSONB and sync to the PWA offline cache.

#### US-P0-009: Configure Nepal IRD PAN/VAT Mode, Receipt Size & Pre-Printed Letterhead Margins
- **Story:** As a **Clinic Owner / Practice Manager**, I want to configure our clinic legal name, PAN or VAT registration number, tax mode (`PAN_EXEMPT` vs. `VAT_13_PCT`), thermal/A5 receipt layout, and A4/A5 pre-printed Rx letterhead margin offsets, so that receipts comply with IRD and prescriptions align precisely on our physical clinic pads.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** `FEAT_CORE_PMS_5WAY_LOOKUP`
- **Acceptance Criteria:**
  1. Owner can set legal name, PAN/VAT number, `tax_mode` (`PAN_EXEMPT` | `VAT_13_PCT`), and `receipt_paper_size` (`80MM_THERMAL` | `A5_HALF_SHEET`).
  2. Owner can toggle `rx_print_mode` between `FULL_BRANDED_HEADER` and `PREPRINTED_LETTERHEAD_OVERLAY` with per-branch `top_margin_mm` and `bottom_margin_mm` CSS variables (e.g., `38mm` top, `22mm` bottom) and print a live alignment test page.
  3. Owner can configure custom SMS Sender ID, clinic reply-to email, confirmation reminder lead time (default `T-24h`), and unconfirmed at-risk cutoff (default `T-4h`).

#### US-P0-013: Configure & Upload Per-Tenant Clinic Logo & Brand Assets
- **Story:** As a **Clinic Owner / Practice Manager**, I want to upload, preview, and replace our clinic's logo (with optional per-branch logo override), so that our clinic's brand automatically appears across the workspace header, Patient Portal, Wall QR Standee, transactional emails, bilingual consents, branded A4/A5 prescriptions, IRD receipts, and specialist payout statements.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** `FEAT_CORE_PMS_5WAY_LOOKUP`
- **Acceptance Criteria:**
  1. Clinic Owner (`CLINIC_OWNER_ADMIN`) can upload a clinic logo via `POST /api/v1/tenant/branding/logo` (and remove/reset via `DELETE /api/v1/tenant/branding/logo`) supporting `PNG`, `JPEG`, `WebP`, and sanitized `SVG` up to `2 MB`.
  2. Upload pipeline validates MIME type/magic bytes, strips executable scripts/event handlers from `SVG` inputs to prevent XSS, stores the asset in tenant-scoped S3/R2 (`tenants/{tenant_id}/branding/`), and generates optimized variants: web navbar thumbnail, print-ready `300 DPI` PNG, and a monochrome bitmap variant for `80mm` thermal ESC/POS receipts.
  3. Configured logo renders consistently across: (a) Clinic PWA header & login screen, (b) Patient Portal & 1-tap confirmation pages, (c) printable Wall QR Standee PDF, (d) Parallel transactional email headers, (e) Bilingual Consent & Branded A4/A5 Rx PDFs (when `rx_print_mode = FULL_BRANDED_HEADER`), and (f) IRD Receipts, Credit Notes, and Specialist Commission Statements.
  4. Multi-branch tenants can optionally override the logo per branch in `branches.branch_config` (falling back automatically to the tenant default logo).
  5. Active logo assets are cached in IndexedDB for offline PWA display and offline printing, and logo changes are recorded in `audit_logs`.
- **Technical Notes:** Metadata persisted in `tenants.tenant_settings.branding` (`logo_s3_key`, `logo_url`, `logo_thermal_mono_s3_key`, `primary_color_hex`) and refreshed via Redis entitlement/settings cache.

---

## PRD-P0-03: Deterministic BS/AD Calendar Core, Offline-Tolerant PWA & Disaster Recovery

### 1. Problem Statement & Business Objective
Nepali dental clinics operate using Bikram Sambat (BS) dates (including Shrawan–Ashadh fiscal years and Baisakh 1 annual age rollovers) and frequently experience 2–15 minute fiber ISP drops or inverter/generator power switchovers. The platform must eliminate date-conversion drift and keep reception and chairside workflows running smoothly offline.

### 2. Scope
- **In-Scope:** Deterministic BS 1970–2100 lookup table shared between backend and frontend, UTC-only database storage, installable PWA shell with Dexie.js (IndexedDB) local caching and idempotent mutation queue, and automated WAL backup/DR pipelines.
- **Out-of-Scope:** Offline finalization of sequential IRD tax invoices (requires online DB sequence lock to prevent gaps; Proforma bills draft offline and finalize upon reconnect).

### 3. Success Metrics & Production SLAs
- **Offline Chairside Write Latency:** `0 ms` local IndexedDB write latency during ISP outages.
- **Backup & Disaster Recovery:** `RPO < 5 minutes` (continuous PostgreSQL WAL archiving) and `RTO < 30 minutes` verified via daily automated snapshot restoration drills.

---

### EPIC-P0-04: Deterministic Bikram Sambat (BS) Engine, PWA Offline Sync & DR

#### US-P0-010: Shared Deterministic BS (1970–2100) ↔ UTC Date Utility
- **Story:** As a **Developer / Clinic Staff**, I want all timestamps stored strictly in UTC while converting deterministically to Bikram Sambat (BS 1970–2100) in both backend and frontend, so that BS month lengths, Shrawan–Ashadh fiscal years, Baisakh 1 age rollovers, and 6-month recalls never drift.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** `FEAT_CORE_PMS_5WAY_LOOKUP`
- **Acceptance Criteria:**
  1. All database timestamp columns use `TIMESTAMPTZ` (UTC / ISO-8601).
  2. Shared BS lookup library accurately converts every date between BS `1970-01-01` and `2100-12-30` with unit tests validating Nepal fiscal year boundaries (Shrawan 1 to Ashadh end) and Baisakh 1 rollover.
  3. All date pickers across the UI support dual BS/AD input and display based on tenant default mode.

#### US-P0-011: Offline-Tolerant PWA Shell & Idempotent Sync Queue
- **Story:** As a **Receptionist or Clinician**, I want the web app to work as an installable PWA that caches today's schedule, tenant settings, fee/medicine catalogs, and active chairside drafts in IndexedDB, so that brief ISP drops or power switchovers never lose clinical work.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** `FEAT_CORE_PMS_5WAY_LOOKUP`
- **Acceptance Criteria:**
  1. Service Worker + Dexie.js caches: (a) today's confirmed schedule & waiting queue, (b) active `feature_flags` & `tenant_settings`, (c) medicine formulary & procedure fee catalog, and (d) active chairside encounter drafts.
  2. Chairside odontogram and vital-sign edits write to IndexedDB immediately (`0 ms` UI latency) and enqueue mutations with an `X-Idempotency-Key: UUID` header.
  3. Upon network restoration, queued mutations replay automatically in order without duplicating records, and an offline/sync status pill is clearly shown in the header.

#### US-P0-012: Continuous PostgreSQL WAL Archiving & Automated DR Drills
- **Story:** As a **DevOps / SRE Engineer**, I want continuous PostgreSQL WAL archiving to encrypted multi-AZ object storage with daily automated snapshot restoration checks, so that the platform guarantees `RPO < 5 mins` and `RTO < 30 mins`.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** Control Plane Core
- **Acceptance Criteria:**
  1. Continuous WAL shipping archives transaction logs every `< 5 minutes` with AES-256 encryption at rest.
  2. Daily automated restore drill verifies snapshot integrity, RLS policies, and recovery time `< 30 minutes`, alerting engineering on failure.


