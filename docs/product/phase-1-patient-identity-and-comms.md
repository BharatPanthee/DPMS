> **Historical V4 source.** See the [proposed V4.1 baseline](../v4.1/README.md) and [story mapping](../v4.1/TRACEABILITY.md) before implementation. The V4.1 contracts supersede conflicting V4 rules when accepted.

# Phase 1: Patient Identity, 5-Way Lookup, Rapid Intake, Patient Portal & Parallel Communications

**Phase Goal:** Eliminate paper OPD registers and duplicate patient folders by establishing permanent OPD IDs, sub-50 ms 5-way phonetic/auto-aged patient lookup, 60-second walk-in registration, family/guardian linking, lobby Wall QR self-check-in staging, a 24/7 Patient Portal, and an event-driven Parallel Multi-Channel Notification Engine (SMS, WhatsApp/Viber, and automatic Email).

**Source Traceability:**
- **FRD V4:** Module 2, Sections 3.1, 3.2, 4.1 (Phase 1), Section 5.1 (Rules 1, 2, 12), Use Cases 1 (steps 1–2), 2 (steps 1–3), 3 (steps 1–2, 4), Section 8 (Guardrails 2, 3)
- **TRD V4:** Sections 4.2, 5.1, 5.2 (Email Inheritance & Parallel Dispatcher), 6 (`/api/v1/patients/lookup`), 7.3 (5-Way Lookup & Dispatch SLAs)
- **Feature Flags:** `FEAT_CORE_PMS_5WAY_LOOKUP`, `FEAT_PARALLEL_EMAIL_ENGINE`, `FEAT_WALL_QR_SELF_CHECKIN`, `FEAT_CLIENT_PATIENT_PORTAL`

---

## PRD-P1-01: Permanent OPD Identity, Auto-Aging & Sub-Second 5-Way Phonetic Lookup

### 1. Problem Statement & Business Objective
Many Nepali patients—particularly elderly walk-ins and children—do not carry a personal mobile phone, share a family member's phone, or do not know their exact Date of Birth, and Romanized Nepali spellings vary widely (`Baneshwor`/`Baneswor`, `Shrestha`/`Srestha`). Relying on phone numbers as unique keys causes merged records or duplicates. The system must locate any returning patient in under 1 second regardless of phone ownership or spelling variations.

### 2. Scope
- **In-Scope:** Immutable per-tenant `opd_id` generation, non-unique searchable phone/email attributes, `estimated_bs_birth_year` conversion & Baisakh 1 annual auto-aging, and unified 5-Way Reception Search powered by PostgreSQL `pg_trgm` + Double Metaphone (`dmetaphone`).
- **Out-of-Scope:** Biometric/fingerprint identification.

### 3. Success Metrics & Production SLAs
- **Search Latency:** `P95 < 50 ms` / `P99 < 120 ms` across 500,000 patient rows.
- **Duplicate Prevention:** Duplicate detection prompt triggers before creating new profiles matching phonetic Name + Estimated Birth Year `±5 yrs` + Tole/Ward, Phone, or Email.

---

### EPIC-P1-01: Permanent OPD Identity & Auto-Aged Demographics

#### US-P1-001: Generate Permanent OPD Card ID & Non-Unique Contact Attributes
- **Story:** As a **Front Desk Receptionist**, I want every registered patient to receive an immutable, tenant-prefixed OPD Card ID (e.g., `OPD-2083-0412`) while allowing multiple family members to share a mobile number or email address, so that household members never overwrite or corrupt each other's clinical records.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** `FEAT_CORE_PMS_5WAY_LOOKUP`
- **Acceptance Criteria:**
  1. Creating a patient assigns a unique `(tenant_id, opd_id)` formatted `<opd_prefix>-<BS_Year>-<Seq>` (e.g., `OPD-2083-0412`).
  2. `phone_primary` and `email` are nullable, non-unique fields indexed via partial B-tree indexes (`(tenant_id, phone_primary)` and `(tenant_id, lower(email))`).
  3. The OPD Card ID prints prominently on OPD card slips, receipts, and prescriptions, and supports barcode/QR scanning.
- **Technical Notes:** Enforces Rule 5.1.1; `patients` table schema per TRD Section 4.2.

#### US-P1-002: Approximate Age to Estimated BS Birth Year & Baisakh 1 Auto-Aging
- **Story:** As a **Front Desk Receptionist**, I want to enter an approximate age for walk-in patients who do not know their exact Date of Birth so that the system stores an Estimated BS Birth Year and automatically increments their age every Bikram Sambat New Year (Baisakh 1).
- **Priority:** `P0 - Must Have`
- **Feature Flag:** `FEAT_CORE_PMS_5WAY_LOOKUP`
- **Acceptance Criteria:**
  1. When exact DOB (`dob_ad`) is omitted and approximate age is entered (e.g., `68` in BS `2083`), the system stores `estimated_bs_birth_year = Current_BS_Year - Entered_Age` (`2015`) and sets `is_age_estimated = TRUE`.
  2. Displayed age is dynamically computed as `Current_BS_Year - estimated_bs_birth_year` (or exact DOB when known), ensuring automatic increment on Baisakh 1 without manual edits.
  3. A scheduled BullMQ job on Baisakh 1 validates age-driven flags (such as mixed-dentition bracket transitions).
- **Technical Notes:** Enforces Rule 5.1.1 & Use Case 2.

---

### EPIC-P1-02: Sub-50 ms 5-Way Phonetic Reception Search Engine

#### US-P1-003: Unified 5-Way Patient Lookup Bar
- **Story:** As a **Front Desk Receptionist**, I want a single top search bar that resolves returning patients in under 1 second via 5 lookup methods—Mobile/Email, OPD ID, Phonetic Name + Approx Age (±5 yrs) + Tole, Family/Guardian Link, or Doctor + Recent Visit Date / National ID—so that I never keep patients waiting or create duplicate folders.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** `FEAT_CORE_PMS_5WAY_LOOKUP`
- **Acceptance Criteria:**
  1. **Method 1 (Mobile / Email):** Typing a 10-digit Nepali mobile (`98/97XXXXXXXX`) or email returns matching primary profiles and linked dependents.
  2. **Method 2 (OPD Card ID):** Typing or scanning `OPD-2083-0412` returns an exact B-tree match immediately.
  3. **Method 3 (No Phone / No Slip):** Typing Name + Approx Age + Tole/Ward (e.g., `"Hari Thapa 68 Koteshwor"`) matches Romanized spelling variants (`Baneshwor`/`Baneswor`, `Shrestha`/`Srestha`) using PostgreSQL `pg_trgm` trigram similarity and stored `dmetaphone()` columns, filtered by `estimated_bs_birth_year BETWEEN (Current_BS_Year - approx_age - 5) AND (Current_BS_Year - approx_age + 5)`.
  4. **Method 4 (Family / Guardian):** Searching a family head's phone or email displays the household tree (`Self`, `Spouse`, `Child`, `Elderly Parent`) for 1-click dependent selection.
  5. **Method 5 (Follow-Up / ID):** Filtering by Doctor + Recent Visit Date or Citizenship / National ID / Student ID locates returning patients.
  6. Result cards immediately display OPD ID, auto-aged age, Tole, medical red-flag badges, and outstanding balance (`Udharo`).
- **Technical Notes:** `GET /api/v1/patients/lookup?q=...&mode=...`; verified via `EXPLAIN ANALYZE` benchmark `P95 < 50 ms` at 500k rows (TRD Section 5.1 & 7.3).

---

## PRD-P1-02: 60-Second Walk-In Intake, Family Linking & Wall QR Self-Check-In Staging

### 1. Problem Statement & Business Objective
Walk-in emergencies and busy morning queues require ultra-fast registration without sacrificing duplicate checks or medical safety alerts. Patients with smartphones should also be able to self-check-in via a waiting-room QR standee while keeping reception in control of duplicate verification.

### 2. Scope
- **In-Scope:** 60-Second Express Walk-In intake form, real-time duplicate detection modal, Family/Guardian linking with contact inheritance, and Lobby Wall QR Self-Check-In Staging Queue (`staging_qr_checkins`).
- **Out-of-Scope:** Full clinical charting or billing (Phases 3–4).

### 3. Success Metrics & Production SLAs
- **Walk-In Intake Speed:** Complete registration from open form to printed OPD slip + waiting token in `<= 60 seconds`.
- **Staging Safety:** `100%` of Wall QR submissions require reception verification before creating a `patients` record or issuing a queue token.

---

### EPIC-P1-03: Express Walk-In Registration & Family Account Linking

#### US-P1-004: 60-Second Express Walk-In Registration with Optional Email & No-Phone Toggle
- **Story:** As a **Front Desk Receptionist**, I want an Express Walk-In intake form with a `"No Mobile Phone / No Email"` toggle, optional Email capture, pain score (1–10), chief complaint, and automatic duplicate warning, so that I can register unscheduled patients in under 60 seconds safely.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** `FEAT_CORE_PMS_5WAY_LOOKUP`
- **Acceptance Criteria:**
  1. Form requires only Name, Age (or DOB), Gender, Address (Province/District/Municipality/Ward/Tole), and optional Mobile Phone & Email (explicitly bypassable via `"No Mobile Phone / No Email"` toggle).
  2. Before saving, the system runs a live duplicate check against phonetic Name + Estimated BS Birth Year `±5 yrs` + Tole/Ward, Phone, and Email, allowing reception to either merge/open the existing profile or confirm creation of a new patient.
  3. Reception can log initial chief complaint, triage medical red-flag checkboxes (BP, Diabetes, Blood Thinners, Allergies, Pregnancy), and pain score (`1–10`) in the same form.
  4. Saving generates the permanent OPD ID, offers 1-click OPD Card Slip printing, and optionally places the patient directly onto the Live Waiting Board.
- **Technical Notes:** Covers Use Case 2 & Module 2.

#### US-P1-005: Link Family Dependents with Shared Phone & Email Inheritance
- **Story:** As a **Front Desk Receptionist**, I want to link children or elderly parents to a Family Head/Guardian profile (`guardian_patient_id`), so that receipts, prescriptions, and 2-way appointment confirmations route to the family's mobile/email while keeping each person's clinical chart completely isolated.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** `FEAT_CORE_PMS_5WAY_LOOKUP`
- **Acceptance Criteria:**
  1. Any patient profile can link to a `guardian_patient_id` with a relationship label (`Child`, `Spouse`, `Parent`, `Dependent`).
  2. When a dependent has no personal phone or email, notification routing automatically resolves via `COALESCE(patient.email, guardian.email)` and `COALESCE(patient.phone_primary, guardian.phone_primary)`.
  3. Clinical charts, odontograms, vital signs, and prescriptions remain strictly scoped to the dependent's own `patient_id` and `opd_id`.
- **Technical Notes:** Covers Use Case 3 & TRD Section 4.2 / 5.2.

---

### EPIC-P1-04: Lobby Wall QR Self-Check-In Staging Queue

#### US-P1-006: Patient Smartphone Self-Check-In via Waiting Room Wall QR Standee
- **Story:** As a **Walk-In or Returning Patient**, I want to scan a printed Wall QR Standee in the waiting room to submit my name, age, phone, optional email, and medical history from my phone, so that I skip front-desk clipboard paperwork.
- **Priority:** `P1 - Should Have`
- **Feature Flag:** `FEAT_WALL_QR_SELF_CHECKIN`
- **Acceptance Criteria:**
  1. Clinic Owner can generate and print a tenant/branch-scoped Wall QR Standee PDF from clinic settings.
  2. Scanning the QR opens a mobile-responsive bilingual (Nepali/English) intake form requiring no app download or login.
  3. Submitting writes a record to `staging_qr_checkins` (not `patients`) and shows the patient `"Submitted — Please wait for reception to call your name."`

#### US-P1-007: Reception Staging Queue Approval & Duplicate Verification
- **Story:** As a **Front Desk Receptionist**, I want Wall QR submissions to appear in a real-time Pending Reception Approval Queue with automatic duplicate candidate matches, so that I can verify and approve them into active profiles and issue waiting tokens in one click.
- **Priority:** `P1 - Should Have`
- **Feature Flag:** `FEAT_WALL_QR_SELF_CHECKIN`
- **Acceptance Criteria:**
  1. New `staging_qr_checkins` rows push to the reception workspace in real time via WebSockets with an unread badge count.
  2. Each staging item automatically highlights potential existing patient matches from the 5-Way Search engine.
  3. Reception can click **Match to Existing Patient**, **Approve as New Patient**, or **Reject/Discard**; approval immediately issues a queue token on the Live Waiting Board.
- **Technical Notes:** Enforces Rule 5.1.2.

---

## PRD-P1-03: Client-Facing Patient Portal & Parallel Multi-Channel Notification Engine

### 1. Problem Statement & Business Objective
Patients increasingly expect self-service access to appointments, prescriptions, signed consents, payment receipts, and shared X-rays—and whenever they provide an email address, they expect automatic email copies with calendar passes alongside SMS and WhatsApp.

### 2. Scope
- **In-Scope:** Mobile/Email OTP Patient Portal (unlimited free seats, family switching, appointments, treatment packages, consents, Rx PDFs, receipts, installment ledgers, shared X-rays) and the BullMQ event-driven Parallel Notification Dispatcher (AWS SES/Resend Email + `.ics` + PDFs, Sparrow/Aakash SMS, 1-Click `wa.me`/`viber://` deep-links & WhatsApp Business Cloud API).
- **Out-of-Scope:** Online tele-dentistry video calls.

### 3. Success Metrics & Production SLAs
- **Notification Trigger Latency:** `< 5 seconds` end-to-end dispatch trigger across SMS, WhatsApp, and Email queues.
- **Reliability:** `3x` exponential backoff retries via BullMQ dead-letter handling.
- **Seat Impact:** `0` staff license seats consumed by Patient Portal users.

---

### EPIC-P1-05: Event-Driven Parallel Multi-Channel Notification Dispatcher

#### US-P1-008: Parallel Email Dispatch Engine with Automatic Guardian Fallback
- **Story:** As a **Patient or Family Guardian with an Email Address**, I want every clinic notification (booking acknowledgement, `.ics` calendar invite, 1-click confirmation button, signed bilingual consent PDF, digital Rx PDF, finalized IRD receipt, and 6-month recall) to arrive automatically via Email in parallel with SMS/WhatsApp, so that I have a permanent, searchable digital copy.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** `FEAT_PARALLEL_EMAIL_ENGINE`
- **Acceptance Criteria:**
  1. For every lifecycle event, the dispatcher resolves target email via `COALESCE(patient.email, guardian.email)`.
  2. When non-null and `FEAT_PARALLEL_EMAIL_ENGINE` is enabled, BullMQ enqueues an `EmailDeliveryJob` (AWS SES / Resend SMTP) in parallel with `SmsDeliveryJob` (Sparrow / Aakash SMS).
  3. Appointment emails attach valid RFC 5545 `.ics` files (`STATUS:TENTATIVE` on acknowledgement, updated `STATUS:CONFIRMED` after confirmation).
  4. Consent, Rx, and IRD invoice events attach generated PDFs using the tenant's branding.
  5. Delivery status (`QUEUED`, `SENT`, `FAILED`, `BOUNCED`) is logged per channel with 3x exponential backoff retries.
- **Technical Notes:** Enforces Rule 5.1.12; TRD Section 5.2 & 7.3 (`< 5 s` dispatch SLA).

#### US-P1-009: Nepal Local SMS Gateway & 1-Click WhatsApp/Viber Deep-Link Support
- **Story:** As a **Front Desk Receptionist**, I want automated OTPs and confirmation short-links sent via Nepal SMS gateways (Sparrow SMS / Aakash SMS) alongside 1-click `wa.me` / `viber://` deep links (and optional WhatsApp Business Cloud API), so that every Nepali patient receives timely alerts on their preferred messaging app.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** `FEAT_CORE_PMS_5WAY_LOOKUP`
- **Acceptance Criteria:**
  1. Adapter pattern supports Sparrow SMS and Aakash SMS credentials configured per platform/tenant with custom SMS Sender ID.
  2. Reception screens include 1-click WhatsApp (`https://wa.me/977...`) and Viber (`viber://chat?...`) buttons pre-filled with localized Nepali/English message templates and signed confirmation links.
  3. Optional WhatsApp Business Cloud API webhook support logs template delivery and quick-reply confirmation responses.

---

### EPIC-P1-06: 24/7 Client-Facing Patient & Family Guardian Portal

#### US-P1-010: Passwordless Mobile/Email OTP Login & Household Switcher
- **Story:** As a **Patient or Family Guardian**, I want to log into the Patient Portal using a Mobile SMS OTP or Email OTP and switch between my own profile and linked family dependents, so that I can manage my entire household's dental care securely without remembering passwords.
- **Priority:** `P1 - Should Have`
- **Feature Flag:** `FEAT_CLIENT_PATIENT_PORTAL`
- **Acceptance Criteria:**
  1. Portal authenticates via 6-digit OTP sent to registered `phone_primary` or `email` (5-minute expiry, rate-limited).
  2. Portal sessions use `PATIENT_PORTAL` role and consume `0` clinic staff user seats.
  3. Guardians can switch between linked dependents (`guardian_patient_id`) to view each dependent's appointments, receipts, and clinical shares.

#### US-P1-011: Patient Portal Self-Service Views (Appointments, Treatment Plans, Rx, Consents, Receipts & X-Rays)
- **Story:** As a **Patient**, I want to view and confirm/reschedule upcoming visits, inspect itemized treatment plans and remaining installment balances, download signed consents, digital prescriptions (Rx), and IRD receipts, and view clinician-shared dental X-rays, so that my dental records are accessible 24/7.
- **Priority:** `P1 - Should Have`
- **Feature Flag:** `FEAT_CLIENT_PATIENT_PORTAL`
- **Acceptance Criteria:**
  1. Upcoming visits display live status (`Slot Requested`, `Confirmation Pending`, `Confirmed`) with 1-tap **Confirm Attendance** and **Request Reschedule** actions.
  2. Treatment Plans show package total, sittings completed, installments paid, and remaining balance due.
  3. Patients can download PDFs for signed consents, approved prescriptions, and finalized IRD receipts (subsequent downloads increment `print_count` and display the IRD `COPY OF ORIGINAL` watermark).
  4. Patients can view only X-rays/photos explicitly marked `shared_with_patient = TRUE` by the clinician, served via time-limited signed S3/R2 URLs.
  5. Patients can update their own optional email address in profile settings.


