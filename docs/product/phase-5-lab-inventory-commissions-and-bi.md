> **Historical V4 source.** See the [proposed V4.1 baseline](../v4.1/README.md) and [story mapping](../v4.1/TRACEABILITY.md) before implementation. The V4.1 contracts supersede conflicting V4 rules when accepted.

# Phase 5: External Lab Portal, FIFO Supply Chain, Specialist Commissions, Multi-Branch & Executive BI

**Phase Goal:** Scale the platform for growth-stage and enterprise multi-branch dental polyclinics by connecting clinics to external dental laboratories via a strictly Zero-PII Lab Portal, automating dental consumables procurement with chairside BOM + wastage deduction and FIFO stock valuation, automating visiting specialist commission payouts with Lab-Cost Reserve Escrow & verified GRN true-ups, and delivering real-time executive Business Intelligence across single and multi-branch organizations.

**Source Traceability:**
- **FRD V4:** Modules 5 & 7, Sections 3.5, 3.6, 4.1 (Phase 5), Section 5.1 (Rules 5, 6, 10, 15), Use Cases 4 (lab & commission), 6 (step 3), 8, Section 7 (RBAC Matrix)
- **TRD V4:** Sections 3.2 (Zero-PII Lab Serializer), 4.4, 5.3 (Commission & Lab Reserve Escrow Algorithm), 6 (`/api/v1/lab-portal/orders/:id`), 7.3 (Zero-PII Lab Security SLA)
- **Feature Flags:** `FEAT_EXTERNAL_LAB_PORTAL`, `FEAT_FIFO_INVENTORY_PO_GRN`, `FEAT_SPECIALIST_COMMISSIONS`, `FEAT_MULTI_BRANCH_ROLLUP`

---

## PRD-P5-01: Zero-PII External Dental Lab Portal & Prosthesis Lifecycle Tracking

### 1. Problem Statement & Business Objective
Dental clinics frequently lose track of crowns, bridges, veneers, and dentures sent to external labs—causing patients to arrive for fitting appointments when the prosthesis hasn't arrived—while sharing paper slips or WhatsApp messages leaks patient phone numbers and PII to external technicians. A dedicated Zero-PII External Lab Portal coordinates fabrication, CAD previews, lab invoices, physical delivery verification, and automated patient fitting confirmations without exposing any patient contact details.

### 2. Scope
- **In-Scope:** Digital Lab Work Order submission from surgery, multi-unit lab order linking to parent treatment packages, strictly Zero-PII External Lab Partner Portal (`ZeroPiiLabOrderDto`), live fabrication status updates, 3D CAD/prosthesis photo uploads, digital lab invoice submission (NPR), physical delivery verification at reception (`Verify Lab Case Received`), automatic green fitting-badge & patient 1-click fitting confirmation dispatch, and lab payable ledger.
- **Out-of-Scope:** Direct 3D intraoral STL scanner CAD editing inside the browser.

### 3. Success Metrics & Production SLAs
- **Zero-PII Enforcement:** `100%` of Lab Portal API responses verified by automated CI tests to contain zero patient PII keys (`full_name`, `phone_primary`, `email`, `tole_neighborhood`, `medical_red_flags`).
- **Partner Isolation:** Lab users see strictly `WHERE tenant_id = $tenant_id AND lab_vendor_id = current_user.lab_vendor_id`.

---

### EPIC-P5-01: Zero-PII External Lab Work Orders, Portal & Physical Delivery Verification

#### US-P5-001: Submit Digital Dental Lab Work Order Linked to Parent Treatment Package
- **Story:** As a **General Dentist or Visiting Specialist**, I want to submit a digital lab work order (Zirconia/PFM crown, multi-unit bridge, veneer, aligner, denture) with tooth numbers, shade, bite/margin notes, intraoral photos, and requested return date linked to the parent treatment package, so that external labs receive clear instructions and multi-unit lab fees are deducted once against total package revenue.
- **Priority:** `P1 - Should Have` (Add-On)
- **Feature Flag:** `FEAT_EXTERNAL_LAB_PORTAL`
- **Acceptance Criteria:**
  1. Dentist creates a lab order from an active encounter/package specifying vendor, prosthesis type, FDI tooth numbers (single or multi-unit, e.g., 3-unit bridge `#45–47`), shade code (e.g., `A2`), margin/bite notes, agreed lab cost (NPR), requested delivery BS/AD date, and selected intraoral photos.
  2. Multi-unit orders link to a single parent `treatment_packages` record so the lab cost is deducted once from total package revenue (Rule 5.1.6).
  3. Submitting dispatches an instant portal/email alert to the assigned external dental laboratory.

#### US-P5-002: Zero-PII External Dental Lab Partner Portal (Status, CAD Previews & Digital Lab Invoice)
- **Story:** As an **External Dental Lab Partner**, I want to log into a restricted Lab Portal showing only clinical job specifications (Clinic Name, Doctor Name, OPD Reference ID, Age/Gender, Teeth, Shade, Notes—with zero patient phone/email/address) to update fabrication status, upload CAD/finished photos, and submit our digital lab invoice, so that clinic reception and dentists stay updated in real time.
- **Priority:** `P1 - Should Have` (Add-On)
- **Feature Flag:** `FEAT_EXTERNAL_LAB_PORTAL`
- **Acceptance Criteria:**
  1. Lab Partner accounts (`EXTERNAL_LAB_PARTNER`) are governed by `max_external_lab_partners` (not staff seats) and scoped strictly by `(tenant_id, lab_vendor_id)`.
  2. `GET / PATCH /api/v1/lab-portal/orders/:id` serializes responses exclusively through `ZeroPiiLabOrderDto` (`lab_order_id`, `opd_id`, `patient_age_years`, `patient_gender`, `doctor_name`, `fdi_tooth_numbers`, `prosthesis_type`, `shade_code`, `margin_bite_notes`, `clinical_attachment_urls`, `expected_delivery_at_utc`).
  3. Lab updates live status (`Order Accepted → In Fabrication → Dispatched for Trial → Final Prosthesis Dispatched`), posts expected delivery dates/courier notes, uploads 3D CAD preview or finished photos, and attaches the digital Lab Invoice (NPR).
  4. Lab Partners can view only their own Lab Payable Ledger (no access to clinic revenue or other labs).
- **Technical Notes:** TRD Section 3.2 & 6; covers Use Case 8 (step 2).

#### US-P5-003: Reception Physical Delivery Verification & Automated Patient Fitting Confirmation
- **Story:** As a **Front Desk Receptionist**, I want to click **Verify Lab Case Received** when a physical crown or denture arrives at the clinic so that the digital lab invoice posts to Accounts Payable, trues up the specialist's Lab Reserve Escrow, turns the patient's fitting appointment badge green (`Crown Ready in Clinic`), and invites the patient to confirm their fitting visit.
- **Priority:** `P1 - Should Have` (Add-On)
- **Feature Flag:** `FEAT_EXTERNAL_LAB_PORTAL`
- **Acceptance Criteria:**
  1. Digital lab invoices remain unposted until Reception/Owner verifies physical delivery (`Verify Lab Case Received`), enforcing Rule 5.1.10.
  2. Verification updates `treatment_packages.verified_lab_cost_npr`, posts the lab invoice to Clinic Accounts Payable, triggers any Specialist Commission Escrow True-Up, and transitions the fitting appointment's lab badge to green (`Crown Ready in Clinic`).
  3. Automatically dispatches a 1-click `"Crown/Prosthesis Ready — Please Confirm Fitting Visit"` alert via SMS, WhatsApp, and parallel Email (if email is on file).
  4. Dentist updates order to `Fitted in Mouth` upon cementation/delivery.
- **Technical Notes:** Covers Use Case 4 (step 3) & Use Case 8 (step 3).

---

## PRD-P5-02: Dental Supply Chain, Chairside BOM + Wastage Deduction & FIFO Stock Valuation

### 1. Problem Statement & Business Objective
Dental consumables (composite syringes, impression putty, gloves, anesthetic cartridges, endodontic files) have high unit cost and strict expiry dates, yet manual stock registers fail when clinicians have to repeat an impression or use extra material. Combining Purchase Orders, batch/expiry GRNs, automated chairside Bill-of-Materials (BOM) deduction with a 1-click `+1 Repeat / Wastage` tap, and monthly physical stock-take reconciliation delivers accurate FIFO/Weighted Average inventory valuation and true procedure profitability.

### 2. Scope
- **In-Scope:** Supplier Directory & Payable Ledger, Purchase Orders (POs), Goods Receiving Notes (GRNs) with batch/lot numbers & expiry dates, low-stock & near-expiry alerts, automated Chairside BOM stock deduction + 1-click `+1 Repeat / Wastage` override, retail oral-care stock deduction at checkout, monthly Physical Stock-Take Variance Reconciliation, and FIFO / Weighted Average Stock Valuation.
- **Out-of-Scope:** Automated EDI supplier catalog ordering.

### 3. Success Metrics & Production SLAs
- **Zero Unverified Payables:** Supplier invoices require verified GRNs before posting to Accounts Payable (Rule 5.1.10).
- **Wastage Friction:** Clinician logs extra consumables in `1 tap` during encounter sign-off without leaving the chairside modal.

---

### EPIC-P5-02: Procurement (PO/GRN), Supplier Ledger & FIFO/Weighted Average Valuation

#### US-P5-004: Manage Dental Suppliers, Purchase Orders (POs) & Batch/Expiry GRNs
- **Story:** As a **Clinic Owner / Inventory Manager**, I want to maintain a Supplier Directory, issue Purchase Orders when stock drops below minimum thresholds, log Goods Receiving Notes (GRNs) with batch/lot numbers and expiry dates upon delivery, and track supplier invoices/payments, so that we never run out of critical dental materials or use expired stock.
- **Priority:** `P1 - Should Have` (Add-On)
- **Feature Flag:** `FEAT_FIFO_INVENTORY_PO_GRN`
- **Acceptance Criteria:**
  1. Supports Supplier Directory, PO creation (manual or 1-click from low-stock alert), and GRN intake capturing quantity received, unit cost (NPR), batch/lot number, and expiry date per branch warehouse.
  2. Automated dashboard and email alerts trigger when item stock falls below minimum threshold or batches approach expiry (e.g., 30/60/90 days).
  3. Supplier invoices link to verified GRNs before posting to Accounts Payable (Rule 5.1.10), tracking partial/full supplier payments.

#### US-P5-005: Chairside BOM Auto-Deduction, `+1 Repeat / Wastage` Tap & Monthly Stock-Take Valuation
- **Story:** As a **General Dentist** and **Clinic Owner**, I want completing a procedure to auto-deduct its standard Bill-of-Materials (BOM) kit while letting me tap `+1 Repeat / Wastage` for extra materials used (e.g., extra impression putty), paired with monthly physical stock-take variance reconciliation and FIFO/Weighted Average valuation, so that inventory counts and procedure material costs remain accurate.
- **Priority:** `P1 - Should Have` (Add-On)
- **Feature Flag:** `FEAT_FIFO_INVENTORY_PO_GRN`
- **Acceptance Criteria:**
  1. Each procedure template defines a default BOM consumable kit (drawn oldest-expiry/FIFO first from the branch warehouse upon procedure completion).
  2. Encounter sign-off modal offers 1-click `+1 Repeat / Wastage` buttons for key consumables (e.g., `+1 Repeat Impression Putty`, `+1 Composite Capsule`), logging wastage reason and deducting stock immediately.
  3. Monthly Physical Stock-Take workflow allows entering counted quantities per batch, computing variance value, and requiring `CLINIC_OWNER_ADMIN` approval to post adjustment entries.
  4. Real-time stock valuation report computes total inventory value using configurable FIFO or Weighted Average costing and feeds material cost into Procedure Profitability BI.
- **Technical Notes:** Enforces Rule 5.1.15; covers Use Case 8 (step 4).

---

## PRD-P5-03: Visiting Specialist Commission Engine (Lab Reserve Escrow & True-Up)

### 1. Problem Statement & Business Objective
Nepali dental clinics rely heavily on visiting specialists (Orthodontists, Endodontists, Oral Surgeons, Prosthodontists) paid a percentage split or fixed fee after deducting external lab costs. On multi-visit installment packages (e.g., RCT + Crown), paying commission on Sitting 1 before the external lab invoice arrives causes overpayments if the patient drops out or lab costs change. A deterministic Lab-Cost Reserve Escrow and GRN true-up engine eliminates manual spreadsheet errors and payout disputes.

### 2. Scope
- **In-Scope:** Flexible commission rules (by doctor, procedure category, branch, contract period; `% split` or fixed fee), Standard Lab-Cost Reserve Escrow allocation per installment, automatic GRN True-Up when verified lab invoice posts, configurable clinic discount sharing policy, automatic proportional reversal on IRD Credit Notes/refunds, and printable/emailed itemized payout statements.
- **Out-of-Scope:** Automated bank payroll transfer execution.

### 3. Success Metrics & Production SLAs
- **Calculation Determinism:** `100%` exact NPR reconciliation verified via automated unit tests covering multi-sitting installments, lab reserve escrow, GRN variance true-ups (higher & lower lab bills), discounts, and Credit Notes.

---

### EPIC-P5-03: Specialist Commission Rules, Lab Reserve Escrow & Itemized Payout Statements

#### US-P5-006: Configure Specialist Commission Contracts & Discount Sharing Policies
- **Story:** As a **Clinic Owner / Practice Manager**, I want to configure commission agreements per visiting specialist by procedure type, branch, and contract period (percentage split or fixed fee) along with how clinic-approved discounts are shared, so that every specialist's contract terms are enforced automatically.
- **Priority:** `P1 - Should Have` (Add-On)
- **Feature Flag:** `FEAT_SPECIALIST_COMMISSIONS`
- **Acceptance Criteria:**
  1. Supports percentage split (`%` of net revenue) or fixed NPR fee per procedure, scoped by `(doctor_id, procedure_category, branch_id, effective_date_range)`.
  2. Supports configurable discount policy per contract (`DEDUCT_FROM_CLINIC_SHARE` vs. `SHARE_PROPORTIONALLY`).
  3. Supports optional deferral mode (`VEST_ON_INSTALLMENT_AFTER_LAB_RESERVE` vs. `HOLD_IN_UNVESTED_ESCROW_UNTIL_PACKAGE_COMPLETION`).

#### US-P5-007: Deterministic Lab-Cost Reserve Escrow, GRN True-Up & Credit-Note Reversal
- **Story:** As a **Clinic Owner**, I want multi-visit package installments to recover the package's Standard Lab Cost Reserve first before accruing visiting specialist commissions, automatically true up any difference once the physical lab invoice is verified, and reverse commissions proportionally on IRD Credit Notes, so that the clinic never overpays specialists.
- **Priority:** `P1 - Should Have` (Add-On)
- **Feature Flag:** `FEAT_SPECIALIST_COMMISSIONS`
- **Acceptance Criteria:**
  1. For each installment collected (`newPaymentAmount`), computes:
     - `effectiveLabCost = pkg.is_lab_reserve_trued_up ? pkg.verified_lab_cost_npr : pkg.standard_lab_reserve_npr`
     - `unrecoveredLabBefore = max(0, effectiveLabCost - pkg.total_collected_npr)`
     - `labRecoveredNow = min(newPaymentAmount, unrecoveredLabBefore)`
     - `netCommissionableNow = newPaymentAmount - labRecoveredNow`
     - `specialistCommissionAccrued = RoundNPR(netCommissionableNow * pkg.specialist_split_pct)`
  2. Example verification (Use Case 4): Package `NPR 18,000`, Reserve `NPR 4,500`, Sitting 1 payment `NPR 5,000` allocates `NPR 4,500` to reserve and accrues commission only on `NPR 500` net revenue.
  3. When Reception verifies physical lab delivery & actual invoice (`verifiedLabInvoiceAmount`), system posts an automatic true-up entry: `commissionTrueUpAdjustment = RoundNPR(-1 * (verifiedLabInvoiceAmount - standard_lab_reserve_npr) * specialist_split_pct)`.
  4. Any owner-approved IRD Credit Note or cancelled package automatically posts a proportional negative adjustment to the specialist's commission ledger.
- **Technical Notes:** Enforces Rules 5.1.5 & 5.1.10; TRD Section 5.3.

#### US-P5-008: Generate, Print & Auto-Email Itemized Specialist Payout Statements
- **Story:** As a **Clinic Owner** (and **Visiting Specialist** viewing own statement), I want to generate an itemized commission payout statement for any specialist and BS/AD date range showing collected fees, verified lab deductions/true-ups, discount adjustments, Credit Notes, and net payout, and print or email it directly to the doctor, so that monthly settlements are transparent and dispute-free.
- **Priority:** `P1 - Should Have` (Add-On)
- **Feature Flag:** `FEAT_SPECIALIST_COMMISSIONS`
- **Acceptance Criteria:**
  1. Owner selects specialist and BS/AD date range to preview and finalize a payout batch (preventing double-payout of already settled ledger entries).
  2. Generates branded itemized PDF statement printable or auto-emailed to the specialist.
  3. Specialists (`DENTIST_SPECIALIST`) and Hygienists (`HYGIENIST`) can view only their own commission/summary statements (per Section 7 Matrix).
- **Technical Notes:** Covers Use Case 6 (step 3).

---

## PRD-P5-04: Multi-Branch Polyclinic Roll-Up & Executive Clinic Owner BI Dashboard

### 1. Problem Statement & Business Objective
Clinic owners managing one or multiple branches need real-time visibility from anywhere (laptop or smartphone) into cash vs. bank-verified QR collections, active staff seat utilization, appointment confirmation vs. no-show rates, true net profitability by procedure (after lab, BOM/wastage, and commissions), chair utilization, and inter-branch operations without waiting for end-of-month accountant spreadsheets.

### 2. Scope
- **In-Scope:** Multi-branch configuration (up to `max_branches`), branch-scoped drawers/schedules/warehouses/fee tiers, inter-branch stock transfers, cross-branch visiting doctor rosters, Live Clinic Owner Pulse dashboard (mobile & desktop responsive), and 3 BI suites (Patient Retention & Recall Analytics, Revenue & Net Profitability by Procedure, Doctor Productivity & Chair Utilization + Multi-Branch Roll-Up).
- **Out-of-Scope:** External BI warehouse connectors (BigQuery/PowerBI streaming).

### 3. Success Metrics & Production SLAs
- **Dashboard Freshness:** Live Pulse tiles reflect finalized receipts, check-ins, confirmations, and seat changes in real time (`< 5 seconds`).
- **Branch Quota Compliance:** Creating branches beyond `tenant_licenses.max_branches` is blocked atomically.

---

### EPIC-P5-04: Multi-Branch Polyclinic Operations & Inter-Branch Transfers

#### US-P5-009: Multi-Branch Warehouses, Fee Tiers, Cross-Branch Rosters & Inter-Branch Stock Transfers
- **Story:** As a **Multi-Branch Polyclinic Owner**, I want to manage multiple branches (up to `max_branches`) with branch-specific cash drawers, dental chairs, inventory warehouses, and fee tiers while scheduling visiting doctors across branches and transferring stock between branches, so that my entire polyclinic group operates on one unified platform.
- **Priority:** `P1 - Should Have` (Add-On)
- **Feature Flag:** `FEAT_MULTI_BRANCH_ROLLUP`
- **Acceptance Criteria:**
  1. Owner can provision branches up to `tenant_licenses.max_branches`, each with isolated EOD cash drawers, chair lists, print/letterhead offsets, warehouse stock, and optional branch fee-tier overrides.
  2. Visiting doctors can hold shift templates across multiple branches on different days without double-booking across branches.
  3. Inventory Managers can execute auditable **Inter-Branch Stock Transfers** (`Dispatched → Received at Destination Branch`) preserving batch numbers, expiry dates, and FIFO valuation.

---

### EPIC-P5-05: Live Clinic Owner Pulse & Multi-Dimensional Executive BI Suite

#### US-P5-010: Live Clinic Owner Pulse Dashboard (Anywhere Mobile & Web Access)
- **Story:** As a **Clinic Owner / Practice Manager**, I want a mobile-friendly real-time Owner Pulse showing daily & monthly Gross Production vs. Net Collections, Cash vs. Bank-Verified QR totals, Scheduled Visit Confirmation Rate %, Active Staff Seat Utilization (e.g., `4 of 5 Seats Active`), Outstanding Patient Dues (`Udharo`), Lab & Supplier Payables, Chair Occupancy %, Walk-In Conversion Rate, and Average Lobby Wait Time, so that I can monitor clinic health from anywhere.
- **Priority:** `P0 - Must Have` (Core single-branch; Multi-branch roll-up gated by `FEAT_MULTI_BRANCH_ROLLUP`)
- **Feature Flag:** `FEAT_CORE_PMS_5WAY_LOOKUP` + `FEAT_MULTI_BRANCH_ROLLUP` (for consolidated multi-branch view)
- **Acceptance Criteria:**
  1. Displays live KPIs filterable by Today / BS Month / BS Fiscal Year (Shrawan–Ashadh) / Custom BS or AD range, and by single branch or All-Branch Roll-Up.
  2. Highlights active staff seat utilization (`X of Y Seats Active`), unverified Stage 1 QR settlements, overdue `Udharo` accounts, and pending Credit Note approvals.
  3. Restricted strictly to `CLINIC_OWNER_ADMIN` (zero access for Reception, Hygienist, Dentist, or Lab roles).

#### US-P5-011: Executive BI Suite — Retention/Recall, Procedure Net Profitability & Doctor/Chair Utilization
- **Story:** As a **Clinic Owner / Practice Manager**, I want interactive BI reports for (1) Patient Retention & Recall Analytics, (2) Revenue & Net Profitability by Procedure, and (3) Doctor Productivity & Chair Utilization (with multi-branch comparison), so that I can optimize chair scheduling, marketing recalls, and procedure pricing based on true profit margins.
- **Priority:** `P1 - Should Have`
- **Feature Flag:** `FEAT_CORE_PMS_5WAY_LOOKUP` (Base BI) + `FEAT_MULTI_BRANCH_ROLLUP` (Cross-Branch)
- **Acceptance Criteria:**
  1. **Patient Retention & Recall BI:** New vs. returning patient ratio, 2-way confirmation rate vs. no-show rate, 6-month hygiene recall conversion broken down by channel (SMS, WhatsApp, Email), and unfinished treatment plan drop-off list with 1-click follow-up actions.
  2. **Revenue & Net Profitability by Procedure BI:** Compares Gross Procedure Fees minus Verified External Lab Costs, BOM + Wastage consumable costs, and Specialist Commissions to display true Net Margin (NPR & `%`) per treatment category.
  3. **Doctor Productivity & Chair Utilization BI:** Revenue per chair hour, procedures completed per clinician, actual vs. scheduled treatment duration variance, and side-by-side multi-branch performance comparisons.
  4. All BI tables support CSV/PDF export for clinic accountants and partners.


