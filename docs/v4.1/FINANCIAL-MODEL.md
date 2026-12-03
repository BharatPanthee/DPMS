# DPMS V4.1 financial model and worked examples

Status: proposed engineering/business contract. D01, D02 and D07 require finance/tax-owner acceptance before fiscal use or payouts. Examples are arithmetic acceptance fixtures, not tax advice. All examples omit tax unless explicitly stated.

## 1. Definitions and accounting boundaries

| Term | Meaning |
| --- | --- |
| Accepted plan value | Agreed commercial commitment; not automatically an invoice or earned revenue |
| Production | Value of performed clinical work under the chosen reporting policy |
| Invoice | Immutable charge and tax document issued at the approved recognition/tax point |
| Payment claim | Desk-recorded unverified digital tender evidence |
| Payment receipt | Recognized cash collection or verified digital collection, with original tender evidence |
| Allocation | Application of a receipt or approved credit to an invoice/line/package |
| Advance | Collected amount not yet applied; patient liability until allocated/refunded |
| Credit note | Approved reduction of eligible original invoice lines/tax |
| Refund | Outgoing movement of collected money, independent from invoice correction |
| Settlement | Bank deposit matched to provider collections, fees, refunds and other adjustments |
| Commission accrual | Earned amount under snapshotted contract; not equivalent to payout |

Initial implementation is a balanced operational subledger with accountant exports, not a claim of a complete statutory general ledger. At minimum maintain cash, gateway clearing, bank, patient receivable, patient advance/credit liability, revenue/tax control, refund clearing, lab payable/cost and commission payable control accounts. Each journal has a unique source-event ID, currency and balanced debit/credit lines. Accountant-owned account mapping and revenue/tax timing are configured under D01.

Use integer paisa for command amounts and exact decimal arithmetic for rates/quantities. PostgreSQL money values use `NUMERIC` with declared scale; never binary floating point for posted money. Proposed rounding is half-up to one paisa at documented line/tax/commission boundaries, subject to D01. Store inputs, unrounded calculation where useful, rounded result and rule version. Allocation residuals use deterministic largest remainder then stable line ID tie-break; totals must equal the original amount.

## 2. Balance equations and payment recognition

For an invoice, outstanding confirmed balance = issued total − issued credits − net confirmed allocations. A credit note that makes an invoice over-allocated triggers release/reallocation of the excess to patient credit in the same transaction. No balance is silently clamped away. A separate operational balance may subtract pending static-QR claims; it must be labeled provisional and display the unverified component.

For a receipt, available unallocated amount = received amount − successful refunds − net allocations. For a patient, total credit is available unallocated receipts plus other explicitly recognized patient-credit entries, without counting the same credited invoice twice. Refunds of allocated receipts first release the required allocation; any remaining invoice charge becomes due unless a separate credit note reduces it.

For a package, display accepted plan value, approved amendments, invoiced amount, unbilled planned amount, confirmed collected/allocated amount, pending claims, credits/refunds and outstanding invoice balances. Do not calculate every field from one mutable `total_collected` column. Materialized totals are rebuildable projections of immutable events.

Cash receipt becomes recognized at staff-recorded collection. Static digital claim remains unverified until authorized evidence validation; bank settlement is a later axis. Dynamic payment becomes recognized only after provider-specific server verification. Proposed commission eligibility is verified net allocated collections, excluding taxes, unapplied advances and pending claims; D07 approves this default. Bank settlement need not delay accrual unless the contract explicitly requires settled funds.

## 3. Invoice finalization and issuance

Finalization transaction MUST:

1. Authenticate/authorize issuer and legal entity/branch; verify open posting date, approved tax configuration and expected proforma version.
2. Resolve idempotency command record; validate line quantities, prices, discounts, totals, plan/procedure references and already-invoiced quantities.
3. Lock fiscal counter for `(legal_entity, approved_series, fiscal_year)`; increment transactionally and create invoice header/lines with complete seller/buyer/tax/template snapshot.
4. Append balanced posting and audit, command result and outbox events in the same transaction; commit before external rendering or messaging.
5. Render a stored document from the snapshot. A renderer failure leaves an issued invoice with `DOCUMENT_PENDING`; retry never generates another number.

No application role has update/delete/truncate permission on issued financial records. Revoke mutation privileges and use append-only triggers as defense in depth. Historical seller/buyer names, tax profiles, logo/template IDs and line descriptions never resolve from mutable current settings when re-rendering.

PostgreSQL `nextval` alone cannot promise gapless committed issuance; a transactional counter row is the proposed mechanism. Fiscal series, void/cancel policy, reprint wording, original/copy issuance and CBMS reporting are validated under D02. One original rendition is assigned at first document issuance, not on unverifiable physical-printer success. Printer jams produce documented repeat attempts. Email, portal and paper channels all refer to the same invoice and issuance policy.

## 4. Core acceptance examples

| Case | Events | Required result |
| --- | --- | --- |
| Package installments | Accepted plan 18,000; illustrative invoice 18,000; receipts 5,000, 7,000, 6,000 | One 18,000 charge; confirmed balances 13,000, 6,000, 0; three receipts. Invoice timing is fixture-specific, pending D01 |
| Advance before invoice | Receipt 5,000; no invoice yet | Credit liability 5,000; no invented invoice. Later allocate to issued charge |
| Overpayment | Invoice 1,000; receipt 1,200 | Allocate 1,000; patient credit 200; no negative receivable hidden |
| Refund without credit | Invoice 1,000, paid; refund 200 with allocation release | Receipt net 800; invoice due 200 unless a separate credit is issued |
| Credit with retained cash | Invoice 1,000, paid; credit note 200 | Net invoice 800, allocate 800, patient credit 200; refund optional |
| Credit plus refund | Previous case; refund patient credit 200 | Net invoice 800 fully paid; available patient credit 0; outgoing cash 200 |
| Split tender | Invoice 3,000; cash 1,000 + verified digital 2,000 | Two receipts/entries, allocations total 3,000; digital settlement separately pending |
| Unverified static QR | Invoice 2,000; screenshot claim 2,000 | Confirmed due 2,000, provisional due 0, claim visibly pending; no commission yet |
| Duplicate callback | Same provider transaction received three times | One recognized payment, one allocation effect, duplicate receipts rejected by unique key |
| Rejected claim | Pending claim later disproven | Provisional credit reversed; patient follow-up task; original evidence/audit retained |

Credit notes reference original lines and remaining creditable amounts, including proportional approved tax treatment. A 200 refund does not imply a 200 tax credit without a creditable charge. A cancelled unperformed package may require both plan cancellation and invoice adjustment; performed work and unavoidable lab liabilities remain explicitly reviewed.

## 5. Commission contract model

Each performed procedure or package commission allocation snapshots: clinician, branch, effective contract version, eligible ownership share, rate/fixed fee, discount policy, vesting mode, tax/fee exclusions, assigned lab reserve/cost and cancellation rules. If several clinicians contribute, their ownership allocations must sum to the agreed work-share limit; record this before accrual. Do not copy full package collections to each clinician.

Contract precedence: exact procedure override > procedure category > tenant-wide clinician default. Within the same specificity, overlapping effective dates are prohibited. A retroactive contract change requires an explicit adjustment batch with approval; never reinterpret already posted statements silently.

### Percentage, proportional discount, reserve-first mode

Let `C` be cumulative eligible net allocated collections after applicable refunds/reversals, `L` effective allocated lab cost (verified aggregate cost when complete, otherwise an explicit estimate for unverified portions), and `r` the contract split. Values refer only to the relevant allocation, excluding tax/unapplied advances.

```text
earned_target = round_paisa(max(0, C - L) * r)
vested_target = earned_target                          # installment vesting
vested_target = earned_target if package_complete else 0 # completion vesting
accrual_delta = vested_target - sum(previous_accrual_entries)
outstanding_payable = sum(accrual_entries) - sum(successful_payouts)
```

Negative delta is valid; it reverses prior accrual. Negative outstanding payable after a payout is a recoverable clinician balance, not an automatically executed bank debit. D07 selects recovery by later offsets, repayment or approved write-off. Pending/failed payout attempts do not reduce outstanding payable.

### Numerical examples: rate 40%

| Cumulative collections C | Effective cost L | Previous accrued | Target | New adjustment | Explanation |
| ---: | ---: | ---: | ---: | ---: | --- |
| 1,000 | 4,500 | 0 | 0 | 0 | First collection below reserve |
| 1,000 | 3,500 | 0 | 0 | 0 | Lower actual cost still exceeds collection; fixes V4 false positive |
| 5,000 | 4,500 | 0 | 200 | 200 | V4 example retained correctly |
| 12,000 | 4,500 | 200 | 3,000 | 2,800 | Second installment |
| 18,000 | 4,500 | 3,000 | 5,400 | 2,400 | Fully collected package |
| 5,000 | 6,000 | 200 | 0 | -200 | Cost rise can reverse only previously earned 200, not arbitrary 600 |
| 12,000 | 6,000 | 0 | 2,400 | 2,400 | Further collections after cost rise |
| 18,000 | 5,000 | 5,400 | 5,200 | -200 | Higher final verified cost after full collection |
| 16,000 | 4,500 | 5,400 | 4,600 | -800 | 2,000 eligible collection refund/reversal |

Compute cumulative target each time; do not combine old delta-lab formula with the new formula. The total accrued amount after any sequence must equal the current target, independent of event arrival order once all facts are applied. Use a per-package/allocation lock and unique source-event key. Duplicate delivery, cost verification or callback produces no second accrual.

### Clinic-funded discounts

Proposed policy, subject to D07: preserve the clinician's pre-discount entitlement and charge the discount against clinic share, but accrue only as collections become eligible. Let `G` be pre-discount eligible fee, `D` approved clinic-funded discount, `N = G - D`, and `f = clamp(C / N, 0, 1)` when `N > 0`. Then:

```text
discount_topup = D * f
target = round_paisa(max(0, C + discount_topup - L) * r)
```

Example: G=10,000, D=1,000, N=9,000, L=2,000, r=40%. At full collection, proportional-sharing target is 2,800; clinic-funded target is 3,200. At C=4,500, clinic-funded target is 1,200. Formula applies only to an explicitly approved contract; it is not presented as statutory accounting. Prevent discounts exceeding clinic share unless separately approved. Zero-net-fee cases and cancellations require explicit settlement; do not divide by zero or automatically vest a free procedure. Refunds re-evaluate C and the approved remaining fee/discount policy, rather than applying a blanket refund percentage.

### Fixed-fee and completion vesting

Fixed fee `F` per approved performed procedure uses a snapshotted required collectible basis `N`. Proposed installment vesting is `round(F * clamp(C/N, 0, 1))` once the procedure is performed; before performance target is zero. Completion mode additionally requires the configured clinical completion milestone. Example F=2,000, N=10,000: C=4,000 accrues 800; C=10,000 accrues 2,000. A zero-fee procedure requires a separately approved fixed-fee policy. Lab reserve deduction does not automatically apply to fixed-fee contracts; if desired it needs an explicit contract rule and fixtures.

For percentage completion mode, calculate earned-but-unvested projection but post payable target zero until completion. If package is cancelled, do not mark it completed to release commission: apply the approved partial-work settlement and produce an adjustment record. Completed package does not imply fully paid package.

### Cost aggregation and payout

Multiple lab orders allocate each invoice line once across package/procedure cost shares. Unverified portions retain their estimate; verified portions replace their own estimate, rather than resetting the entire package reserve after one delivery. Remakes/returns create cost adjustments and record who bears the cost. Owner approval of digital invoice alone is not proof of physical/clinical acceptance; use the approved recognition policy and evidence.

Payout creation locks selected accrued ledger entries/balances, assigns one payout batch, and prevents inclusion in two active batches. Generating a PDF statement never marks paid. Record payment reference/date on successful disbursement and retain failed/cancelled attempts. Adjustments after payout create a new balance and statement line; they do not modify the paid statement.

## 6. Drawers and bank reconciliation

```text
expected_cash = opening_float + cash_receipts + cash_pay_ins
                - cash_refunds - cash_expenses - cash_pay_outs
cash_variance = counted_cash - expected_cash
expected_bank_net = verified_provider_gross - provider_fees
                    - provider_refunds - other_documented_deductions
```

Example: opening float 2,000 + cash receipts 10,000 − refunds 500 − expense 300 − bank drop 8,000 = expected drawer 3,200. A count of 3,150 is a -50 variance requiring reason/owner disposition. Never change a patient invoice to eliminate a drawer variance.

Example: verified gateway receipts 10,000, fee 100, no refunds → expected bank deposit 9,900. Match many receipts to one batch, retain fee entry and bank date. A deposit the next day clears a pending exception without rewriting the earlier daily close. Support partial settlement, unmatched reference, duplicate statement row and wrong-merchant evidence.

## 7. Reporting definitions

- Confirmed receivable excludes neither disputed claims nor failed payments; provisional balances are separate.
- Net invoiced = issued net charges minus issued credits under the report date basis.
- Net collections = recognized receipts minus successful refunds/reversals; show verification/settlement categories.
- Contribution margin = approved net revenue basis minus allocated lab costs, consumed material cost and commission expense, with missing-cost indicators. Overhead and statutory profit are outside this metric.
- Cash versus accrual basis is labeled on each report; no mixing gross plan value with collected revenue in one margin formula.
- Statement exports include ledger source IDs and period/branch/entity filters so a reviewer can reconcile totals.

## 8. Release evidence

Before production billing, execute concurrency tests for sequence assignment, duplicate finalize, simultaneous credit notes, payment allocations and payout batches. Demonstrate numerical fixtures above with decimal arithmetic; run property checks that allocations conserve money, journals balance, and cumulative commissions are path-independent. Document validation can check formulas, but only an implemented service/database test can establish transactional enforcement.
