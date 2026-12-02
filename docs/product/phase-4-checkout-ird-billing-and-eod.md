> **Historical V4 source.** See the [proposed V4.1 baseline](../v4.1/README.md) and [story mapping](../v4.1/TRACEABILITY.md) before implementation. The V4.1 contracts supersede conflicting V4 rules when accepted.

# Phase 4: Checkout, Nepal IRD-Compliant Billing, Installments & Two-Stage Payment Reconciliation

**Phase Goal:** Deliver a financially watertight Nepal IRD-compliant billing and checkout workflow separating editable Proforma drafts from immutable sequential PAN/VAT receipts, supporting multi-visit treatment package installments (`Udharo` & advances), split payments with Tier 1 Static QR & Tier 2 Dynamic QR webhooks (Fonepay, eSewa, Khalti), retail oral-care product sales, automated emailed receipts & 6-month recalls, two-stage end-of-day drawer/bank reconciliation, and immutable owner-approved IRD Credit Notes.

**Source Traceability:**
- **FRD V4:** Module 6, Sections 3.2, 3.5, 4.1 (Phase 4), Section 5.1 (Rules 4, 8, 14), Use Cases 1 (step 6), 2 (step 6), 4 (billing steps), 6 (steps 1–2), Section 8 (Guardrail 7)
- **TRD V4:** Sections 4.4, 6 (`/api/v1/billing/invoices/finalize`, `/api/v1/billing/credit-notes`), 7.2 (IRD Compliance & Reprint Watermarking)
- **Feature Flags:** `FEAT_CORE_PMS_5WAY_LOOKUP`, `FEAT_PARALLEL_EMAIL_ENGINE`, `FEAT_DYNAMIC_QR_WEBHOOKS`

---

## PRD-P4-01: Proforma Checkout, Treatment Package Installments & Nepal IRD Sequential Invoicing

### 1. Problem Statement & Business Objective
Nepal Inland Revenue Department (IRD) electronic billing regulations prohibit altering or deleting finalized tax receipts and mandate gapless sequential numbering per Bikram Sambat fiscal year plus reprint watermarking. Meanwhile, dental clinics routinely edit pre-payment discounts, collect multi-visit installments, sell retail toothbrushes/mouthwashes at checkout, and track patient dues (`Udharo`). Separating editable Proforma bills from immutable finalized IRD invoices satisfies both clinical flexibility and tax law.

### 2. Scope
- **In-Scope:** Complete financial accounting model (Gross Production, Approved Discounts, Net Invoiced, Realized Collections, Unallocated Advances/Overpayments, Outstanding Receivables/`Udharo`, IRD Credit Notes), Editable Proforma Draft Bills, Per-Procedure & Multi-Visit Treatment Package installment billing, Retail oral-care line items at checkout, Gapless BS Fiscal-Year Sequential Finalized Invoices (`INV-2083-000412`) with PostgreSQL append-only triggers, `80mm` thermal & A4/A5 PDF templates, and IRD reprint watermarking (`COPY OF ORIGINAL (REPRINT #N)`).
- **Out-of-Scope:** Direct IRD CBMS real-time government API sync (can be added later on top of the compliant sequential ledger).

### 3. Success Metrics & Production SLAs
- **IRD Ledger Immutability:** `100%` of `UPDATE` / `DELETE` attempts on monetary or sequence columns in `ird_invoices` and `ird_credit_notes` rejected at the PostgreSQL trigger level.
- **Zero Double-Billing:** Multi-visit sitting payments deduct cleanly against the single master package fee.

---

### EPIC-P4-01: Proforma Checkout, Package Installments & Financial Accounting Ledger

#### US-P4-001: Editable Proforma Draft Checkout Bill with Discounts & Retail Oral-Care Add-Ons
- **Story:** As a **Front Desk Receptionist**, I want chairside procedures and treatment package sittings to land in an editable Proforma Checkout Bill where I can add retail oral-care items (e.g., medicated toothpaste, mouthwash) and apply approved pre-payment discounts before finalization, so that mistakes are corrected cleanly before issuing a locked IRD receipt.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** `FEAT_CORE_PMS_5WAY_LOOKUP`
- **Acceptance Criteria:**
  1. Moving a patient to `READY_FOR_CHECKOUT` creates or updates an editable `ProformaBill` displaying Gross Production line items from the encounter/package.
  2. Reception can add retail oral-care products from the clinic catalog (auto-deducting retail stock when inventory is enabled) and apply pre-payment discounts (logged to the Owner Accountability Log with reason and staff ID; owner-configured discount cap enforced).
  3. Tax calculation automatically respects tenant `tax_mode` (`PAN_EXEMPT` vs. `VAT_13_PCT`).
  4. Proforma bills are clearly marked `"PROFORMA / DRAFT — NOT A TAX INVOICE"` and never consume an IRD sequential invoice number.

#### US-P4-002: Multi-Visit Treatment Package Installment Billing, Advances & Udharo Ledger
- **Story:** As a **Front Desk Receptionist**, I want to collect partial installment payments or advance deposits against a multi-visit Treatment Package (or leave a remaining `Udharo` balance) across sittings without re-billing the procedure total, so that patients see exact paid vs. remaining balances on every receipt.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** `FEAT_CORE_PMS_5WAY_LOOKUP`
- **Acceptance Criteria:**
  1. Master package fee is recorded once (e.g., `RCT + Crown = NPR 18,000`); each sitting checkout allows collecting any installment amount (e.g., Sitting 1: `NPR 5,000`; Sitting 2: `NPR 7,000`; Sitting 3: `NPR 6,000`).
  2. Receipts clearly display `Package Total`, `Previously Paid`, `Paid Today`, and `Remaining Balance Due (Udharo)`.
  3. Overpayments record cleanly as `Unallocated Patient Advances` usable on future visits.
  4. Financial ledger cleanly distinguishes `Gross Production`, `Approved Discounts`, `Net Invoiced Amount`, `Realized Collections`, `Patient Advances`, and `Outstanding Receivables (Udharo)`.
- **Technical Notes:** Enforces Rule 5.1.4; covers Use Case 4.

---

### EPIC-P4-02: Immutable Nepal IRD Sequential Invoices & Reprint Watermarking

#### US-P4-003: Finalize Immutable Sequential Nepal IRD PAN/VAT Invoice
- **Story:** As a **Front Desk Receptionist**, I want to convert an approved Proforma Bill into a finalized, gapless sequential Nepal IRD PAN/VAT invoice (`INV-2083-000412`) with strict database immutability, so that our clinic complies fully with Nepal IRD electronic billing rules.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** `FEAT_CORE_PMS_5WAY_LOOKUP`
- **Acceptance Criteria:**
  1. `POST /api/v1/billing/invoices/finalize` atomically assigns a gapless sequential `invoice_seq_number` unique per `(tenant_id, branch_id, fiscal_year_bs)` (Shrawan–Ashadh BS fiscal year).
  2. PostgreSQL `BEFORE UPDATE OR DELETE` trigger on `ird_invoices` raises an exception on any attempt to modify monetary columns, change sequence numbers, or delete rows.
  3. Finalization supports `80mm` thermal ESC/POS printing and A4/A5 half-sheet PDF generation showing clinic legal name, PAN/VAT number, BS & AD date, OPD ID, itemized fees, payment breakdown, and staff issuer.
- **Technical Notes:** Enforces Rule 5.1.14 & TRD Section 4.4 / 7.2.

#### US-P4-004: IRD Reprint Counter & Automatic `COPY OF ORIGINAL` Watermarking
- **Story:** As a **Clinic Owner / Auditor**, I want the first print of a finalized invoice labeled `ORIGINAL TAX RECEIPT` and every subsequent print or PDF download automatically watermarked `COPY OF ORIGINAL (REPRINT #N)` with an audit record, so that duplicate receipts cannot be misused and IRD audit requirements are satisfied.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** `FEAT_CORE_PMS_5WAY_LOOKUP`
- **Acceptance Criteria:**
  1. First print/export sets `ird_invoices.print_count = 1` and renders `ORIGINAL TAX RECEIPT`.
  2. Every subsequent print or Patient Portal PDF download atomically increments `print_count` (exempted strictly from the monetary immutability trigger) and overlays a prominent `COPY OF ORIGINAL (REPRINT #N)` watermark.
  3. Each reprint logs actor ID, timestamp, and channel in the audit log.

---

## PRD-P4-02: Split Payments, Static/Dynamic Nepal QR Gateways & Automated Receipts/Recalls

### 1. Problem Statement & Business Objective
Nepali patients frequently pay using mixed modes (e.g., partial Cash + Fonepay/eSewa/Khalti QR or Card POS). Small clinics rely on physical Static QR standees, while larger polyclinics want automated Dynamic Merchant QR APIs that confirm settlement via webhooks. Immediately after checkout, patients should receive digital receipts and have their next visit or 6-month recall scheduled automatically.

### 2. Scope
- **In-Scope:** Split payment tender logging (Cash, Fonepay QR, eSewa, Khalti, Card POS, Bank Transfer), Tier 1 Static QR reference/screenshot capture, Tier 2 Dynamic Merchant QR generation & webhook auto-verification (`FEAT_DYNAMIC_QR_WEBHOOKS`), automated parallel Email & WhatsApp PDF receipt delivery, and automated 6-month hygiene recall scheduling.
- **Out-of-Scope:** International credit card gateway processing (Stripe/PayPal).

### 3. Success Metrics & Production SLAs
- **Webhook Verification:** Dynamic QR payment confirmation reflects on reception checkout screen within `< 3 seconds` of gateway callback.
- **Receipt Delivery:** Parallel email receipt PDF dispatches within `< 5 seconds` of invoice finalization.

---

### EPIC-P4-03: Split Payments, Tier 1 Static QR & Tier 2 Dynamic Nepal QR Webhooks

#### US-P4-005: Record Split Payment Modes & Tier 1 Static QR Standee Reference/Screenshot
- **Story:** As a **Front Desk Receptionist**, I want to settle an invoice using split payment modes (e.g., Cash + Fonepay/eSewa/Khalti QR + Card POS) and log the digital transaction reference number or payment screenshot for Static QR payments, so that every NPR collected is traceable at closing time.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** `FEAT_CORE_PMS_5WAY_LOOKUP`
- **Acceptance Criteria:**
  1. Checkout supports combining multiple tenders (`CASH`, `FONEPAY_QR`, `ESEWA_QR`, `KHALTI_QR`, `CARD_POS`, `BANK_TRANSFER`) whose sum matches the amount collected.
  2. Non-cash Tier 1 Static QR payments require a transaction reference ID (and allow optional screenshot upload) before finalizing, creating `payment_transactions` rows with `reconciliation_stage = 'STAGE_1_DESK_RECORDED'`.
- **Technical Notes:** Enforces Rule 5.1.8.

#### US-P4-006: Tier 2 Dynamic Merchant QR Generation & Auto-Verified Gateway Webhooks
- **Story:** As a **Front Desk Receptionist at a Pro/Enterprise Clinic**, I want the checkout screen to generate an exact-amount Dynamic QR code for Fonepay, eSewa, or Khalti that auto-verifies via webhook/WebSocket when the patient pays, so that I don't need to inspect the patient's phone screen or type reference numbers manually.
- **Priority:** `P1 - Should Have` (Add-On)
- **Feature Flag:** `FEAT_DYNAMIC_QR_WEBHOOKS`
- **Acceptance Criteria:**
  1. Clicking **Generate Dynamic QR** invokes the configured Nepal gateway API (Fonepay WebSocket / eSewa / Khalti) for the exact NPR balance and displays the scannable QR on screen (or customer display).
  2. Verified signed webhook/WebSocket callbacks automatically record gateway transaction ID, mark payment captured, and prevent manual amount tampering.
  3. Tenants without `FEAT_DYNAMIC_QR_WEBHOOKS` cleanly fall back to Tier 1 Static QR reference capture.

---

### EPIC-P4-04: Automated Receipt Delivery & 6-Month Hygiene Recall Scheduling

#### US-P4-007: Automatic Parallel Email & WhatsApp PDF Receipt Dispatch + Next-Visit / 6-Month Recall
- **Story:** As a **Patient** and **Front Desk Receptionist**, I want finalized IRD receipts automatically emailed (with 1-click WhatsApp share) and next-visit or 6-month scaling recall reminders scheduled automatically at checkout, so that patients stay engaged and return for preventive care.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** `FEAT_CORE_PMS_5WAY_LOOKUP` + `FEAT_PARALLEL_EMAIL_ENGINE`
- **Acceptance Criteria:**
  1. Finalizing an invoice automatically enqueues an emailed PDF receipt whenever `COALESCE(patient.email, guardian.email)` is present and `FEAT_PARALLEL_EMAIL_ENGINE` is enabled, plus provides a 1-click WhatsApp receipt share button.
  2. Checkout prompts reception to book the next sitting (triggering 2-way confirmation reminders) or auto-schedules a 6-month hygiene recall (computed via the deterministic BS/AD calendar) routed across SMS, WhatsApp, and Email.
- **Technical Notes:** Covers Use Cases 1 (step 6) & 7 (step 4).

---

## PRD-P4-03: Two-Stage End-of-Day Drawer Reconciliation & Immutable IRD Credit Notes

### 1. Problem Statement & Business Objective
Recording a QR payment at the front desk does not guarantee the money actually settled into the clinic's bank account, and cash drawer shortages or unauthorized post-invoice refunds are major sources of clinic revenue leakage. A two-stage reconciliation workflow (Reception Shift Count → Owner Bank Verification & Lock) paired with immutable IRD Credit Notes ensures NPR 0.00 variance and complete auditability.

### 2. Scope
- **In-Scope:** Stage 1 Reception 2-Minute End-of-Day Cashing Up (physical cash denomination count + QR reference reconciliation), Stage 2 Owner Bank Settlement Verification (`STAGE_2_BANK_VERIFIED`) & Daily Ledger Lock, and Owner-approved Immutable Sequential IRD Credit Notes (`CN-2083-000019`) with proportional commission reversal hooks.
- **Out-of-Scope:** Direct Open Banking automated Nepal bank statement scraping (bank batch reconciliation is uploaded/checked manually against gateway settlement reports).

### 3. Success Metrics & Production SLAs
- **Drawer Close Speed:** Reception completes Stage 1 EOD count in `<= 2 minutes`.
- **Anti-Leakage Audit:** `100%` of post-finalization refunds/adjustments emit immutable `ird_credit_notes` linked to `original_invoice_id` and require `CLINIC_OWNER_ADMIN` approval.

---

### EPIC-P4-05: Two-Stage Daily Drawer Cashing Up & Bank Settlement Verification

#### US-P4-008: Stage 1 — Reception 2-Minute End-of-Day Cash Drawer & QR Count
- **Story:** As a **Front Desk Receptionist**, I want a closing-time End-of-Day Cashing Up screen where I count physical drawer cash and review daily QR reference totals against finalized invoices and Credit Notes, so that I can submit my shift handover in 2 minutes.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** `FEAT_CORE_PMS_5WAY_LOOKUP`
- **Acceptance Criteria:**
  1. Displays system-expected Cash, Fonepay QR, eSewa, Khalti, Card POS, and Bank Transfer totals for the shift/day per branch drawer.
  2. Reception enters counted physical cash (optional NPR denomination breakdown) and verifies QR reference IDs / Dynamic QR webhook settlements, flagging any variance with a mandatory note before submitting Stage 1.
  3. Submitting freezes the shift handover summary for Owner review.
- **Technical Notes:** Covers Use Case 6 (step 1) & Module 6.

#### US-P4-009: Stage 2 — Owner Bank QR Settlement Verification & Daily Ledger Lock
- **Story:** As a **Clinic Owner / Practice Manager**, I want to verify Stage 1 shift counts, reconcile recorded QR/POS transactions against actual bank statement/gateway settlement batches (`Bank Verified`), inspect all daily discounts and Credit Notes, and lock the daily ledger when variance is NPR 0.00, so that no cash or QR settlement goes missing.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** `FEAT_CORE_PMS_5WAY_LOOKUP`
- **Acceptance Criteria:**
  1. Owner views all `STAGE_1_DESK_RECORDED` digital payments and marks matched items `STAGE_2_BANK_VERIFIED` (with bank batch reference/date), while flagging delayed or unmatched settlements as open exceptions.
  2. Owner reviews every pre-payment Proforma discount and post-invoice Credit Note with staff ID and timestamp.
  3. Clicking **Approve & Lock Daily Ledger** locks that branch's financial date against backdated entries and logs the sign-off in the Owner Accountability Log.
- **Technical Notes:** Enforces Rule 5.1.8; covers Use Case 6 (step 2).

---

### EPIC-P4-06: Immutable Owner-Approved IRD Credit Notes (Sales Returns)

#### US-P4-010: Request & Issue Immutable Sequential IRD Credit Note (Sales Return)
- **Story:** As a **Clinic Owner / Practice Manager** (upon receptionist request), I want to approve and issue an immutable sequential IRD Credit Note (`CN-2083-000019`) referencing the original finalized invoice for any post-issuance refund, discount, or cancelled package, so that adjustments comply with Nepal IRD directives and automatically adjust specialist commission ledgers.
- **Priority:** `P0 - Must Have`
- **Feature Flag:** `FEAT_CORE_PMS_5WAY_LOOKUP`
- **Acceptance Criteria:**
  1. Reception can submit a Credit Note / Refund Request specifying `original_invoice_id`, affected line items/amount, and mandatory reason; Reception cannot self-approve (`No Access` on approve per Section 7 Matrix).
  2. Owner approves via `POST /api/v1/billing/credit-notes` (`CLINIC_OWNER_ADMIN`), atomically generating an immutable sequential `CN-<BS_Year>-<Seq>` record linked via FK to `ird_invoices(id)`.
  3. PostgreSQL append-only trigger blocks any `UPDATE` or `DELETE` on `ird_credit_notes`.
  4. Issuing a Credit Note updates patient balance/refund ledger, triggers proportional specialist commission reversal (Phase 5 hook), prints/auto-emails the Credit Note PDF, and writes to the Owner Accountability Log.
- **Technical Notes:** Enforces Rule 5.1.14; TRD Section 4.4 & 6.


