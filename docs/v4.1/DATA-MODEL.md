# DPMS V4.1 logical data model and invariants

This is a schema contract, not a complete executable migration. Implementation must add concrete types, indexes, migration ordering, constraints and integration tests for every delivered entity. Reference SQL below demonstrates selected patterns only; do not deploy it as a standalone schema.

## 1. Common fields and relationships

Tenant-scoped entities use `tenant_id NOT NULL`, immutable UUID identity, server creation timestamp and, for mutable aggregates, monotonically increasing `version`. Operational entities also carry `branch_id` and legal-entity association where financial. `UNIQUE (tenant_id,id)` supports composite FKs even when `id` is globally unique. Branch-owned resources expose `UNIQUE (tenant_id,branch_id,id)`. Do not allow tenant reassignment of an existing record; migration uses an explicit controlled process.

Instants use `TIMESTAMPTZ`, date-only values use `DATE`, money uses integer paisa at API boundary and exact fixed-scale decimal at rest. Quantities and unit conversions have explicit precision; rates are decimal with bounds. Enums/status tables constrain state; allowed transitions are separately enforced. All mutable entities record updates through audited commands. All posted money/clinical signed events are append-only.

### Reference integrity patterns

```sql
-- Within real migrations after creating the named tables/columns:
ALTER TABLE patients ADD CONSTRAINT patients_tenant_id_unique UNIQUE (tenant_id, id);
ALTER TABLE clinical_encounters ADD CONSTRAINT encounters_patient_same_tenant
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients (tenant_id, id);

-- Expression uniqueness belongs in an index, not UNIQUE(...lower(email)) table syntax.
CREATE UNIQUE INDEX staff_login_email_unique
  ON staff_accounts (tenant_id, lower(email)) WHERE email IS NOT NULL;

-- Valid FDI numbers: permanent quadrants 1..4/positions 1..8;
-- primary quadrants 5..8/positions 1..5. fdi_tooth_number must also be NOT NULL.
ALTER TABLE odontogram_events ADD CONSTRAINT valid_fdi_tooth
  CHECK (((fdi_tooth_number / 10) BETWEEN 1 AND 4 AND
           (fdi_tooth_number % 10) BETWEEN 1 AND 8)
      OR ((fdi_tooth_number / 10) BETWEEN 5 AND 8 AND
           (fdi_tooth_number % 10) BETWEEN 1 AND 5));
```

Staff login email uniqueness is separate from patient contact uniqueness. The final identity implementation may use a dedicated normalized login identifier instead; no uniqueness constraint belongs on patient phone/email. [PostgreSQL expression-index documentation](https://www.postgresql.org/docs/16/indexes-expressional.html) supports the index pattern.

## 2. Entity catalog

| Entity group | Required records and key fields | Invariants / relationships |
| --- | --- | --- |
| Platform | `platform_accounts`, `tenants`, `legal_entities`, `tenant_licenses`, `license_versions`, `feature_definitions`, `tenant_settings_versions` | Platform account has no fake clinic tenant; license exists before activation; legal identity versioned |
| Branch/resource | `branches`, `dental_chairs`, `resource_blocks`, `branch_settings_versions` | Branch belongs to tenant/legal entity; chair FK includes branch; active resource quota transactional |
| Staff | `staff_accounts`, `staff_memberships`, `membership_roles`, `membership_branches`, `credential_records`, `staff_invitations` | One active membership seat per tenant/person; multiple roles/branches; clinical privilege independent of owner role |
| Sessions | `staff_sessions`, `portal_sessions`, `registered_devices`, `device_sessions`, `offline_leases`, `revocation_versions` | Token hash/ID, expiry/revocation, device binding; no raw refresh tokens or PIN storage |
| Portal | `portal_accounts`, `verified_contacts`, `otp_challenges`, `patient_access_grants`, `grant_evidence`, `communication_authorizations` | Account-to-patient many-to-many scopes; contact proof does not imply record grant; grants versioned/revocable |
| Patient | `patients`, `patient_contacts`, `patient_identifiers`, `patient_relationships`, `patient_demographic_versions`, `opd_counters` | Immutable OPD; nonunique contacts/IDs; relationship purpose/date; unknown demographics explicit |
| Intake/merge | `staging_intakes`, `intake_reviews`, `patient_merge_requests`, `patient_aliases`, `merge_mapping_events` | One approved result per intake; signed source documents retained; no destructive FK rewrite of signed history |
| Availability | `shift_templates`, `shift_exceptions`, `leave_requests`, `attendance_events`, `specialist_contract_refs` | Local recurrence definition/timezone; roster version for conflict check |
| Booking | `appointment_requests`, `appointments`, `appointment_versions`, `resource_reservations`, `appointment_actions`, `confirmation_tokens` | Request no reservation; doctor/chair exclusion; token ties to appointment version and recipient |
| Waitlist | `waitlist_entries`, `slot_offer_groups`, `slot_offers`, `slot_claims`, `follow_up_tasks` | One winning claim per group; new appointment patient preserved; offer expiry |
| Queue | `arrival_episodes`, `queue_transitions`, `daily_token_counters`, `chair_occupancy_events` | Unique tenant/branch/business-date/token; one active queue episode per defined arrival; transitions append |
| Clinical | `clinical_encounters`, `encounter_draft_versions`, `clinical_signatures`, `clinical_addenda`, `medical_history_versions`, `allergy_records`, `vital_observations`, `diagnoses` | Author/time/verification status; signature covers version/hash; addenda do not rewrite signed content |
| Chart/perio | `odontogram_events`, `chart_corrections`, `perio_sessions`, `perio_site_observations`, `bpe_observations` | Valid FDI/site; measured/unknown/not-applicable distinguishable; unique observation/version/site |
| Plans | `treatment_plans`, `plan_versions`, `plan_lines`, `plan_acceptances`, `treatment_packages`, `planned_sittings`, `procedure_instances`, `procedure_clinician_allocations` | Performed procedure source unique; accepted version preserved; clinical completion independent of payment |
| Consent | `consent_templates`, `consent_template_versions`, `consent_records`, `consent_signers`, `consent_scope_items`, `consent_events` | Patient/encounter/procedure links same tenant; refusal distinct; signed snapshot/hash; signer capacity |
| Prescription | `formulary_versions`, `medicine_items`, `rx_bundle_versions`, `prescriptions`, `prescription_items`, `rx_review_events`, `rx_signature_events` | Dose/route/duration/quantity explicit; rule version/overrides; signed data immutable |
| Imaging/documents | `capture_sessions`, `attachments`, `attachment_versions`, `attachment_bindings`, `attachment_shares`, `document_renditions`, `document_issuance_events` | Original checksum/object version; association locked at capture; quarantine state; authorization at download |
| Billing | `proformas`, `proforma_lines`, `tax_profiles`, `tax_rule_versions`, `fiscal_series`, `fiscal_counters`, `invoices`, `invoice_lines`, `invoice_source_links` | Immutable issued snapshots; legal-entity series uniqueness; unique charge per source/approved quantity |
| Payments | `checkout_sessions`, `payment_intents`, `payment_claims`, `payment_receipts`, `receipt_events`, `payment_allocations`, `allocation_releases` | Receipt can be unallocated; provider/account/transaction uniqueness; exact conservation |
| Adjustments | `credit_requests`, `credit_notes`, `credit_note_lines`, `refund_requests`, `refund_attempts`, `refund_events` | Remaining creditable cap under lock; refund separate from credit; unknown outcome tracked |
| Ledger | `journal_entries`, `journal_lines`, `posting_periods`, `period_lock_events`, `source_event_registry` | Debits=credits by currency; unique source posting; immutable posted lines |
| EOD/bank | `cash_drawers`, `drawer_sessions`, `cash_movements`, `drawer_counts`, `drawer_approvals`, `reconciliation_exceptions`, `bank_statement_imports`, `bank_statement_lines`, `settlement_batches`, `settlement_matches` | Frozen count versions; actual settlement date; dedup statement lines; match gross/fee/net |
| Labs | `lab_vendors`, `vendor_memberships`, `lab_cases`, `lab_case_units`, `lab_case_status_events`, `lab_deliveries`, `lab_acceptances`, `lab_invoice_lines`, `lab_cost_allocations` | Vendor-assigned scopes; partial units; aggregate verified cost; unique cost allocation totals |
| Inventory | `suppliers`, `inventory_items`, `unit_conversions`, `warehouses`, `stock_batches`, `purchase_orders`, `purchase_order_lines`, `grns`, `grn_lines`, `supplier_invoices`, `supplier_payments`, `bom_versions`, `stock_movements`, `stock_takes`, `stock_transfers`, `cost_layers` | Units/cost version; no double consumption; expired/quarantine excluded; transfer conservation |
| Commission | `commission_contract_versions`, `commission_allocations`, `commission_fact_versions`, `commission_accrual_entries`, `payout_batches`, `payout_items`, `payout_attempts` | Effective rule snapshot, cumulative target, source-event uniqueness, no double active payout |
| Async/audit | `command_results`, `outbox_events`, `consumer_inbox`, `audit_events`, `notification_intents`, `notification_attempts`, `provider_events`, `usage_reservations`, `usage_events` | Same-transaction results/outbox/audit; attempt vs delivery distinction; quota reservation idempotency |
| Reporting | `report_projections`, `report_reconciliation_runs`, `export_jobs`, `export_access_events` | Rebuildable; authorized snapshots/filter basis; exports expire |

For R1, future-module entities need not all be deployed; their public relationships and event contracts must be reserved without using dangling unenforced UUIDs. Implemented relationships must have actual FKs or an explicitly documented external-reference contract. A table-name list alone is not sufficient to declare a delivered phase complete.

## 3. Patient and clinical constraints

Patient exact DOB may be null. If age is estimated, retain observation date/value/unit and an `is_estimated` marker; do not require an invented exact DOB. Calculation uses local clinic date and exact DOB if available. BS-year search projection is auxiliary and cannot replace exact age for clinical decision support. Full address may be incomplete; normalized search fields and original display values are separate. `guardian_patient_id` from V4 migrates to relationship records, not directly to access grants.

Clinical identities must match across encounter, patient, procedure, consent, Rx and attachment bindings. A composite FK establishes tenant consistency; sign-off transaction checks same patient and permitted procedure scope. A simple row CHECK cannot validate another table's signed-consent status. Use service transaction locks and DB-level invariants where feasible; record consent version used so later withdrawal applies prospectively without rewriting past signature evidence.

Vitals have type, value, unit, observed-at, recorded-at, author and source. Units cannot be inferred from an untyped integer (notably blood glucose). Clinical policy states acceptable age/freshness/required observations; values outside accepted input ranges require correction/review, not silent coercion. Allergy records include substance, reaction, severity/unknown, status and verified-by/date; a red-flag JSON array may be a projection, not the canonical record.

Procedure instances, chart events and prescriptions are distinct. A chart mark alone must not automatically create a fiscal charge. Billing consumes explicit performed/approved charge source IDs. Multi-tooth package lines and multi-clinician allocations preserve sum constraints.

## 4. Reservation constraints

Represent the actual blocking interval in a reservation table, independent of request or confirmation status. For a combined doctor/chair booking, the row contains doctor/chair plus effective interval and active flag; alternatives with separate resource rows must preserve cross-resource atomicity. Roster/leave validation runs inside the reservation transaction with version locks. Example pattern:

```sql
-- Requires btree_gist and correctly typed UUID/timestamptz columns.
ALTER TABLE resource_reservations ADD CONSTRAINT doctor_no_overlap
  EXCLUDE USING gist (
    tenant_id WITH =,
    doctor_id WITH =,
    tstzrange(start_at, end_at, '[)') WITH &&
  ) WHERE (status = 'ACTIVE');
ALTER TABLE resource_reservations ADD CONSTRAINT chair_no_overlap
  EXCLUDE USING gist (
    tenant_id WITH =,
    chair_id WITH =,
    tstzrange(start_at, end_at, '[)') WITH &&
  ) WHERE (status = 'ACTIVE');
```

Require end > start and non-null resource IDs for occupied clinical reservations. Doctor constraint intentionally omits branch so cross-branch overlap is blocked. Chair FK ensures it belongs to the requested branch. Adjacent `[start,end)` visits can touch only if cleanup/travel policy permits. Maintenance blocks and clinician leave must participate in the same availability lock discipline; GiST alone does not enforce a separate roster table.

## 5. Financial integrity constraints

Immutable records include invoice/header/lines, credit notes/lines, payment receipt facts, allocation/reversal events, journals, commission accruals and paid statement snapshots. Mutable status projections must be rebuildable from append-only events. Amounts and quantities have explicit sign/range rules: commands use positive amount plus action type; reversal journal lines carry the accounting direction. Rates bounded to accepted domain; zero-value documents require approved type/reason.

The invoice unique key is `(tenant_id, legal_entity_id, fiscal_series_id, fiscal_year, sequence_number)`; branch participates through approved series configuration. Freeze the series mapping at issuance. Idempotency result plus source-charge uniqueness prevents a new key from duplicating an existing converted proforma. Receipt allocation and creditable quantities are checked under locks; a CHECK on one row cannot establish cross-row sums by itself.

Provider identity key includes provider, merchant account and provider transaction ID within tenant; matching also validates currency/order/amount. Ledger source IDs prevent duplicate webhook effects even if transport event IDs change. Bank statement dedup uses source-file identity and stable provider/bank row identifiers, with explicit manual resolution for ambiguous duplicates.

Use a fully rejecting immutable trigger, rather than a blacklist of protected columns:

```sql
CREATE FUNCTION reject_issued_record_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'ISSUED_RECORD_IMMUTABLE';
END;
$$;
CREATE TRIGGER invoices_no_update_delete
  BEFORE UPDATE OR DELETE ON invoices
  FOR EACH ROW EXECUTE FUNCTION reject_issued_record_mutation();
```

Apply equivalent protections to issued lines and related immutable tables, revoke update/delete/truncate grants, prevent trigger disabling by runtime roles, and test privileged operational procedures separately. Print counters are projections of issuance events and are not columns that justify mutating the invoice.

## 6. RLS and permissions pattern

```sql
ALTER TABLE patients ENABLE ROW LEVEL SECURITY;
ALTER TABLE patients FORCE ROW LEVEL SECURITY;
CREATE POLICY patients_tenant_policy ON patients
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
```

This template covers tenant isolation only. Patient grants, clinical-field visibility and lab assignment still require additional policy/service checks. Apply policies to every delivered tenant table, including command/outbox/audit/exports. `FORCE` does not constrain superusers or BYPASSRLS roles; runtime privileges must be separately limited. Platform tables use separate policy and credentials. System jobs use explicitly scoped per-tenant execution, not a universal bypass token. See [PostgreSQL RLS](https://www.postgresql.org/docs/16/ddl-rowsecurity.html).

## 7. Index and search strategy

Exact indexes: `(tenant_id,opd_id)`, normalized contact value, provider/merchant transaction identity, tenant+branch+business-date and source-event unique keys. Search uses tenant-scoped normalized names/aliases and trigram indexes with candidate ranking; Double Metaphone is optional on suitable Romanized aliases. Measure query plans with tenant skew and incomplete queries. Protect sensitive lookup against bulk enumeration and enforce role-specific projections.

Composite clinical lookup indexes include patient, encounter, occurred-at/version; financial/report indexes include legal entity, posting date, source ID and reconciliation state. Large audit/outbox tables may be partitioned after evidence warrants it; partition design must preserve uniqueness/retention and RLS behavior. Avoid premature partitioning that weakens FK or exclusion guarantees.

## 8. Lifecycle, retention and migration

Classify clinical records, fiscal records, messages, staging intake, access/audit logs, exports and backups separately. D04/D02 approve periods and holds; do not insert arbitrary legal retention durations. Operational proposed defaults: rejected staging payload 7 days, temporary exports 24 hours, completed local synchronized drafts at shift end/24h, general command results >=30 days. Unsynced drafts are quarantined for recovery rather than silently deleted; policies must balance access expiry and data preservation.

Tenant closure produces an authorized export and documented access/retention schedule, not cascading deletion of invoices or clinical records. Backup restoration must reapply approved deletion/retention tombstones and legal holds. Patient merge preserves immutable source identities and aliases; no `ON DELETE CASCADE` on legally/clinically retained histories.

For future V4 implementations, migration must map legacy guardian pointers to unapproved relationship records, migrate print counts to historical issuance evidence with known limits, reconcile payment/invoice assumptions, validate every FDI value, and identify cross-tenant/branch relationships before adding constraints. At the reviewed commit no application database is present, so these are compatibility requirements rather than an assertion that migration has run.
