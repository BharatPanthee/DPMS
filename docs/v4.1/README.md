# DPMS V4.1 documentation baseline

Version: 4.1 | Prepared: 2026-12-02 | Status: proposed, pending designated-owner acceptance

Source repository: `BharatPanthee/DPMS`; reviewed commit: `a7888fce8d77d97b9cec3bc1edaec507844049b0`. This revision preserves the Nepal dental SaaS scope while replacing ambiguous and contradictory implementation rules.

## Reading order and authority

| Document | Purpose and authority |
| --- | --- |
| [REVIEW-AND-DECISIONS.md](REVIEW-AND-DECISIONS.md) | Evidence-based V4 findings, architectural choices, open business decisions, and external sources |
| [FRD.md](FRD.md) | Authoritative functional requirements, roles, acceptance criteria, and feature behavior |
| [WORKFLOWS.md](WORKFLOWS.md) | Authoritative allowed state transitions and exception handling |
| [FINANCIAL-MODEL.md](FINANCIAL-MODEL.md) | Authoritative money, allocation, commission, refund, and reconciliation rules |
| [TRD.md](TRD.md) | Architecture, service responsibilities, APIs, events, transactions, and measurable NFRs |
| [DATA-MODEL.md](DATA-MODEL.md) | Logical entities, keys, integrity constraints, retention and SQL reference patterns |
| [SECURITY-AND-OFFLINE.md](SECURITY-AND-OFFLINE.md) | Authentication, patient/delegate authorization, RLS, devices, audit, and synchronization |
| [INTEGRATIONS.md](INTEGRATIONS.md) | Payments, communications, imaging, printing, calendar and IRD boundaries |
| [DELIVERY-AND-VERIFICATION.md](DELIVERY-AND-VERIFICATION.md) | Release sequence, acceptance suites, ownership, failure drills, and launch gates |
| [TRACEABILITY.md](TRACEABILITY.md) | All 66 V4 stories mapped to V4.1 requirements, contracts, acceptance suites, and release disposition |
| [traceability.json](traceability.json) | Machine-readable source-story coverage and requirement/test registry |
| [VALIDATION.md](VALIDATION.md) | Checks actually executed against this document set and their limits |

The documents form one baseline. FRD owns required behavior; the dedicated workflow, finance, security and integration documents own their detailed contracts; TRD and data model implement those contracts. A contradiction must be resolved in a change record, never silently by selecting whichever document is convenient. V4 PDFs, old phase text, and previously created GitHub issue bodies are historical references rather than competing implementation instructions.

Normative words: **MUST** is required for the assigned release; **SHOULD** permits a recorded, approved exception; **MAY** is optional. All design choices in this proposal are recommendations until baseline acceptance. A regulatory or clinical approval cannot be inferred from the word MUST.

## Product scope retained

Multi-tenant licensing; per-branch operations; permanent OPD identity; five-way patient search; household communication and explicit delegation; BS/AD scheduling; doctor and chair reservations; waiting queue; longitudinal odontogram and periodontal records; shared-workstation handoff; consents and prescriptions; imaging; packages and installments; invoices, credits and EOD; lab collaboration; inventory; commissions; and owner reporting remain in scope.

V4.1 moves the basic owner dashboard into the first usable clinic release and defers advanced portal, procurement, and analytics work until the clinic journey is proven. Deferral is not deletion. All original stories have a disposition in traceability.

## Key changes

1. Portal authentication identifies an account; explicit grants authorize patient access. Shared contact or household membership alone is insufficient.
2. Requests, resource reservations, confirmation, and attendance have separate lifecycles. Waitlist claims create new patient-specific appointments.
3. Invoice content is fully immutable. Payment receipts, allocations, credit notes, cash refunds and bank settlement are separate records.
4. Commission uses cumulative entitlement minus previous accrual, with worked examples for partial collection and changing lab costs.
5. Offline mode supports bounded, attributable drafts; version conflicts never silently overwrite clinical work.
6. Consent validity, clinician attribution, original imaging preservation, and signed-record addenda are explicit.
7. Feature downgrades preserve authorized historical access and inbound financial reconciliation.
8. Tax policy, software approval, CBMS applicability, privacy/retention, and clinical policies require designated-owner evidence before the affected production capability is enabled.

## Baseline acceptance

The proposed default is a single-branch pilot with at most 25 active staff per tenant, NPR only, Nepal clinic timezone, and outages lasting up to 15 minutes. These are sizing assumptions, not facts learned about a particular clinic. Multi-branch data integrity is built from the start; consolidated operation is delivered later.

Accepting V4.1 requires product approval of scope and commercial behavior, clinical approval of consent/prescribing workflows, finance approval of posting/commission policies, security approval of access/offline controls, and evidence for the applicable compliance gates. The unresolved items and suggested owners are in the decision register. Engineering can begin foundation work while those decisions are resolved.

Merging these documents as a proposal does not record those approvals or authorize production use. Product approval must explicitly cover the R0–R3 release sequence and initial raster-only logo uploads (SVG deferred). D01–D12 gate the affected production capabilities at the points listed in the decision register; they do not prevent merging the proposal or beginning R0 foundation work.

## Historical sources

- [FRD V4 PDF](https://github.com/BharatPanthee/DPMS/blob/a7888fce8d77d97b9cec3bc1edaec507844049b0/Unified%20Cloud%20Dental%20PMS%20%20Functional%20Specification%20%20Use%20CasesV4.pdf), 26 pages.
- [TRD V4 PDF](https://github.com/BharatPanthee/DPMS/blob/a7888fce8d77d97b9cec3bc1edaec507844049b0/Unified%20Cloud%20Dental%20PMS%20%20Technical%20Requirements%20Document%20TRDV4.pdf), 17 pages.
- [V4 product index and phases](https://github.com/BharatPanthee/DPMS/tree/a7888fce8d77d97b9cec3bc1edaec507844049b0/docs/product).
- [V4 engineering TRD](https://github.com/BharatPanthee/DPMS/blob/a7888fce8d77d97b9cec3bc1edaec507844049b0/docs/technical/TRD.md).
