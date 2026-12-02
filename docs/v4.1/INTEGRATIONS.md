# DPMS V4.1 integration and document contracts

Status: proposed baseline | Each provider adapter is enabled only after its own capability and evidence checks.

## 1. Payment adapters

No common transport is assumed across Fonepay, eSewa and Khalti. A checkout redirect, dynamic QR, wallet intent, provider webhook and merchant WebSocket are different products. The `FEAT_DYNAMIC_QR_WEBHOOKS` key is retained for compatibility but enables only capabilities actually approved for the tenant's merchant account.

| Provider/product | Verified basis at review | Required implementation evidence |
| --- | --- | --- |
| Static merchant QR | V4 desk workflow; no automation assumed | Merchant/branch ownership, reference evidence procedure, statement matching |
| Khalti Web Checkout | [Official Web Checkout documentation](https://docs.khalti.com/khalti-epayment/) describes initiation and payment lookup with amounts in paisa | Current sandbox contract, server-side lookup validation, status/refund handling; no inferred dynamic QR capability |
| eSewa | [Developer portal](https://developer.esewa.com.np/pages/Epay) retrieved as loading shell | Obtain current ePay/intent/QR contract, signatures and status verification for selected product |
| Fonepay | No merchant-specific technical contract available in repository | Merchant API entitlement, QR generation, status verification, callbacks/socket authentication, settlement/refund support |

Adapter interface: `capabilities()`, `initiatePayment()`, `verifyPayment()`, optional `parseAuthenticatedEvent()`, optional `requestRefund()`, `lookupRefund()`, `importSettlements()`. Capabilities state amount unit, currencies, expiration, callback mechanism, idempotency support, partial-refund support and rate limits. Secrets are stored in a secret manager with tenant/merchant references; never in browser payloads or exported settings.

Payment intent snapshots tenant, legal entity, branch, merchant account, currency, expected amount, checkout/order UUID, expiry and provider request identity. Provider verification compares all available merchant/order/currency/amount attributes against server state. An authenticated callback is recorded in a deduplicated inbox, then verified according to provider contract. Browser query parameters, screenshots and WebSocket UI messages alone cannot create a verified payment.

Handle pending, expired, cancelled, failed, partial/refunded and unknown outcomes. A paid event received after local expiration still requires reconciliation; it cannot be discarded merely because the customer closed the page. Two actual payments for one checkout are two distinct receipts, with excess becoming patient credit; never lose money by treating different provider transaction IDs as a retry. Amount mismatch goes to review and cannot silently alter an invoice.

Unknown refund/payment outcome uses lookup/reconciliation before retry. Import settlement rows idempotently and reconcile gross, fees and net; distinguish provider capture from bank settlement. Test wrong merchant, wrong amount/currency, duplicate event IDs, same transaction with different event IDs, out-of-order statuses, callback loss and outage recovery.

## 2. SMS, email and messaging

Choose one initial SMS provider (Sparrow or Aakash) after verifying account contract, Unicode segmentation, sender-ID rules, delivery receipts, status lookup and OTP throughput. Choose AWS SES as proposed email implementation; provider substitution must retain consent, suppression, idempotency and audit semantics. Validate sender domain and reply-to configuration. A tenant-supplied address is not automatically an authenticated sending domain.

Notification intent references tenant, source event, patient, category, template version, requested channels and document IDs. Worker resolves current verified destination, grant/communication authorization, language and entitlement immediately before send. Locale fallback is explicit; Nepali text is tested on actual SMS/email clients and PDFs. Respect quiet hours for nonurgent communications and separate treatment-related reminders from promotional recalls under D04.

An accepted send response means provider acceptance, not delivery. Track provider ID and callback authenticity; suppress hard bounces and complaints. Transient retries use bounded exponential backoff with jitter; permanent failure creates a task/manual contact path. A successful channel is not resent when another fails. Multipart SMS consumption is tracked by billable segment with provider reconciliation and atomic reservation. Do not promise free unlimited messaging to the platform merely because email is unmetered in a tenant plan.

WhatsApp/Viber deep links open a user-controlled composer; they cannot prove a message or PDF was sent. Automated WhatsApp requires a separately enabled API adapter, templates/permissions and delivery evidence under its current contract. Keep clinical details out of message previews and URLs. Prefer authenticated portal links for clinical files. For patients without portal access, provide print/manual delivery or explicitly authorized email attachment under accepted policy; lack of portal licensing must not prevent clinically required document access.

## 3. Confirmation tokens and calendar files

Use cryptographically random opaque tokens stored hashed, tied to tenant, appointment version, recipient/grant, action scope, expiry and one-time nonce. A signed token can be used only if it has equivalent server-side revocation/version checks; do not mix custom HMAC format and JWT terminology. Expiry is no later than appointment start and may be shorter by policy. Avoid tokens in analytics/referrer logs; set appropriate referrer policy and do not embed third-party trackers on action pages.

GET displays a minimal appointment action page and performs no mutation. Explicit POST executes CONFIRM/REQUEST_RESCHEDULE under state checks. Confirmation token grants no portal session or clinical-record access. Waitlist-claim token is a separate capability bound to an offer recipient. Token rotation on appointment changes invalidates all previous versions.

Calendar (.ics) uses stable UID per appointment, increasing SEQUENCE on updates, correct DTSTART/DTEND timezone/UTC representation and escaped text. Cancelled bookings generate a cancellation rendition. Store generation/version evidence so retries do not create another calendar event. Do not place diagnosis, medication or unnecessary personal data in subject/description. Portal display and calendar file derive from the same committed appointment version.

## 4. BS/AD conversion and time

Shared calendar package is deterministic and versioned across frontend/backend/workers. The BS 1970–2100 range in V4 is a target requiring D11 dataset verification, not a license to invent month lengths. Package includes provenance/license, supported interval and checksum. Conversion boundary tests include all available days, leap Gregorian dates, local midnight, fiscal year transition, Baisakh rollover, last day of BS months, reverse roundtrips and unsupported input.

Store exact DOB as date, not midnight UTC. Store approximate age observation separately. Business date is derived in `Asia/Kathmandu` by default; display timezone and posting timezone cannot silently diverge. Recurring visits declare BS or AD calendar and local clock time. Monthly or six-month interval adds months in that calendar, clamping to last valid day and recording the calculation basis. Corrections to the lookup dataset require a migration impact report for future schedules and reports; never rewrite issued fiscal document date snapshots.

## 5. Imaging bridge and phone capture

R1 supports authenticated manual upload and clipboard with explicit patient/encounter/tooth verification. R2 adds local watcher and phone capture after actual clinic hardware testing. A generic File System Access API mention does not establish reliable unattended folder monitoring. Proposed watcher is a signed local Windows companion using a narrow authenticated API; browser-only folder access remains an optional tested mode. No direct browser TWAIN driver replacement is promised.

Capture session binds tenant, branch, workstation, patient, encounter, intended tooth set, initiating clinician, expiry and nonce at capture start. File creation watcher waits for stable write completion, computes checksum, preserves source filename privately, and queues original. Delayed upload uses the original capture session; switching the PWA chart does not rebind it. Expired/unrecognized associations quarantine for review. Preview and original are linked versions; bit depth, pixel spacing and diagnostic metadata are preserved when present, and unsupported formats retain originals with a clear preview limitation.

DICOM is a structured format, not a generic target for converting any screenshot. Preserve original DICOM; generate a display derivative without claiming equivalent diagnostic content. Clipboard screenshots are marked source type and not silently substituted for original acquisition. Malware/type checks, size limits and resumable upload apply. Dedup uses capture/file identity and checksum with explicit association rules; identical bytes intentionally attached to another permitted record require an auditable link, not overwrite.

Phone capture token is short-lived (proposed 5 minutes), upload-only, bounded to one capture session and file count; no chart read access. Display minimal patient verification appropriate to privacy policy, require HTTPS, expire after successful use or cancellation. Lost phone link cannot browse other objects.

## 6. Printing, PDFs and branding

Render signed clinical and fiscal documents server-side from immutable content/template/font/branding versions, with reproducible snapshot hashes. Store output bytes and render metadata. Use embedded licensed Nepali/Latin fonts and test shaping, line wrapping and mixed numerals. Document identity must not rely on a mutable live logo URL.

R1 browser printing supports A4/A5 and 80mm print styles. Raw ESC/POS is a separate printer-agent integration requiring OS/printer validation; browser print support does not imply direct USB/network printer access. Provide alignment test and branch offsets. Record document issuance and delivery attempt separately; browser cannot prove paper emerged from a printer. Reprint labels follow D02 evidence. Concurrent original requests serialize issuance; failures retry a document attempt, not invoice creation.

Logo upload accepts safe raster formats, verifies decoded dimensions and caps megapixels as well as byte size. Produce web/print/thermal variants without claiming that tagging a low-resolution source as 300 DPI improves image detail. Owner sees preview and quality warning when resolution is insufficient. Keep prior logo versions used by issued documents. SVG support is deferred unless sanitization/rasterization threat tests pass.

## 7. IRD boundary and compliance evidence

An immutable local ledger is necessary engineering behavior but does not establish approval to issue electronic tax invoices. Historical [IRD VAT Act publication §14A](https://ird.gov.np/public/pdf/1140227555.pdf) discusses approval and notification-based CBMS obligations. The current applicability and latest amendments must be determined for each deployment's legal entity by D02. No turnover threshold is asserted here.

Obtain current official software listing/permission requirements, legal-entity taxpayer authorization, applicable billing format/series/reprint rules, tax treatment and CBMS contract before enabling production fiscal issuance. The [official CBMS document link](https://ird.gov.np/public/pdf/976029276.pdf) was discovered but full retrieval failed; payload fields and response codes are not considered validated.

If reporting is required, add a durable reporting adapter referencing immutable invoice/credit snapshots and maintain `NOT_REQUIRED`, `PENDING`, `SUBMITTED`, `ACKNOWLEDGED`, `REJECTED`, `UNKNOWN` reporting events. Store official acknowledgement and reconcile by document ID. Unknown timeout requires official lookup/reconciliation, not uncontrolled duplicate submit. Whether reporting failure blocks issuance or permits an approved contingency is a D02 rule, not a developer guess. A sandbox implementation can proceed with synthetic records; real fiscal use remains gated.

## 8. Integration release checklist

Each adapter has named owner, current documentation/version, contract capability matrix, sandbox credentials, sample signed payloads, timeout/retry/idempotency rules, reconciliation path, secret rotation procedure, monitoring and rollback plan. Demonstrate happy path plus malformed/forged event, wrong tenant/merchant, retry, timeout with unknown outcome, credential expiry, partial failure and replay. Store test evidence without secrets or real patient data. Enabling an adapter for a tenant requires merchant/provider configuration validation and an auditable activation event.
