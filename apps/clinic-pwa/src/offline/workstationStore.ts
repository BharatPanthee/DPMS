import type { OfflineLeasePublicJwk } from './db';

/**
 * Persistent Clinic Workstation Identity & Proof-of-Possession Store (FR-PLAT-05 / #18).
 *
 * Persists the bound workstation record (`deviceId`, `deviceCredential`, `branchId`,
 * `leasePublicKeyJwk`, `expiresAtUtc`) per tenant in localStorage so page reloads and
 * clinician handoffs always reopen the exact same tenant+device IndexedDB database
 * without stranding local drafts.
 */

export interface PersistedWorkstationBinding {
  tenantId: string;
  branchId: string;
  deviceId: string;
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

export function loadWorkstationBinding(
  tenantId: string | null | undefined,
  storage: KeyValueStorage | null = getDefaultStorage(),
  now = new Date(),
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
    if (Date.parse(parsed.expiresAtUtc) <= now.getTime()) {
      return null;
    }
    return parsed as PersistedWorkstationBinding;
  } catch {
    return null;
  }
}

export function saveWorkstationBinding(
  binding: PersistedWorkstationBinding,
  storage: KeyValueStorage | null = getDefaultStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(storageKey(binding.tenantId), JSON.stringify(binding));
  } catch {
    // Ignore quota errors in restricted environments
  }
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
  return `${tenantId}_${binding ? binding.deviceId : FALLBACK_UNBOUND_DEVICE_ID}`;
}
