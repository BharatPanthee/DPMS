import type { OfflineLeasePublicJwk } from './db';

/**
 * Persistent Clinic Workstation Identity & Proof-of-Possession Store (FR-PLAT-05 / #18).
 *
 * Separates two concerns so local drafts are NEVER stranded:
 *  1. Local Workstation Identity (`loadWorkstationBinding` + `resolveOfflineDbNamespace`):
 *     Always retains the stored `deviceId` / `localDbNamespaceDeviceId` even after a binding
 *     expires or is rebound, so the UI always reopens the exact same tenant+device IndexedDB
 *     database for draft viewing and recovery.
 *  2. Authorization Validity (`isWorkstationBindingActive` + `loadActiveWorkstationBinding`):
 *     Strictly rejects expired bindings for offline lease verification or lease issuance
 *     until the Clinic Owner rebinds the workstation online.
 */

export interface PersistedWorkstationBinding {
  tenantId: string;
  branchId: string;
  deviceId: string;
  /**
   * Stable device identifier used to namespace IndexedDB. Preserved across expired-binding
   * rebinds so previously saved local/quarantined drafts remain accessible in the same DB.
   */
  localDbNamespaceDeviceId?: string;
  deviceName: string;
  deviceCredential: string;
  leasePublicKeyJwk: OfflineLeasePublicJwk;
  expiresAtUtc: string;
}

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const STORAGE_PREFIX = 'dpms_workstation_binding_v1:';
const FALLBACK_UNBOUND_DEVICE_ID = 'unbound-workstation';

function getDefaultStorage(): KeyValueStorage | null {
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    // Storage unavailable (e.g. restricted iframe or SSR)
  }
  return null;
}

function storageKey(tenantId: string): string {
  return `${STORAGE_PREFIX}${tenantId}`;
}

/**
 * Checks whether a persisted workstation binding is currently unexpired and authorized
 * for offline lease issuance/verification.
 */
export function isWorkstationBindingActive(
  binding: PersistedWorkstationBinding | null | undefined,
  now = new Date(),
): binding is PersistedWorkstationBinding {
  if (!binding) return false;
  const expMs = Date.parse(binding.expiresAtUtc);
  return Number.isFinite(expMs) && expMs > now.getTime();
}

/**
 * Loads the persisted workstation binding record for local DB identity & recovery.
 * Intentionally RETAINS expired records (does NOT return null on expiry) so saved drafts
 * in `dpms_offline_<tenantId>_<deviceId>` remain accessible. Use `isWorkstationBindingActive()`
 * or `loadActiveWorkstationBinding()` to gate authorization.
 */
export function loadWorkstationBinding(
  tenantId: string | null | undefined,
  storage: KeyValueStorage | null = getDefaultStorage(),
): PersistedWorkstationBinding | null {
  if (!tenantId || !storage) return null;
  try {
    const raw = storage.getItem(storageKey(tenantId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedWorkstationBinding>;
    if (
      parsed.tenantId !== tenantId ||
      typeof parsed.deviceId !== 'string' ||
      !parsed.deviceId ||
      typeof parsed.branchId !== 'string' ||
      !parsed.branchId ||
      typeof parsed.deviceCredential !== 'string' ||
      parsed.deviceCredential.length < 16 ||
      !parsed.leasePublicKeyJwk ||
      parsed.leasePublicKeyJwk.kty !== 'EC' ||
      parsed.leasePublicKeyJwk.crv !== 'P-256' ||
      typeof parsed.expiresAtUtc !== 'string'
    ) {
      return null;
    }
    return {
      ...(parsed as PersistedWorkstationBinding),
      localDbNamespaceDeviceId: parsed.localDbNamespaceDeviceId || parsed.deviceId,
    };
  } catch {
    return null;
  }
}

/**
 * Loads the persisted workstation binding ONLY if it is unexpired and currently authorized.
 * Returns `null` when expired so authorization flows reject expired bindings cleanly.
 */
export function loadActiveWorkstationBinding(
  tenantId: string | null | undefined,
  storage: KeyValueStorage | null = getDefaultStorage(),
  now = new Date(),
): PersistedWorkstationBinding | null {
  const binding = loadWorkstationBinding(tenantId, storage);
  return isWorkstationBindingActive(binding, now) ? binding : null;
}

export function saveWorkstationBinding(
  binding: PersistedWorkstationBinding,
  storage: KeyValueStorage | null = getDefaultStorage(),
): PersistedWorkstationBinding {
  const existing = loadWorkstationBinding(binding.tenantId, storage);
  const normalized: PersistedWorkstationBinding = {
    ...binding,
    localDbNamespaceDeviceId:
      binding.localDbNamespaceDeviceId ||
      existing?.localDbNamespaceDeviceId ||
      existing?.deviceId ||
      binding.deviceId,
  };
  if (storage) {
    try {
      storage.setItem(storageKey(normalized.tenantId), JSON.stringify(normalized));
    } catch {
      // Ignore quota errors in restricted environments
    }
  }
  return normalized;
}

export function clearWorkstationBinding(
  tenantId: string,
  storage: KeyValueStorage | null = getDefaultStorage(),
): void {
  if (!storage) return;
  try {
    storage.removeItem(storageKey(tenantId));
  } catch {
    // Ignore storage removal errors
  }
}

export function resolveOfflineDbNamespace(
  tenantId: string,
  binding: PersistedWorkstationBinding | null,
): string {
  const stableDeviceId = binding
    ? binding.localDbNamespaceDeviceId || binding.deviceId
    : FALLBACK_UNBOUND_DEVICE_ID;
  return `${tenantId}_${stableDeviceId}`;
}
