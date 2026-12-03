# V4.1 deep review and decision register

Prepared 2026-12-02 against V4 commit `a7888fce8d77d97b9cec3bc1edaec507844049b0`.

## Assessment method

Reviewed both original PDFs, the six phase documents, the product index, and the engineering TRD. Compared every V4 story against the proposed data model, permissions, transitions, feature dependencies and acceptance tests. Examined failure cases involving retries, concurrent requests, missing contacts, incomplete payments, cross-branch records, delayed uploads, device loss, provider outages and subscription changes. External primary sources were used to verify selected technical and integration claims. No application, database deployment, merchant agreement or clinic configuration was available to validate.

The business journey is coherent. The principal weakness is that happy-path descriptions are presented as guarantees while critical invariants and exception semantics are unspecified or contradicted by examples. The findings below distinguish concrete specification defects from missing decisions.

## Findings and disposition

There are 29 active findings. F28 is retained as a withdrawn entry so existing review references remain stable.

| ID / priority | V4 evidence | Failure or ambiguity | V4.1 resolution |
| --- | --- | --- | --- |
| F01 / critical | Engineering TRD §4.6 `fn_prevent_ird_mutation` | Only selected fields are compared; patient, tenant/branch, issuer, fiscal year and issue time can change | Entire invoice/header/lines immutable; separate document issuance events; FR-FIN-01 |
| F02 / critical | Phase 1 US-P1-005, 010; TRD §3.1 | Non-unique contacts and guardian pointers do not define consented record access | Separate accounts, contacts, patient grants and communication authorizations; FR-ID-03/04 |
| F03 / critical | TRD PDF §5.3; Markdown §5.5; US-P5-007 | Full lab-cost delta applied even when collections have not recovered the reserve | Cumulative entitlement ledger; tested examples; FR-OPS-03 |
| F04 / high | TRD §7.1; US-P3-002/003 | Sequential idempotent replay does not resolve concurrent edits or actor changes | Versioned drafts, authored-by attribution, reauthorization and conflict queue; FR-PLAT-05 |
| F05 / high | TRD §4.5; US-P2-005 | `SLOT_REQUESTED` blocks doctor and chair before receptionist acknowledgement | Separate appointment request and reservation; FR-SCH-02 |
| F06 / high | TRD §5.3 FSM; US-P2-008 | Released appointment appears to become confirmed for another patient; old token semantics absent | New booking on claim, preserved original appointment, token version invalidation; FR-SCH-03/04 |
| F07 / high | TRD §4.6 payments; US-P4-002 | Mandatory invoice FK cannot represent unallocated advances; receipt and invoice conflated | Separate receipt/allocation/credit/refund objects; FR-FIN-02/03 |
| F08 / high | TRD §§2.1, 4.2–4.6 | Tenant-only RLS does not validate tenant/branch relationships in foreign keys | Composite references, non-owner runtime, worker/socket isolation; FR-PLAT-02 |
| F09 / high | TRD clinical CHECK; US-P3-004/010 | Non-null consent UUID can be invalid, for a different patient, refused, or unsigned; indicated RBS absent from check | Validated consent scope and sign-off transaction; FR-CLI-02 |
| F10 / high | US-P3-005; TRD FDI CHECK | Numeric intervals admit non-teeth such as 19, 20, 29 and 59 | Validate quadrant and position; exact DOB age where known; FR-CLI-03 |
| F11 / high | TRD users DDL | `UNIQUE (tenant_id, lower(email))` invalid table-constraint syntax; shared user table requires password and tenant for all identities | Expression index pattern; separate platform, staff membership and portal identity structures |
| F12 / high | FRD Module 6; US-P4-009 | Delayed bank settlement conflicts with zero-variance daily lock; floats/fees/refunds unspecified | Drawer close with approved exceptions, later settlement records, independent period lock; FR-FIN-05 |
| F13 / high | TRD §3.3; US-P5-002 | DTO strips contact keys but OPD/free text/images remain identifying | Minimum necessary case sharing, attachment inspection, opaque external case reference; FR-OPS-01 |
| F14 / high | US-P3-009; TRD §5.4 | Delayed image attached to currently open tooth could associate with another patient | Immutable capture-session binding; quarantine unknown association; original-file preservation; FR-CLI-05 |
| F15 / high | US-P0-002; guard in TRD §2.5 | Feature/license denial can block history, reconciliation and in-flight work | Entitlement lifecycle and historical-access capability classes; FR-PLAT-03 |
| F16 / high | US-P4-006; TRD gateway stack | Assumes common dynamic QR/webhook support across different products | Provider capability matrix; server verification; merchant-specific launch gate; FR-FIN-04 |
| F17 / high | US-P4-001/003; Phase 4 CBMS exclusion | Binary tenant PAN/VAT switch and watermark do not establish tax compliance | Effective-dated line tax policy and evidenced IRD applicability gate; FR-FIN-01 |
| F18 / medium | TRD PDF §2.4 vs Markdown §4.3 | PDF seat example counts all active users; Markdown corrects role filtering | Authoritative staff membership quota definition and serialized admission |
| F19 / medium | US-P1-008/009; US-P2-008 | Manual WhatsApp links described alongside automatic fan-out as equivalent | Distinct manual-share and API-delivery capabilities; FR-COM-01 |
| F20 / high | TRD queue and event descriptions | DB commit followed by queue publish can lose notifications; retry scope unspecified | Transactional outbox, durable command result and idempotent consumer effects |
| F21 / medium | TRD §§3.2, 8.1 | PIN-only lookup may require checking many salted hashes; network/Argon2 time conflated with React swap | Select clinician then PIN, server throttling, separate UI and authentication SLOs |
| F22 / medium | TRD/PRD `0 ms` writes, 100% safety wording | Targets not measurable or cannot establish clinical/legal outcomes | Measured durability/UI budgets and explicit acceptance boundaries |
| F23 / medium | US-P5-005 | Oldest expiry and FIFO cost are conflated; negative stock and partial GRNs unspecified | FEFO physical selection, defined FIFO valuation, compensating stock movements |
| F24 / medium | US-P5-011 | Gross fees minus a few direct costs described as true net profit | Contribution margin with basis/coverage disclosure; no net-profit claim |
| F25 / medium | Phase 1 portal; Phase 5 core dashboard | Portal depends on clinical/billing modules delivered later; core owner view delayed | R1 complete clinic journey and basic owner dashboard; R2 portal/engagement |
| F26 / medium | TRD Node.js 20 and slash-separated stack choices | EOL runtime and unresolved deployment choices | Node.js 24 LTS baseline proposal, explicit architecture decisions |
| F27 / medium | FRD p11 reminders; Phase 2 defaults | T-2h reminder mentioned only in PDF; T-4h is a risk evaluation rather than a reminder | T-24h confirmation reminder, T-4h risk flag; optional configured T-2h courtesy reminder |
| F28 / withdrawn | All six phase files at the reviewed V4 commit | Correction: the earlier duplicate-PRD claim confused PRD and Epic namespaces. All 19 PRD, 32 Epic and 66 story IDs are unique; repeated boilerplate subheadings are expected | No source defect or renumbering required. Validator checks identifier uniqueness separately for each namespace |
| F29 / high | US-P0-012, TRD DR | DB WAL recovery does not cover objects, keys, configuration or committed invoice reconciliation after restore | Full recovery runbook and external-ledger reconciliation gate |
| F30 / high | V4 sign-off, medical history and Rx narratives | Amendments, stale allergies, unverified history, and declined procedures insufficiently modeled | Versioned clinical records and addenda; explicit uncertainty and clinical-owner review |

These are specification findings, not claims that production vulnerabilities have been observed. The original review's tooth-number example is clarified here: 49 is already excluded by the old range; values such as 19 and 20 demonstrate the actual defect.

## Proposed architecture decisions

| ADR | Proposed decision | Rationale / consequence |
| --- | --- | --- |
| ADR-01 | Modular monolith: NestJS using Fastify adapter; separate worker process | A small team can transact across scheduling/finance without distributed-service complexity. Module APIs and outbox preserve future extraction options. |
| ADR-02 | React + Vite clinic PWA; separate Next.js patient/lab portals, shared TypeScript packages | Offline clinic bundle has explicit service-worker ownership; public portals can render independently. Lock supported compatible releases at implementation. |
| ADR-03 | Node.js 24 LTS, PostgreSQL 16 on a supported managed patch, managed Redis/BullMQ, AWS S3 | Retains known DB baseline and selects concrete infrastructure. Review support windows before launch; do not infer that newer versions are required for correctness. |
| ADR-04 | PostgreSQL authoritative; Redis cache/queue acceleration only | Financial and authorization truth survive cache loss. No Redis-only idempotency or entitlement record. |
| ADR-05 | Dedicated platform identity; staff memberships; portal identities and explicit grants | Resolves nullable/non-nullable account conflicts and supports cross-branch users without duplicate seats. |
| ADR-06 | Clinical drafts offline; signing, final invoices, refunds, booking reservations and new delegation online | Bounded failure domain and verified authorization at irreversible transitions. Paper continuity procedure handles longer outages. |
| ADR-07 | Secure portal links for clinical documents by default; optional authorized email attachments | Contact availability alone is insufficient authorization to disclose sensitive documents. |
| ADR-08 | FIFO valuation with FEFO physical picking as initial inventory policy | One costing method is implementable and auditable. Weighted average is deferred until independently specified and approved. |
| ADR-09 | Four operational releases R0–R3; V4 phases retained as historical taxonomy | Deliver a usable clinic workflow before advanced optional modules. |
| ADR-10 | Markdown V4.1 is canonical; exported PDFs are versioned renditions | One change-controlled source prevents PDF/Markdown divergence. |

## Decisions requiring designated-owner acceptance

These are production gates for affected capabilities, not blockers to writing these documents or starting unrelated engineering. No named person or approval date is fabricated.

| Decision | Proposed default / remaining question | Owner role | Gate |
| --- | --- | --- | --- |
| D01 Tax and invoice timing | Tax profile per legal entity, effective-dated line rates; decide package invoice timing, advance receipt treatment, tax-inclusive/exclusive rounding, service/retail classifications | Nepal tax adviser + finance owner | Before real fiscal invoices |
| D02 IRD authorization and CBMS | Determine software enlistment, taxpayer permission, current notification applicability, required fiscal series and reporting. CBMS cannot be categorically deferred | Compliance lead | Before real fiscal invoices |
| D03 Consent and clinical policy | Approved consent/refusal templates, procedure-specific vitals, prescribing rules, emergency documentation, clinician credentials | Clinical director | Before patient-care pilot |
| D04 Privacy and delegation | Jurisdictional retention/export/deletion rules, minors/adult delegates, cross-border hosting and messaging, lawful communication basis | Privacy/legal owner | Before real patient data |
| D05 Commercial continuity | Proposed 7-day restricted continuity period; thereafter historical read/export for 30 days unless suspension is security-related; final retention per D04 | Product owner + legal | Before paid tenant onboarding |
| D06 Pilot size/SLO cost | Proposed <=25 staff, <=10 chairs per tenant, 100 concurrent sessions in load fixture; 99.9% core availability target | Product + engineering/SRE | Before pilot load certification |
| D07 Commission policy | Receipt eligibility, tax/fee exclusions, discount sharing, fixed-fee vesting, negative adjustment recovery, partial package termination | Finance owner | Before commission payouts |
| D08 Merchant integrations | Exact provider product, merchant/branch accounts, QR availability, refund API, settlement files and sandbox credentials | Payments lead | Per gateway enablement |
| D09 Offline device policy | Managed devices only; 8h offline lease maximum, 15-minute normal outage target, cache retention and loss procedure | Security + clinic owner | Before offline PHI use |
| D10 Inventory costing | FIFO cost, FEFO picking; opening valuation, unit conversions and exceptional negative stock approval | Finance + operations | Before inventory posting |
| D11 Search/calendar evidence | Licensed authoritative BS lookup source, supported-date range, clinic-reviewed Nepali matching corpus | Product + QA | Before BS/search acceptance |
| D12 Deployment region and recovery | Select AWS region after D04; budgets for DB/object recovery, keys and availability; assign incident duty | Security + SRE | Before production provisioning |

Approval evidence must record approver, decision version, date, affected tenant/legal entity, effective date and attachments. Changed decisions trigger impacted tests and document updates.

## Primary sources and limits

Checked 2026-12-02. Citations below support limited factual observations; DPMS-specific designs above are engineering proposals.

- [PostgreSQL 16 row security](https://www.postgresql.org/docs/16/ddl-rowsecurity.html): owners and BYPASSRLS/superusers can bypass policies; RLS does not substitute for referential and privilege design.
- [PostgreSQL 16 CREATE TABLE](https://www.postgresql.org/docs/16/sql-createtable.html) and [expression indexes](https://www.postgresql.org/docs/16/indexes-expressional.html): schema constraints and expression uniqueness must use supported syntax. Full executable migrations are a later implementation deliverable.
- [PostgreSQL fuzzystrmatch](https://www.postgresql.org/docs/16/fuzzystrmatch.html): Double Metaphone has multibyte limitations. Nepali matching accuracy requires a local corpus benchmark.
- [Node.js release status](https://nodejs.org/en/about/previous-releases): Node.js 20 is EOL; Node.js 24 is LTS at review time.
- [OWASP authorization guidance](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html): authorize each request, deny by default and consider relationships as well as roles.
- [Khalti Web Checkout](https://docs.khalti.com/khalti-epayment/): checkout and server lookup are documented. This does not prove merchant dynamic QR or webhook availability for DPMS.
- [eSewa developer portal](https://developer.esewa.com.np/pages/Epay): the retrieved page was a loading shell; integration particulars remain unverified. Obtain the merchant's current product contract and test it.
- [IRD VAT Act English publication, §14A](https://ird.gov.np/public/pdf/1140227555.pdf): historical official text references electronic-invoice approval and notification-based CBMS obligations. Its age means it is not sufficient to establish current clinic applicability.
- [IRD CBMS API publication](https://ird.gov.np/public/pdf/976029276.pdf): official search result identifies API documentation updated in 2022; full retrieval failed during review. Treat payload details as unverified until D02 obtains the current official contract.

No claim is made that a PAN registration universally exempts a line item, that all dental services share a tax rate, that current CBMS thresholds have been confirmed, or that signed consent alone establishes clinical safety. Those assumptions are deliberately removed from V4.1.
