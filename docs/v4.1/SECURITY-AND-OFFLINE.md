# DPMS V4.1 security, privacy and offline contract

Normative companion to FR-PLAT-02/05, FR-ID-03/04 and FR-CLI-01. Security acceptance is a set of evidenced controls, not a claim that risk is zero.

## 1. Trust boundaries and authorization

Boundaries: browser/device ↔ API; platform administration ↔ tenant data plane; tenant ↔ tenant; branch ↔ authorized staff; portal account ↔ patient grant; vendor ↔ assigned case; API/worker ↔ private storage; application ↔ external provider. Every boundary validates the relevant identity, capability and resource relationship.

| Threat scenario | Required control | Verification |
| --- | --- | --- |
| Guessed UUID from another tenant/branch | RLS plus tenant/branch-aware FKs and capability checks | Cross-scope read/write/export/download tests |
| Two adults share phone/email | Explicit portal patient grants, no contact-based record enumeration | OTP login shows only granted patients |
| Lab receives contact in notes/image metadata | Case-scoped projection, content review/redaction and metadata handling | Seed identifying content in every upload/text field |
| Clinician switches while drafts queued | Original author/session/device metadata, current permissions rechecked, unsigned review queue | Offline handoff/revocation scenario |
| Lost shared device | Managed device registration, session/lease bounds, encrypted local cache, purge/lock policy | Revocation online and offline-expiry exercises |
| Stale cached entitlement or role | Server authoritative version/revocation checks; bounded cache/lease | Disable role/feature across live nodes |
| Fake/replayed payment callback | Provider-specific authentication/lookup, amount/merchant binding, durable deduplication | Forged, duplicated, delayed and out-of-order events |
| Unsafe file upload | Type/signature validation, malware/quarantine, private storage, no inline active content | Malicious/polyglot/oversized file cases |
| Support access exceeds purpose | Approved narrow expiring grant, step-up MFA, read/export restrictions and audit | Expiry/revocation/export denial tests |
| Session theft/XSS/CSRF | Secure cookies, CSP, CSRF defenses for cookie-auth mutations, output encoding and dependency controls | Browser security suite/manual assessment |

Use deny-by-default capability checks for every request and static-resource authorization, aligned with [OWASP authorization guidance](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html). These DPMS relationship rules are additional product requirements.

## 2. Identity and session design

Staff credentials use Argon2id with parameters benchmarked on deployment hardware; the V4 parameters may serve as a starting point, not an immutable latency promise. Owner/platform accounts require TOTP or an approved phishing-resistant factor; SMS/email OTP is not the default administrative MFA. Recovery uses one-time recovery codes or audited identity proof with separation of duties; no support-agent direct MFA bypass.

Access tokens are short-lived (proposed 5 minutes); refresh tokens rotate, are stored hashed server-side and delivered only in Secure/HTTP-only cookies with appropriate SameSite policy. Detect refresh reuse and revoke the token family. CSRF protection applies to cookie-authorized writes; bearer APIs do not bypass origin/session controls accidentally. Validate issuer, audience, signature algorithm, expiry, token ID and session/membership version. JWT claims are not permanent proof of an unchanged role.

Portal OTP: cryptographically random, hashed at rest, 5-minute expiry, one successful use, max 5 attempts. Initial proposed limits: at most 3 sends/15 minutes per destination and 20/hour per IP, with adaptive abuse detection and support path for shared clinic networks. Responses do not reveal whether a patient exists. Provider failure cannot mark a challenge verified. OTP verifies possession of one contact/account, not consent to all associated patient records.

Contact change: verify new contact, notify prior verified channel where permitted, require step-up for account recovery, revoke affected sensitive sessions when risk warrants, and preserve existing grant owner identity. Shared family contact can be attached to multiple accounts only through an explicit disambiguation/recovery policy; never auto-select the first matching patient row.

## 3. Patient and delegate grants

A grant contains tenant, portal account, patient, allowed categories/actions, basis, issuer/approver, evidence reference, valid-from/until, revocation and version. Self-access is a verified grant too. Staff linkage requires identity evidence appropriate to D04 and audit; a patient ID supplied by the requester is not evidence.

Scopes include appointment request/confirm, financial view, consent signing/access, prescription view and clinician-shared imaging. A grant to view a document does not necessarily authorize signing consent. Guardian capacity, adult delegation and minor-to-adult transitions are policy-controlled; adulthood triggers review/re-consent as required, not a universal hardcoded age assumption. Financial sponsor may receive bills without clinical records.

At send/download time re-evaluate active grant and communication authorization. Never store a resolved guardian email in a long-lived job and assume it is still authorized later. Revoking a grant blocks new portal requests and sends and terminates affected subscriptions. Already downloaded documents or sent email cannot be revoked; this limit is reflected in privacy notices.

## 4. Shared workstations

Binding requires owner MFA and registers device ID, tenant, branch, chair, device name, creation/expiry/revocation and key material/reference. Device credential authenticates the workstation only; it never grants clinician authority by itself. Proposed binding expires after 30 days; owners can revoke immediately online.

Clinician selects their name/identifier then enters a PIN (minimum four digits for managed kiosk convenience, stronger credential configurable). Verify one selected identity's salted hash server-side; do not scan every branch hash or cache hashes in JavaScript. PIN enrollment/reset requires staff reauthentication and audit. Use five failed attempts to lock the identity/device combination for at least 120 seconds, with aggregate device/account/IP controls to prevent distributing guesses. Recovery requires full authentication; it cannot be reset by refreshing the page.

Clinician session idle timeout is 15 minutes; hard maximum session age is 8 hours before full reauthentication. Activity signals require an active session and cannot revive an expired/revoked session. Handoff flushes or preserves attributed drafts, locks private content and obtains the new actor session. Background callbacks never inherit whichever clinician currently occupies a mutable global variable.

## 5. Offline capability matrix

| Capability | Offline permission | Conditions |
| --- | --- | --- |
| View today's cached schedule/minimal assigned records | Yes | Registered device, pre-authorized identity, valid offline lease, branch/patient scope |
| Create/edit unsigned encounter, vitals and chart drafts | Yes | Original author and schema/version metadata, visible local-only status |
| View cached formulary/settings/branding | Yes | Version/time visible; stale clinical policy blocks later signing until refreshed |
| Draft proforma or treatment plan | Yes | No fiscal number, reservation or signed acceptance implied |
| New patient intake | Local staging only | No permanent OPD/duplicate-resolution claim until server approval |
| New booking/claim/seat or role change | No | Requires authoritative concurrency/authorization |
| Switch to a new clinician via PIN | No | Server verification required; existing authorized actor may continue bounded drafts |
| Sign encounter/Rx/consent, finalize invoice/credit/refund | No | Current policy, identity and transaction invariants required |
| Authorize new delegate, share/download uncached file | No | Server authorization required |
| Receive uploads from local bridge | Quarantine/spool only | Capture association bound; no cloud-accepted status until verification |

An offline lease is signed server-side and contains device, actor, tenant/branch, permitted patient/work scope, issued/expiry time and policy version. Proposed maximum is 8 hours, while normal outage design target remains 15 minutes. Lease expiry blocks access and mutations even if network remains unavailable. Offline revocation cannot be instantaneous: maximum exposure is bounded by lease duration and device controls; do not promise immediate remote wipe while disconnected. D09 must accept this tradeoff or require online-only PHI use.

## 6. Cache, encryption and data loss

Service worker caches only allowlisted static bundles; use `Cache-Control: no-store` for private API responses. IndexedDB contains explicit minimal authorized records, not every chart fetched during normal use. Namespace by tenant/device/actor; switch/logout clears in-memory references and removes or locks appropriate stores. Cache encryption uses Web Crypto and a per-device/user key design reviewed under D09; an encryption key kept beside ciphertext with unrestricted access is not adequate. Encryption does not protect against active same-origin XSS or an unlocked compromised device, so CSP, device management and session controls remain necessary.

Synchronized local drafts expire at shift end or within 24 hours by proposed policy. Unsynced data is never silently deleted on app update, logout or quota pressure: lock/quarantine it for an authorized recovery flow and show a clear warning. Tenant/device revocation may require controlled purge under security policy; preserve recovery evidence without allowing the revoked user to read it. Browser eviction/power loss before durable save can still lose data; UI distinguishes pending, durably local, synchronized and conflicted states.

Monitor available storage and handle IndexedDB transaction errors. App updates keep old queue schema decoders until pending items are migrated or recovered; an incompatible service-worker update prompts safe recovery rather than wiping drafts. Keep auto-save journals and bounded checksums; actual durability is tested on supported devices.

## 7. Sync command envelope and conflict policy

Each queued item contains mutation UUID, tenant, branch, original actor/session/device, entity ID, base version, operation/schema version, payload, local observed-at time, dependency IDs and last known server cursor. Client timestamp is not an authority for ordering or signature. Local origin metadata supports attribution but cannot replace server authentication.

On reconnect, reauthenticate current actor/device; submit only commands the server can safely attribute and authorize. A current clinician cannot impersonate an earlier clinician by setting `actor_id`. For commands authored under another expired/revoked session, place drafts in an authorized review queue; require the original actor to reauthenticate or another clinician to explicitly review/adopt as an addendum with both original draft attribution and adopting signature recorded. Never sign on behalf of the original author.

Server processes dependency order per aggregate. Outcomes: `APPLIED`, `ALREADY_APPLIED`, `CONFLICT`, `AUTH_REQUIRED`, `REVIEW_REQUIRED`, `INVALID`, `RETRYABLE`. One failed aggregate does not block all other patients. Missing prerequisites wait or enter review; they are not silently skipped.

Conflict rules:

- New independent append-only observations can merge if their domains permit and each retains identity; duplicate-source IDs still dedupe.
- Changes to the same field, treatment plan, allergies, consent scope or encounter signature require explicit review against base/server/local values.
- Signed server record rejects unsigned overwrite; offer addendum workflow.
- Financial/booking mutations are online-only and cannot be replayed as offline commands.
- Resolved conflict creates a new server version with resolver and reason; keep original proposals as evidence.

## 8. Storage, attachments and lab sharing

Private objects have opaque keys; bucket path alone is not authorization. Upload URLs bind intended tenant, capture session, type, size and checksum with short expiry. Completion validates stored object metadata and malware/type checks before marking usable. Download endpoints authorize current record access and issue short-lived signed URLs (proposed <=5 minutes); revoked grants do not extend existing URL expiry, so highly sensitive uses may require streaming via authenticated proxy.

Lab shares use opaque external case IDs rather than permanent patient OPD by default. Share only clinically necessary demographics/specifications and selected attachments; validate text and metadata, remove contact overlays where possible, and require human review when automatic detection is uncertain. Preserve original clinical files privately; create reviewed derivative for external sharing. Clinical images remain sensitive even without names. Lab accounts cannot update price, patient binding, billing allocation or arbitrary status through generic PATCH.

## 9. Audit, support and operational access

Audit writes accompany protected transactions; failure to write required audit fails the protected mutation. Logs include success/denial, source command, original/adopting actor when relevant, device and event IDs. Store needed clinical diffs in protected clinical-version storage; general audit references them instead of duplicating PHI everywhere. Append-only DB grants/triggers and separate restricted archival storage improve tamper evidence; administrators with infrastructure control are still part of the threat model.

Support grant requires clinic-authorized purpose, named support principal, exact scope, expiry (proposed <=60 minutes), MFA, approval and recorded access. Default read-only; exports and mutations require separate permission. No blanket platform admin decrypt right. Break-glass incident access, if required, is separately approved, alerted and reviewed.

D04 governs retention, patient access/export/correction, legal hold, deletion where applicable and incident notification. Tenant export must be tested for completeness and confidentiality. Operational incident runbooks cover lost device, leaked link, wrong-recipient message, cross-patient attachment, provider compromise and restore inconsistency with named response owners.
