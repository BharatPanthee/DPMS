#!/usr/bin/env node
/**
 * Seeds a local development clinic (`everest-dental`) for interactive browser testing
 * across Phase 0 + Phase 1 workflows (Owner + TOTP MFA, Receptionist, Household Patients,
 * Wall QR Standee + Pending Staging Check-In, and Scoped Patient Portal Grants).
 *
 * Credentials & TOTP secrets are generated dynamically at runtime (or read from optional
 * DPMS_DEMO_* env vars) so zero static credentials are stored in source control.
 *
 * Prerequisite: `npm run build` and `npm run db:migrate` completed against local PostgreSQL 16.
 */
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

const { loadAuthConfig } = await import(path.join(repoRoot, 'apps/api/dist/modules/auth/auth.config.js'));
const {
  hashPassword,
  encryptMfaSecret,
  generateTotpSecretBase32,
  computeTotpForStep,
} = await import(path.join(repoRoot, 'apps/api/dist/modules/auth/crypto.util.js'));
const { DatabaseService } = await import(path.join(repoRoot, 'apps/api/dist/common/db/database.service.js'));
const { OutboxService } = await import(path.join(repoRoot, 'apps/api/dist/common/outbox/outbox.service.js'));
const { AuditService } = await import(path.join(repoRoot, 'apps/api/dist/modules/audit/audit.service.js'));
const { IdempotencyService } = await import(
  path.join(repoRoot, 'apps/api/dist/common/idempotency/idempotency.service.js')
);
const { EntitlementCacheService } = await import(
  path.join(repoRoot, 'apps/api/dist/common/cache/entitlement-cache.service.js')
);
const { PatientsService } = await import(path.join(repoRoot, 'apps/api/dist/modules/patients/patients.service.js'));
const { QrCheckinService } = await import(
  path.join(repoRoot, 'apps/api/dist/modules/qr-checkin/qr-checkin.service.js')
);
const { PatientPortalService } = await import(path.join(repoRoot, 'apps/api/dist/modules/portal/portal.service.js'));
const { AuthService } = await import(path.join(repoRoot, 'apps/api/dist/modules/auth/auth.service.js'));
const { UsageMeterService } = await import(path.join(repoRoot, 'apps/api/dist/modules/usage/usage-meter.service.js'));
const { ObjectStorageService, loadObjectStorageConfig } = await import(
  path.join(repoRoot, 'apps/api/dist/common/storage/object-storage.service.js')
);

if ((process.env.NODE_ENV || 'development') === 'production') {
  console.error('Refusing to run demo seed script in NODE_ENV=production.');
  process.exit(1);
}

const adminUrl = process.env.DATABASE_ADMIN_URL || process.env.DATABASE_URL;
const runtimeUrl = process.env.DATABASE_URL;

if (!adminUrl || !runtimeUrl) {
  console.error('Both DATABASE_ADMIN_URL and DATABASE_URL are required.');
  process.exit(1);
}

const adminPool = new pg.Pool({ connectionString: adminUrl });
const runtimePool = new pg.Pool({ connectionString: runtimeUrl });

async function withTenant(tenantId, fn) {
  const client = await runtimePool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    const res = await fn(client);
    await client.query('COMMIT');
    return res;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

const slug = process.env.DPMS_DEMO_SLUG || 'everest-dental';
const ownerEmail = process.env.DPMS_DEMO_OWNER_EMAIL || 'owner@everestdental.np';
const receptionEmail = process.env.DPMS_DEMO_RECEPTION_EMAIL || 'reception@everestdental.np';
const ownerCredential = process.env.DPMS_DEMO_OWNER_PASS || `Dev-${crypto.randomBytes(9).toString('base64url')}!9`;
const receptionCredential =
  process.env.DPMS_DEMO_RECEPTION_PASS || `Desk-${crypto.randomBytes(9).toString('base64url')}!9`;
const ownerTotpBase32 = process.env.DPMS_DEMO_OWNER_TOTP || generateTotpSecretBase32();

const authCfg = loadAuthConfig();
const dbService = new DatabaseService();
const outboxService = new OutboxService();
const auditService = new AuditService();
const idempotencyService = new IdempotencyService();
const entitlementsCache = new EntitlementCacheService(dbService);
const authService = new AuthService(dbService, auditService);
const usageMeter = new UsageMeterService(dbService, auditService);
const storage = new ObjectStorageService(loadObjectStorageConfig({ NODE_ENV: 'development' }));
const patientsService = new PatientsService(dbService, idempotencyService, auditService);
const qrCheckinService = new QrCheckinService(
  dbService,
  outboxService,
  auditService,
  authService,
  entitlementsCache,
  patientsService,
);

const sandboxEmail = {
  providerName: 'aws_ses',
  capabilities: () => ({ supportsIcsAttachments: true, supportsDeliveryWebhooks: true, supportsStatusLookup: false }),
  sendEmail: async () => ({ outcome: 'PROVIDER_ACCEPTED', providerMessageId: `seed-ses-${Date.now()}` }),
};
const sandboxSms = {
  providerName: 'sparrow_sms',
  capabilities: () => ({
    supportsUnicode: true,
    supportsCustomSenderId: true,
    supportsDeliveryWebhooks: true,
    supportsStatusLookup: true,
  }),
  sendSms: async () => ({ outcome: 'PROVIDER_ACCEPTED', providerMessageId: `seed-sms-${Date.now()}` }),
  lookupStatus: async (id) => ({ status: 'PENDING', providerMessageId: id }),
};
const portalService = new PatientPortalService(
  dbService,
  auditService,
  authService,
  entitlementsCache,
  usageMeter,
  storage,
  sandboxEmail,
  sandboxSms,
);

try {
  const existing = await adminPool.query('SELECT id FROM tenants WHERE slug = $1', [slug]);
  if (existing.rowCount > 0) {
    console.log(
      JSON.stringify(
        {
          status: 'ALREADY_EXISTS',
          slug,
          tenantId: existing.rows[0].id,
          note: 'Drop/recreate local dev DB or pass a different DPMS_DEMO_SLUG to seed fresh credentials.',
        },
        null,
        2,
      ),
    );
    process.exit(0);
  }

  const tenantId = crypto.randomUUID();
  const legalEntityId = crypto.randomUUID();
  const branchId = crypto.randomUUID();
  const ownerAccountId = crypto.randomUUID();
  const ownerMembershipId = crypto.randomUUID();
  const receptionAccountId = crypto.randomUUID();
  const receptionMembershipId = crypto.randomUUID();

  const featureFlags = {
    FEAT_CORE_PMS_5WAY_LOOKUP: true,
    FEAT_2WAY_VISIT_CONFIRM: true,
    FEAT_PARALLEL_EMAIL_ENGINE: true,
    FEAT_WALL_QR_SELF_CHECKIN: true,
    FEAT_CLIENT_PATIENT_PORTAL: true,
    FEAT_RVG_FOLDER_BRIDGE: true,
    FEAT_EXTERNAL_LAB_PORTAL: false,
    FEAT_SPECIALIST_COMMISSIONS: false,
    FEAT_FIFO_INVENTORY_PO_GRN: false,
    FEAT_DYNAMIC_QR_WEBHOOKS: false,
    FEAT_MULTI_BRANCH_ROLLUP: false,
  };

  await adminPool.query('INSERT INTO tenants (id, slug, name) VALUES ($1, $2, $3)', [
    tenantId,
    slug,
    'Everest Smile Dental Polyclinic',
  ]);
  await adminPool.query(
    `INSERT INTO tenant_licenses
       (tenant_id, max_active_users, max_branches, max_dental_chairs, storage_quota_gb, monthly_sms_credits, feature_flags)
     VALUES ($1, 10, 3, 6, 25.00, 1000, $2::jsonb)`,
    [tenantId, JSON.stringify(featureFlags)],
  );

  const ownerHash = await hashPassword(ownerCredential);
  const ownerMfaEnc = encryptMfaSecret(ownerTotpBase32, authCfg.mfaEncryptionKey);
  const receptionHash = await hashPassword(receptionCredential);

  await withTenant(tenantId, async (c) => {
    await c.query('INSERT INTO legal_entities (id, tenant_id, legal_name) VALUES ($1, $2, $3)', [
      legalEntityId,
      tenantId,
      'Everest Smile Dental Polyclinic Pvt. Ltd.',
    ]);
    await c.query(
      'INSERT INTO branches (id, tenant_id, legal_entity_id, name, code) VALUES ($1, $2, $3, $4, $5)',
      [branchId, tenantId, legalEntityId, 'Baneshwor Main Clinic', 'MAIN'],
    );
    await c.query('INSERT INTO dental_chairs (tenant_id, branch_id, chair_label) VALUES ($1,$2,$3), ($1,$2,$4)', [
      tenantId,
      branchId,
      'Chair 1 (OPD)',
      'Chair 2 (Endo)',
    ]);

    await c.query(
      `INSERT INTO staff_accounts (id, tenant_id, email, full_name, password_hash, mfa_enabled, mfa_secret_enc)
       VALUES ($1, $2, $3, $4, $5, TRUE, $6)`,
      [ownerAccountId, tenantId, ownerEmail, 'Dr. Aarav Shrestha (Owner)', ownerHash, ownerMfaEnc],
    );
    await c.query(
      'INSERT INTO staff_memberships (id, tenant_id, staff_account_id, is_active) VALUES ($1, $2, $3, TRUE)',
      [ownerMembershipId, tenantId, ownerAccountId],
    );
    await c.query('INSERT INTO membership_roles (tenant_id, membership_id, role) VALUES ($1, $2, $3)', [
      tenantId,
      ownerMembershipId,
      'CLINIC_OWNER_ADMIN',
    ]);
    await c.query('INSERT INTO membership_branches (tenant_id, membership_id, branch_id) VALUES ($1, $2, $3)', [
      tenantId,
      ownerMembershipId,
      branchId,
    ]);

    await c.query(
      `INSERT INTO staff_accounts (id, tenant_id, email, full_name, password_hash, mfa_enabled)
       VALUES ($1, $2, $3, $4, $5, FALSE)`,
      [receptionAccountId, tenantId, receptionEmail, 'Binita Karki (Reception)', receptionHash],
    );
    await c.query(
      'INSERT INTO staff_memberships (id, tenant_id, staff_account_id, is_active) VALUES ($1, $2, $3, TRUE)',
      [receptionMembershipId, tenantId, receptionAccountId],
    );
    await c.query('INSERT INTO membership_roles (tenant_id, membership_id, role) VALUES ($1, $2, $3)', [
      tenantId,
      receptionMembershipId,
      'RECEPTIONIST',
    ]);
    await c.query('INSERT INTO membership_branches (tenant_id, membership_id, branch_id) VALUES ($1, $2, $3)', [
      tenantId,
      receptionMembershipId,
      branchId,
    ]);
  });

  const adultA = await patientsService.registerPatient({
    tenantId,
    branchId,
    fullName: 'Ramesh Adhikari',
    gender: 'MALE',
    dobAd: '1985-05-10',
    phonePrimary: '9841777888',
    email: 'ramesh@example.np',
    district: 'Kathmandu',
    municipalityTole: 'New Baneshwor',
    painScore: 4,
    chiefComplaint: 'Sensitivity in lower right molar',
    medicalHistoryStatus: 'RECORDED',
    redFlags: { allergy: true, bp: true },
    idempotencyKey: 'seed-ramesh-adhikari',
    actorId: ownerAccountId,
    actorRole: 'CLINIC_OWNER_ADMIN',
    actorBranchIds: [branchId],
    requestId: 'seed-req-1',
  });

  await withTenant(tenantId, (c) =>
    c.query('UPDATE patient_contacts SET is_verified = TRUE WHERE tenant_id = $1 AND patient_id = $2', [
      tenantId,
      adultA.patientId,
    ]),
  );

  const adultB = await patientsService.registerPatient({
    tenantId,
    branchId,
    fullName: 'Sunita Adhikari',
    gender: 'FEMALE',
    dobAd: '1987-08-20',
    phonePrimary: '9841777888',
    district: 'Kathmandu',
    municipalityTole: 'New Baneshwor',
    duplicateReviewDecision: 'CONFIRMED_NEW_PATIENT',
    duplicateOverrideReason: 'Shared household mobile number (adult spouse)',
    idempotencyKey: 'seed-sunita-adhikari',
    actorId: ownerAccountId,
    actorRole: 'CLINIC_OWNER_ADMIN',
    actorBranchIds: [branchId],
    requestId: 'seed-req-2',
  });

  const minor = await patientsService.registerPatient({
    tenantId,
    branchId,
    fullName: 'Pranav Adhikari',
    gender: 'MALE',
    dobAd: '2018-02-14',
    noPhoneConfirmed: true,
    noEmailConfirmed: true,
    district: 'Kathmandu',
    municipalityTole: 'New Baneshwor',
    chiefComplaint: 'Pediatric routine check-up',
    idempotencyKey: 'seed-pranav-adhikari',
    actorId: ownerAccountId,
    actorRole: 'CLINIC_OWNER_ADMIN',
    actorBranchIds: [branchId],
    requestId: 'seed-req-3',
  });

  await patientsService.linkFamilyRelationship({
    tenantId,
    subjectPatientId: minor.patientId,
    relatedPatientId: adultA.patientId,
    relationshipType: 'GUARDIAN',
    isFinancialResponsible: true,
    communicationAuthorization: {
      allowedCategories: ['APPOINTMENT_REMINDERS', 'BILLING_RECEIPTS', 'CLINICAL_DOCUMENTS'],
      allowedChannels: ['SMS', 'EMAIL'],
    },
    actorId: ownerAccountId,
    actorRole: 'CLINIC_OWNER_ADMIN',
    actorBranchIds: [branchId],
    requestId: 'seed-req-rel',
  });

  const standee = await qrCheckinService.generateOrRotateStandee({
    tenantId,
    branchId,
    standeeTitle: 'Baneshwor Lobby Self Check-In',
    actorId: ownerAccountId,
    actorRole: 'CLINIC_OWNER_ADMIN',
    actorBranchIds: [branchId],
    requestId: 'seed-req-qr',
  });

  const stagingItem = await qrCheckinService.submitPublicCheckin({
    publicCode: standee.publicCode,
    locale: 'en',
    fullName: 'Sita Gurung',
    gender: 'FEMALE',
    estimatedAgeValue: 34,
    estimatedAgeUnit: 'YEARS',
    phone: '9851122334',
    tole: 'Patan',
    chiefComplaint: 'Sudden pain on upper left tooth since last night',
    painScore: 7,
    ipAddress: '127.0.0.1',
    idempotencyKey: 'seed-qr-sita-gurung',
  });

  await portalService.grantPortalAccess({
    tenantId,
    patientId: adultA.patientId,
    primaryChannel: 'SMS',
    contactValue: '9841777888',
    grantBasis: 'SELF',
    allowedScopes: ['PROFILE_VIEW', 'APPOINTMENTS', 'FINANCE_RECEIPTS', 'CLINICAL_DOCUMENTS', 'SHARED_IMAGING'],
    evidenceReference: 'Citizenship ID verified at reception',
    actorId: ownerAccountId,
    actorRole: 'CLINIC_OWNER_ADMIN',
    actorBranchIds: [branchId],
    requestId: 'seed-req-portal-a',
  });

  await portalService.grantPortalAccess({
    tenantId,
    patientId: minor.patientId,
    primaryChannel: 'SMS',
    contactValue: '9841777888',
    grantBasis: 'GUARDIAN',
    allowedScopes: ['PROFILE_VIEW', 'APPOINTMENTS', 'FINANCE_RECEIPTS', 'SHARED_IMAGING'],
    evidenceReference: 'Birth certificate verified at reception',
    actorId: ownerAccountId,
    actorRole: 'CLINIC_OWNER_ADMIN',
    actorBranchIds: [branchId],
    requestId: 'seed-req-portal-m',
  });

  const step = Math.floor(Date.now() / 30000);
  console.log(
    JSON.stringify(
      {
        status: 'SEEDED_SUCCESSFULLY',
        slug,
        tenantId,
        branchId,
        ownerLogin: {
          email: ownerEmail,
          generatedCredential: ownerCredential,
          totpSecretBase32: ownerTotpBase32,
          currentTotpCode: computeTotpForStep(ownerTotpBase32, step),
        },
        receptionLogin: {
          email: receptionEmail,
          generatedCredential: receptionCredential,
        },
        patients: {
          rameshPatientId: adultA.patientId,
          sunitaPatientId: adultB.patientId,
          pranavPatientId: minor.patientId,
        },
        wallQrStandee: {
          publicCode: standee.publicCode,
          intakeUrl: standee.intakeUrl,
          pendingStagingId: stagingItem.stagingId,
        },
      },
      null,
      2,
    ),
  );
} finally {
  await entitlementsCache.onModuleDestroy();
  await dbService.onModuleDestroy();
  await adminPool.end();
  await runtimePool.end();
}
