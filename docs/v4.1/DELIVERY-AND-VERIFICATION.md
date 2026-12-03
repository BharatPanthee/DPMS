# DPMS V4.1 delivery and verification plan

Status: proposed release plan. All acceptance suites below are required future implementation evidence; [VALIDATION.md](VALIDATION.md) separately records checks actually performed on this documentation.

## 1. Release sequence

| Release | Deliverable | Entry / exit evidence |
| --- | --- | --- |
| R0 — foundation | Tenant/legal entity/branch model, staff identity and quotas, role/resource policy, audit, calendar package, command/outbox foundations, secure device/offline shell, deployment and restore skeleton | Product architecture accepted; CI checks isolation and admission races; complete synthetic foundation journey; decisions D04/D09/D11/D12 resolved before real data |
| R1 — usable clinic pilot | Patient identity/intake/search, household communication controls, rosters/booking/confirmation, queue, clinical chart/perio/consent/Rx, manual imaging, packages, proforma/invoice/receipts/credits, static payment evidence, EOD and basic owner dashboard; manual internal lab cost tracking | R0 passes; D01/D02/D03/D06 approved; end-to-end clinical and financial acceptance, recovery exercise and staff usability sessions; no unresolved critical financial/privacy defect |
| R2 — patient engagement and integrations | Portal/delegation, QR intake, automated waitlist offers, advanced patient education, phone/watched-folder imaging after hardware validation, provider payment APIs, optional messaging API | Underlying R1 records exist; D08 accepted per provider, D04 portal delegation validated; no privilege leakage in shared-contact scenarios |
| R3 — operational expansion | External lab collaboration, PO/GRN/inventory/BOM, commission automation, cross-branch administration/transfers, advanced analytics | D07/D10 accepted, manual-to-automated balance reconciliation, cross-branch resource tests, payout/stock conservation evidence |

Basic lab case tracking, verified manual cost entry and owner visibility are R1 even though V4 grouped most lab/BI work under Phase 5. Retain V4 phase labels for issue search; use R0–R3 for release gating. A split story can deliver its core slice earlier while its portal/automation slice follows later. No dated delivery estimate is asserted without team capacity, pilot scope and vendor readiness.

Critical path: foundation → identity and availability → clinical signed facts → charges/receipts/reconciliation → usable clinic pilot. Portal features depend on underlying record availability; automated commissions depend on verified allocations and cost evidence. Add-ons cannot become accidental hard dependencies of the core.

## 2. Functional acceptance suite registry

Each suite includes positive, negative authorization, concurrency/retry and recovery variants where applicable. Test IDs map one-to-one to functional requirement groups, while individual cases below name decisive behavior. Existing source stories map to these suites in traceability.

| Suite | Minimum scenario and expected result | Owner |
| --- | --- | --- |
| AT-PLAT-01 | Two simultaneous activations for last seat; exactly one success. Portal/lab users consume zero staff seats; missing license rejects. Last owner removal rejected | Backend QA |
| AT-PLAT-02 | A/B tenants plus restricted branches across REST, FK writes, workers, exports, storage and sockets; no unauthorized data/effect. Audit failure blocks protected write | Security QA |
| AT-PLAT-03 | Disable feature with active orders/payments; new work stops, authorized history and reconciliation continue. Quota downgrade below usage rejected | Product/backend QA |
| AT-PLAT-04 | Prefix/logo/tax settings changed after invoice; prior document unchanged. BS/AD roundtrip and local fiscal midnight fixtures pass | Calendar/document QA |
| AT-PLAT-05 | Two offline edits conflict without lost data; lease expiry locks; revoked original actor cannot silently sync under another actor; restore exercise | Offline/SRE QA |
| AT-ID-01 | Phone-less intake; exact versus estimated DOB; five search paths with shared contact, missing Tole and Nepali variants; no automatic merge | Patient QA |
| AT-ID-02 | Replay QR approval twice; one patient/link and arrival. Duplicate review and merge/split escalation retain original clinical/fiscal source | Patient QA |
| AT-ID-03 | Adult shared phone grants no clinical access; revoke guardian between enqueue and send; protected document suppressed | Privacy QA |
| AT-ID-04 | OTP brute force/reuse/expiry, contact change and revoked grant; only explicitly granted profiles visible; no account enumeration | Security/portal QA |
| AT-COM-01 | Kill worker after DB commit; intent recovers. Recipient authorization changes before send; no unauthorized delivery. Manual link not labeled delivered | Integration QA |
| AT-COM-02 | Late booking/reschedule/cancel/retry generates correct single reminder; stable calendar UID; recall creates task rather than booking | Scheduling QA |
| AT-COM-03 | Multipart Nepali SMS quota, concurrent reservations, bounce/permanent failure and unknown provider outcome; usage/delivery states reconcile | Integration QA |
| AT-SCH-01 | Roster leave/chair outage/cross-branch doctor collision; no overlap, impacted appointments preserved for reassignment | Scheduling QA |
| AT-SCH-02 | Two unapproved requests same slot accepted as requests; concurrent acknowledgement yields one reservation. Pending holds count in gap finder | Scheduling QA |
| AT-SCH-03 | Link-scanner GET no mutation; old token after reschedule/release fails; confirmed appointment can cancel; attendance independent | Security/scheduling QA |
| AT-SCH-04 | Concurrent claimants and reception booking race; one winner, new patient-specific appointment, original history retained | Scheduling QA |
| AT-SCH-05 | Duplicate check-in, emergency flag, chair overrun, left-without-seen and checkout with dues; transitions/timestamps valid | Clinic workflow QA |
| AT-CLI-01 | Handoff preserves local old-author draft, removes old privileges, selected-user PIN throttles; no offline identity minting | Clinical/security QA |
| AT-CLI-02 | Wrong-patient, refused, unsigned or stale consent fails sign-off; required RBS missing fails; signed notes require addendum | Clinical QA + director |
| AT-CLI-03 | Enumerate exactly 52 valid FDI codes; reject 19/20/29/59; retained primary allowed independent of age; missing perio sites excluded correctly | Clinical QA |
| AT-CLI-04 | Three sittings create one accepted package charge basis; amendment/cancellation and two-clinician ownership preserve totals/history | Clinical/finance QA |
| AT-CLI-05 | Upload completes after patient switch; original binding retained. Unknown association quarantined; original checksum preserved | Imaging QA |
| AT-CLI-06 | Unknown allergies, contraindication warning, override policy, signed Rx replacement and Nepali/letterhead rendering | Clinical QA + director |
| AT-FIN-01 | Raw UPDATE/DELETE/TRUNCATE attempts denied; concurrent finalize/retry produces one immutable invoice; print failure consumes no new number | Finance/backend QA |
| AT-FIN-02 | Advance, split tender, overpayment, allocation release; confirmed/provisional/credit balances conserve every paisa | Finance QA |
| AT-FIN-03 | Concurrent credits cap at original eligible amount; credit without refund and refund without credit produce distinct correct balances | Finance QA |
| AT-FIN-04 | Forged/wrong-merchant/duplicate/out-of-order callback; receipt recognized once after server verification, settlement separate | Payments QA |
| AT-FIN-05 | Opening float, pay-outs, shortage and next-day settlement; close-with-exception works without rewriting frozen count | Finance/clinic QA |
| AT-FIN-06 | Export and dashboard totals reconcile to ledger under BS/AD/date/entity filters; restricted user cannot export owner-only data | Reporting QA |
| AT-OPS-01 | Multiple cases, partial/remake/rejected delivery and vendor switch; costs allocated once, no premature ready alert, lab attachment access scoped | Lab QA |
| AT-OPS-02 | Replayed completion/BOM, expired batch, partial GRN, unit conversion, transfer loss and stock-take approval; stock/cost conservation | Inventory QA |
| AT-OPS-03 | All financial commission fixtures, contract specificity, fixed-fee/completion vesting, cost revision, refund after payout, duplicate payout race | Finance QA + owner |
| AT-OPS-04 | One clinician/seat across branches, cross-branch overlap, separate fiscal entities/drawers, unauthorized branch read denied | Multi-branch QA |
| AT-OPS-05 | KPI fixture denominators and missing-cost coverage; planned/reserved/actual time distinct; contribution not mislabeled net profit | Reporting/product QA |

## 3. NFR and resilience evidence

Run NFR-01 through NFR-12 using the environment and boundaries in [TRD.md](TRD.md). Store benchmark config, build/schema commit, dataset generator, hardware/network description, raw results and conclusion. Do not turn a local SQL timing into an end-to-end API guarantee. Test at least two tenants with skew, shared contacts, multiple branches, revoked accounts and realistic long histories.

Fault injection scenarios: DB transaction rollback; process death after commit/before response; outbox dispatch crash; Redis loss/rebuild; provider timeout after success; duplicate webhook after close; S3 upload success before metadata commit; object unavailable during PDF generation; clock drift on client; service-worker update with unsynced drafts; original actor deactivation during outage; timezone/fiscal boundary; database restore after externally issued invoice.

Required recovery evidence: no duplicate money/stock effects; unresolved outcomes visibly queued; commands safely retryable; local drafts attributable; original signed snapshots recoverable; tenant isolation retained after restore; provider/IRD reconciliation performed before fiscal issuance resumes. Application tests must prove this; document review alone cannot.

## 4. Clinical and financial acceptance sessions

Clinical director signs off on consent/refusal, required vitals, medication catalog/rules, alerts/overrides, pediatric information, retained teeth and treatment amendments. Use synthetic cases and approved clinical test scripts; this document does not author medical treatment protocols.

Finance owner reconciles package examples, advances, tax/rounding configuration, discounts, credits, refunds, drawer movements, provider fees, lab costs and commission statements against an independently prepared expected ledger. Run one full simulated day with cash, pending QR, a refund, a partial package and a next-day settlement. No test should “pass” merely because UI and backend share the same erroneous calculation.

Clinic staff perform observed workflows for phone-less intake, shared family contact, urgent walk-in, hygienist handoff, delayed lab delivery, printer jam, internet outage and end-of-day exception. Measure task completion and errors; 60-second intake and 2-minute close are usability goals for defined scenarios, not universal guarantees.

## 5. Release and operational gates

| Gate | Required evidence | Approver role |
| --- | --- | --- |
| Baseline | V4.1 scope and ADR review; all unresolved decisions assigned | Product + engineering |
| Real patient data | D04/D09/D12, tenant/portal/lab isolation, incident access/retention and export plan | Privacy + security |
| Patient-care pilot | D03 policies, clinical UAT, signed-document provenance, outage procedure | Clinical director |
| Fiscal issuance | D01/D02 evidence, exact invoice/credit/rounding templates and required reporting, finance race tests | Finance + compliance |
| External payment | D08 product contract, server verification and reconciliation sandbox evidence | Payments + finance |
| Commission payout | D07 contract fixture approval, negative recovery and payout lock evidence | Finance owner |
| Inventory posting | D10 valuation/opening balances and stock conservation | Operations + finance |
| Production operations | SLO load tests, full restore exercise, monitoring/on-call, dependency support review | SRE + security |

Gate status is stored as pending/passed/failed with evidence; no documentation author may pre-fill “approved” without evidence. Unrelated work can continue while a gated capability remains disabled. Release rollbacks disable new risky operations while preserving history, reconciliation and access continuity under policy.

## 6. Backlog migration and scope control

Keep all 66 V4 story IDs searchable. Before sprint execution, update issue acceptance criteria from their V4.1 mapped requirements, add release R0–R3 and dependency labels, and link relevant test suites. Do not bulk close legacy issues simply because a revised document exists. Existing GitHub issue/milestone status was not audited in this revision and is not evidence of completion.

Any new exception must name affected requirement, reason, owner, expiry and compensating control. Changes to fiscal/clinical/authorization invariants require renewed acceptance evidence. ADR and decision updates include version/date and links to changed requirements/tests; regenerate traceability and documentation validation on each baseline change.
