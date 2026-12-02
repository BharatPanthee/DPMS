> **Historical V4 source.** See the [proposed V4.1 baseline](../v4.1/README.md) and [story mapping](../v4.1/TRACEABILITY.md) before implementation. The V4.1 contracts supersede conflicting V4 rules when accepted.

# Unified Cloud Dental PMS (Nepal Edition V4) — Product Requirements, Epics & User Stories

This directory contains the complete, phase-grouped **Product Requirements Documents (PRDs)**, **Epics**, and **User Stories** derived from:
- `Unified Cloud Dental PMS  Functional Specification  Use CasesV4.pdf`
- `Unified Cloud Dental PMS  Technical Requirements Document TRDV4.pdf`

---

## Executive Summary & Delivery Roadmap (Phases 0–5)

| Phase | Phase Document | PRDs | Epics | Stories | Core Milestone & Deliverable |
| :--- | :--- | :---: | :---: | :---: | :--- |
| **Phase 0** | [phase-0-platform-foundation.md](./phase-0-platform-foundation.md) | 3 | 4 | 13 | Multi-Tenant SaaS Control Plane, Seat Quotas, 11 Feature Flags, MFA/6-Role RBAC/RLS, Tenant Branding/Logo, BS (1970–2100) Engine, Offline PWA & DR |
| **Phase 1** | [phase-1-patient-identity-and-comms.md](./phase-1-patient-identity-and-comms.md) | 3 | 6 | 11 | Permanent OPD ID, Auto-Aging, Sub-50 ms 5-Way Phonetic Lookup, 60s Walk-In Intake, Family Linking, Wall QR Staging, Patient Portal & Parallel Email/SMS/WA Engine |
| **Phase 2** | [phase-2-scheduling-confirmation-and-queue.md](./phase-2-scheduling-confirmation-and-queue.md) | 3 | 5 | 10 | Dual-Resource BS/AD Calendar (Doctor + Chair), Immediate Chair Gap Finder, HR Roster, 2-Way Visit Confirmation FSM (T-24h/T-4h Waitlist Recovery) & Live Token Queue with Emergency Override |
| **Phase 3** | [phase-3-chairside-clinical-care.md](./phase-3-chairside-clinical-care.md) | 3 | 6 | 11 | Shared Kiosk 4-Digit Quick PIN Switcher (<80 ms), Pinned Red-Flag Banner, Invasive Vitals/Consent Gate, 4-Layer Adult/Child/Mixed-Dentition FDI Chart, 6-Pt Perio, 3-Tier RVG Bridge, Bilingual Consent & Allergy-Safe 1-Click Rx |
| **Phase 4** | [phase-4-checkout-ird-billing-and-eod.md](./phase-4-checkout-ird-billing-and-eod.md) | 3 | 6 | 10 | Proforma Drafts, Package Installments (`Udharo`), Immutable Nepal IRD Sequential Invoices & Reprint Watermarks, Split Cash/QR Payments (Static & Dynamic Webhooks), Emailed Receipts/Recalls, 2-Stage EOD Reconciliation & Immutable IRD Credit Notes |
| **Phase 5** | [phase-5-lab-inventory-commissions-and-bi.md](./phase-5-lab-inventory-commissions-and-bi.md) | 4 | 5 | 11 | Zero-PII External Lab Portal, Procurement PO/GRN + Chairside BOM/Wastage + FIFO Valuation, Visiting Specialist Commission Engine (Lab Reserve Escrow & GRN True-Up), Multi-Branch Roll-Up & Executive Owner BI |
| **Total** | **6 Phase Blueprints** | **19** | **32** | **66** | **End-to-End Multi-Tenant Nepal Dental SaaS Platform (V4)** |

---

## Complete PRD & Epic Catalog

### Phase 0: Platform Foundation & Multi-Tenant Setup
- **PRD-P0-01:** Multi-Tenant SaaS Control Plane, User Seat Licensing & Feature-Flag Engine (`EPIC-P0-01` | `US-P0-001`–`US-P0-004`)
- **PRD-P0-02:** Authentication, 6-Role RBAC, Tenant Data Isolation & Clinic Settings (`EPIC-P0-02`, `EPIC-P0-03` | `US-P0-005`–`US-P0-009`, `US-P0-013`)
- **PRD-P0-03:** Deterministic BS/AD Calendar Core, Offline-Tolerant PWA & Disaster Recovery (`EPIC-P0-04` | `US-P0-010`–`US-P0-012`)

### Phase 1: Patient Identity, 5-Way Lookup, Rapid Intake, Portal & Parallel Comms
- **PRD-P1-01:** Permanent OPD Identity, Auto-Aging & Sub-Second 5-Way Phonetic Lookup (`EPIC-P1-01`, `EPIC-P1-02` | `US-P1-001`–`US-P1-003`)
- **PRD-P1-02:** 60-Second Walk-In Intake, Family Linking & Wall QR Self-Check-In Staging (`EPIC-P1-03`, `EPIC-P1-04` | `US-P1-004`–`US-P1-007`)
- **PRD-P1-03:** Client-Facing Patient Portal & Parallel Multi-Channel Notification Engine (`EPIC-P1-05`, `EPIC-P1-06` | `US-P1-008`–`US-P1-011`)

### Phase 2: Dual-Resource Scheduling, 2-Way Confirmation, Live Queue & HR Roster
- **PRD-P2-01:** Dual-Resource BS/AD Calendar, Doctor Roster & HR Attendance (`EPIC-P2-01`, `EPIC-P2-02` | `US-P2-001`–`US-P2-004`)
- **PRD-P2-02:** Two-Way Visit Acknowledgement, Confirmation FSM & Waitlist Gap Recovery (`EPIC-P2-03`, `EPIC-P2-04` | `US-P2-005`–`US-P2-008`)
- **PRD-P2-03:** Live Waiting Room Token Queue, Triage & Emergency Priority Override (`EPIC-P2-05` | `US-P2-009`–`US-P2-010`)

### Phase 3: Chairside Clinical Care, Mixed-Dentition Charting, Perio, RVG & Safe Rx
- **PRD-P3-01:** Shared Surgery Workstation Kiosk & 4-Digit Quick PIN Clinician Handoff (`EPIC-P3-01` | `US-P3-001`–`US-P3-002`)
- **PRD-P3-02:** Structured Clinical Encounter, Red-Flag Vitals & Unified Mixed-Dentition FDI / Perio Charting (`EPIC-P3-02`, `EPIC-P3-03`, `EPIC-P3-04` | `US-P3-003`–`US-P3-008`)
- **PRD-P3-03:** 3-Tier RVG X-Ray Bridge, Bilingual Digital Consent & Allergy-Safe 1-Click Rx (`EPIC-P3-05`, `EPIC-P3-06` | `US-P3-009`–`US-P3-011`)

### Phase 4: Checkout, Nepal IRD Billing, Installments & Two-Stage Reconciliation
- **PRD-P4-01:** Proforma Checkout, Treatment Package Installments & Nepal IRD Sequential Invoicing (`EPIC-P4-01`, `EPIC-P4-02` | `US-P4-001`–`US-P4-004`)
- **PRD-P4-02:** Split Payments, Static/Dynamic Nepal QR Gateways & Automated Receipts/Recalls (`EPIC-P4-03`, `EPIC-P4-04` | `US-P4-005`–`US-P4-007`)
- **PRD-P4-03:** Two-Stage End-of-Day Drawer Reconciliation & Immutable IRD Credit Notes (`EPIC-P4-05`, `EPIC-P4-06` | `US-P4-008`–`US-P4-010`)

### Phase 5: External Lab Portal, FIFO Supply Chain, Specialist Commissions, Multi-Branch & BI
- **PRD-P5-01:** Zero-PII External Dental Lab Portal & Prosthesis Lifecycle Tracking (`EPIC-P5-01` | `US-P5-001`–`US-P5-003`)
- **PRD-P5-02:** Dental Supply Chain, Chairside BOM + Wastage Deduction & FIFO Stock Valuation (`EPIC-P5-02` | `US-P5-004`–`US-P5-005`)
- **PRD-P5-03:** Visiting Specialist Commission Engine (Lab Reserve Escrow & True-Up) (`EPIC-P5-03` | `US-P5-006`–`US-P5-008`)
- **PRD-P5-04:** Multi-Branch Polyclinic Roll-Up & Executive Clinic Owner BI Dashboard (`EPIC-P5-04`, `EPIC-P5-05` | `US-P5-009`–`US-P5-011`)

---

## Requirements Traceability Matrix

### 1. Operational Rules (FRD Section 5.1) Coverage
| Rule # | Operational Rule | Covered In Stories |
| :---: | :--- | :--- |
| **5.1.1** | Patient Identity vs. Phone & Estimated BS Birth-Year Auto-Aging | `US-P1-001`, `US-P1-002`, `US-P1-003` |
| **5.1.2** | Wall QR Self-Check-In Staging Queue Approval | `US-P1-006`, `US-P1-007` |
| **5.1.3** | Optional Triage & Emergency Priority Queue Override (Pain 8–10) | `US-P2-009`, `US-P2-010` |
| **5.1.4** | Multi-Visit Package vs. Sitting Installment Billing (No Double-Billing) | `US-P3-006`, `US-P4-002` |
| **5.1.5** | Visiting Specialist Commission on Installments & Lab Reserve Escrow | `US-P5-006`, `US-P5-007` |
| **5.1.6** | Multi-Unit Lab Allocation to Single Parent Treatment Package | `US-P5-001` |
| **5.1.7** | Longitudinal & Mixed-Dentition (Adult 11–48 / Child 51–85) Tooth History | `US-P3-005` |
| **5.1.8** | Two-Stage QR Payment Verification (Desk Recorded → Bank Verified) | `US-P4-005`, `US-P4-008`, `US-P4-009` |
| **5.1.9** | Mandatory Baseline Vitals & Consent Before Invasive Encounter Sign-Off | `US-P3-004` |
| **5.1.10** | Physical Delivery Verification Before Lab/Supplier AP & Commission True-Up | `US-P5-003`, `US-P5-004`, `US-P5-007` |
| **5.1.11** | Two-Way Scheduled Visit Acknowledgement & 1-Tap Confirmation FSM | `US-P2-005`, `US-P2-006`, `US-P2-007`, `US-P2-008` |
| **5.1.12** | Automatic Parallel Email Dispatch (with Guardian Email Inheritance) | `US-P1-005`, `US-P1-008`, `US-P3-010`, `US-P3-011`, `US-P4-007` |
| **5.1.13** | Shared Chairside Kiosk 4-Digit Quick PIN Switch (<80 ms) | `US-P3-001`, `US-P3-002` |
| **5.1.14** | IRD Sequential Invoice Immutability, Reprint Watermarks & Credit Notes | `US-P4-003`, `US-P4-004`, `US-P4-010` |
| **5.1.15** | Chairside BOM Auto-Deduction & `+1 Repeat / Wastage` Override | `US-P5-005` |
| **5.1.16** | Multi-Tenant User Seat Licensing & Per-Tenant Feature-Flag Gating (V4) | `US-P0-001`, `US-P0-002`, `US-P0-003`, `US-P0-006` |

### 2. Feature Flag (`FEAT_*`) Coverage
| Feature Flag | Primary Phase(s) | Stories |
| :--- | :---: | :--- |
| `FEAT_CORE_PMS_5WAY_LOOKUP` | Phases 0–5 | Base clinic capabilities across all phases |
| `FEAT_2WAY_VISIT_CONFIRM` | Phase 2 | `US-P2-005`, `US-P2-006`, `US-P2-007`, `US-P2-008` |
| `FEAT_PARALLEL_EMAIL_ENGINE` | Phases 1–4 | `US-P1-008`, `US-P3-010`, `US-P3-011`, `US-P4-007` |
| `FEAT_WALL_QR_SELF_CHECKIN` | Phase 1 | `US-P1-006`, `US-P1-007` |
| `FEAT_CLIENT_PATIENT_PORTAL` | Phase 1 | `US-P1-010`, `US-P1-011` |
| `FEAT_RVG_FOLDER_BRIDGE` | Phase 3 | `US-P3-009` |
| `FEAT_EXTERNAL_LAB_PORTAL` | Phase 5 | `US-P5-001`, `US-P5-002`, `US-P5-003` |
| `FEAT_SPECIALIST_COMMISSIONS` | Phase 5 | `US-P5-006`, `US-P5-007`, `US-P5-008` |
| `FEAT_FIFO_INVENTORY_PO_GRN` | Phase 5 | `US-P5-004`, `US-P5-005` |
| `FEAT_DYNAMIC_QR_WEBHOOKS` | Phase 4 | `US-P4-006` |
| `FEAT_MULTI_BRANCH_ROLLUP` | Phase 5 | `US-P5-009`, `US-P5-010`, `US-P5-011` |

### 3. Operational Use Cases (FRD Section 6) Coverage
| Use Case | Scenario | Covered Across Phases |
| :---: | :--- | :--- |
| **UC-1** | Regular Patient WITH Mobile Phone & Email (Booking → 2-Way Confirm → Checkout) | Phases 1, 2, 3, 4 |
| **UC-2** | Walk-In Emergency Patient WITHOUT Phone or Known DOB | Phases 1, 2, 3, 4 |
| **UC-3** | Returning Child (Mixed Dentition) Using Shared Family Phone & Email | Phases 1, 3, 4 |
| **UC-4** | Multi-Visit RCT & Zirconia Crown with Installments, Lab Escrow & Confirmations | Phases 2, 3, 4, 5 |
| **UC-5** | Appointment Cancellation, 4-Hour Unconfirmed Recovery & Short-Notice Waitlist | Phase 2 |
| **UC-6** | End-of-Day Cash Drawer Balancing, IRD Credit Notes & Specialist Commission Payout | Phases 4, 5 |
| **UC-7** | Dental Hygienist Scaling Visit with Seamless Chairside Dentist Handoff | Phases 2, 3, 4 |
| **UC-8** | Zero-PII External Dental Lab Collaboration & BOM Stock Replenishment | Phases 3, 5 |
| **UC-9** | Online Appointment Request, Clinic Acknowledgement & 2-Way Confirmation Loop | Phases 1, 2 |
| **UC-10** | Multi-Tenant Onboarding, Seat License Enforcement (5 vs. 10 Seats) & Feature Upgrade | Phase 0 |


