import { create } from 'zustand';
import {
  EntitlementActionClass,
  FeatureFlagKey,
  TenantEntitlements,
  evaluateEntitlement,
} from '@dpms/shared';
import { OfflineLeaseRecord, isOfflineLeaseValid } from '../offline/db';

interface ClinicSessionState {
  isOnline: boolean;
  entitlements: TenantEntitlements | null;
  offlineLease: OfflineLeaseRecord | null;
  setOnline: (online: boolean) => void;
  setEntitlements: (entitlements: TenantEntitlements | null) => void;
  setOfflineLease: (lease: OfflineLeaseRecord | null) => void;
  canUseFeature: (flag: FeatureFlagKey, actionClass?: EntitlementActionClass) => boolean;
  hasValidOfflineLease: () => boolean;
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
  entitlements: DEMO_R0_ENTITLEMENTS,
  offlineLease: null,
  setOnline: (isOnline) => set({ isOnline }),
  setEntitlements: (entitlements) => set({ entitlements }),
  setOfflineLease: (offlineLease) => set({ offlineLease }),
  canUseFeature: (flag, actionClass = 'NEW_WORK') =>
    evaluateEntitlement(get().entitlements, flag, actionClass).allowed,
  hasValidOfflineLease: () => isOfflineLeaseValid(get().offlineLease),
}));
