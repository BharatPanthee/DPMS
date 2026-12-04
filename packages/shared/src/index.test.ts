import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FDI_PERMANENT_TEETH,
  FDI_PRIMARY_TEETH,
  TenantEntitlements,
  evaluateEntitlement,
  isValidFdiTooth,
  nprToPaisa,
  paisaToNpr,
  roundHalfUpPaisa,
} from './index';

const baseEntitlements: TenantEntitlements = {
  tenantId: '11111111-1111-1111-1111-111111111111',
  licenseStatus: 'ACTIVE',
  licenseVersion: 1,
  maxActiveUsers: 5,
  roleSeatLimits: null,
  maxBranches: 1,
  maxDentalChairs: 2,
  maxExternalLabPartners: 2,
  storageQuotaGb: 25,
  monthlySmsCredits: 1000,
  featureFlags: {
    FEAT_CORE_PMS_5WAY_LOOKUP: true,
    FEAT_EXTERNAL_LAB_PORTAL: false,
    FEAT_DYNAMIC_QR_WEBHOOKS: false,
  },
};

test('FDI domain enumerates exactly 52 valid teeth and rejects invalid range holes (F10 / AT-CLI-03)', () => {
  assert.equal(FDI_PERMANENT_TEETH.length, 32);
  assert.equal(FDI_PRIMARY_TEETH.length, 20);
  const validCount = Array.from({ length: 100 }, (_, i) => i).filter(isValidFdiTooth).length;
  assert.equal(validCount, 52);
  for (const invalid of [0, 10, 19, 20, 29, 30, 39, 40, 49, 50, 56, 59, 60, 69, 79, 86, 99, -11, 11.5]) {
    assert.equal(isValidFdiTooth(invalid), false, `Expected ${invalid} to be invalid FDI`);
  }
});

test('Entitlement continuity preserves history and inbound reconciliation on disabled add-ons (AT-PLAT-03)', () => {
  // Missing license denies by default
  assert.equal(evaluateEntitlement(null, 'FEAT_CORE_PMS_5WAY_LOOKUP', 'NEW_WORK').allowed, false);

  // Disabled add-on blocks NEW_WORK, preserves HISTORICAL_READ_EXPORT and INBOUND_RECONCILIATION
  assert.equal(evaluateEntitlement(baseEntitlements, 'FEAT_DYNAMIC_QR_WEBHOOKS', 'NEW_WORK').allowed, false);
  assert.equal(evaluateEntitlement(baseEntitlements, 'FEAT_DYNAMIC_QR_WEBHOOKS', 'INBOUND_RECONCILIATION').allowed, true);
  assert.equal(evaluateEntitlement(baseEntitlements, 'FEAT_EXTERNAL_LAB_PORTAL', 'HISTORICAL_READ_EXPORT').allowed, true);

  // RESTRICTED blocks NEW_WORK even on enabled core features, allows historical read
  const restricted: TenantEntitlements = { ...baseEntitlements, licenseStatus: 'RESTRICTED' };
  assert.equal(evaluateEntitlement(restricted, 'FEAT_CORE_PMS_5WAY_LOOKUP', 'NEW_WORK').allowed, false);
  assert.equal(evaluateEntitlement(restricted, 'FEAT_CORE_PMS_5WAY_LOOKUP', 'HISTORICAL_READ_EXPORT').allowed, true);

  // SUSPENDED_SECURITY revokes all access immediately
  const suspended: TenantEntitlements = { ...baseEntitlements, licenseStatus: 'SUSPENDED_SECURITY' };
  assert.equal(evaluateEntitlement(suspended, 'FEAT_CORE_PMS_5WAY_LOOKUP', 'HISTORICAL_READ_EXPORT').allowed, false);
  assert.equal(evaluateEntitlement(suspended, 'FEAT_DYNAMIC_QR_WEBHOOKS', 'INBOUND_RECONCILIATION').allowed, false);
});

test('Integer paisa helpers enforce exact decimal parsing and half-up rounding', () => {
  assert.equal(nprToPaisa('18000'), 1800000);
  assert.equal(nprToPaisa('1.05'), 105);
  assert.equal(nprToPaisa('-50.25'), -5025);
  assert.equal(paisaToNpr(1800000), '18000.00');
  assert.equal(paisaToNpr(-5025), '-50.25');
  assert.equal(roundHalfUpPaisa(52.5), 53);
  assert.equal(roundHalfUpPaisa(-52.5), -53);
  assert.throws(() => nprToPaisa('12.345'));
});
