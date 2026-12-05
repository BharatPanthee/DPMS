import {
  adToBs,
  computeAgeFromDobAd,
  getClinicBusinessDateAd,
} from '@dpms/bs-calendar';

/**
 * Pure Patient Identity, Nepali Phonetic Normalization, 5-Way Search Parsing & Baisakh-1 Auto-Aging Utilities
 * (US-P1-001..005 / FR-ID-01..03 / DATA-MODEL.md §§3, 7).
 */

export type SearchQueryKind = 'OPD_ID' | 'EMAIL' | 'PHONE' | 'IDENTIFIER' | 'FREE_TEXT';

export interface ParsedFiveWayQuery {
  raw: string;
  kind: SearchQueryKind;
  opdId?: string;
  normalizedPhone?: string;
  normalizedEmail?: string;
  normalizedIdentifier?: string;
  nameText?: string;
  nameNormalized?: string;
  namePhonetic?: string;
  extractedApproxAge?: number;
  locationText?: string;
  locationNormalized?: string;
  locationPhonetic?: string;
}

export interface PatientAgeSummary {
  displayAgeYears: number;
  precision: 'EXACT' | 'ESTIMATED';
  displayLabel: string;
  estimatedBirthYearBs: number | null;
  currentBsYear: number;
  dentitionBracket: 'PRIMARY' | 'MIXED' | 'PERMANENT';
}

const OPD_PATTERN = /^[A-Z]{2,12}-\d{4}-\d{1,8}$/i;
const CITIZENSHIP_OR_ID_PATTERN = /^(?:id:)?(\d{1,4}-\d{1,4}-\d{1,4}-\d{2,8}|[A-Z]{1,4}\d{5,12})$/i;

export function normalizeNepalPhone(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const digits = raw.replace(/[^\d]/g, '');
  if (!digits) return null;
  // Strip Nepal country code (+977 / 977) or leading trunk 0 when followed by 98/97/96 mobile or landline
  let cleaned = digits;
  if (cleaned.startsWith('977') && cleaned.length >= 12 && cleaned.length <= 13) {
    cleaned = cleaned.slice(3);
  }
  if (cleaned.startsWith('0') && cleaned.length === 11 && /^0(98|97|96)/.test(cleaned)) {
    cleaned = cleaned.slice(1);
  }
  if (cleaned.length < 7 || cleaned.length > 15) return null;
  return cleaned;
}

export function normalizeEmail(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || !trimmed.includes('@')) return null;
  return trimmed;
}

export function normalizeIdentifier(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().toUpperCase().replace(/[\s-]+/g, '');
  return cleaned.length >= 3 ? cleaned : null;
}

/**
 * Normalizes Nepali Romanized names and Tole/Ward spellings for phonetic & trigram matching
 * WITHOUT mutating the displayed legal name (`full_name_display`).
 *
 * Examples:
 *  - "Shrestha" & "Srestha" -> "sresta"
 *  - "Baneshwor" & "Baneswor" -> "banesvor"
 *  - "Koteshwor" & "Koteswor" -> "kotesvor"
 *  - "Bhattarai" & "Bhattrai" -> "batarai"
 *  - "Chhetri" & "Kshetri" & "Chettri" -> "cetri" / phonetic match
 */
export function normalizeNepaliRomanizedText(raw: string | null | undefined): string {
  if (!raw) return '';
  const nfc = raw.normalize('NFC').toLowerCase().trim();
  const collapsed = nfc
    .replace(/[^a-z0-9\u0900-\u097f\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!collapsed) return '';

  // Apply Romanized Nepali equivalence folding token-by-token (preserving Devanagari characters untouched)
  return collapsed
    .split(' ')
    .map((tok) => {
      if (/[\u0900-\u097f]/.test(tok)) return tok;
      return tok
        .replace(/^ksh/, 'ch')
        .replace(/chh/g, 'ch')
        .replace(/sh/g, 's')
        .replace(/ph/g, 'f')
        .replace(/bh/g, 'b')
        .replace(/dh/g, 'd')
        .replace(/th/g, 't')
        .replace(/kh/g, 'k')
        .replace(/gh/g, 'g')
        .replace(/jh/g, 'j')
        .replace(/w/g, 'v')
        .replace(/z/g, 'j')
        .replace(/ee/g, 'i')
        .replace(/oo/g, 'u')
        .replace(/([a-z])\1+/g, '$1');
    })
    .join(' ');
}

/**
 * Computes a compact consonant-skeleton phonetic signature per word so Romanized Nepali
 * vowel/aspiration differences (`Bhattarai`/`Bhattrai`, `Shrestha`/`Srestha`, `Baneshwor`/`Baneswor`)
 * produce matching phonetic keys alongside PostgreSQL `dmetaphone()` and `pg_trgm`.
 */
export function computeNepaliPhoneticKey(raw: string | null | undefined): string {
  const norm = normalizeNepaliRomanizedText(raw);
  if (!norm) return '';
  return norm
    .split(' ')
    .filter(Boolean)
    .map((tok) => {
      if (/[\u0900-\u097f]/.test(tok)) return tok;
      // Preserve leading vowel if word starts with vowel, strip interior vowels
      const first = tok[0] || '';
      const rest = tok.slice(1).replace(/[aeiouy]/g, '');
      const key = `${first}${rest}`.replace(/([a-z])\1+/g, '$1');
      return key.toUpperCase();
    })
    .join(' ');
}

/**
 * Parses a single unified Reception search input into one of the 5 lookup paths
 * (OPD ID, Phone, Email, National/Citizenship ID, or Free-Text Name + Approx Age + Tole).
 */
export function parseFiveWaySearchQuery(rawInput: string): ParsedFiveWayQuery {
  const raw = rawInput.trim();
  if (!raw) {
    return { raw: '', kind: 'FREE_TEXT' };
  }

  // Method 2: Exact OPD Card ID (e.g., OPD-2083-0412)
  if (OPD_PATTERN.test(raw)) {
    return {
      raw,
      kind: 'OPD_ID',
      opdId: raw.toUpperCase(),
    };
  }

  // Method 1b: Email address
  if (raw.includes('@') && !raw.includes(' ')) {
    const normalizedEmail = normalizeEmail(raw);
    if (normalizedEmail) {
      return { raw, kind: 'EMAIL', normalizedEmail };
    }
  }

  // Method 5b: Explicit ID or hyphenated citizenship/national ID (e.g., 27-01-75-01234)
  if (CITIZENSHIP_OR_ID_PATTERN.test(raw)) {
    const stripped = raw.replace(/^id:/i, '');
    const normalizedIdentifier = normalizeIdentifier(stripped);
    if (normalizedIdentifier) {
      return { raw, kind: 'IDENTIFIER', normalizedIdentifier };
    }
  }

  // Method 1a: Mobile / Phone number (digits + optional +, spaces, dashes)
  if (/^[+\d\s()-]{7,20}$/.test(raw)) {
    const normalizedPhone = normalizeNepalPhone(raw);
    if (normalizedPhone) {
      return { raw, kind: 'PHONE', normalizedPhone };
    }
  }

  // Method 3 & 4: Free-text ("Hari Thapa 68 Koteshwor", "Srestha Baneswor", "Hari 68")
  const tokens = raw.split(/\s+/).filter(Boolean);
  let extractedApproxAge: number | undefined;
  const nonAgeTokens: string[] = [];
  let ageIdx = -1;

  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (ageIdx === -1 && /^\d{1,3}$/.test(t)) {
      const n = Number(t);
      if (n >= 0 && n <= 125) {
        extractedApproxAge = n;
        ageIdx = i;
        continue;
      }
    }
    nonAgeTokens.push(t);
  }

  let nameTokens: string[];
  let locationTokens: string[] = [];

  if (ageIdx > 0 && ageIdx < tokens.length - 1) {
    // Pattern: "<Name...> <Age> <Tole/Location...>" (e.g., "Hari Thapa 68 Koteshwor")
    nameTokens = tokens.slice(0, ageIdx);
    locationTokens = tokens.slice(ageIdx + 1);
  } else {
    nameTokens = nonAgeTokens;
  }

  const nameText = nameTokens.join(' ').trim();
  const locationText = locationTokens.join(' ').trim();

  return {
    raw,
    kind: 'FREE_TEXT',
    nameText: nameText || undefined,
    nameNormalized: nameText ? normalizeNepaliRomanizedText(nameText) : undefined,
    namePhonetic: nameText ? computeNepaliPhoneticKey(nameText) : undefined,
    extractedApproxAge,
    locationText: locationText || undefined,
    locationNormalized: locationText ? normalizeNepaliRomanizedText(locationText) : undefined,
    locationPhonetic: locationText ? computeNepaliPhoneticKey(locationText) : undefined,
  };
}

export function getCurrentBsYear(now: Date = new Date()): number {
  const todayAd = getClinicBusinessDateAd(now);
  const todayBs = adToBs(todayAd);
  return Number(todayBs.slice(0, 4));
}

export function computeEstimatedBirthYearBs(
  estimatedAgeValue: number,
  estimatedAgeUnit: 'YEARS' | 'MONTHS',
  now: Date = new Date(),
): number {
  const currentBsYear = getCurrentBsYear(now);
  const ageYears = estimatedAgeUnit === 'YEARS' ? estimatedAgeValue : Math.floor(estimatedAgeValue / 12);
  return currentBsYear - ageYears;
}

export function computeDentitionBracket(ageYears: number): 'PRIMARY' | 'MIXED' | 'PERMANENT' {
  if (ageYears < 6) return 'PRIMARY';
  if (ageYears <= 12) return 'MIXED';
  return 'PERMANENT';
}

/**
 * Dynamically computes patient age from exact DOB when known, or auto-aged Bikram Sambat
 * birth year (`currentBsYear - estimatedBirthYearBs`) when approximate (US-P1-002 / FR-ID-01).
 * Automatically increments on Baisakh 1 without mutating stored rows.
 */
export function computePatientAgeSummary(
  input: {
    dobAd: string | null;
    isAgeEstimated: boolean;
    estimatedBirthYearBs: number | null;
    estimatedAgeValue?: number | null;
    estimatedAgeUnit?: 'YEARS' | 'MONTHS' | null;
  },
  now: Date = new Date(),
): PatientAgeSummary {
  const todayAd = getClinicBusinessDateAd(now);
  const currentBsYear = Number(adToBs(todayAd).slice(0, 4));

  if (!input.isAgeEstimated && input.dobAd) {
    const exact = computeAgeFromDobAd(input.dobAd, todayAd);
    const exactYears = Math.max(0, exact.years);
    const label = exactYears === 0 && exact.months > 0 ? `${exact.months} mos` : `${exactYears} yrs`;
    return {
      displayAgeYears: exactYears,
      precision: 'EXACT',
      displayLabel: label,
      estimatedBirthYearBs: null,
      currentBsYear,
      dentitionBracket: computeDentitionBracket(exactYears),
    };
  }

  const birthYearBs = input.estimatedBirthYearBs ?? currentBsYear;
  const estYears = Math.max(0, currentBsYear - birthYearBs);
  const label =
    input.estimatedAgeUnit === 'MONTHS' && estYears === 0 && typeof input.estimatedAgeValue === 'number'
      ? `~${input.estimatedAgeValue} mos (Est. BS ${birthYearBs})`
      : `~${estYears} yrs (Est. BS ${birthYearBs})`;

  return {
    displayAgeYears: estYears,
    precision: 'ESTIMATED',
    displayLabel: label,
    estimatedBirthYearBs: birthYearBs,
    currentBsYear,
    dentitionBracket: computeDentitionBracket(estYears),
  };
}
