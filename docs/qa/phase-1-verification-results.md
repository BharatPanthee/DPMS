# DPMS Phase 0 & Phase 1 — End-to-End Test & Live Browser Verification Results

**Baseline Commit Verified:** `4ec323c` (`main`, post-PR #122 & PR #123 merge)  
**Verified Stack:** Node.js `v20.19.1` · PostgreSQL `16.14` · Redis `8.8.0` · Google Chrome (`1440×900` desktop viewport)

---

## 1. Automated Test & Disaster Recovery Execution Summary

| Suite | Command | Result | Duration / Metrics |
|---|---|---:|---|
| V4.1 Docs & Traceability | `npm run validate:docs` | **PASS** | `66/66` stories, `34/34` FRs & AT suites, `1,000` decimal financial sequences |
| `@dpms/shared` Unit Suite | `npm run test --workspace=@dpms/shared` | **3 / 3 PASS** | `121 ms` (52-tooth FDI domain, entitlement continuity, integer paisa arithmetic) |
| `@dpms/bs-calendar` Unit Suite | `npm run test --workspace=@dpms/bs-calendar` | **5 / 5 PASS** | `199 ms` (exhaustive `46,022`-day roundtrip BS `1975–2100`, Shrawan 1 FY, Baisakh 1 anchors) |
| `@dpms/api` Unit Suite | `npm run test --workspace=@dpms/api` | **16 / 16 PASS** | `2,325 ms` (AppModule DI bootstrap, Argon2id, HS256 JWT, TOTP, burst rate limits, live SMS HTTP transport, scoped local-memory patient-asset signatures, S3 timeouts) |
| `@dpms/clinic-pwa` Unit Suite | `npm run test --workspace=@dpms/clinic-pwa` | **10 / 10 PASS** | `185 ms` (ES256 offline leases, Dexie v2 indexes, coalescing, handoff author preservation, SW precache manifest) |
| PostgreSQL 16 + Redis Integration | `npm run test:db` | **19 / 19 PASS** | `8,576 ms` (RLS isolation, `dpms_runtime` zero control-plane privileges, seat/SMS/storage quota races, stalled-upload reservation expiry & cleanup, 5-way phonetic lookup, household cycle guard, parallel notifications, Wall QR atomic approval, Patient Portal OTP & watermarking) |
| Encrypted Full-Schema DR Drill | `npm run dr:drill` | **PASS** | `rtoMs: 3,103 ms` (`<= 1,800,000 ms` budget), `50` tables & `605` rows restored with SHA-256 parity, `42` RLS tables & `6` immutability triggers verified |

---

## 2. Recorded Browser Walkthroughs

1. **Signed-Out Guard, Entitlement & Client-Side Calendar Verification (9 Screens, 183s):**  
   [`recordings/phase-1-signed-out-walkthrough.mp4`](./recordings/phase-1-signed-out-walkthrough.mp4)
2. **Signed-In Live Phase 1 Workflows Against PostgreSQL 16 + Redis + NestJS API (6 Workflows, 14 MB):**  
   [`recordings/phase-1-signed-in-live-workflows.mp4`](./recordings/phase-1-signed-in-live-workflows.mp4)

---

## 3. Part A — Signed-Out 9-Screen Verification & Why Each Screen Is Correct

**Environment:** `http://127.0.0.1:5173/` (`0` console errors, `0` warnings, `0` uncaught JS/React exceptions).

| Screen | Verified UI State & Interactive Check | Why It Is Correct |
|---|---|---|
| **1. Workspace Shell, Auth & Branding** | Header displays `Asia/Kathmandu` date `2083-08-19 BS (2026-12-05 AD) · Nepal FY 2083-84`; sidebar hides disabled add-ons; `Upload Clinic Logo` & `Reset Active Logo` disabled | Fail-closed Owner+MFA branding guard (`US-P0-005`, `US-P0-013`) and deterministic Nepal business-date derivation (`FR-PLAT-04`) |
| **2. Deterministic BS/AD Calendar** | Toggled `BS_PRIMARY_DUAL` ↔ `AD_PRIMARY_DUAL`; entered `2083-01-01` BS → AD `2026-04-14`, `Baisakh (बैशाख)`, Nepal FY `2082-83`, `Baisakh 1 Rollover` badge, 6-month recall `2083-07-01 BS · 2026-10-14 AD` | Exact Nepal Panchanga anchor (`AT-PLAT-04`) and accurate Shrawan 1 fiscal boundary (`2083-01-01` precedes Shrawan 1 so remains FY `2082-83`) |
| **3. Reception Desk (`PatientReceptionCard`)** | `5-Way Lookup` and `Register & Issue OPD ID` disabled when unauthenticated; `Pain Score` blank (`Unknown`) and `Medical History` `UNKNOWN` by default | Prevents unauthenticated patient queries/writes and forbids silent clinical zero-defaults (`FR-ID-01`) |
| **4. Parallel Notification Desk (`NotificationOpsCard`)** | Toggled `Viber (Manual Share)` and `नेपाली Devanagari (ne)` cleanly; `Dispatch Parallel Notification` disabled while signed out | Clearly separates metered SMS/Email from `0`-credit `MANUAL_SHARE` WhatsApp/Viber deep-links (`FR-COM-01`, `FR-COM-03`) |
| **5. Wall QR Check-In (`QrCheckinDeskCard`)** | `Wall QR: ADD-ON OFF` badge; standee generation, queue refresh, and waiting board locked | Enforces `FEAT_WALL_QR_SELF_CHECKIN` entitlement + Owner+MFA standee controls (`AT-ID-02`) |
| **6. Patient & Guardian Portal (`PatientPortalCard`)** | `CLINICAL_DOCUMENTS` and `SHARED_IMAGING` scopes unchecked by default; staff grant button disabled while signed out; public OTP form accessible | Enforces least-privilege default scopes and explicit identity verification evidence (`FR-ID-04`, `AT-ID-04`) |
| **7. Offline Drafts & Sync Queue** | Saved unsigned chairside draft while `Online` in `0 ms` (`LOCAL_ONLY`, `Sync Queue: 1`); `Replay Queued (1)` stayed disabled without session | Instantaneous Dexie IndexedDB chairside persistence while blocking unauthenticated server replay; ES256 lease check enforces when `!isOnline` (`FR-PLAT-05`) |
| **8. Nepal IRD Tax & Print Alignment** | All 9 PAN/VAT & letterhead inputs disabled without Owner+MFA; `38 mm` / `22 mm` calibration preview active | Protects D01/D02 fiscal configuration from unauthorized edits (`US-P0-009`) |
| **9. Usage Meters & Feature-Flag Matrix** | Shows `25 GB` S3 quota, `1,000` monthly SMS credits, `100`-segment Critical OTP reserve, unmetered channel disclosure, and 11-flag matrix (`4 ENABLED`, `7 DISABLED`) | Transparent billing period (`Asia/Kathmandu`) and OTP reserve protection (`US-P0-004`, `US-P0-002`) |

---

## 4. Part B — Signed-In Live Phase 1 End-to-End Workflows (PostgreSQL 16 + Redis + API)

**Environment:** `http://localhost:5173/` proxying `/api` to `http://localhost:3000` against seeded clinic `everest-dental` (`0` JS/React crashes, `0` HTTP 5xx responses).

### Workflow 1 — Clinic Owner Sign-In with Real TOTP MFA & Live Entitlements
- **Action:** Signed in as `owner@everestdental.np` on `everest-dental`; completed `MFA_REQUIRED` challenge with live 6-digit RFC 6238 TOTP code.
- **Verified Output:** Session established (`CLINIC_OWNER_ADMIN · MFA: Verified`); sidebar dynamically unlocked `Wall QR Staging Queue (R2)` and `Patient Portal Admin (R2)` from PostgreSQL + Redis; `FEAT_WALL_QR_SELF_CHECKIN` and `FEAT_CLIENT_PATIENT_PORTAL` flipped to `ENABLED`.
- **Why Correct:** Verifies two-step Argon2id + AES-256-GCM TOTP MFA and live Redis-backed license entitlement hydration.

### Workflow 2 — 5-Way Phonetic Lookup, Household Chart & 60-Second Walk-In Registration
- **Action:** Ran 5-Way Lookup for shared household phone `9841777888`, opened Ramesh Adhikari's chart, then registered walk-in patient **Kamala Tamang** (`FEMALE`, approx age `29`, `9860112233`, `Kathmandu / Koteshwor`).
- **Verified Output:**
  - `9841777888` detected `PHONE` mode and returned **3 distinct candidates** without merging: `OPD-2083-0001` (Ramesh Adhikari, `PHONE_DIRECT`), `OPD-2083-0002` (Sunita Adhikari, `PHONE_DIRECT`), and `OPD-2083-0003` (Pranav Adhikari, 8 yrs, `FAMILY_LINKED` via `GUARDIAN`).
  - Ramesh's chart displayed `OPD-2083-0001`, `PERMANENT` dentition hint, `RECORDED` medical history, `VERIFIED` phone & email, and the guardian household link to Pranav Adhikari.
  - Walk-in registration issued permanent **`OPD-2083-0004`** (`~29 yrs (Est. BS 2054)`), opened the active chart with zero crash, and reset all intake fields (medical history back to `UNKNOWN`, all red-flag checkboxes cleared).
- **Why Correct:** Confirms shared-phone household disambiguation (`AT-ID-01`), deterministic Baisakh 1 birth-year estimation, and clean intake state reset (`PR #122` regression verification).

### Workflow 3 — Parallel Multi-Channel Notification Desk & 1-Click WhatsApp/Viber Deep-Links
- **Action:** Dispatched `Appointment Confirmed (.ics)` (`Appointment Reminders`, `en`) for `OPD-2083-0001` across Email, Nepal SMS, WhatsApp, and Viber, then clicked `Refresh Deliveries`.
- **Verified Output:** Created Notification Intent `1f6f19d6` with 4 independent PostgreSQL delivery rows: `EMAIL` (`PROVIDER_ACCEPTED`), `SMS` (`1 SMS seg`, `PROVIDER_ACCEPTED`), `WHATSAPP_DEEPLINK` (`MANUAL_SHARE` `https://wa.me/9779841777888?...`), and `VIBER_DEEPLINK` (`MANUAL_SHARE` `viber://chat?number=%2B9779841777888&draft=...`).
- **Why Correct:** Proves channel-independent dispatch, 1-segment GSM-7 metering on SMS only, and `0`-credit privacy-safe `MANUAL_SHARE` deep-link generation (`AT-COM-01`, `AT-COM-03`).

### Workflow 4 — Lobby Wall QR Staging Queue Approval & Live Waiting Board
- **Action:** Loaded active branch standee `qr_hNjKy99tQblNUUtCUw8z`, approved pending QR submission **Sita Gurung** (`~34 yrs`, `Pain 7/10`), and stepped through waiting-board stage transitions.
- **Verified Output:** Single-transaction approval issued permanent **`OPD-2083-0005`** + Waiting Token **`T-001`** (`ARRIVED`), removed the item from staging, and transitioned live across **`ARRIVED` → `WAITING` → `IN_CHAIR`**.
- **Why Correct:** Verifies staging quarantine (`staging_qr_checkins` never pollutes `patients` until approved) and atomic OPD + daily token issuance (`AT-ID-02`, `AT-SCH-05`).

### Workflow 5 — 24/7 Patient & Family Guardian Portal Grants & Anti-Enumeration OTP
- **Action:** Issued an explicit `SELF` portal grant for Sunita Adhikari (`OPD-2083-0002`, `SMS`, `9841777888`), then requested a 6-digit SMS OTP for `everest-dental` / `9841777888`.
- **Verified Output:** Issued grant `bc4ca8cb` confirming **`0 clinic staff seats consumed`**, and OTP request returned HTTP `202` with the uniform anti-enumeration notice.
- **Why Correct:** Proves portal accounts never consume licensed clinic staff seats and OTP endpoints leak zero account-existence signals (`AT-ID-04`).

### Workflow 6 — ES256 Server Offline Lease, Owner+MFA IRD Config & Live Usage Accounting
- **Action:** Bound workstation & requested ES256 offline lease, inspected IRD tax settings, and synced live usage meters.
- **Verified Output:** Header pill updated to **`Server Offline Lease Active`** (`ES256` signature verified client-side); all 9 IRD Tax & Rx Letterhead fields unlocked for `Everest Smile Dental Polyclinic Pvt. Ltd.`; **Monthly SMS Credits** updated live from PostgreSQL to **`2 / 1000 (0.2%)`** (`1` segment from Workflow 3 Appointment SMS + `1` segment from Workflow 5 Portal OTP SMS).
- **Why Correct:** Confirms end-to-end cryptographic workstation lease verification (`FR-PLAT-05`) and atomic `usage_events` accounting (`FR-PLAT-01`).

---

## 5. Reproducing Locally

```bash
# 1. Build all workspaces
npm run build

# 2. Apply migrations (0001..0006) & provision least-privilege dpms_runtime role
DATABASE_ADMIN_URL="postgres://<admin>@127.0.0.1:5432/dpms" \
DPMS_RUNTIME_PASSWORD="<local-runtime-pass>" \
npm run db:migrate

# 3. Seed the everest-dental demo clinic (prints dynamically generated dev credentials + current TOTP)
DATABASE_ADMIN_URL="postgres://<admin>@127.0.0.1:5432/dpms" \
DATABASE_URL="postgres://dpms_runtime:<local-runtime-pass>@127.0.0.1:5432/dpms" \
npm run db:seed:demo

# 4. Run API (port 3000) and Clinic PWA (port 5173)
DATABASE_ADMIN_URL="postgres://<admin>@127.0.0.1:5432/dpms" \
DATABASE_URL="postgres://dpms_runtime:<local-runtime-pass>@127.0.0.1:5432/dpms" \
REDIS_URL="redis://127.0.0.1:6379" \
ALLOWED_ORIGINS="http://localhost:5173,http://127.0.0.1:5173,http://localhost:3000" \
node apps/api/dist/main.js

npm run dev --workspace=@dpms/clinic-pwa
```
