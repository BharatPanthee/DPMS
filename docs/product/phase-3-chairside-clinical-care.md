> **Historical V4 source.** See the [proposed V4.1 baseline](../v4.1/README.md) and [story mapping](../v4.1/TRACEABILITY.md) before implementation. The V4.1 contracts supersede conflicting V4 rules when accepted.

# Phase 3: Chairside Clinical Care, Mixed-Dentition Charting, Perio, RVG & Safe Rx

**Phase Goal:** Deliver a fast, clinically safe, gloved-hand-friendly chairside surgery workspace supporting 1-second 4-digit Quick PIN clinician handoffs on shared monitors, mandatory vital-sign & bilingual consent checks for invasive care, a 4-layer longitudinal Adult/Child/Mixed-Dentition FDI odontogram, 6-sextant BPE & 6-point periodontal tracking, 3-tier RVG X-ray ingestion, multi-visit treatment packages, and allergy-checked 1-click prescriptions with pre-printed letterhead alignment and auto-email delivery.

**Source Traceability:**
- **FRD V4:** Module 4, Sections 3.3, 3.4, 4.1 (Phase 3), Section 5.1 (Rules 4, 7, 9, 13), Use Cases 1 (step 5), 2 (step 5), 3 (step 3), 4 (steps 1–2), 7, Section 8 (Guardrails 5, 6)
- **TRD V4:** Sections 3.1, 4.4, 5.4, 6 (`/api/v1/auth/kiosk-switch`, `/api/v1/encounters/:id/odontogram`), 7.1 (Letterhead Print Engine), 7.3 (PIN Switch `< 80 ms` SLA)
- **Feature Flags:** `FEAT_CORE_PMS_5WAY_LOOKUP`, `FEAT_RVG_FOLDER_BRIDGE`, `FEAT_PARALLEL_EMAIL_ENGINE`

---

## PRD-P3-01: Shared Surgery Workstation Kiosk & 4-Digit Quick PIN Clinician Handoff

### 1. Problem Statement & Business Objective
Dental hygienists and general dentists routinely share a single chairside monitor during the same patient encounter (e.g., Hygienist spots a deep cavity during scaling and calls the General Dentist over). Full logout/login cycles interrupt care, lose unsaved odontogram edits, and encourage illegal password sharing. A dual-token Kiosk PIN protocol enables sub-second RBAC and audit-trail switching without unmounting the active encounter.

### 2. Scope
- **In-Scope:** MFA-authorized surgery workstation binding (`Workstation_Device_JWT`), per-clinician branch-unique 4-digit Quick PINs (Argon2id hashed), 1-click Chairside Handoff Lock, `< 80 ms` in-memory context switching (`Active_Clinician_JWT`), 15-minute idle timeout, brute-force lockout (5 attempts → 120s lock), and `KIOSK_CONTEXT_SWITCH` audit logging.
- **Out-of-Scope:** Biometric hardware dongles or RFID badge readers.

### 3. Success Metrics & Production SLAs
- **PIN Switch Latency:** `P95 < 80 ms` in-memory React context swap preserving unsaved odontogram, vital-sign, and X-ray modal states.
- **Security Lockout:** `5` consecutive failed PIN attempts lock the PIN pad for `120 seconds` and require full password authentication to unlock.

---

### EPIC-P3-01: Dual-Token Shared Surgery Kiosk & Instant Clinician Context Switching

#### US-P3-001: Authorize & Bind Shared Surgery Workstation Device
- **Story:** As a **Clinic Owner / Admin**, I want to bind a physical chairside monitor to our tenant, branch, and dental chair once using MFA, so that rostered clinicians can safely use 4-digit Quick PIN switching on that workstation.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** `FEAT_CORE_PMS_5WAY_LOOKUP`
- **Acceptance Criteria:**
  1. `POST /api/v1/auth/workstation/bind` requires `CLINIC_OWNER_ADMIN` with verified MFA and issues an HTTP-only `Workstation_Device_JWT` scoped to `(tenant_id, branch_id, chair_id)` valid for 30 days.
  2. Clinic Owners can view and revoke bound workstations from Admin Settings at any time.
  3. Each active clinician (`DENTIST_SPECIALIST`, `HYGIENIST`) sets a 4-digit PIN unique within `(tenant_id, branch_id)`, stored exclusively as an Argon2id hash in `users.kiosk_pin_hash`.

#### US-P3-002: 1-Second 4-Digit Quick PIN Switch & Chairside Handoff Lock
- **Story:** As a **Dental Hygienist or General Dentist**, I want to lock the chairside screen in Handoff Mode with one click or enter my personal 4-digit Quick PIN to switch the active clinician session and audit trail in under 1 second without closing the open patient chart, so that Hygienist-to-Dentist handoffs are seamless and auditable.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** `FEAT_CORE_PMS_5WAY_LOOKUP`
- **Acceptance Criteria:**
  1. Submitting `{ pin, current_encounter_id }` + `Workstation_Device_JWT` to `POST /api/v1/auth/kiosk-switch` verifies the Argon2id hash against active rostered clinicians for that branch and returns a short-lived `Active_Clinician_JWT` (15-min sliding idle timeout).
  2. Frontend swaps active user context and RBAC permissions in `< 80 ms` without unmounting React state—preserving unsaved odontogram edits, vital signs, and open X-ray modals while attributing all subsequent actions and Rx sign-offs to the new clinician.
  3. Every switch logs a `KIOSK_CONTEXT_SWITCH` audit event capturing previous clinician, new clinician, chair ID, and encounter ID.
  4. `5` consecutive failed PIN entries lock the PIN pad for `120 seconds` and require full password authentication to reset.
- **Technical Notes:** Enforces Rule 5.1.13; covers Use Case 7 (step 3) & TRD Section 3.1.

---

## PRD-P3-02: Structured Clinical Encounter, Red-Flag Vitals & Unified Mixed-Dentition FDI / Perio Charting

### 1. Problem Statement & Business Objective
Paper dental folders obscure critical medical alerts (blood thinners, uncontrolled diabetes, drug allergies), overwrite historical tooth status, and fail to handle children aged 5–13 who have both deciduous and permanent teeth simultaneously. Clinicians need a structured, versioned encounter workflow with a permanently pinned medical alert banner, database-enforced invasive vital-sign safety gates, an anatomical 4-layer longitudinal FDI odontogram, and touch-friendly periodontal charting.

### 2. Scope
- **In-Scope:** Pinned Medical Red-Flag Banner, versioned Medical History / Vitals / Structured Encounter Notes, DB-enforced invasive procedure sign-off gate (Vitals + Bilingual Consent), 60 fps SVG 2D FDI Odontogram (Adult `11–48`, Pediatric `51–85`, Unified Mixed-Dentition ages `5–13`, 5-surface/crown/root, 4 longitudinal layers), 6-sextant BPE + 6-point periodontal pocket depth charting with graphical progression trends, and multi-visit Treatment Package initialization with standard lab-cost reserve configuration.
- **Out-of-Scope:** 3D CBCT DICOM volumetric rendering.

### 3. Success Metrics & Production SLAs
- **Chart Rendering:** Smooth `60 fps` SVG interaction on standard surgery tablets/desktops.
- **Clinical Safety Compliance:** `100%` of invasive procedures blocked from `READY_FOR_CHECKOUT` without baseline vitals and signed bilingual consent (`DB CHECK` constraint).

---

### EPIC-P3-02: Pinned Medical Red-Flag Banner, Versioned Encounters & Invasive Safety Gate

#### US-P3-003: Pinned Medical Red-Flag Banner & Versioned Clinical Encounter Record
- **Story:** As a **Dental Hygienist or Dentist**, I want high-risk medical conditions permanently pinned in a bright red top banner and structured clinical encounters (Chief Complaint, HPI, Vitals, Extraoral/Intraoral Exam, Provisional & Final Diagnosis, Notes, Treatment Decisions) saved as timestamped versions, so that critical safety alerts are never missed and historical notes are never silently overwritten.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** `FEAT_CORE_PMS_5WAY_LOOKUP`
- **Acceptance Criteria:**
  1. `patients.medical_red_flags` (`HIGH_BP`, `DIABETES`, `BLOOD_THINNERS`, `PENICILLIN_ALLERGY`, `ASTHMA`, `PREGNANCY`, `CARDIAC`) displays as a sticky red alert banner across all chairside tabs (Chart, Perio, X-Ray, Rx).
  2. Encounter form captures Chief Complaint, HPI, Pre-Procedure Vitals (`bp_systolic`, `bp_diastolic`, `pulse_bpm`, `temperature`, `spo2`, `random_blood_sugar`), Extraoral/Intraoral Exam, Provisional & Final Diagnosis, Structured Clinical Notes (with 1-click templates), and Treatment Decisions.
  3. All updates to medical history, vitals, and clinical notes append versioned records with clinician ID and UTC timestamp (no destructive overwrite).
  4. All edits auto-save locally to IndexedDB first (`0 ms` latency) for ISP-drop resilience.

#### US-P3-004: Enforce Mandatory Vitals & Signed Consent Before Invasive Encounter Sign-Off
- **Story:** As a **Clinic Clinical Director / Dentist**, I want the system to prevent invasive procedures (extractions, implants, periodontal surgery, endodontics) from being marked complete or moving to `Ready for Checkout` unless baseline vital signs and a signed bilingual digital consent are recorded, so that patient safety and medico-legal compliance are guaranteed.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** `FEAT_CORE_PMS_5WAY_LOOKUP`
- **Acceptance Criteria:**
  1. Procedures flagged `is_invasive_procedure = TRUE` require non-null `bp_systolic`, `bp_diastolic`, `pulse_bpm` (plus RBS where flagged) and non-null `consent_record_id` before encounter completion.
  2. Enforced both in UI (clear inline checklist blocker) and at PostgreSQL level via `CHECK` constraint on `clinical_encounters`.
- **Technical Notes:** Enforces Rule 5.1.9 & TRD Section 4.4.

---

### EPIC-P3-03: 4-Layer Longitudinal Visual Tooth Chart (Adult, Pediatric & Unified Mixed-Dentition)

#### US-P3-005: Age-Driven 2D FDI Odontogram (Adult 11–48, Child 51–85 & Unified Mixed-Dentition)
- **Story:** As a **General Dentist or Pedodontist**, I want an interactive anatomical SVG tooth chart that automatically opens in Pediatric (`< 5 yrs`), Unified Mixed-Dentition (`5–13 yrs`), or Adult (`> 13 yrs`) view and lets me chart individual tooth surfaces (`M/O/D/B/L`), crowns, and roots across 4 longitudinal layers, so that I can track every tooth's history over years without overwriting past sittings.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** `FEAT_CORE_PMS_5WAY_LOOKUP`
- **Acceptance Criteria:**
  1. Opening an encounter computes `patient_age = Current_BS_Year - estimated_bs_birth_year`:
     - `< 5`: Defaults to 20-Tooth Deciduous View (`FDI 51–85`).
     - `5 <= age <= 13`: Defaults to **Unified Mixed-Dentition View** rendering the 32-tooth permanent outer arch (`11–48`) and 20-tooth deciduous inner arch (`51–85`) on a single interactive SVG canvas.
     - `> 13`: Defaults to 32-Tooth Adult View (`FDI 11–48`) with a 1-click toggle for retained deciduous teeth.
  2. Clicking any tooth or surface (`Mesial`, `Occlusal`, `Distal`, `Buccal`, `Lingual`, `Crown`, `Root`) appends an immutable `odontogram_events` row (`POST /api/v1/encounters/:id/odontogram`) tagged with one of 4 clinical layers: `BASELINE`, `ACTIVE_PATHOLOGY`, `PLANNED_TREATMENT`, or `CHRONOLOGICAL_HISTORY`.
  3. Clinicians can scrub through chronological sitting dates to see past states vs. current findings.
- **Technical Notes:** Enforces Rule 5.1.7; covers Use Case 3 (step 3) & TRD Section 4.4 / 5.4.

#### US-P3-006: Initialize Multi-Visit Treatment Packages with Standard Lab-Cost Reserve
- **Story:** As a **General Dentist or Visiting Specialist**, I want to convert planned odontogram treatments into single-visit procedures or multi-visit Parent Treatment Packages (e.g., 3-sitting RCT + Zirconia Crown, Orthodontic Braces) with configured standard lab-cost reserves, so that patients see transparent cost estimates and sitting-by-sitting progress without double-billing.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** `FEAT_CORE_PMS_5WAY_LOOKUP`
- **Acceptance Criteria:**
  1. Dentist selects tooth/teeth and initializes a `treatment_packages` record from clinic package templates (defining total package fee in NPR, planned sitting milestones, and `standard_lab_reserve_npr` when an external lab prosthesis is involved).
  2. Each sitting records clinical milestones completed (e.g., Sitting 1: Access Opening & BMP; Sitting 2: Obturation & Crown Prep; Sitting 3: Crown Cementation) without regenerating the master package charge.
  3. Queuing procedures or packages pushes items to the front-desk Proforma Checkout queue while transitioning queue status to `READY_FOR_CHECKOUT`.
- **Technical Notes:** Enforces Rule 5.1.4 & 5.1.5; covers Use Case 4.

---

### EPIC-P3-04: Dental Hygienist BPE, 6-Point Periodontal Charting & Visual Trend Education

#### US-P3-007: Gloved-Hand 6-Sextant BPE & 6-Point Periodontal Pocket Charting
- **Story:** As a **Dental Hygienist or Periodontist**, I want a touch- and numpad-friendly grid with auto-advance to record 6-sextant BPE scores, 6-point pocket depths (mm), bleeding on probing, plaque scores, and tooth mobility, so that I can chart periodontal health rapidly with gloved hands.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** `FEAT_CORE_PMS_5WAY_LOOKUP`
- **Acceptance Criteria:**
  1. Supports rapid 6-sextant BPE input (`0–4` + `*` furcation) for routine checkups.
  2. Full periodontal grid supports 6 sites per tooth (`MB, B, DB, ML, L, DL`) with numeric keypad auto-advance, colour-coding pockets `>= 4 mm` amber and `>= 6 mm` red, plus bleeding, plaque, and mobility toggles.
  3. Hygienist RBAC permits full Perio/Scaling charting, vitals, and queuing hygiene fees, while restricting irreversible dentist-only Rx authoring (view-only Rx per Section 7 Matrix).
- **Technical Notes:** Covers Use Case 7 (steps 1–2).

#### US-P3-008: Graphical Gum Progression Chart & Patient Chairside Education View
- **Story:** As a **Dental Hygienist**, I want the system to automatically generate a visual Graphical Gum Progression Chart comparing today's pocket depths and bleeding scores against prior visits alongside before/after scaling photos, so that patients understand their healing progress and accept preventive care.
- **Priority:** `P1 - Should Have`
- **Feature Flag:** `FEAT_CORE_PMS_5WAY_LOOKUP`
- **Acceptance Criteria:**
  1. Automatically plots longitudinal mean pocket depth, bleeding %, and plaque % trends across historical visits.
  2. Provides a clean "Patient Review Mode" toggle displaying tooth chart, gum trend graph, and attached intraoral photos/X-rays without exposing internal clinic notes or pricing controls.

---

## PRD-P3-03: 3-Tier RVG X-Ray Bridge, Bilingual Digital Consent & Allergy-Safe 1-Click Rx

### 1. Problem Statement & Business Objective
Digital RVG sensors in Nepal (Woodpecker, Vatech, Carestream, Acteon) rely on native Windows TWAIN software rather than browser WebUSB, forcing clinicians into clunky manual file uploads. Meanwhile, clinics need bilingual Nepali/English digital consents and fast, allergy-safe prescription printing that works on both blank paper and pre-printed clinic letterheads while emailing PDFs to patients automatically.

### 2. Scope
- **In-Scope:** 3-Tier RVG X-Ray & Intraoral Photo Ingestion (Local Watched-Folder Bridge / Chrome File System Access API, Direct Clipboard Paste `Ctrl+V`, Smartphone QR Camera Companion), Bilingual (Nepali/English) Digital Treatment Consent & Refusal workflow with auto-email PDF, and Controlled 1-Click Prescription (Rx) module with structured drug database, allergy/red-flag cross-checks, branded vs. pre-printed letterhead margin printing, and auto-email Rx PDF.
- **Out-of-Scope:** Direct native TWAIN driver replacement or pharmacy e-prescribing network integration.

### 3. Success Metrics & Production SLAs
- **RVG Auto-Push:** Newly exported sensor images compress to lossless WebP/DICOM and appear on the active tooth chart within `< 3 seconds`.
- **Allergy Safety:** `100%` of prescriptions matching a patient's recorded `medical_red_flags` / drug allergies display a hard warning requiring explicit clinician override/confirmation before printing.

---

### EPIC-P3-05: 3-Tier RVG X-Ray & Intraoral Photo Ingestion Pipeline

#### US-P3-009: Local Watched-Folder RVG Bridge, Clipboard Paste & Mobile QR Camera Companion
- **Story:** As a **General Dentist**, I want newly captured RVG sensor X-rays to auto-upload from my surgery PC's export folder directly onto the active tooth number (plus fallback `Ctrl+V` clipboard paste and smartphone QR camera capture), so that X-rays and intraoral photos attach to the chart with zero manual file browsing.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** `FEAT_RVG_FOLDER_BRIDGE` (Tier 1 Watched-Folder); Core for Tiers 2 & 3
- **Acceptance Criteria:**
  1. **Tier 1 (Watched-Folder Bridge):** Chrome File System Access API / lightweight local folder watcher monitors the clinic's TWAIN/RVG export directory, compresses new images to lossless WebP/DICOM, uploads to tenant-scoped S3/R2 (counting against `storage_quota_gb`), and pushes them via WebSocket to the active chairside encounter tagged to the selected FDI tooth.
  2. **Tier 2 (Clipboard Paste):** Pressing `Ctrl+V` / `Cmd+V` anywhere in the imaging panel uploads clipboard screenshots/X-rays directly to the active tooth.
  3. **Tier 3 (Mobile QR Camera Companion):** Clicking **Capture via Phone** generates a short-lived encounter QR; scanning opens a mobile camera upload view that streams intraoral photos directly into the chairside encounter.
  4. Clinicians can toggle `shared_with_patient` per image for Patient Portal visibility.
- **Technical Notes:** TRD Section 5.4 & FRD Guardrail 5.

---

### EPIC-P3-06: Bilingual Digital Consent, Treatment Refusal & Controlled 1-Click Rx Engine

#### US-P3-010: Bilingual (Nepali/English) Digital Treatment Consent & Refusal Workflow
- **Story:** As a **Dentist** and **Patient**, I want treatment-specific bilingual (Nepali & English) consent forms (extractions, root canals, implants, orthodontics) and documented refusal forms signed digitally on screen and automatically emailed as PDFs, so that informed consent is fast, understandable, and legally auditable.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** `FEAT_CORE_PMS_5WAY_LOOKUP` + `FEAT_PARALLEL_EMAIL_ENGINE` (auto-email)
- **Acceptance Criteria:**
  1. System generates procedure-specific bilingual (Nepali + English) consent templates pre-filled with patient name, OPD ID, tooth numbers, doctor name, and BS/AD date.
  2. Captures patient or guardian stylus/touch digital signature (or records a signed **Treatment Refusal** with reason), hashing and storing an immutable PDF snapshot in S3/R2 linked to `clinical_encounters.consent_record_id`.
  3. If `COALESCE(patient.email, guardian.email)` is non-null and `FEAT_PARALLEL_EMAIL_ENGINE` is enabled, automatically emails the signed consent PDF; also allows 1-click print.

#### US-P3-011: Allergy-Checked 1-Click Prescription (Rx) with Pre-Printed Letterhead Alignment & Auto-Email
- **Story:** As a **General Dentist or Visiting Specialist**, I want a structured medication database and 1-click dental Rx bundles that automatically cross-check patient drug allergies and medical red flags (e.g., high BP, pregnancy, pediatric dosing) before printing on blank paper or pre-printed clinic letterheads and auto-emailing the Rx PDF, so that prescribing is fast and clinically safe.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** `FEAT_CORE_PMS_5WAY_LOOKUP` + `FEAT_PARALLEL_EMAIL_ENGINE` (auto-email)
- **Acceptance Criteria:**
  1. Structured medicine formulary stores Generic Name, Brand Name, Strength, Dosage, Frequency, Duration, Route of Administration, pediatric dosing guidance, and allergy/contraindication tags.
  2. Selecting a pre-built bundle (e.g., Post-Extraction Bundle, Acute Pulpitis Bundle) cross-checks `patients.medical_red_flags` (e.g., flags Penicillin allergy on Amoxicillin or NSAID warning on High BP/Pregnancy) and requires explicit clinician review before sign-off.
  3. Printing respects tenant/branch `rx_print_mode` (`FULL_BRANDED_HEADER` vs. `PREPRINTED_LETTERHEAD_OVERLAY` using `--letterhead-top-offset-mm` and `--letterhead-bottom-offset-mm` CSS `@media print` variables) on A4/A5 paper and prominently displays the patient's `OPD ID`.
  4. On clinician approval, if patient/guardian email exists and `FEAT_PARALLEL_EMAIL_ENGINE` is enabled, automatically dispatches the digital Rx PDF via email and makes it downloadable in the Patient Portal.
- **Technical Notes:** Covers Use Cases 1 (step 5) & 2 (step 5); TRD Section 7.1.


