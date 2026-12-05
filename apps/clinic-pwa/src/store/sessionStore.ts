import { create } from 'zustand';
import {
  EntitlementActionClass,
  FeatureFlagKey,
  TenantEntitlements,
  evaluateEntitlement,
} from '@dpms/shared';
import type { ApiPrincipal, TenantBrandingState } from '../api/client';
import type { OfflineLeaseRecord, OfflineLeaseScope } from '../offline/db';

interface ClinicSessionState {
  isOnline: boolean;
  // Access token is kept strictly in memory (never localStorage or IndexedDB) per SECURITY-AND-OFFLINE.md §§2, 6
  accessToken: string | null;
  principal: ApiPrincipal | null;
  mfaEnrollmentRequired: boolean;
  calendarPrimaryMode: 'BS_PRIMARY_DUAL' | 'AD_PRIMARY_DUAL';
  branding: TenantBrandingState | null;
  entitlements: TenantEntitlements | null;
  offlineLease: OfflineLeaseRecord | null;
  offlineLeaseVerified: boolean;
  setOnline: (online: boolean) => void;
  setAuthSession: (session: {
    accessToken: string;
    principal: ApiPrincipal;
    mfaEnrollmentRequired: boolean;
  }) => void;
  clearAuthSession: () => void;
  setCalendarPrimaryMode: (mode: 'BS_PRIMARY_DUAL' | 'AD_PRIMARY_DUAL') => void;
  setBranding: (branding: TenantBrandingState | null) => void;
  setEntitlements: (entitlements: TenantEntitlements | null) => void;
  setOfflineLease: (lease: OfflineLeaseRecord | null, verified?: boolean) => void;
  canUseFeature: (flag: FeatureFlagKey, actionClass?: EntitlementActionClass) => boolean;
  hasValidOfflineLease: (expectedScope?: OfflineLeaseScope) => boolean;
}

const DEMO_R0_ENTITLEMENTS: TenantEntitlements = {
  tenantId: '00000000-0000-0000-0000-000000000000',
  licenseStatus: 'ACTIVE',
  licenseVersion: 1,
  maxActiveUsers: 5,
  roleSeatLimits: {
    CLINIC_OWNER_ADMIN: 1,
    RECEPTIONIST: 2,
    DENTIST_SPECIALIST: 2,
    HYGIENIST: 0,
  },
  maxBranches: 1,
  maxDentalChairs: 2,
  maxExternalLabPartners: 2,
  storageQuotaGb: 25,
  monthlySmsCredits: 1000,
  featureFlags: {
    FEAT_CORE_PMS_5WAY_LOOKUP: true,
    FEAT_2WAY_VISIT_CONFIRM: true,
    FEAT_PARALLEL_EMAIL_ENGINE: true,
    FEAT_WALL_QR_SELF_CHECKIN: false,
    FEAT_CLIENT_PATIENT_PORTAL: false,
    FEAT_RVG_FOLDER_BRIDGE: true,
    FEAT_EXTERNAL_LAB_PORTAL: false,
    FEAT_SPECIALIST_COMMISSIONS: false,
    FEAT_FIFO_INVENTORY_PO_GRN: false,
    FEAT_DYNAMIC_QR_WEBHOOKS: false,
    FEAT_MULTI_BRANCH_ROLLUP: false,
  },
};

export const useClinicSessionStore = create<ClinicSessionState>((set, get) => ({
  isOnline: typeof navigator !== 'undefined' ? navigator.onLine : true,
  accessToken: null,
  principal: null,
  mfaEnrollmentRequired: false,
  calendarPrimaryMode: 'BS_PRIMARY_DUAL',
  branding: null,
  entitlements: DEMO_R0_ENTITLEMENTS,
  offlineLease: null,
  offlineLeaseVerified: false,
  setOnline: (isOnline) => set({ isOnline }),
  setAuthSession: ({ accessToken, principal, mfaEnrollmentRequired }) =>
    set({ accessToken, principal, mfaEnrollmentRequired }),
  clearAuthSession: () =>
    set({
      accessToken: null,
      principal: null,
      mfaEnrollmentRequired: false,
      offlineLease: null,
      offlineLeaseVerified: false,
    }),
  setCalendarPrimaryMode: (calendarPrimaryMode) => set({ calendarPrimaryMode }),
  setBranding: (branding) =>
    set((prev) => ({
      branding,
      calendarPrimaryMode: branding?.settings?.calendarPrimaryMode ?? prev.calendarPrimaryMode,
    })),
  setEntitlements: (entitlements) => set({ entitlements }),
  setOfflineLease: (offlineLease, verified = false) =>
    set({ offlineLease, offlineLeaseVerified: Boolean(offlineLease && verified) }),
  canUseFeature: (flag, actionClass = 'NEW_WORK') =>
    evaluateEntitlement(get().entitlements, flag, actionClass).allowed,
  hasValidOfflineLease: (expectedScope?: OfflineLeaseScope) => {
    const { offlineLease, offlineLeaseVerified } = get();
    if (!offlineLease || !offlineLeaseVerified) return false;
    if (Date.parse(offlineLease.expiresAtUtc) <= Date.now()) return false;
    if (expectedScope) {
      return (
        offlineLease.tenantId === expectedScope.tenantId &&
        offlineLease.branchId === expectedScope.branchId &&
        offlineLease.deviceId === expectedScope.deviceId &&
        offlineLease.actorId === expectedScope.actorId
      );
    }
    return true;
  },
}));
