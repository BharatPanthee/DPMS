# Functional Requirements Document — DPMS V4.1

Status: proposed baseline | 2026-12-02 | Applies with the [document authority rules](README.md).

## 1. Outcomes, actors and boundaries

DPMS supports Nepal dental clinics from first contact through clinical care, collections, lab coordination and owner oversight. The system must preserve patient identity, attributable clinical history, correct receivables and collections, and tenant isolation during ordinary work and failures. NPR is the initial currency. English and Nepali UI/document templates, BS/AD display, and `Asia/Kathmandu` clinic business dates are supported.

The first operational release supports a complete single-branch visit. Multi-branch relationships exist in the data model from R0; multi-branch administration and consolidated reporting arrive in R3. No tele-dentistry, pharmacy network, insurer claims, payroll bank execution, 3D CBCT viewer or supplier EDI is included. No automated clinical diagnosis or dose recommendation is introduced by V4.1.

### Roles and record-level scope

| Role | Permitted work | Required scope / restriction |
| --- | --- | --- |
| Platform administrator | Tenant lifecycle, plan, quotas, platform incidents | Separate platform identity; no ordinary clinical read; approved support grant required |
| Clinic owner/admin | Staff, configuration, discounts/credits, drawer review, reports | Tenant and authorized branches; clinical view/audit does not grant prescription authority |
| Dentist/specialist | Clinical charting, treatment, consent review, prescription signing, lab orders | Active clinical membership and permitted branch/patient assignment; own commission statement |
| Hygienist | Vitals, BPE/perio/scaling, documented handoff, hygiene fees | Assigned clinical scope; no dentist-only prescribing |
| Receptionist | Identity/intake, booking, queue, limited triage entry, checkout, delivery verification | Operationally necessary fields; no unrestricted clinical notes/chart edits |
| Patient/authorized delegate | Granted records, requests, confirmations, shared documents | Explicit per-patient permission; household/contact match does not grant access |
| Lab partner | Assigned work-order specifications and own payable view | Tenant/vendor/order scope; no contact directory or unrelated attachments |

Inventory manager and accountant are permission bundles assigned to an authorized staff membership, not implicit new all-access roles. Users may hold more than one approved role; one person consumes one active staff seat per tenant. Owner privileges alone never imply a clinical credential. Server authorization combines identity, active membership, role/capability, branch, patient/order relationship and entitlement.

## 2. Platform and tenancy

### FR-PLAT-01 — Provisioning, seats and resource quotas

An administrator MUST provision a tenant, legal entity, initial branch, owner invitation, plan and quotas. Staff invitations reserve no seat until activation; first-owner activation is part of onboarding and consumes one seat. Activation/reactivation and changes that add a staff membership serialize against the tenant license. Counts exclude portal identities, lab accounts, platform administrators and inactive memberships. Role caps count each held capped role while total staff count remains distinct by membership. A role omitted from a configured cap map is disallowed; empty/null map means flexible pool.

Chair/branch quotas count active resources across the tenant. Lab quota counts active vendor organizations; each vendor has separately managed named logins and cannot use shared credentials. Staff deactivation immediately revokes online sessions, removes booking eligibility for new work and preserves historic actor IDs. Existing appointments require reassignment; deactivation cannot silently cancel them. The final owner cannot self-deactivate until an active owner replacement is confirmed.

Storage usage includes retained originals, document renditions and derived assets under an explicitly published plan policy. Reserve upload capacity atomically, reconcile against actual stored bytes and release abandoned reservations. Warn at 80%/95%; at the limit block new optional uploads with an upgrade/manual-continuity path, preserve existing access and never silently discard captured clinical data. Retention holds take precedence over deletion requests; usage decrements only when the billable retained bytes are actually removed under policy. SMS usage follows FR-COM-03; monthly reset uses the plan's explicit billing calendar/timezone.

Acceptance: two concurrent activations for one remaining seat yield one success; a portal registration changes no seat count; a missing license denies activation; disabling a chair with future reservations requires a reviewed reassignment plan. Scope: R0.

### FR-PLAT-02 — Isolation, permissions and audit

All records and relationships MUST be tenant-consistent; branch operations MUST additionally enforce permitted branches. Database, object storage, exports, workers, search and realtime channels apply the same scopes. Sensitive reads, exports, consent/signing, clinical edits, access grants, financial actions and support access are audited. Audit events retain actor, effective role, device, request, entity, operation, outcome, server time and necessary change evidence. Secrets, OTPs and unnecessary clinical plaintext MUST NOT enter general telemetry.

Acceptance: tenant-A requests using tenant-B IDs fail for reads, writes, downloads, foreign keys, jobs and sockets; reception cannot retrieve restricted clinical notes using export endpoints. Scope: R0 and every release.

### FR-PLAT-03 — Entitlement lifecycle and continuity

Licenses have `ACTIVE`, `GRACE`, `RESTRICTED`, `SUSPENDED_SECURITY`, and `CLOSED` states. Feature access separates new-work, in-progress completion, historical-read/export and inbound reconciliation. Disabling an add-on stops new add-on operations while retaining authorized historical views and inbound acknowledgements. Internal lab tracking and manual verified lab-cost entry remain available without the external portal. Payment callbacks and settlement reconciliation remain available after payment initiation even if its add-on is disabled.

Downgrades cannot silently delete branches, seats or data. Reject quota reductions below active usage unless a scheduled remediation plan is approved. Show effective date and affected resources. Grace/retention durations are proposed in D05 and must be accepted before commercialization. Security suspension prioritizes access revocation over commercial continuity. Offline guarantees are bounded by the lease in FR-PLAT-05.

Acceptance: disabling email does not block Rx signing; disabling a payment provider does not lose a late paid callback; archived invoices remain viewable by authorized staff. Scope: R0/R1.

### FR-PLAT-04 — Clinic configuration, dates and branding

Owners configure legal-entity details, branch addresses, OPD prefix, calendar preference, slot lengths, document templates, approved tax profile, reminder rules and logo. Changes are versioned, validated and audited; they affect future documents only. Existing OPD IDs never change when the prefix changes. PNG/JPEG/WebP logos up to 2 MB are accepted; SVG is deferred unless a vetted sanitization/rasterization pipeline is implemented. Branch overrides fall back to tenant branding. Print layout supports A4/A5 prescriptions and 80 mm receipts with a branch alignment test.

Instants are stored as UTC timestamps; DOB, holidays and business dates are date-only values. BS conversion uses a versioned licensed/verified lookup dataset. Unsupported dates fail explicitly. Fiscal boundaries are derived from local business date and the approved tax profile; UTC midnight is not the clinic boundary. Six-month recalls specify the calendar basis and end-of-month clamp rule. Scope: R0/R1.

### FR-PLAT-05 — Offline drafts and disaster continuity

Managed registered clinic devices MAY cache today's authorized schedule, minimal active-patient data, catalogs, settings and unsigned drafts. Offline viewing/editing requires an unexpired device/user lease. Local drafts show saved-on-device versus synchronized status and preserve the original author through clinician changes. No new portal grants, signed prescriptions, finalized invoices/credits, refunds, resource reservations or clinical sign-off occur offline. Versions and conflicts follow [SECURITY-AND-OFFLINE.md](SECURITY-AND-OFFLINE.md).

Acceptance: simultaneous edits produce a reviewable conflict; the earlier clinician's queued work is never relabeled as the next clinician's; expired lease locks access; browser storage failure reports unsaved work. Recovery drills include DB, object data, keys and external invoice/payment reconciliation. Scope: R0 foundation, R1 production.

## 3. Patient identity and portal

### FR-ID-01 — Permanent identity, demographics and five-way search

Each patient receives immutable tenant-unique OPD ID and internal UUID. Contacts and national/student IDs are searchable, non-unique attributes. Intake accepts name, exact DOB or approximate age, relevant location/contact information, and recorded/unknown medical-history status. Missing phone, email or full address does not block urgent registration; mark missing information rather than inventing values. Store estimate value, unit, observed-on date and precision; preserve estimated BS birth year for compatible lookup. Display exact age from DOB when known and clearly label estimates otherwise.

Search supports phone/email, OPD, name+age+location, family association, and doctor+visit date or national/student ID. Normalize phone, Unicode and search aliases without altering displayed legal names. Missing approximate age/location must allow a broader ranked search. Candidate matches never auto-merge charts. Acceptance includes Nepali spelling corpus and recall/precision evaluation, not latency alone. Scope: R1.

### FR-ID-02 — Intake, duplicate review and QR staging

Reception MUST review duplicate candidates before creating a patient; a new record remains possible with reason. Wall QR produces a branch-scoped staging item with expiry, abuse controls and no public record lookup. Approval atomically creates/links one patient and one arrival token; repeat approval is idempotent. Rejection retains minimum audit evidence and deletes intake content on the configured staging-retention schedule.

Merge requires trained authorized staff, survivor selection, field-conflict review, financial/clinical reference preservation and audit. Never mutate old signed documents. A mistaken merge is split through an assisted, audited remediation workflow with reassigned relationships; automatic rollback is unavailable once subsequent transactions exist. Pilot launch needs duplicate detection and safe merge escalation; automated merge tooling may follow. Scope: R1 intake; R2 QR/merge tooling.

### FR-ID-03 — Household relationships and authorized communication

Family relationship, financial responsibility, clinical delegation and communication destination are distinct. Support multiple guardians/delegates and effective dates; disallow self/cyclic household links. A person may receive appointment reminders while lacking clinical-document permission. Sending a dependent's document requires verified recipient and authorization for that category. Adult spouse/parent relationships do not imply access. Guardian changes/revocation immediately affect future reads and sends; already delivered messages cannot be recalled.

Acceptance: two adults sharing a phone have isolated portal records unless grants exist; guardian without clinical-document permission receives no Rx attachment; queued jobs re-evaluate current authorization. Scope: R1 communication controls, R2 portal grants.

### FR-ID-04 — Patient portal authentication and self-service

OTP authenticates a portal account at a verified contact, with five-minute expiry, one-time use, five attempts and destination/IP/account throttles. Staff-assisted initial identity linkage records evidence and the patient grant; OTP possession alone cannot select every patient with the same contact. Accounts list only explicitly granted patients. Grants support appointments, finance, consent access and clinician-shared clinical documents separately, with expiry/revocation and minor-to-adult review per D04.

The portal shows appointments, treatment plan/sitting progress, receipts, balances, signed documents and explicitly shared images according to scope. Contact changes require verification and do not transfer record grants. Record each document issuance/download; the authorized PDF rendition uses the approved original/copy policy. Scope: R2, after underlying modules exist.

## 4. Communications

### FR-COM-01 — Authorized multi-channel delivery

Lifecycle events produce durable delivery intents. Choose verified destinations and allowed categories, apply tenant entitlements and preferences, then dispatch SMS/email or an explicitly contracted messaging API. No-contact patients receive a printed/manual follow-up path. Deep links open a staff-operated composer and are recorded as offered/manual, not delivered. Clinical documents default to short-lived authenticated portal links; authorized attachments require explicit policy and recipient consent. Clinical/financial actions succeed independently of messaging outages.

Acceptance: DB commit plus worker crash still delivers once logically; no cross-patient document attachment; bounce suppresses further email attempts until corrected; successful channels are not resent when another fails. Scope: R1 SMS/email; optional messaging API R2.

### FR-COM-02 — Reminders, recalls and calendar updates

Use event-driven T-24h confirmation reminder and T-4h at-risk evaluation; optional T-2h courtesy reminder is distinct. Late bookings receive an initial message without a burst of past-due reminders. Rescheduling invalidates old jobs/tokens and regenerates future jobs. A recall is a follow-up task with due date and eligibility, never an automatically reserved appointment. Clinical staff may set a different recall interval with reason. Calendar updates preserve UID, increase sequence and send cancellation/update semantics.

Acceptance: retries/reschedules generate no duplicate event; a six-month BS recall uses its explicitly chosen calendar; opted-out promotional recall channels are respected. Scope: R1 core, R2 campaigns/waitlist.

### FR-COM-03 — Delivery operations and quotas

Owners/reception see per-channel status `QUEUED`, `PROVIDER_ACCEPTED`, `DELIVERED` where evidenced, `FAILED`, `BOUNCED`, `SUPPRESSED`, or `MANUAL_SHARE`. Retry transient failures three times with backoff/jitter; permanent failures go directly to review. A provider timeout with unknown outcome is reconciled before resending when supported. SMS quota reservation/release is atomic; count provider-billable segments according to contract, including Unicode multipart messages. Show estimated credits and quota warnings. OTP and critical operational messages have an explicitly budgeted reserve; unmetered email still has abuse limits. Scope: R1.

## 5. Scheduling and queue

### FR-SCH-01 — Chairs, rosters and availability

Owners manage active chairs, clinician branch memberships, shift templates, breaks, holidays, leave, attendance and effective-dated specialist contracts. Booking requires an active permitted clinician, chair and valid roster interval. Procedure duration and cleanup buffer are editable with audit. Cross-branch doctor overlaps are prohibited; optional travel buffer is included in availability. Attendance records do not automatically erase bookings. Leave/chair outages show impacted appointments and require reassignment/cancellation workflow. Scope: R1 single branch; R3 cross-branch UI.

### FR-SCH-02 — Requests, holds and reservations

Patient requests do not consume a chair. Reception acknowledges by creating an exclusive doctor/chair reservation and appointment with pending confirmation. All holds/reservations share atomic overlap protection with walk-ins and maintenance blocks. Reservation release occurs only through explicit authorized action or an approved expiry policy. Public request spam cannot exhaust bookable capacity. Recurring appointments declare series calendar, occurrence limit and conflict handling; default is all-or-none previewed series creation with an optional explicitly accepted partial series.

Acceptance: concurrent acknowledgements for one slot yield one booking; cancelled requests free no unrelated reservation; gap finder includes pending holds, breaks and cleanup. Scope: R1.

### FR-SCH-03 — Confirmation and attendance

Confirmation tokens are scoped to appointment, recipient/grant, action, version, expiry and random nonce. Opening a page is read-only; a deliberate POST confirms or requests reschedule. Old tokens become invalid after release, reschedule or cancellation. Reception can record verbal confirmation with actor and channel. A confirmed appointment may later be cancelled/rescheduled. Attendance is separately recorded as scheduled, arrived, completed, no-show or cancelled; confirmation alone never establishes attendance. Scope: R1.

### FR-SCH-04 — At-risk follow-up and waitlist recovery

At-risk means follow-up required; no automatic cancellation is inferred. Reception releases a reservation with reason and preserves the original patient's follow-up item. Offers target eligible consenting patients, specify duration/provider and expire. An atomic claim consumes one offer/slot and creates a new appointment for the claimant. Losing claims return an unavailable result. A stale confirmation from the original patient cannot reclaim a released slot. Scope: R1 at-risk; R2 offer automation.

### FR-SCH-05 — Arrival, triage, chair occupancy and checkout

An arrival gets a unique token per branch business date. Queue stages are `ARRIVED`, optional `TRIAGE`, `WAITING`, `IN_CHAIR`, `READY_FOR_CHECKOUT`, `CHECKED_OUT`; terminal departure states include `LEFT_WITHOUT_BEING_SEEN` and `CANCELLED`. Record transition timestamps and actors. Chair assignment creates or extends the shared resource reservation before moving in-chair. Overruns trigger a conflict-resolution alert; they never silently displace the next appointment. Pain score is optional 0–10 with unknown distinct from zero; severe pain or manual reason raises a priority flag for clinical review. Priority ranking supports clinical judgment and does not certify medical urgency. Scope: R1.

## 6. Clinical care

### FR-CLI-01 — Workstation identity and clinician handoff

Owner MFA binds a registered chair device. Clinician selects their identity then supplies a PIN or stronger approved credential; PIN uniqueness across the branch is unnecessary. Server verifies active clinical membership and device/branch scope, throttles failures, and issues a short-lived session. Handoff locks the screen, persists local drafts with original author and requires new authentication. Preserve active chart context while preventing the new actor from inheriting the previous actor's signature or permissions. No credential hash is cached in browser storage. Scope: R1.

### FR-CLI-02 — Encounter versions, consent and sign-off

Capture chief complaint, HPI, medical/allergy history with verification status, vitals, examination, diagnosis and treatment decisions. Each clinical change records author and time; signed notes are immutable and corrected by linked addenda. Safety banner distinguishes known alerts, no known allergies, unknown history and stale review. Sign-off verifies the current policy's required vitals, their units/time/author, and valid signed consent for patient, encounter and procedures. Refusal is a separate outcome; a refusal UUID cannot satisfy consent. Required RBS is enforced when indicated by the approved policy. No arbitrary vital thresholds or legal validity are certified by this document. D03 owns the clinical policy and any emergency exception path. Scope: R1.

### FR-CLI-03 — FDI charting and periodontal records

Support permanent quadrants 1–4 with positions 1–8 and primary quadrants 5–8 with positions 1–5; reject other codes. Tooth state supports missing, unerupted, extracted, restored, implant and retained primary states; age changes the initial view only and never removes observed teeth. Preserve baseline, pathology, plans and historical treatment events with tooth surfaces and correction links. BPE and six-site periodontal observations are structured, with explicit not-measured/missing-tooth values and documented units. Trends disclose denominators so missing teeth/sites do not falsely appear improved. Scope: R1 chart/perio; R2 advanced trend presentation.

### FR-CLI-04 — Treatment plans, packages and sittings

A versioned accepted plan contains itemized procedures, teeth, estimated fees, planned sittings and optional lab reserve. Plan acceptance is distinct from treatment consent and invoice issuance. Clinical milestone completion does not recreate the master package charge. Additions, cancellations, substitution and price changes require a plan amendment with patient acknowledgement. Record each performed procedure once; allocate work and commission ownership when several clinicians participate. Packages may be clinically completed while receivables remain outstanding. Scope: R1.

### FR-CLI-05 — Imaging and clinical sharing

Manual upload/clipboard and phone capture bind to an explicit capture session. A watched-folder bridge is an optional later enhancement using the same binding. Preserve original files with checksum, provenance and acquisition metadata; previews never replace originals. Display patient/encounter/tooth verification before accepting ambiguous images. Failed/delayed uploads go to a review queue. Shared images require clinician selection plus portal grant checks. Non-diagnostic screenshots are labeled as such. Scope: R1 manual/clipboard, R2 phone/watcher after device validation.

### FR-CLI-06 — Prescriptions and consent documents

Use a versioned formulary with generic/brand, strength, route, dose, frequency, duration and quantity; capture patient-specific instructions and prescriber credentials. Bundles prefill drafts only. Clinician reviews allergy/contraindication alerts and records override reasons where the approved policy permits. Unknown history cannot be silently interpreted as safe; patient factors and pediatric information required by policy must be present before signing. D03 approves content and updates. Signed prescription and consent PDFs include snapshot data, version/hash, signer, timestamp and document ID; later corrections create replacement/addendum records. Printing supports bilingual templates and letterhead offsets. Scope: R1.

## 7. Financial operations

### FR-FIN-01 — Proforma, tax profile and immutable invoices

Proformas are editable and do not consume fiscal numbers. Authorized finalization snapshots seller/buyer details, line quantities/prices, tax classification/rate, discounts, currency, fiscal series, business date and issuer. All invoice content is immutable after commit; amendment uses credit/debit treatment approved by D01/D02. Fiscal series are scoped by legal entity and approved branch/series policy. Use transactional counters, not a nontransactional sequence claim of gaplessness. Printing/email failures do not roll back an issued invoice or issue another. A persistent document issuance event controls original/copy rendition and records delivery attempts. D01/D02 gate production fiscal documents. Scope: R1.

### FR-FIN-02 — Receipts, installments, allocations and advances

Payment receipts are separate from invoices and can be initially unallocated. Allocate amounts to invoice lines/packages with audit and prevent over-allocation. Split tenders create separate payment entries linked to one checkout session. Patient credit can be retained or refunded with authorization; it never disappears by capping an amount at zero. Display plan total, invoiced to date, previously collected, collected today, outstanding invoiced balance, unbilled commitment and available credit separately. Scope: R1.

### FR-FIN-03 — Discounts, credits, refunds and reversals

Before issuance, discounts follow owner-configured caps and reasons. After issuance, credit notes reference original lines and remaining creditable quantities/tax amounts; concurrent credits cannot exceed the original eligible amount. A credit note changes a charge; a refund moves money. Record both as separate linked actions when required. Refunds cannot exceed refundable receipts/credits and require owner approval plus current authentication. Preserve failed/pending provider refunds and retry/reconcile idempotently. Financial reversal emits commission/stock adjustments only for the explicitly affected items. Scope: R1.

### FR-FIN-04 — Payment verification and settlement

Separate recorded tender, provider verification, bank settlement and refund state. A static QR reference or screenshot is evidence of a desk-recorded claim, not automatic bank verification. Dynamic providers are enabled only after product-specific server verification is tested. Validate tenant merchant account, currency, amount, order ID and provider transaction ID. Duplicate/out-of-order callbacks do not duplicate receipts or undo verified state. Net bank deposits reconcile to gross payments less recorded fees/refunds. Scope: R1 static/manual; R2 provider APIs.

### FR-FIN-05 — Drawers, daily close and period lock

Drawers record opening float, cash receipts/refunds, cash expenses, pay-ins/pay-outs, counts and handover. Reception submits a frozen count; owner approves, approves with documented variance/settlement exceptions, or requests correction via a new version. Unsettled QR remains in an exception ledger without blocking physical drawer close. Later bank verification records its actual date and links the closed day; it never rewrites the original count. Period lock prevents backdated posting; authorized reopening or current-period adjustment has explicit reason and audit. Scope: R1.

### FR-FIN-06 — Financial reporting and accountant export

Provide separate production, net invoiced, recorded collections, verified collections, outstanding receivables, unapplied credits, tax and settlement exceptions. Use the ledger equations in [FINANCIAL-MODEL.md](FINANCIAL-MODEL.md). Filter by legal entity, branch, business date and timezone; exports include basis, currency, filters and report timestamp. Reports must reconcile to source transactions and drill through to authorized records. Daily owner pulse is part of R1; advanced contribution analysis is R3.

## 8. Labs, inventory, commissions and analytics

### FR-OPS-01 — Internal lab tracking and restricted external collaboration

Internal lab cases track vendor, package/procedure allocations, units, shade, specifications, due date, trial/final deliveries, rejection/remake and fitting. Multiple cases per package aggregate costs; partial delivery never marks all units ready. Physical receipt and clinical acceptance are distinct. Invoice approval/payable recognition follows D01 policy and references matched receipt/acceptance evidence. The optional external portal exposes assigned case references and approved attachments only. No patient contact directory is exposed; free text/attachments are reviewed for identifying content. Manual verified costs support commissions without portal licensing. Scope: R1 internal/manual; R3 portal automation.

### FR-OPS-02 — Procurement, inventory, wastage and transfers

Track suppliers, units/conversions, PO lines, partial GRNs, batches, expiry, locations, returns, supplier invoices and payments. Physical FEFO picking and FIFO valuation are distinct. Expired/quarantined stock cannot be auto-consumed. Completed procedure instances deduct their versioned BOM once; repeated sign-off/replay cannot deduct twice. Wastage and stock-take adjustments are explicit movements with quantity/reason/approver. No silent negative stock; discrepancies enter a reconciliation task while clinical records can still be signed. Transfers use dispatch/in-transit/receipt and preserve batch/cost identity. Scope: R3; R1 retail catalog may operate without automatic inventory.

### FR-OPS-03 — Commission contracts, accrual and payout

Version contracts by clinician, procedure, branch and effective date; reject overlapping rule ambiguity. Snapshot rule, eligible work share, tax/discount policy, reserve and vesting mode for each commission allocation. Compute cumulative target and post deltas. Support percentage and fixed-fee modes, collection-first reserve recovery, completion-gated vesting, verified-cost revisions, refunds and negative adjustments. A payout batch locks selected accrued entries and records payment independently from statement generation. Already paid over-accrual becomes a recoverable balance; it cannot disappear. Scope: R3; manual export remains available before automation.

### FR-OPS-04 — Multi-branch operation

Authorized staff switch branches within one tenant; memberships determine permitted branches and users remain one licensed seat. Chairs, drawers, stocks and templates are branch-scoped. A patient remains tenant-wide with branch-level access policy. Legal entities within one tenant maintain separate fiscal books; cross-entity financial allocation requires an explicit approved workflow and is excluded from the first implementation. Cross-branch roster reservations share doctor overlap constraints. Scope: R0 model, R3 operation.

### FR-OPS-05 — Owner pulse and defined analytics

R1 owner pulse includes collections by verification status, invoices, dues/credit, waiting patients, overdue follow-up and seat use. R3 adds retention/recall, no-show, chair utilization, procedure contribution and branch comparisons. Define each numerator, denominator, exclusions and time basis in the technical contract. Contribution deducts specified direct costs from net revenue and is labeled with missing-cost coverage; it must not be called net profit without overhead/accounting treatment. CSV/PDF exports enforce the same authorization as UI. Scope: R1/R3.

## 9. Feature compatibility

The 11 existing `FEAT_*` keys remain recognizable. `FEAT_CORE_PMS_5WAY_LOOKUP` represents the broader core capability for compatibility; renaming is a future versioned API change. Confirmation, parallel email, wall QR, portal, RVG folder bridge, external lab portal, commissions, inventory, dynamic payment integration and multi-branch rollup are independently evaluated. Base clinical/financial records remain usable when add-ons are absent.

| Optional feature | Minimum dependencies and fallback |
| --- | --- |
| Patient portal | Explicit grants and implemented underlying records; hide unavailable module tabs |
| Two-way confirmation | Core booking remains usable with receptionist/manual confirmation when disabled |
| Email | Verified authorized recipient; clinical workflow succeeds without email |
| Wall QR | Intake staging and abuse control; staff intake is always available |
| RVG bridge | Imaging capture-session API; manual upload remains core |
| External lab portal | Internal lab case model and vendor grants; manual delivery/cost entry remains core |
| Commissions | Core payments/allocations and manual or automated lab costs; does not require lab portal |
| Inventory | Core procedure-instance IDs and retail lines; commission can operate without material costing |
| Dynamic payments | Active merchant configuration; static/manual collection remains core |
| Multi-branch | Branch quotas, staff memberships and shared reservation constraints; rollup does not expand individual access |

Every combination advertised commercially must pass a compatibility test. An optional feature must not be used as an authorization bypass or as a reason to hide existing liabilities, clinical records or fiscal documents.
