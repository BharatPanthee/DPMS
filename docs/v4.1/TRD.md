# Technical Requirements Document — DPMS V4.1

Status: proposed baseline | 2026-12-02 | Implements [FRD.md](FRD.md), [WORKFLOWS.md](WORKFLOWS.md) and [FINANCIAL-MODEL.md](FINANCIAL-MODEL.md).

## 1. Architecture and implementation boundaries

Use a modular monolith with independently scalable HTTP/realtime API and asynchronous workers. PostgreSQL is the durable authority; Redis supports queueing/cache/rate limits, and object storage holds versioned documents and original images. External integrations occur through adapters and transactional outbox dispatch. No microservice split is required for R1.

```mermaid
flowchart LR
  PWA[Clinic PWA / managed devices] --> API[NestJS API and authorized realtime]
  PORTAL[Patient and lab portals] --> API
  BRIDGE[Optional local imaging bridge] --> API
  API --> DB[(PostgreSQL / RLS / durable commands)]
  API --> OBJ[(Private versioned object storage)]
  DB --> OUTBOX[Outbox dispatcher]
  OUTBOX --> QUEUE[Redis / BullMQ]
  QUEUE --> WORKER[Scoped workers]
  WORKER --> PROVIDERS[Payment / SMS / Email / IRD adapters]
  WORKER --> OBJ
  PROVIDERS --> API
  WORKER --> DB
```

| Layer | Proposed selection | Boundary |
| --- | --- | --- |
| Runtime/API | Node.js 24 LTS, TypeScript, NestJS with Fastify adapter | Pin supported patches; compatibility and vulnerability review before release |
| Clinic client | React + Vite, TanStack Query, small Zustand UI store, Dexie/IndexedDB | Service worker caches allowlisted static assets; private API data goes through explicit offline store |
| External portals | Next.js, shared UI/types | Separate origin/session policies from clinic and platform surfaces |
| Database | Managed PostgreSQL 16 current supported patch | RLS, composite FKs, exclusion constraints, append-only financial/clinical events |
| Queue/cache | Managed Redis, BullMQ | Cache rebuildable; important jobs reproducible from DB outbox |
| Storage | AWS S3 with encryption/versioning and private access | Region pending D12; clinical originals and issuance renditions have retention controls |
| Observability | OpenTelemetry, structured redacted logs, metrics/alerts | No patient names/documents/tokens in metric labels or general logs |
| Deployment | Containerized API/workers, managed DB/cache, static PWA/CDN, portal runtime | Staging uses synthetic data and provider sandboxes |

Exact frontend/library versions and region are pinned through a lockfile and deployment ADR during implementation. There is no production code or lockfile in the reviewed repository. Node.js 24 is an explicit proposed supported baseline; replacing V4 Node.js 20 is supported by the [official release status](https://nodejs.org/en/about/previous-releases).

## 2. Domain modules and ownership

| Module | Owns | Consumes / publishes |
| --- | --- | --- |
| Platform | Tenant/license/quotas/settings versions | `entitlement.changed`, `membership.revoked` |
| Identity/access | Accounts, memberships, verified contacts, patient grants, device sessions | `grant.changed`, scope checks |
| Patient | Demographics, OPD, relationships, staging/merge history | `patient.created`, `intake.approved` |
| Scheduling | Requests, reservations, appointments, waitlist, rosters | `appointment.changed`, `arrival.created` |
| Clinical | Encounters, procedure instances, chart/perio events, consents, Rx | `encounter.signed`, `procedure.completed` |
| Imaging/documents | Capture sessions, attachment versions, shares, renditions/issuance | `attachment.ready`, `document.issued` |
| Finance | Proforma, fiscal invoices, payment claims/receipts, allocations, credits/refunds, journals, drawers | `invoice.issued`, `receipt.verified`, `allocation.changed` |
| Lab/inventory | Cases, receipt/acceptance, cost allocation, PO/GRN, stock movements | `lab.cost_changed`, `stock.exception` |
| Commission | Contract snapshots, cumulative targets, accruals/payouts | `commission.adjusted` |
| Communications/reporting | Authorized intents, provider deliveries, projections and exports | `notification.failed`, report snapshots |

Modules expose commands/query services and do not mutate another module's tables ad hoc. Cross-module invariants within one DB use an explicit application transaction; external effects use outbox. Reporting reads authorized projections with reconciled source IDs.

## 3. Request, authorization and tenancy context

Pipeline: validate schema/size → authenticate principal → resolve server-trusted tenant/membership → evaluate capability/branch/resource relationship → enforce entitlement action class → establish transaction-local DB context → execute command → commit → return. Do not trust tenant/branch from request payload without verifying membership. Set `app.tenant_id` using parameterized `set_config(..., true)` inside the transaction and bind the ORM to that exact connection. Reused connections outside that context must not access tenant tables.

Runtime DB roles are not owners/superusers and cannot bypass RLS, alter policies/triggers, truncate protected records or assume migration roles. Platform service uses separate credentials limited to control-plane tables. Staff, patient and lab field projections are distinct. Workers rehydrate authorization and tenant context from durable job records; public token endpoints resolve a constrained tenant context from validated token records, never arbitrary request headers. See [SECURITY-AND-OFFLINE.md](SECURITY-AND-OFFLINE.md).

## 4. Durable commands, concurrency and events

### Command idempotency

Mutating APIs require `X-Idempotency-Key` and, for existing mutable aggregates, `If-Match`/expected version. Persist command key with tenant, principal, method/route, request fingerprint, status and committed result. Same scope/key with changed payload returns `409 IDEMPOTENCY_KEY_REUSED`. Simultaneous identical commands serialize; only one effect commits. Financial source-event uniqueness remains permanent even when a general command-cache retention period expires. Nonfinancial response records are retained at least 30 days, longer than offline replay retention, with data minimization.

Atomicity: command result and business effects commit together. In-progress record has a bounded lease; recovery verifies DB result before re-execution. Never call payment/email providers while holding a database row lock. If external outcome is unknown, record `UNKNOWN` and reconcile using the provider transaction identity before initiating a new operation.

### Locking and version strategy

Seat/quota admission locks the license row before changing membership/resource counts. Establish lock order: tenant/license if required → aggregate IDs in sorted order → fiscal counter → allocation/ledger records. Seat counts must be re-read after obtaining the lock under the chosen isolation strategy; concurrency tests must demonstrate no stale-snapshot over-allocation. Prefer explicit transactional service admission plus database enforcement, rather than trusting one untested trigger example.

Scheduling uses resource reservations with tenant+doctor overlap exclusion across branches and tenant+chair overlap exclusion. Acquire all resources atomically and validate roster version/blocks. Unique keys enforce single source procedure charge, provider transaction, GRN side effect and payout inclusion. Financial aggregates and commission allocations serialize by aggregate ID. Draft changes use optimistic versions; do not use last-write-wins for clinical content.

### Transactional outbox/inbox

Insert outbox event in the originating transaction: event UUID, tenant, aggregate ID/version, type, schema version, occurrence time and minimal payload/reference. Dispatcher claims using bounded leases/`SKIP LOCKED`, enqueues, and records delivery. Consumers record `(consumer, event_id)` plus effect in one transaction. Redis failure delays delivery but cannot erase events. A poison job goes to a dead-letter queue with cause, attempts and authorized replay action.

Outbox delivery is at least once; business effects are deduplicated. Ordering is per aggregate/version where required, not globally. Gaps trigger refresh/reconciliation rather than blindly applying a newer event. Notifications are logically deduplicated by event+recipient+channel+template version; a provider without idempotency may still deliver duplicate messages after an unknown outcome, so the UI must not claim universal exactly-once external delivery.

## 5. API contract

Base `/api/v1`; OpenAPI 3.1 generated from implementation schemas and reviewed against this catalog. Amounts in requests are integer paisa with currency; timestamps ISO-8601 instants, dates ISO date-only plus explicit calendar when input is BS. IDs are opaque UUIDs. Pagination is cursor-based with maximum page size. Error format: `{error:{code,message,request_id,details}}`; details never expose another tenant's existence.

| API family / commands | Authorization | Critical contract |
| --- | --- | --- |
| `POST /platform/tenants`; `PATCH /platform/tenants/:id/license` | Platform admin MFA | License version, effective date, quota checks; platform audit |
| `POST /staff/invitations`; `POST /staff/:id/activate`; `POST /staff/:id/deactivate` | Owner | Distinct staff seat, last-owner guard, session revocation |
| `PATCH /tenant/settings`; `POST /tenant/branding` | Owner | Versioned settings, validated assets, future-document effect |
| `POST /auth/otp/request`; `POST /auth/otp/verify` | Public rate-limited | Non-enumerating response; verified portal account, no implicit patient grants |
| `POST /patient-grants`; `POST /patient-grants/:id/revoke` | Verified delegation authority/authorized staff | Evidence, scope, expiry, recipient identity |
| `GET /patients/lookup`; `POST /patients`; `POST /patients/merge-requests` | Scoped staff | Candidate projection; immutable OPD; no automatic merge |
| `POST /public/intake/:branchToken`; `POST /intakes/:id/approve` | Public staging / reception approval | Submission nonce, abuse limits, idempotent arrival |
| `POST /appointment-requests`; `POST /appointment-requests/:id/acknowledge` | Patient grant / reception | Request unreserved, acknowledge atomically books |
| `POST /appointments`; `POST /appointments/:id/reschedule`; `POST /appointments/:id/cancel` | Reception or permitted patient action | Version/resource guards; invalidate tokens/jobs |
| `POST /public/appointment-actions` | Scoped one-time token | Action+version+recipient validation; no clinical access |
| `POST /slot-offers/:id/claim` | Scoped recipient token/grant | One winning new booking |
| `POST /arrivals`; `POST /arrivals/:id/transitions` | Reception/clinical capability | Allowed transition + reservation prerequisite |
| `POST /workstations/bind`; `POST /auth/kiosk-switch` | Owner MFA / registered device + selected clinician credential | Device lease, scoped actor, throttling |
| `PATCH /encounters/:id/draft`; `POST /encounters/:id/sign`; `POST /encounters/:id/addenda` | Clinical scope | Expected version, consent/safety validation, immutable signed content |
| `POST /encounters/:id/chart-events`; `POST /encounters/:id/perio-observations` | Clinical scope | FDI/site validation, author, correction linkage |
| `POST /consents`; `POST /consents/:id/sign`; `POST /prescriptions/:id/sign` | Authorized clinical/patient signer | Snapshot/actor/policy validation |
| `POST /capture-sessions`; `POST /attachments/:id/complete` | Clinical or scoped upload token | Immutable association, checksum/scan/quarantine |
| `POST /plans`; `POST /plans/:id/amend` | Dentist + required patient acknowledgement | Versioned fee/sitting/ownership basis |
| `POST /proformas`; `POST /invoices/finalize` | Reception/owner | Approved tax profile, counter lock, full immutability |
| `POST /payment-claims`; `POST /payment-receipts`; `POST /allocations` | Reception/finance | Tender evidence, amount conservation, confirmed/provisional distinction |
| `POST /payment-intents`; `POST /providers/:provider/events` | Staff / provider-authenticated adapter | Merchant match, server verification, inbox dedupe |
| `POST /credit-requests`; `POST /credit-notes`; `POST /refunds/:id/approve` | Requester / owner step-up | Original-line limits; cash refund separate |
| `POST /drawers/:id/counts`; `POST /drawers/:id/approve`; `POST /settlement-matches` | Reception / owner-finance | Frozen counts, exceptions, fee/date matching |
| `POST /lab-cases`; `POST /lab-cases/:id/deliveries`; `POST /lab-cases/:id/accept` | Clinical/reception as appropriate | Partial units, independent cost approval |
| `GET /lab-portal/cases`; `POST /lab-portal/cases/:id/status-events` | Vendor membership + assigned case | Allowlisted state/fields; no unrestricted PATCH |
| `POST /purchase-orders`; `POST /grns`; `POST /stock-adjustments`; `POST /transfers` | Inventory capability | Batch/units, approvals, quantity/cost conservation |
| `POST /commission-contracts`; `POST /payout-batches`; `POST /payout-batches/:id/payment` | Owner-finance | Contract snapshot, no double payout; generating statement not payment |
| `GET /reports/:type`; `POST /exports` | Report-specific scope | Same row/field authorization, basis/filters and expiry |
| `POST /sync/commands`; `GET /sync/changes` | Valid device + staff session | Original author, reauthorization, conflict results, bounded pages |

Each endpoint must have a detailed request/response schema, examples and negative authorization tests before its implementation is considered complete. This catalog is not a claim that OpenAPI code already exists. HTTP semantics: 400 invalid request, 401 unauthenticated, 403 denied/feature/quota, 404 unavailable scoped record, 409 state/version/idempotency conflict, 410 expired token, 422 domain validation, 429 throttled, 503 temporary dependency outage.

## 6. Realtime and projections

Authenticate handshake and authorize subscriptions server-side. Clients cannot choose arbitrary room names. Use scoped topics: staff tenant+branch+capability, clinician assignment, individual portal account/patient grant, assigned lab vendor/case. Revalidate on membership/grant changes and disconnect revoked sessions. A tenant+branch room is insufficient for private clinical events: send minimal invalidation identifiers and fetch details through authorized APIs.

Event envelope: `{event_id,type,schema_version,aggregate_id,aggregate_version,occurred_at}` plus minimal permitted fields. Reconnect uses a monotonic cursor/catch-up API; absent cursor history triggers authorized snapshot refresh. Client event application is idempotent. Publication occurs after commit through outbox; no phantom UI success before reservation/invoice commit.

Reports project immutable facts and reconcile daily to source ledger counts/totals. KPI definitions: no-show rate = no-shows / eligible scheduled appointments excluding cancellations; confirmation rate = confirmed by start / appointments requiring confirmation, with verbal confirmations identified; chair utilization = occupied minutes / available chair minutes excluding planned closures; average wait = in-chair minus arrival for completed seated visits, with abandoned visits reported separately. Planned, reserved and actual occupied time are separate measures. Recall conversion attributes one booking to one eligible recall within a declared window; no sum of channel deliveries is a patient count.

## 7. NFR measurement contract

These are proposed acceptance targets, not measured guarantees. D06 approves load/cost; implementation must record test hardware, data distribution and network profile.

| NFR ID | Target | Measurement / failure boundary |
| --- | --- | --- |
| NFR-01 | Core monthly availability 99.9% | Successful authorized core API requests and synthetic clinic journey; external provider delivery separately reported; maintenance policy explicit |
| NFR-02 | Patient lookup DB p95 <=50 ms, API p95 <=300 ms, client p95 <=1 s | 500k total patient rows with skewed tenants and >=100k in largest fixture, 100 concurrent sessions, 150 ms simulated RTT; record cold/warm cases |
| NFR-03 | Local UI acknowledgement p95 <=50 ms; durable IndexedDB draft save p95 <=200 ms | Representative clinic Windows/Android devices, realistic chart draft; storage failure shown; no 0 ms claim |
| NFR-04 | Online kiosk authentication p95 <=1 s; post-auth UI swap p95 <=80 ms | Real Argon2/device/DB checks, no browser hash cache; separate network and React measurements |
| NFR-05 | Cached entitlement read p95 <=5 ms server-side; online invalidation <=5 s | Multi-node cache plus DB version; grace for disconnected devices only per lease |
| NFR-06 | Realtime visibility p95 <=1 s after commit | Authorized connected clients; reconnect catch-up separately measured |
| NFR-07 | Eligible notification enqueue p95 <=5 s after commit | Provider acceptance/delivery tracked separately; queue outage alert after 60 s oldest pending critical event |
| NFR-08 | UI imaging upload preview <=3 s after completed upload for <=5 MB preview under stated test bandwidth | Original large DICOM duration is measured separately, never promised by same target |
| NFR-09 | DB RPO <=5 min and core RTO <=30 min under declared failure scenario | Restore drill includes keys, object-reference integrity and fiscal reconciliation; full large-object restore duration separately measured |
| NFR-10 | Zero successful unauthorized operations in required security suite; all defined fiscal immutability attempts fail | Evidence scoped to tested roles/endpoints, no claim of absolute clinical/security safety |
| NFR-11 | No duplicate financial/stock/commission effects across retry and fault-injection suite | Unique source keys plus transactions; external message duplication separately disclosed |
| NFR-12 | Keyboard-accessible core workflow and WCAG 2.2 AA target for supported web surfaces | Automated checks plus manual keyboard/screen-reader, Nepali text, contrast and gloved-target usability sessions |

API payload and file limits are explicit: default JSON body <=1 MB; image preview upload <=20 MB; original imaging limit initially 200 MB via multipart storage upload, reviewed against actual hardware. Reject over-limit payloads with actionable error. Performance benchmarks do not use invented zero-cost database/network assumptions.

## 8. Deployment, recovery and operations

Separate dev/staging/prod credentials, databases, buckets, provider accounts and encryption keys. Use synthetic fixtures outside production. Infrastructure and configuration are versioned; secret references never enter tenant JSON visible to clients. Rollouts use health checks and reversible application deployment; schema changes follow expand/migrate/contract and require restored-snapshot rehearsal. Never roll back an issued financial transaction by restoring an old application version.

Back up DB with continuous WAL and periodic full snapshots; version/protect clinical objects and issuance snapshots; back up config, key recovery instructions and provider reference manifests. Automated daily restore checks verify consistency; a full timed recovery exercise includes representative object access and financial reconciliation before go-live and after material topology changes. Region-wide recovery is a separate scenario if the region choice provides it; Multi-AZ alone is not a regional-disaster guarantee.

After point-in-time restore, pause fiscal issuance and payment posting until provider transactions, durable exports and last known fiscal numbers are reconciled. Recover missing post-backup records through an approved incident process; never reuse an externally issued number or re-charge an already paid intent. Keep a read-only continuity UI and incident banner where safe. Lost local unsynced data is outside server RPO and must be disclosed to clinic users via local/synced status.

Monitor core error rate, latency, authorization denials, audit write failures, outbox lag, dead letters, ambiguous payments, unallocated money, pending settlements, blocked sync conflicts, lease expiry, object integrity and restore freshness. Alerts need owner, severity, runbook and acknowledgement target. Required support actions are audited and scoped; production clinical troubleshooting uses explicit approved grants.
