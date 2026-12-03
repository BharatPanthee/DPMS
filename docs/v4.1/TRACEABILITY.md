# DPMS V4.1 requirements traceability

All 66 source stories are mapped below. Requirement IDs refer to [FRD.md](FRD.md); suite IDs refer to [DELIVERY-AND-VERIFICATION.md](DELIVERY-AND-VERIFICATION.md). Release labels are proposed delivery scope, not completion status. Every story is retained, revised or explicitly split/deferred.

The [machine-readable registry](traceability.json) is validated against the original phase headings. The original issue bodies/milestones have not been changed by this revision.

## V4 Phase 0

| Source story | V4.1 requirements / acceptance suites | Release | Disposition |
| --- | --- | --- | --- |
| US-P0-001 — Provision New Clinic Tenant with Quotas & Feature Flags | FR-PLAT-01, FR-PLAT-02; Acceptance suites: AT-PLAT-01, AT-PLAT-02 | R0 | Revised: legal entities, distinct staff identities and vendor quotas |
| US-P0-002 — Live Seat & Feature-Flag Upgrade Without Downtime | FR-PLAT-03; Acceptance suites: AT-PLAT-03 | R0, R1 | Revised: online versioned invalidation and downgrade continuity |
| US-P0-003 — Atomic Active Staff Seat Quota Enforcement & Role-Cap Modes | FR-PLAT-01; Acceptance suites: AT-PLAT-01 | R0 | Revised: multi-role distinct seats, missing-license denial, last-owner guard |
| US-P0-004 — Monitor Consumable Usage Meters (S3 Storage & Monthly SMS Credits) | FR-PLAT-01, FR-COM-03; Acceptance suites: AT-PLAT-01, AT-COM-03 | R0, R1 | Revised: quota reservation, retained bytes and billable SMS segments |
| US-P0-005 — Individual Staff Authentication & Mandatory Admin MFA | FR-PLAT-02; Acceptance suites: AT-PLAT-02 | R0 | Revised: separate account types and administrative MFA/recovery |
| US-P0-006 — Enforce Dual-Layer Guard (`@RequireFeature` + `@RequireRoles`) & PostgreSQL RLS | FR-PLAT-02, FR-PLAT-03; Acceptance suites: AT-PLAT-02, AT-PLAT-03 | R0 | Expanded: relationship/branch checks and scoped asynchronous execution |
| US-P0-007 — Immutable Owner Accountability Log | FR-PLAT-02; Acceptance suites: AT-PLAT-02 | R0 | Expanded: access/export audit and protected clinical-version evidence |
| US-P0-008 — Configure Clinic OPD Prefix, Calendar Mode & Slot Defaults | FR-PLAT-04; Acceptance suites: AT-PLAT-04 | R0 | Retained with versioned settings and permanent existing OPD IDs |
| US-P0-009 — Configure Nepal IRD PAN/VAT Mode, Receipt Size & Pre-Printed Letterhead Margins | FR-PLAT-04, FR-FIN-01; Acceptance suites: AT-PLAT-04, AT-FIN-01 | R0, R1 | Revised: effective-dated tax profile and approval gates |
| US-P0-010 — Shared Deterministic BS (1970–2100) ↔ UTC Date Utility | FR-PLAT-04; Acceptance suites: AT-PLAT-04 | R0 | Revised: dataset provenance, date-only values and local timezone |
| US-P0-011 — Offline-Tolerant PWA Shell & Idempotent Sync Queue | FR-PLAT-05; Acceptance suites: AT-PLAT-05 | R0, R1 | Revised: bounded offline drafts and explicit conflict handling |
| US-P0-012 — Continuous PostgreSQL WAL Archiving & Automated DR Drills | FR-PLAT-05; Acceptance suites: AT-PLAT-05 | R0, R1 | Expanded: objects/keys and external financial reconciliation on restore |
| US-P0-013 — Configure & Upload Per-Tenant Clinic Logo & Brand Assets | FR-PLAT-04; Acceptance suites: AT-PLAT-04 | R0, R1 | Revised: versioned raster branding; SVG deferred pending security validation |

## V4 Phase 1

| Source story | V4.1 requirements / acceptance suites | Release | Disposition |
| --- | --- | --- | --- |
| US-P1-001 — Generate Permanent OPD Card ID & Non-Unique Contact Attributes | FR-ID-01; Acceptance suites: AT-ID-01 | R1 | Retained: permanent identity independent from contacts |
| US-P1-002 — Approximate Age to Estimated BS Birth Year & Baisakh 1 Auto-Aging | FR-ID-01, FR-PLAT-04; Acceptance suites: AT-ID-01, AT-PLAT-04 | R1 | Revised: exact DOB precedence and explicit estimate precision |
| US-P1-003 — Unified 5-Way Patient Lookup Bar | FR-ID-01; Acceptance suites: AT-ID-01 | R1 | Expanded: missing-field search and Nepali quality benchmark |
| US-P1-004 — 60-Second Express Walk-In Registration with Optional Email & No-Phone Toggle | FR-ID-02, FR-SCH-05; Acceptance suites: AT-ID-02, AT-SCH-05 | R1 | Revised: minimal urgent intake and auditable duplicate review |
| US-P1-005 — Link Family Dependents with Shared Phone & Email Inheritance | FR-ID-03; Acceptance suites: AT-ID-03 | R1, R2 | Revised: family relationship separated from delegation and delivery permission |
| US-P1-006 — Patient Smartphone Self-Check-In via Waiting Room Wall QR Standee | FR-ID-02, FR-PLAT-04; Acceptance suites: AT-ID-02, AT-PLAT-04 | R2 | Deferred automation: safe QR staging after staff intake is proven |
| US-P1-007 — Reception Staging Queue Approval & Duplicate Verification | FR-ID-02, FR-SCH-05; Acceptance suites: AT-ID-02, AT-SCH-05 | R2 | Revised: atomic approval and replay-safe token issuance |
| US-P1-008 — Parallel Email Dispatch Engine with Automatic Guardian Fallback | FR-COM-01, FR-COM-02, FR-COM-03; Acceptance suites: AT-COM-01, AT-COM-02, AT-COM-03 | R1 | Revised: verified recipients, authorized document delivery and durable intent |
| US-P1-009 — Nepal Local SMS Gateway & 1-Click WhatsApp/Viber Deep-Link Support | FR-COM-01, FR-COM-03; Acceptance suites: AT-COM-01, AT-COM-03 | R1, R2 | Split: local SMS/manual links R1; contracted messaging API R2 |
| US-P1-010 — Passwordless Mobile/Email OTP Login & Household Switcher | FR-ID-03, FR-ID-04; Acceptance suites: AT-ID-03, AT-ID-04 | R2 | Deferred until explicit patient grants and underlying records exist |
| US-P1-011 — Patient Portal Self-Service Views (Appointments, Treatment Plans, Rx, Consents, Receipts & X-Rays) | FR-ID-04, FR-COM-02, FR-FIN-01, FR-CLI-05; Acceptance suites: AT-ID-04, AT-COM-02, AT-FIN-01, AT-CLI-05 | R2 | Revised: scoped views, issued-document records and revocable shares |

## V4 Phase 2

| Source story | V4.1 requirements / acceptance suites | Release | Disposition |
| --- | --- | --- | --- |
| US-P2-001 — Manage Physical Dental Chairs Within Tenant Quota | FR-PLAT-01, FR-SCH-01; Acceptance suites: AT-PLAT-01, AT-SCH-01 | R1 | Retained with future-booking reassignment on chair deactivation |
| US-P2-002 — Configure Doctor Shift Templates, Leave Requests, Holidays & Visiting Specialist Contracts | FR-SCH-01, FR-OPS-03; Acceptance suites: AT-SCH-01, AT-OPS-03 | R1, R3 | Split: roster/attendance R1; automated commission contract consumption R3 |
| US-P2-003 — Book Appointments with Dual-Resource Overlap Protection (Doctor + Chair) | FR-SCH-02, FR-PLAT-04; Acceptance suites: AT-SCH-02, AT-PLAT-04 | R1 | Revised: requests distinct from reservations and explicit recurrence semantics |
| US-P2-004 — Immediate Chair Gap Finder for Walk-In & Emergency Triage | FR-SCH-02, FR-SCH-05; Acceptance suites: AT-SCH-02, AT-SCH-05 | R1 | Revised: pending holds, cleanup and live occupancy included |
| US-P2-005 — Online/Portal Slot Request & Front-Desk Acknowledgement | FR-SCH-02, FR-COM-01; Acceptance suites: AT-SCH-02, AT-COM-01 | R1, R2 | Split: reception/core requests R1; self-service portal surface R2 |
| US-P2-006 — Patient 1-Tap Confirmation, Reschedule Request & Verbal Phone Confirmation | FR-SCH-03, FR-COM-02; Acceptance suites: AT-SCH-03, AT-COM-02 | R1 | Expanded: action/version nonce and no mutation on GET |
| US-P2-007 — Automated T-24h Confirmation Reminder & T-4h Unconfirmed At-Risk Alert | FR-SCH-03, FR-SCH-04, FR-COM-02; Acceptance suites: AT-SCH-03, AT-SCH-04, AT-COM-02 | R1 | Revised: late bookings and stale-job suppression |
| US-P2-008 — Short-Notice Waitlist & 1-Click Multi-Channel Slot Recovery Blast | FR-SCH-04, FR-COM-01; Acceptance suites: AT-SCH-04, AT-COM-01 | R2 | Revised: one winning new appointment; original patient history retained |
| US-P2-009 — Real-Time 5-Stage Patient Workflow Board & Wait-Time Counter | FR-SCH-05; Acceptance suites: AT-SCH-05 | R1 | Expanded: departures, chair overrun and checkout with dues |
| US-P2-010 — Pain Score Triage & Red Emergency Priority Override | FR-SCH-05; Acceptance suites: AT-SCH-05 | R1 | Revised: pain 0-10/unknown and clinician-reviewed priority |

## V4 Phase 3

| Source story | V4.1 requirements / acceptance suites | Release | Disposition |
| --- | --- | --- | --- |
| US-P3-001 — Authorize & Bind Shared Surgery Workstation Device | FR-CLI-01, FR-PLAT-02; Acceptance suites: AT-CLI-01, AT-PLAT-02 | R1 | Revised: selected clinician + PIN, device and identity scopes |
| US-P3-002 — 1-Second 4-Digit Quick PIN Switch & Chairside Handoff Lock | FR-CLI-01, FR-PLAT-05; Acceptance suites: AT-CLI-01, AT-PLAT-05 | R1 | Revised: actor-preserving drafts and online handoff verification |
| US-P3-003 — Pinned Medical Red-Flag Banner & Versioned Clinical Encounter Record | FR-CLI-02, FR-PLAT-05; Acceptance suites: AT-CLI-02, AT-PLAT-05 | R1 | Expanded: unknown/stale history, versioned drafts and signed addenda |
| US-P3-004 — Enforce Mandatory Vitals & Signed Consent Before Invasive Encounter Sign-Off | FR-CLI-02; Acceptance suites: AT-CLI-02 | R1 | Revised: consent validity and policy-required observations, not UUID presence |
| US-P3-005 — Age-Driven 2D FDI Odontogram (Adult 11–48, Child 51–85 & Unified Mixed-Dentition) | FR-CLI-03, FR-ID-01; Acceptance suites: AT-CLI-03, AT-ID-01 | R1 | Revised: valid FDI set, exact DOB and observed-dentition override |
| US-P3-006 — Initialize Multi-Visit Treatment Packages with Standard Lab-Cost Reserve | FR-CLI-04, FR-FIN-02; Acceptance suites: AT-CLI-04, AT-FIN-02 | R1 | Expanded: versioned plans, performed instances and clinical/financial independence |
| US-P3-007 — Gloved-Hand 6-Sextant BPE & 6-Point Periodontal Pocket Charting | FR-CLI-03; Acceptance suites: AT-CLI-03 | R1 | Expanded: explicit missing observations and denominator rules |
| US-P3-008 — Graphical Gum Progression Chart & Patient Chairside Education View | FR-CLI-03, FR-OPS-05; Acceptance suites: AT-CLI-03, AT-OPS-05 | R2 | Deferred presentation: core measurements R1, advanced trends R2 |
| US-P3-009 — Local Watched-Folder RVG Bridge, Clipboard Paste & Mobile QR Camera Companion | FR-CLI-05; Acceptance suites: AT-CLI-05 | R1, R2 | Split: manual/clipboard R1; capture-bound phone/watcher R2 |
| US-P3-010 — Bilingual (Nepali/English) Digital Treatment Consent & Refusal Workflow | FR-CLI-02, FR-CLI-06, FR-COM-01; Acceptance suites: AT-CLI-02, AT-CLI-06, AT-COM-01 | R1 | Revised: consent/refusal distinction, signer capacity and authorized delivery |
| US-P3-011 — Allergy-Checked 1-Click Prescription (Rx) with Pre-Printed Letterhead Alignment & Auto-Email | FR-CLI-06, FR-COM-01; Acceptance suites: AT-CLI-06, AT-COM-01 | R1 | Expanded: formulary/policy version, unknown-history review and signed replacements |

## V4 Phase 4

| Source story | V4.1 requirements / acceptance suites | Release | Disposition |
| --- | --- | --- | --- |
| US-P4-001 — Editable Proforma Draft Checkout Bill with Discounts & Retail Oral-Care Add-Ons | FR-FIN-01, FR-FIN-03, FR-OPS-02; Acceptance suites: AT-FIN-01, AT-FIN-03, AT-OPS-02 | R1, R3 | Split: proforma/retail catalog R1; automatic stock effects R3 |
| US-P4-002 — Multi-Visit Treatment Package Installment Billing, Advances & Udharo Ledger | FR-FIN-02, FR-CLI-04; Acceptance suites: AT-FIN-02, AT-CLI-04 | R1 | Revised: receipts, allocations, unbilled commitments and advances |
| US-P4-003 — Finalize Immutable Sequential Nepal IRD PAN/VAT Invoice | FR-FIN-01; Acceptance suites: AT-FIN-01 | R1 | Revised: full snapshot immutability, transactional counter, fiscal approval gates |
| US-P4-004 — IRD Reprint Counter & Automatic `COPY OF ORIGINAL` Watermarking | FR-FIN-01; Acceptance suites: AT-FIN-01 | R1 | Revised: issuance events and concurrent original/copy policy |
| US-P4-005 — Record Split Payment Modes & Tier 1 Static QR Standee Reference/Screenshot | FR-FIN-02, FR-FIN-04; Acceptance suites: AT-FIN-02, AT-FIN-04 | R1 | Revised: provisional static claims versus verified receipts and settlement |
| US-P4-006 — Tier 2 Dynamic Merchant QR Generation & Auto-Verified Gateway Webhooks | FR-FIN-04; Acceptance suites: AT-FIN-04 | R2 | Deferred until merchant-specific contract and sandbox verification |
| US-P4-007 — Automatic Parallel Email & WhatsApp PDF Receipt Dispatch + Next-Visit / 6-Month Recall | FR-COM-01, FR-COM-02, FR-FIN-01; Acceptance suites: AT-COM-01, AT-COM-02, AT-FIN-01 | R1 | Revised: authorized delivery and recall task rather than automatic booking |
| US-P4-008 — Stage 1 — Reception 2-Minute End-of-Day Cash Drawer & QR Count | FR-FIN-05; Acceptance suites: AT-FIN-05 | R1 | Expanded: float, refunds, expenses and frozen count versions |
| US-P4-009 — Stage 2 — Owner Bank QR Settlement Verification & Daily Ledger Lock | FR-FIN-05; Acceptance suites: AT-FIN-05 | R1 | Revised: close with exceptions and separate accounting period lock |
| US-P4-010 — Request & Issue Immutable Sequential IRD Credit Note (Sales Return) | FR-FIN-03, FR-OPS-03; Acceptance suites: AT-FIN-03, AT-OPS-03 | R1, R3 | Split: credits/refunds R1; cumulative commission adjustment hook R3 |

## V4 Phase 5

| Source story | V4.1 requirements / acceptance suites | Release | Disposition |
| --- | --- | --- | --- |
| US-P5-001 — Submit Digital Dental Lab Work Order Linked to Parent Treatment Package | FR-OPS-01, FR-CLI-04; Acceptance suites: AT-OPS-01, AT-CLI-04 | R1, R3 | Split: internal manual case/cost tracking R1; portal submission R3 |
| US-P5-002 — Zero-PII External Dental Lab Partner Portal (Status, CAD Previews & Digital Lab Invoice) | FR-OPS-01, FR-PLAT-02; Acceptance suites: AT-OPS-01, AT-PLAT-02 | R3 | Revised: minimum-necessary sharing, vendor assignment and attachment review |
| US-P5-003 — Reception Physical Delivery Verification & Automated Patient Fitting Confirmation | FR-OPS-01, FR-OPS-03, FR-COM-01; Acceptance suites: AT-OPS-01, AT-OPS-03, AT-COM-01 | R1, R3 | Split: manual receipt/cost evidence R1; automated multi-case true-up R3 |
| US-P5-004 — Manage Dental Suppliers, Purchase Orders (POs) & Batch/Expiry GRNs | FR-OPS-02; Acceptance suites: AT-OPS-02 | R3 | Expanded: partial receipt, units, quarantine and invoice matching |
| US-P5-005 — Chairside BOM Auto-Deduction, `+1 Repeat / Wastage` Tap & Monthly Stock-Take Valuation | FR-OPS-02; Acceptance suites: AT-OPS-02 | R3 | Revised: FEFO picking/FIFO costing; weighted average explicitly deferred |
| US-P5-006 — Configure Specialist Commission Contracts & Discount Sharing Policies | FR-OPS-03; Acceptance suites: AT-OPS-03 | R3 | Expanded: snapshotted precedence, discounts, fixed fee and vesting modes |
| US-P5-007 — Deterministic Lab-Cost Reserve Escrow, GRN True-Up & Credit-Note Reversal | FR-OPS-03; Acceptance suites: AT-OPS-03 | R3 | Corrected: cumulative target and partial-collection true-up |
| US-P5-008 — Generate, Print & Auto-Email Itemized Specialist Payout Statements | FR-OPS-03; Acceptance suites: AT-OPS-03 | R3 | Revised: statement generation distinct from disbursement and recovery |
| US-P5-009 — Multi-Branch Warehouses, Fee Tiers, Cross-Branch Rosters & Inter-Branch Stock Transfers | FR-OPS-04, FR-OPS-02; Acceptance suites: AT-OPS-04, AT-OPS-02 | R3 | Expanded: multi-branch memberships, fiscal entities and transfer conservation |
| US-P5-010 — Live Clinic Owner Pulse Dashboard (Anywhere Mobile & Web Access) | FR-OPS-05, FR-FIN-06; Acceptance suites: AT-OPS-05, AT-FIN-06 | R1, R3 | Moved core owner pulse to R1; consolidated view R3 |
| US-P5-011 — Executive BI Suite — Retention/Recall, Procedure Net Profitability & Doctor/Chair Utilization | FR-OPS-05, FR-FIN-06; Acceptance suites: AT-OPS-05, AT-FIN-06 | R3 | Revised: defined denominators and contribution/missing-cost basis |

## Normative V4 rules and use cases

| V4 operational rule | V4.1 contract |
| --- | --- |
| 1 Identity/auto-aging | FR-ID-01; exact/estimated distinction |
| 2 QR staging | FR-ID-02; atomic approval |
| 3 Triage/emergency | FR-SCH-05; clinician-reviewed priority |
| 4 Package/installments | FR-CLI-04, FR-FIN-02; invoice/receipt separation |
| 5 Commission reserve | FR-OPS-03; cumulative financial model |
| 6 Multi-unit lab allocation | FR-OPS-01/03; allocated cost conservation |
| 7 Longitudinal dentition | FR-CLI-02/03; valid FDI and append-only history |
| 8 QR reconciliation | FR-FIN-04/05; recorded/verified/settled axes |
| 9 Vitals and consent | FR-CLI-02; policy and scope validation |
| 10 Delivery/payables | FR-OPS-01/02; physical/clinical/financial evidence |
| 11 Confirmation | FR-SCH-02/03/04; request/reservation/attendance separation |
| 12 Email inheritance | FR-ID-03, FR-COM-01; explicit authorized destination replaces blind COALESCE |
| 13 Kiosk handoff | FR-CLI-01, FR-PLAT-05; verified actor and original draft provenance |
| 14 IRD documents | FR-FIN-01/03; fully immutable content and compliance gate |
| 15 BOM deduction | FR-OPS-02; exactly one effect per performed instance |
| 16 Licensing | FR-PLAT-01/03; distinct seats and continuity |

| V4 use case | V4.1 end-to-end coverage |
| --- | --- |
| UC-1 Scheduled patient | FR-ID-01, FR-SCH-02/03/05, FR-CLI-02/03/06, FR-FIN-01/02, FR-COM-01/02 |
| UC-2 Phone-less urgent walk-in | FR-ID-01/02, FR-SCH-05, FR-CLI-02/05/06, FR-FIN-02 |
| UC-3 Child/shared family contact | FR-ID-03/04, FR-CLI-03, FR-COM-01; explicit grants |
| UC-4 RCT/crown installments | FR-CLI-04, FR-FIN-02, FR-OPS-01/03; worked financial fixtures |
| UC-5 Cancellation/waitlist | FR-SCH-03/04, FR-COM-02; new claimant booking |
| UC-6 EOD/credits/commission | FR-FIN-03/05/06, FR-OPS-03 |
| UC-7 Hygienist handoff | FR-CLI-01/02/03, FR-PLAT-05, FR-FIN-02 |
| UC-8 Lab and stock | FR-OPS-01/02/03, FR-CLI-04/05 |
| UC-9 Online request/confirm | FR-ID-04, FR-SCH-02/03/04, FR-COM-01/02 |
| UC-10 Tenant licensing | FR-PLAT-01/02/03 |

## Contract locations

| Requirement group | Detailed technical contract |
| --- | --- |
| FR-PLAT / FR-ID | [Security and offline](SECURITY-AND-OFFLINE.md), [data model](DATA-MODEL.md), [TRD](TRD.md) |
| FR-COM | [Integrations](INTEGRATIONS.md), [TRD outbox/API](TRD.md) |
| FR-SCH | [Workflows](WORKFLOWS.md), [data model](DATA-MODEL.md) |
| FR-CLI | [Workflows](WORKFLOWS.md), [security/offline](SECURITY-AND-OFFLINE.md), [integrations](INTEGRATIONS.md) |
| FR-FIN | [Financial model](FINANCIAL-MODEL.md), [data model](DATA-MODEL.md), [integrations](INTEGRATIONS.md) |
| FR-OPS | [Financial model](FINANCIAL-MODEL.md), [workflows](WORKFLOWS.md), [data model](DATA-MODEL.md) |
