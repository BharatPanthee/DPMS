> **Historical V4 source.** See the [proposed V4.1 baseline](../v4.1/README.md) and [story mapping](../v4.1/TRACEABILITY.md) before implementation. The V4.1 contracts supersede conflicting V4 rules when accepted.

# Phase 2: Dual-Resource Scheduling, 2-Way Visit Confirmation, Live Waiting Queue & HR Roster

**Phase Goal:** Eliminate double-booked chairs and reduce appointment no-shows through dual-resource BS/AD scheduling (Doctor Roster + Physical Chair `1..N`), an auditable 2-Way Scheduled Visit Acknowledgement & 1-Tap Confirmation state machine with 4-hour at-risk waitlist recovery, a real-time Waiting Room Token Queue with Emergency Priority Override, and staff shift/attendance/specialist contract management.

**Source Traceability:**
- **FRD V4:** Module 3, Sections 3.1, 3.2, 3.5, 4.1 (Phase 2), Section 5.1 (Rules 3, 11), Use Cases 1 (steps 2–4), 2 (step 4), 5, 9
- **TRD V4:** Sections 4.3, 5.2 (FSM & Signed HMAC Token), 6 (`/api/v1/appointments/:id/acknowledge`, `/api/v1/public/appointments/confirm`), 7.3
- **Feature Flags:** `FEAT_CORE_PMS_5WAY_LOOKUP`, `FEAT_2WAY_VISIT_CONFIRM`, `FEAT_PARALLEL_EMAIL_ENGINE`

---

## PRD-P2-01: Dual-Resource BS/AD Calendar, Doctor Roster & HR Attendance

### 1. Problem Statement & Business Objective
In multi-doctor Nepali dental clinics, scheduling only by doctor causes chair collisions when two doctors are booked onto the same physical chair, while scheduling only by chair ignores visiting specialists' limited clinic days and lunch breaks. The calendar must enforce both resources simultaneously in native BS and AD views.

### 2. Scope
- **In-Scope:** Physical dental chair registry (capped by `max_dental_chairs`), doctor recurring shift templates, leave/holiday blocks, visiting specialist contract schedules, daily staff check-in/check-out attendance, Dual-Resource BS/AD Calendar with PostgreSQL GiST overlap exclusion, procedure-specific durations, and Immediate Chair Gap Finder.
- **Out-of-Scope:** Payroll salary disbursement and tax withholding (specialist commission payouts are in Phase 5).

### 3. Success Metrics & Production SLAs
- **Zero Double-Booking:** `0%` overlapping doctor or physical chair bookings enforced at database level (`EXCLUDE USING gist`).
- **Chair Quota Compliance:** Active chairs cannot exceed `tenant_licenses.max_dental_chairs`.

---

### EPIC-P2-01: Physical Chair Registry, Doctor Rosters, HR Attendance & Specialist Contracts

#### US-P2-001: Manage Physical Dental Chairs Within Tenant Quota
- **Story:** As a **Clinic Owner / Practice Manager**, I want to configure physical dental chairs (`Chair 1..N`) per branch up to our licensed `max_dental_chairs` limit, so that the calendar accurately models our physical clinic capacity.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** `FEAT_CORE_PMS_5WAY_LOOKUP`
- **Acceptance Criteria:**
  1. Owner can create, rename, and activate/deactivate physical chairs per branch.
  2. Creating or activating a chair beyond `tenant_licenses.max_dental_chairs` is rejected with a clear quota error (`CHAIR_QUOTA_EXCEEDED`).
  3. Chairs appear as columns on the Dual-Resource Calendar.

#### US-P2-002: Configure Doctor Shift Templates, Leave Requests, Holidays & Visiting Specialist Contracts
- **Story:** As a **Clinic Owner / Practice Manager**, I want to manage recurring doctor shift schedules (including lunch breaks), planned leaves, clinic/public holidays, daily staff attendance (check-in/out), and formal Visiting Specialist Contracts, so that reception only books doctors when they are actually available.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** `FEAT_CORE_PMS_5WAY_LOOKUP`
- **Acceptance Criteria:**
  1. Owner can define recurring weekly shift templates (e.g., Sun–Fri 10:00–18:00, lunch 13:00–14:00) and visiting specialist schedules (e.g., Orthodontics every Tue/Thu 14:00–18:00).
  2. Staff can log daily attendance check-in/check-out; leave requests and BS/AD clinic holidays visually grey out unavailable slots on the calendar.
  3. Visiting Specialist Contracts store contract start/end dates, assigned branches, and commission agreement references (consumed in Phase 5).

---

### EPIC-P2-02: Dual-Resource BS/AD Calendar & Immediate Chair Gap Finder

#### US-P2-003: Book Appointments with Dual-Resource Overlap Protection (Doctor + Chair)
- **Story:** As a **Front Desk Receptionist**, I want to book appointments on a dual Bikram Sambat (BS) and Gregorian (AD) calendar that validates both the selected Doctor's roster and the Physical Dental Chair's availability with procedure-specific durations, so that double-bookings never happen.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** `FEAT_CORE_PMS_5WAY_LOOKUP`
- **Acceptance Criteria:**
  1. Selecting a procedure auto-populates its configured default duration (e.g., Scaling = 30 min, RCT Sitting = 45 min, Consult = 15 min), editable by reception.
  2. Booking checks doctor shift/leave availability AND chair availability; concurrent bookings on the same `doctor_id` or `dental_chair_id` overlapping `[start_at_utc, end_at_utc)` are blocked atomically via PostgreSQL GiST exclusion constraints.
  3. Calendar toggles seamlessly between BS-primary and AD-primary display and stores both UTC timestamps and deterministic `bs_date_formatted` (`YYYY-MM-DD`).
  4. Supports recurring visits (e.g., monthly orthodontic adjustments) and links directly to a parent treatment package sitting when applicable.
- **Technical Notes:** `appointments` table per TRD Section 4.3 (`CHECK (end_at_utc > start_at_utc)` and `EXCLUDE USING gist`).

#### US-P2-004: Immediate Chair Gap Finder for Walk-In & Emergency Triage
- **Story:** As a **Front Desk Receptionist**, I want an Immediate Chair Gap Finder that scans live doctor rosters and chair schedules to highlight open chair gaps right now (e.g., `"Chair 2 — Dr. Anup — 20 min free"`), so that I can seat urgent walk-ins without disrupting scheduled patients.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** `FEAT_CORE_PMS_5WAY_LOOKUP`
- **Acceptance Criteria:**
  1. One-click **Find Immediate Gap** panel lists all currently free `(Doctor, Chair)` pairs along with minutes available until the next confirmed booking.
  2. Reception can assign a waiting walk-in patient to an open gap in 1 click, creating an active chair assignment and updating the Live Workflow Board.
- **Technical Notes:** Covers Use Case 2 (step 4) & Section 4.1 Step 3A.

---

## PRD-P2-02: Two-Way Visit Acknowledgement, Confirmation FSM & Waitlist Gap Recovery

### 1. Problem Statement & Business Objective
Unconfirmed appointments cause costly empty chair hours. Clinics need a structured, auditable two-way confirmation loop—from online/phone slot request through clinic acknowledgement to 1-tap patient confirmation—backed by an automated 4-hour unconfirmed cutoff that recovers empty slots via a Short-Notice Waitlist.

### 2. Scope
- **In-Scope:** Appointment confirmation state machine (`SLOT_REQUESTED` → `ACKNOWLEDGED_PENDING` → `CONFIRMED_BY_PATIENT` / `RESCHEDULE_REQUESTED` / `UNCONFIRMED_AT_RISK` → `RELEASED_TO_WAITLIST` / `CANCELLED`), HMAC-signed 1-tap public confirmation URLs (`/confirm/:token`), verbal phone confirmation logging, T-24h reminders, T-4h at-risk cron evaluation, Reschedule Follow-Up queue, and Short-Notice Waitlist multi-channel slot blast.
- **Out-of-Scope:** Automated deposit forfeiture or online cancellation fees.

### 3. Success Metrics & Production SLAs
- **Confirmation Update Latency:** Real-time WebSocket calendar badge transition (`Amber → Solid Green`) within `< 1 second` of patient tap.
- **Token Security:** Cryptographically signed HMAC-SHA256 confirmation tokens expiring at `start_at_utc`, stored hashed (SHA-256) in `appointments.confirm_token_hash`.

---

### EPIC-P2-03: Two-Way Scheduled Visit Acknowledgement & 1-Tap Confirmation State Machine

#### US-P2-005: Online/Portal Slot Request & Front-Desk Acknowledgement
- **Story:** As a **Patient** and **Front Desk Receptionist**, I want online/portal booking requests to appear as Blue `Slot Requested` badges until reception verifies doctor and chair availability and clicks **Acknowledge & Hold Slot**, triggering a multi-channel confirmation request, so that no online request is double-booked or ignored.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** `FEAT_2WAY_VISIT_CONFIRM`
- **Acceptance Criteria:**
  1. Patient requests a BS/AD slot via Patient Portal or website; appointment is created in `SLOT_REQUESTED` (Blue badge on reception calendar) and patient receives an instant `"Request received — awaiting clinic acknowledgement"` SMS/Email.
  2. Reception clicks **Acknowledge & Hold Slot** (`POST /api/v1/appointments/:id/acknowledge`) after verifying dual-resource availability (or books directly by phone into `ACKNOWLEDGED_PENDING`).
  3. Status transitions to `ACKNOWLEDGED_PENDING` (Amber badge), generating an HMAC-SHA256 signed token (`token = Base64Url(payload) + "." + HMAC_SHA256(payload, SECRET)`) valid until `start_at_utc`, storing its SHA-256 digest in `confirm_token_hash`.
  4. Parallel Notification Dispatcher sends 1-tap **Confirm Attendance** / **Request Reschedule** links via SMS, WhatsApp, and Email (with tentative `.ics` invite when email is present).
- **Technical Notes:** Enforces Rule 5.1.11; covers Use Cases 1 & 9.

#### US-P2-006: Patient 1-Tap Confirmation, Reschedule Request & Verbal Phone Confirmation
- **Story:** As a **Patient** (or **Front Desk Receptionist** on a phone call), I want to confirm attendance or request a reschedule in one tap from Email, SMS, WhatsApp, or Patient Portal—or have reception log a verbal confirmation—so that my chair time is locked in green with a full audit trail.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** `FEAT_2WAY_VISIT_CONFIRM`
- **Acceptance Criteria:**
  1. Tapping the signed link opens `/confirm/:token` and calls `POST /api/v1/public/appointments/confirm` with `{ token, action: "CONFIRM" | "RESCHEDULE" }`.
  2. On `CONFIRM`, `confirm_status` atomically updates to `CONFIRMED_BY_PATIENT` (Solid Green badge broadcast via WebSocket to reception), logging `confirmed_channel` (`EMAIL_LINK`, `SMS_LINK`, `WHATSAPP_LINK`, `PORTAL`) and UTC timestamp, and emails a confirmed receipt with updated `STATUS:CONFIRMED` `.ics` file if email is on file.
  3. On `RESCHEDULE`, status transitions to `RESCHEDULE_REQUESTED`, adding the patient to the **Reschedule Follow-Up List** and notifying reception.
  4. Reception can click **Log Verbal Confirmation** on any `ACKNOWLEDGED_PENDING` or `UNCONFIRMED_AT_RISK` slot, recording `confirmed_channel = 'VERBAL_PHONE'` and actor staff ID.
  5. Expired or tampered tokens are rejected with HTTP `400/410` and a clear prompt to call the clinic.
- **Technical Notes:** TRD Section 5.2 & 6.

---

### EPIC-P2-04: T-24h Reminders, T-4h At-Risk Cutoff & Short-Notice Waitlist Recovery

#### US-P2-007: Automated T-24h Confirmation Reminder & T-4h Unconfirmed At-Risk Alert
- **Story:** As a **Front Desk Receptionist**, I want the system to automatically resend a confirmation reminder 24 hours before a visit and flash an `Unconfirmed At-Risk` alert 4 hours before the visit if still unconfirmed, so that I can proactively call the patient or release the slot before chair time is wasted.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** `FEAT_2WAY_VISIT_CONFIRM`
- **Acceptance Criteria:**
  1. BullMQ scheduled jobs evaluate `ACKNOWLEDGED_PENDING` slots against tenant-configured lead times (default `T-24h` and `T-4h`).
  2. At `T-24h`, unconfirmed appointments receive a high-priority SMS/WhatsApp/Email reminder with the 1-tap confirm/reschedule link.
  3. At `T-4h`, still-unconfirmed appointments transition to `UNCONFIRMED_AT_RISK`, flashing an amber/red alert badge on the reception calendar and dashboard via WebSocket.
  4. Reception can either click **Log Verbal Confirmation** after calling or click **Release Slot to Short-Notice Waitlist**.
- **Technical Notes:** Covers Use Case 5 & Use Case 9 (step 4).

#### US-P2-008: Short-Notice Waitlist & 1-Click Multi-Channel Slot Recovery Blast
- **Story:** As a **Front Desk Receptionist**, I want to maintain a Short-Notice Waitlist and blast newly released or cancelled chair slots via SMS, WhatsApp, and Email so that the first waitlisted patient to claim the slot locks it automatically in green.
- **Priority:** `P1 - Should Have`
- **Feature Flag:** `FEAT_2WAY_VISIT_CONFIRM`
- **Acceptance Criteria:**
  1. Released, cancelled, or no-show slots place the original patient on the **Reschedule Follow-Up List** (sending a polite reschedule link) so they are not lost to care.
  2. Releasing a slot (`RELEASED_TO_WAITLIST`) opens a filtered Short-Notice Waitlist panel showing patients who requested an earlier date and walk-ins currently waiting in the lobby.
  3. Reception triggers a 1-click SMS/WhatsApp/Email offer with a signed **Confirm & Claim Slot** link.
  4. Atomic first-claim lock ensures only the first patient to tap **Confirm & Claim Slot** secures the appointment (`CONFIRMED_BY_PATIENT`, Green badge); subsequent claimants receive a friendly `"This slot has just been claimed"` notice.
  5. Cancellation and no-show reasons are logged for retention BI reporting.

---

## PRD-P2-03: Live Waiting Room Token Queue, Triage & Emergency Priority Override

### 1. Problem Statement & Business Objective
Clinics handle a mix of confirmed scheduled visits, routine walk-ins, and acute toothache emergencies simultaneously. Without a live digital token board, reception loses track of lobby wait times, clinicians don't know who is next, and high-pain emergencies get stuck behind routine checkups.

### 2. Scope
- **In-Scope:** Real-time 5-stage Live Patient Workflow Board (`ARRIVED` → `TRIAGE` → `WAITING` → `IN_CHAIR` → `READY_FOR_CHECKOUT`), optional triage bypass for routine visits, live elapsed wait-time counters, Pain Score (1–10) capture, and red Emergency Priority Override pinning.
- **Out-of-Scope:** TV lobby waiting-room display casting (can consume the same WebSocket feed as an optional future enhancement).

### 3. Success Metrics & Production SLAs
- **Real-Time Board Sync:** Status transitions reflect across reception and all surgery monitors via Socket.io/WebSockets in `< 500 ms`.
- **Wait-Time Accuracy:** Exact timestamps logged for `arrived_at_utc`, `waiting_at_utc`, `in_chair_at_utc`, and `checkout_ready_at_utc` for Owner BI metrics.

---

### EPIC-P2-05: Live Patient Workflow Board & Emergency Priority Triage

#### US-P2-009: Real-Time 5-Stage Patient Workflow Board & Wait-Time Counter
- **Story:** As a **Front Desk Receptionist, Hygienist, or Dentist**, I want a live waiting room workflow board tracking every arrived patient across `Arrived → Triage → Waiting → In Dental Chair → Ready for Checkout` with live elapsed wait timers, so that everyone knows exact patient flow without shouting across rooms.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** `FEAT_CORE_PMS_5WAY_LOOKUP`
- **Acceptance Criteria:**
  1. Checking in a scheduled or walk-in patient creates a `queue_tokens` entry with a sequential daily token number (`T-01`, `T-02`, ...) and stage `ARRIVED`.
  2. Routine scheduled visits can bypass `TRIAGE` directly (`ARRIVED → WAITING`), enforcing Rule 5.1.3.
  3. Every `WAITING` card displays live elapsed wait time (highlighting prolonged waits, e.g., `> 20 mins`), assigned doctor/chair, confirmation status, and medical red-flag indicators.
  4. All stage transitions broadcast in real time via Socket.io to reception and surgery views and write timestamps used for Average Lobby Wait Time BI.

#### US-P2-010: Pain Score Triage & Red Emergency Priority Override
- **Story:** As a **Front Desk Receptionist**, I want to log a walk-in patient's pain score (1–10) and trigger a red Emergency Priority Override for severe pain or trauma (`8–10`), so that emergency patients are pinned to the top of the waiting board ahead of routine tokens.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** `FEAT_CORE_PMS_5WAY_LOOKUP`
- **Acceptance Criteria:**
  1. Queue intake/triage captures `pain_score` (`1–10`) and chief complaint.
  2. Entering `pain_score >= 8` (or manually toggling Emergency Override with reason) sets `is_emergency_override = TRUE`, pins the patient card to the top of the `WAITING` column with a red badge, and triggers an audible/visual alert on the surgery monitor.
  3. Emergency overrides are recorded in the audit trail.
- **Technical Notes:** Enforces Rule 5.1.3; covers Use Case 2 (step 3).


