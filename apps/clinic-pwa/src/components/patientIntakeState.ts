/**
 * Pure state-transition & response-normalization helpers for `PatientReceptionCard`
 * (US-P1-001..005 / #22, #23, #25, #28, #29).
 *
 * Guarantees:
 *  - After a successful registration, EVERY patient-specific field (including medical red flags,
 *    medicalHistoryStatus, DOB/age, gender, contacts, and address) resets to a clean neutral
 *    baseline so the next walk-in can NEVER inherit the previous patient's clinical flags.
 *  - Registered or loaded patient payloads always expose defined `contacts`, `identifiers`,
 *    `relationships`, and `communicationAuthorizations` arrays so the UI never crashes.
 */

export interface PatientIntakeRedFlags {
  bp: boolean;
  diabetes: boolean;
  bloodThinners: boolean;
  allergies: boolean;
  pregnancy: boolean;
}

export interface PatientIntakeFormState {
  fullName: string;
  gender: 'MALE' | 'FEMALE' | 'OTHER' | 'UNDISCLOSED';
  ageMode: 'APPROXIMATE' | 'EXACT_DOB';
  dobAd: string;
  approxAge: string;
  noPhone: boolean;
  phonePrimary: string;
  noEmail: boolean;
  email: string;
  district: string;
  tole: string;
  citizenshipNo: string;
  medicalHistoryStatus: 'UNKNOWN' | 'RECORDED';
  redFlags: PatientIntakeRedFlags;
  painScoreInput: string; // '' = Unknown (distinct from 0)
  chiefComplaint: string;
  duplicateOverrideReason: string;
}

export function createEmptyPatientIntakeFormState(): PatientIntakeFormState {
  return {
    fullName: '',
    gender: 'UNDISCLOSED',
    ageMode: 'APPROXIMATE',
    dobAd: '',
    approxAge: '',
    noPhone: false,
    phonePrimary: '',
    noEmail: true,
    email: '',
    district: '',
    tole: '',
    citizenshipNo: '',
    medicalHistoryStatus: 'UNKNOWN',
    redFlags: {
      bp: false,
      diabetes: false,
      bloodThinners: false,
      allergies: false,
      pregnancy: false,
    },
    painScoreInput: '',
    chiefComplaint: '',
    duplicateOverrideReason: '',
  };
}

export interface MinimalPatientDetailLike {
  patientId: string;
  opdId: string;
  fullName: string;
  contacts?: unknown[];
  identifiers?: unknown[];
  relationships?: unknown[];
  communicationAuthorizations?: unknown[];
}

type ArrayOrDefault<V> = NonNullable<V> extends unknown[] ? NonNullable<V> : unknown[];

export function normalizePatientDetailShape<T extends MinimalPatientDetailLike>(
  raw: T,
): T & {
  contacts: ArrayOrDefault<T['contacts']>;
  identifiers: ArrayOrDefault<T['identifiers']>;
  relationships: ArrayOrDefault<T['relationships']>;
  communicationAuthorizations: ArrayOrDefault<T['communicationAuthorizations']>;
} {
  return {
    ...raw,
    contacts: (Array.isArray(raw.contacts) ? raw.contacts : []) as ArrayOrDefault<T['contacts']>,
    identifiers: (Array.isArray(raw.identifiers) ? raw.identifiers : []) as ArrayOrDefault<T['identifiers']>,
    relationships: (Array.isArray(raw.relationships) ? raw.relationships : []) as ArrayOrDefault<T['relationships']>,
    communicationAuthorizations: (Array.isArray(raw.communicationAuthorizations)
      ? raw.communicationAuthorizations
      : []) as ArrayOrDefault<T['communicationAuthorizations']>,
  };
}
