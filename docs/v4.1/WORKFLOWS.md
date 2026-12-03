# DPMS V4.1 workflow contracts

Status: proposed baseline | Normative companion to [FRD.md](FRD.md).

## 1. Common transition rules

Every mutation validates current actor scope, entitlement action class, expected entity version and allowed state. It commits the new version, history, necessary ledger/reservation changes, audit and outbox events together. Illegal transitions return `409 INVALID_TRANSITION`; stale versions return `409 VERSION_CONFLICT`. Idempotent replay returns the original committed result. Repeating a valid command with a new key must still respect business uniqueness.

History records `from`, `to`, reason, actor, server timestamp, client observed-at (untrusted metadata), command ID and aggregate version. UI badges derive from state; they are never a separate mutable source of truth. External updates cannot directly set arbitrary state fields.

## 2. Appointment request, reservation and confirmation

### Request lifecycle

| From | Command / actor | To | Atomic effects |
| --- | --- | --- | --- |
| New | Request slot / patient or reception | `PENDING_REVIEW` | Persist request/preferences, no resource reservation; acknowledgement intent |
| `PENDING_REVIEW` | Acknowledge / reception | `ACCEPTED` | Create appointment + doctor/chair reservation if both available; otherwise no changes |
| `PENDING_REVIEW` | Decline / reception | `DECLINED` | Reason and alternative/contact task; no reservation |
| `PENDING_REVIEW` | Withdraw / requester | `WITHDRAWN` | Cancel pending review |
| `PENDING_REVIEW` | Expire / worker | `EXPIRED` | Request TTL elapsed; notify only when policy allows |

Default request TTL is 48 hours or requested start, whichever is earlier, configurable by clinic. It is not a reserved hold. Reception phone bookings can create an appointment directly.

### Reservation lifecycle

Reservation status is `ACTIVE`, `RELEASED`, or `FULFILLED`. Active reservations block `[start, end)` plus configured cleanup/travel components. Future acknowledged appointments and short claim holds block capacity. Historical fulfilled reservations remain for reporting. Maintenance and approved leave blocks are modeled in availability and checked atomically with reservation creation; no separate walk-in assignment bypass exists.

Rescheduling holds the old reservation until the new interval can be acquired within the same transaction; on success release the old reservation, create the replacement, increment appointment version, invalidate old tokens and cancel outdated jobs. On failure retain the old appointment unchanged. Rescheduling a series previews all conflicts and uses a bounded transaction or an explicitly accepted partial-series plan.

### Confirmation lifecycle

| From | Command / actor | To | Notes |
| --- | --- | --- | --- |
| New appointment | Book / reception | `PENDING` | Active reservation; token and notification intent |
| `PENDING`, `AT_RISK` | Confirm / patient token or reception verbal | `CONFIRMED` | Recipient/action/version checks; source channel recorded |
| `PENDING`, `AT_RISK`, `CONFIRMED` | Request change / patient or reception | `RESCHEDULE_REQUESTED` | Reservation retained until reception resolves; follow-up task |
| `PENDING` | Cutoff evaluation / worker | `AT_RISK` | No reservation release; one task per appointment/version |
| `RESCHEDULE_REQUESTED` | Keep current slot / reception with patient agreement | `CONFIRMED` | Record reason/channel |
| Any live confirmation state | Approved reschedule / reception | `PENDING` | New interval/version/token, retained patient identity |
| Any live confirmation state | Cancel/release / reception or authorized patient policy | `CLOSED` | Attendance cancelled, reservation released, tokens invalidated |

Patient tokens accept only specified actions and valid transitions. Page GET never consumes a token or modifies appointment state; mail link scanners cannot confirm visits. Repeated POST with consumed confirmation nonce may return the already-confirmed outcome without creating another event. A cancelled/released/rescheduled appointment always rejects its old token. Consent or financial access is never bundled into a confirmation token.

### Attendance lifecycle

`SCHEDULED -> ARRIVED -> COMPLETED` or `SCHEDULED -> NO_SHOW/CANCELLED`; `ARRIVED -> LEFT_WITHOUT_BEING_SEEN/CANCELLED` is allowed with reason. Queue/encounter events drive arrived/completed only after validated transitions. No-show is marked after start plus a configurable grace period (default 15 minutes), with reception review rather than assumed clinical outcome. Confirmation status remains in history independently. Completion time is clinical/operational time, not payment-settlement time.

### Late booking and job rules

If acknowledged after T-24h, send initial confirmation only; do not send a catch-up T-24h reminder. If acknowledged inside T-4h, display a follow-up-needed badge without instantly releasing the slot; allow immediate verbal confirmation. All jobs carry appointment ID/version and scheduled due time; stale versions are no-ops. Optional T-2h courtesy reminder applies only to confirmed, future appointments and is deduplicated. Reminders stop after arrival/cancellation.

## 3. Waitlist offers

A release ends the original reservation, records reason and creates a follow-up task for that patient. It may create a `slot_offer_group` with provider/chair/time/duration and eligible waitlist entries. Each invitation has its own opaque nonce and expiry. Default offer window is 15 minutes, bounded by appointment start; clinic policy can shorten it.

Claim locks the offer group, verifies still-open status, recipient identity and eligibility, then creates a new patient-specific appointment and active reservation. Unique claim/group constraint plus resource exclusion resolves races. It marks winning offer `CLAIMED`, closes other offers `UNAVAILABLE`, and records the originating release for analytics without changing the original appointment's patient ID. If an unrelated receptionist booking already occupies the slot, claim fails and the group closes. No-show or cancellation recovery follows the same process.

## 4. Arrival and queue

| Transition | Actor / prerequisites |
| --- | --- |
| New -> `ARRIVED` | Reception or approved staging check-in; unique arrival episode/token |
| `ARRIVED` -> `TRIAGE` or `WAITING` | Reception; routine triage bypass recorded |
| `TRIAGE` -> `WAITING` | Authorized staff; unknown vitals/history remain marked unknown |
| `WAITING` -> `IN_CHAIR` | Clinician/reception assignment; active reservation and authenticated clinical actor |
| `IN_CHAIR` -> `WAITING` | Paused care with reason and reservation update |
| `IN_CHAIR` -> `READY_FOR_CHECKOUT` | Required clinical sign-off and performed-item reconciliation |
| `READY_FOR_CHECKOUT` -> `CHECKED_OUT` | Reception; invoice/payment/dues disposition recorded, full payment not mandatory |
| Any nonterminal stage -> `LEFT_WITHOUT_BEING_SEEN` or `CANCELLED` | Authorized staff and reason; clinical work already performed is retained |

Multiple visits on the same date are separate arrival episodes, not duplicate tokens for one check-in retry. Emergency flags influence ordering; actual seating still acquires a reservation. A manual priority override records clinical/reception reason and alerts assigned clinician. Lobby-facing screens expose token/minimal name only, no medical flags. Surgery/reception views are separately authorized.

## 5. Clinical draft, review and sign-off

Encounter state: `DRAFT -> IN_PROGRESS -> REVIEW_REQUIRED -> SIGNED`. A clinician can return `REVIEW_REQUIRED` to `IN_PROGRESS` before signing. A care episode with declined or abandoned treatment records `CLOSED_NO_TREATMENT` with reason; performed work cannot be deleted by this state. Signed records are immutable. Addenda have their own draft/signature lifecycle and point to the original.

Sign command locks the encounter/version, validates actor clinical privileges, conflicts resolved, patient/encounter identity, procedure instances and required current vitals, consent scope and signature, prescription status where applicable, then writes signed snapshot/hash and clinical event. It emits billing/BOM work through durable events keyed by procedure instance. Stock shortages create an exception task and do not force fabricated quantities or block clinically necessary documentation. Financial checkout requires a signed encounter disposition; exact clinical gate exceptions require D03 policy and a separately audited action, not a generic boolean bypass.

Consent: `DRAFT -> PRESENTED -> SIGNED`, or `PRESENTED -> REFUSED`; signed consent may become `WITHDRAWN` for future care. Each template version, procedure/teeth scope, signer identity/capacity, language, interpreter/witness when required, timestamp and PDF hash is recorded. A new/expanded treatment requires an appropriate new consent; refusal never satisfies a signed-consent condition.

Prescription: `DRAFT -> REVIEWED -> SIGNED -> SUPERSEDED/VOIDED` with linked replacement and reason. These statuses are separate append-only events; content of a signed prescription does not change. Void cannot retract an already dispensed/printed copy, so communication tasks notify the appropriate recipient under policy.

## 6. Financial state axes

| Object | Lifecycle | Prohibited shortcut |
| --- | --- | --- |
| Proforma | `DRAFT -> APPROVED -> CONVERTED` or `CANCELLED` | Assigning fiscal number before issuance |
| Invoice | One immutable `ISSUED` snapshot; later credit/allocation events | Updating totals/patient/date after issue |
| Payment intent | `CREATED -> PENDING -> VERIFIED/FAILED/EXPIRED`; unknown outcome `REVIEW_REQUIRED` | Marking paid from browser redirect alone |
| Desk payment claim | `RECORDED -> VERIFIED/REJECTED` by evidence | Calling screenshot bank settlement |
| Payment receipt | Immutable recognized collection; reversal event if erroneous | Deleting a mistaken receipt |
| Allocation | Posted amount plus explicit release/reallocation entries | Overwriting old applied invoice ID |
| Credit note | Request -> approved immutable issue | Treating a credit as proof of cash refund |
| Refund | `REQUESTED -> APPROVED -> SUBMITTED -> SUCCEEDED/FAILED/UNKNOWN` | Retrying unknown provider outcome as new refund |
| Settlement | `UNMATCHED -> PARTIALLY_MATCHED -> MATCHED` with adjustment history | Rewriting a closed drawer count |

Static desk-recorded amounts may provisionally reduce the operational amount to collect, but remain explicitly unverified; confirmed receivable and commission eligibility are separately reported per [FINANCIAL-MODEL.md](FINANCIAL-MODEL.md). Rejecting a claim creates reversal/reinstatement entries and a patient follow-up task.

## 7. Daily close and locked periods

Drawer session: `OPEN -> COUNT_SUBMITTED -> APPROVED` or `APPROVED_WITH_EXCEPTIONS`. Owner may return submitted count as `CORRECTION_REQUIRED`; correction creates a new count version. Once approved, changes are adjustment entries in the current open period or a formally approved reopening. Pending bank settlements stay linked to an exception register with owner, due date and evidence.

Accounting period lock is separate from drawer close. Lock requires report reconciliation and explicit approval of unresolved items. Later bank settlements post on their actual dates with references to original receipts; source issue dates remain immutable. Fiscal reporting policy decides any adjustment documents; never backdate to hide an exception.

## 8. Lab and supply chain

Lab case: `DRAFT -> SUBMITTED -> ACCEPTED -> IN_FABRICATION -> TRIAL_DISPATCHED/TRIAL_RECEIVED -> IN_FABRICATION -> FINAL_DISPATCHED -> RECEIVED -> ACCEPTED_CLINICALLY -> FITTED`, with reasoned `REJECTED`, `REMAKE_REQUIRED` and `CANCELLED` branches. Partial deliveries track units per delivery line. Receipt evidence changes physical status; clinical acceptance is by a clinician. Financial invoice approval is by authorized finance staff. A disputed invoice/failed fit does not automatically notify the patient that all work is ready. Fitting readiness requires all designated units ready and a valid fitting plan.

PO lines may be partially received/closed. GRN line captures batch, expiry, accepted/quarantined quantity, cost and source. Supplier invoice matching uses PO/GRN tolerance and discrepancy approval. Returns generate linked negative stock and financial adjustments. Transfers: `DRAFT -> DISPATCHED -> PARTIALLY_RECEIVED -> RECEIVED`; loss/damage and cancellation after dispatch require compensating movements. Cost/quantity conservation must hold across origin, transit and destination.

## 9. Operational scenarios that define acceptance

1. Phone-less urgent patient: reception creates a minimal identified profile, prints OPD, flags priority; clinician uses unknown-history checks and records care; checkout accepts cash and prints documents. No OTP or email dependency.
2. Shared-contact household: front desk sees candidate profiles, explicitly selects the child; portal account shows only granted children/adults; clinical message follows category-specific authorization.
3. Hygienist handoff during outage: drafts retain hygienist authorship; dentist cannot gain a new offline identity through an unverified PIN. Existing authorized user can continue their bounded drafts; online handoff/signing resumes on reconnect.
4. Appointment race: request and reception booking compete; only reservation creation occupies capacity; losing acknowledgement returns availability alternatives.
5. Invoice response lost: retry with same key returns same invoice/number; emailing resumes via outbox; print recovery generates an issuance attempt without another invoice.
6. Lab invoice arrives before collection: payable can be approved independently, commission remains zero until eligible collection exceeds cost/reserve; later collection changes cumulative target.
7. Bank settlement next day: previous drawer closes with pending settlement exception; next day's matching clears the exception without rewriting prior close.
8. Feature downgrade: staff can see historical lab case/invoice; no new external lab invitation is sent; a pending gateway transaction is still reconciled.
9. Image upload after patient switch: captured file retains its original binding; it never uses the new active chart selection.
10. Restore after fiscal issuance: block new fiscal issuance until external/provider/export records and last issued numbers are reconciled; never reuse a possibly issued number blindly.
