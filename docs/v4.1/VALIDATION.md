# V4.1 documentation validation

Prepared: 2026-12-02. This records checks of the proposed documentation and independent arithmetic examples. It is not an application test report or approval of clinical/tax compliance.

## Reproduce

From the repository root:

```sh
python3 docs/v4.1/validate_docs.py
```

Python 3 standard library is sufficient. The validator reads the preserved V4 phase headings, V4.1 requirements, traceability registry, acceptance suites and financial fixtures.

## Checks

| Check | Scope |
| --- | --- |
| Source coverage | Exactly 66 distinct source story IDs, matching all six original phase documents |
| Source identifiers | 19 PRD, 32 Epic and 66 story heading IDs; uniqueness checked separately within each namespace |
| Requirement coverage | 34 defined functional groups, each mapped from source stories and to an acceptance suite |
| Acceptance registry | 34 defined suite IDs; no missing/duplicate source mappings or invalid release labels |
| Markdown/JSON consistency | Exactly 66 story rows; titles, requirement IDs, full acceptance-suite IDs, releases and dispositions match the registry |
| Documentation structure | Canonical local links exist, headings unique within files, code fences balanced, no author placeholders |
| Financial examples | 24 independent Decimal fixtures: percentage/fixed-fee/discount commissions, allocations/advances/refunds, drawer and settlement |
| Commission arithmetic | 1,000 deterministic sequences of 20 state changes verify cumulative target/delta conservation; not database/event concurrency |
| V4 counterexample | Collections 1,000, reserve 4,500 → actual cost 3,500, split 40%: old true-up gives +400 while cumulative entitlement change is 0 |
| FDI domain | Exactly 52 valid values: 32 permanent and 20 primary; invalid range values rejected |

Review follow-up result: **PASS** for all checks above, including 47 canonical local links, all 24 financial fixtures and all 1,000 arithmetic sequences. The F28 duplicate-PRD claim was withdrawn after checking the source namespaces separately. All 66 Markdown story rows now use full acceptance-suite IDs and are cross-checked against JSON.

Additional checks outside the validator compared all eight historical Markdown bodies byte-for-byte with base64-decoded GitHub files at source commit `a7888fce8d77d97b9cec3bc1edaec507844049b0`, verifying each source Git blob hash. The extra EOF newline in the initial proposal was removed; each historical file now differs only by its two-line notice. Mutation checks in a temporary copy verified rejection of a shorthand suite ID, changed requirement, title, release or disposition, missing/duplicate story row, and duplicate source PRD identifier. Any future edit should rerun the command.

## Manual editorial review

Checked separation of patient relationships/access grants, appointment request/reservation/confirmation/attendance, clinical completion/payment state, invoice/payment/refund/settlement, physical lab receipt/clinical acceptance/financial approval, and earned/accrued/paid commission. Reviewed feature-disabled combinations and moved core owner reporting/internal lab tracking ahead of advanced add-ons. All 16 V4 operational rules and 10 use cases have explicit mappings. Historical V4 text remains available with a proposed-V4.1 notice.

Source repository tree at review contained documentation only. No application execution, actual PostgreSQL migration/RLS/concurrency check, device security assessment, PDF rendition QA, merchant sandbox, load test or restore drill was performed. SQL snippets are reference patterns. Acceptance suites in the delivery plan describe work required during implementation; they are not reported as passing here.

External-source limitations are recorded in [REVIEW-AND-DECISIONS.md](REVIEW-AND-DECISIONS.md): current clinic-specific IRD applicability, eSewa/Fonepay merchant contracts, clinical policies and data-retention decisions remain designated-owner gates. A passing document validator cannot satisfy them.
