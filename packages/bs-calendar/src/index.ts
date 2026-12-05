/**
 * DPMS V4.1 Deterministic Bikram Sambat (BS) <-> Gregorian (AD) Calendar Engine.
 * Isomorphic (zero Node-only imports): runs identically in NestJS API, BullMQ workers, and React PWA.
 *
 * Implements FR-PLAT-04, US-P0-010 & INTEGRATIONS.md §4:
 * - Date-only LocalDate ("YYYY-MM-DD") values (never midnight UTC for DOB/holidays/business dates).
 * - Explicit dataset version, license, provenance, checksum, provisional threshold, and supported bounds.
 * - Fails explicitly with UnsupportedBsDateError outside supported range rather than inventing dates.
 * - Clinic business date derived in Asia/Kathmandu (UTC+05:45).
 */

import {
  ANCHOR_AD_DAY,
  ANCHOR_AD_MONTH,
  ANCHOR_AD_YEAR,
  ANCHOR_BS_YEAR,
  BS_MONTH_DAYS,
  BsMonthLengths,
  PROVISIONAL_FROM_BS_YEAR,
} from './bs-table';

export type { BsMonthLengths };
export { BS_MONTH_DAYS, PROVISIONAL_FROM_BS_YEAR };

export const CLINIC_TIMEZONE = 'Asia/Kathmandu' as const;
const NEPAL_OFFSET_MINUTES = 5 * 60 + 45; // UTC+05:45 (Nepal does not observe DST)

export const BS_MONTH_NAMES_EN = Object.freeze([
  'Baisakh',
  'Jestha',
  'Ashadh',
  'Shrawan',
  'Bhadra',
  'Ashwin',
  'Kartik',
  'Mangsir',
  'Poush',
  'Magh',
  'Falgun',
  'Chaitra',
] as const);

export const BS_MONTH_NAMES_NE = Object.freeze([
  'बैशाख',
  'जेठ',
  'असार',
  'श्रावण',
  'भदौ',
  'असोज',
  'कार्तिक',
  'मंसिर',
  'पुष',
  'माघ',
  'फाल्गुन',
  'चैत्र',
] as const);

const ANCHOR_AD_EPOCH_DAY = adToEpochDay(ANCHOR_AD_YEAR, ANCHOR_AD_MONTH, ANCHOR_AD_DAY);

const SUPPORTED_BS_YEARS = Object.keys(BS_MONTH_DAYS)
  .map(Number)
  .sort((a, b) => a - b);

export const MIN_BS_YEAR = SUPPORTED_BS_YEARS[0];
export const MAX_BS_YEAR = SUPPORTED_BS_YEARS[SUPPORTED_BS_YEARS.length - 1];

// Precompute epoch-day start for each supported BS year for O(log N) binary-search lookup.
const BS_YEAR_START_EPOCH: Record<number, number> = {};
let runningEpoch = ANCHOR_AD_EPOCH_DAY;
for (const yr of SUPPORTED_BS_YEARS) {
  BS_YEAR_START_EPOCH[yr] = runningEpoch;
  runningEpoch += BS_MONTH_DAYS[yr].reduce((acc, d) => acc + d, 0);
}
const MAX_AD_EPOCH_DAY = runningEpoch - 1;
const TOTAL_SUPPORTED_DAYS = runningEpoch - ANCHOR_AD_EPOCH_DAY;

export const BS_DATASET_CANONICAL_PAYLOAD = JSON.stringify({
  anchorBs: ANCHOR_BS_YEAR,
  anchorAd: epochDayToAdString(ANCHOR_AD_EPOCH_DAY),
  table: BS_MONTH_DAYS,
});

function fnv1aHex64(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + (i & 0xff);
    h2 = Math.imul(h2, 0x01000193);
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}

export interface BsDatasetMetadata {
  datasetVersion: string;
  license: string;
  provenance: string;
  provisionalFromBsYear: number;
  minBsDate: string;
  maxBsDate: string;
  minAdDate: string;
  maxAdDate: string;
  totalSupportedDays: number;
  checksum: string;
}

export const BS_DATASET_METADATA: BsDatasetMetadata = Object.freeze({
  datasetVersion: '1.0.0-bs1975-2100',
  license: 'ISC / MIT cross-verified (ad-bs-converter@0.6.0 & nepali-date-converter@3.4.2)',
  provenance:
    'BS 1975-2090 cross-verified against ad-bs-converter@0.6.0 (ISC) & nepali-date-converter@3.4.2 (MIT); BS 2091-2100 provisional pending Nepal Panchanga Nirnayak Samiti publication (D11)',
  provisionalFromBsYear: PROVISIONAL_FROM_BS_YEAR,
  minBsDate: `${MIN_BS_YEAR}-01-01`,
  maxBsDate: `${MAX_BS_YEAR}-12-${String(BS_MONTH_DAYS[MAX_BS_YEAR][11]).padStart(2, '0')}`,
  minAdDate: epochDayToAdString(ANCHOR_AD_EPOCH_DAY),
  maxAdDate: epochDayToAdString(MAX_AD_EPOCH_DAY),
  totalSupportedDays: TOTAL_SUPPORTED_DAYS,
  checksum: fnv1aHex64(BS_DATASET_CANONICAL_PAYLOAD),
});

export class UnsupportedBsDateError extends RangeError {
  readonly code = 'UNSUPPORTED_BS_DATE';
  constructor(message: string) {
    super(message);
    this.name = 'UnsupportedBsDateError';
  }
}

export interface DateParts {
  year: number;
  month: number; // 1..12
  day: number; // 1..32
}

export function formatLocalDate(parts: DateParts): string {
  return `${String(parts.year).padStart(4, '0')}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
}

export function parseLocalDate(isoDate: string): DateParts {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!m) {
    throw new UnsupportedBsDateError(`Invalid date-only string "${isoDate}"; expected YYYY-MM-DD.`);
  }
  return { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
}

function isGregorianLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function gregorianDaysInMonth(year: number, month: number): number {
  const lengths = [31, isGregorianLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return lengths[month - 1];
}

function adToEpochDay(year: number, month: number, day: number): number {
  if (month < 1 || month > 12) {
    throw new UnsupportedBsDateError(`Invalid Gregorian month: ${month}`);
  }
  const maxDay = gregorianDaysInMonth(year, month);
  if (day < 1 || day > maxDay) {
    throw new UnsupportedBsDateError(`Invalid Gregorian day ${day} for ${year}-${month}`);
  }
  return Math.floor(Date.UTC(year, month - 1, day) / 86_400_000);
}

function epochDayToAdParts(epochDay: number): DateParts {
  const d = new Date(epochDay * 86_400_000);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
  };
}

function epochDayToAdString(epochDay: number): string {
  return formatLocalDate(epochDayToAdParts(epochDay));
}

export function getBsMonthLength(bsYear: number, bsMonth: number): number {
  const row = BS_MONTH_DAYS[bsYear];
  if (!row) {
    throw new UnsupportedBsDateError(
      `BS year ${bsYear} is outside supported dataset range ${MIN_BS_YEAR}..${MAX_BS_YEAR}.`,
    );
  }
  if (bsMonth < 1 || bsMonth > 12) {
    throw new UnsupportedBsDateError(`Invalid BS month: ${bsMonth}`);
  }
  return row[bsMonth - 1];
}

/**
 * Convert Bikram Sambat date-only string (YYYY-MM-DD) -> Gregorian date-only string (YYYY-MM-DD).
 */
export function bsToAd(bsDate: string): string {
  const { year, month, day } = parseLocalDate(bsDate);
  const maxDay = getBsMonthLength(year, month);
  if (day < 1 || day > maxDay) {
    throw new UnsupportedBsDateError(`Invalid BS date ${bsDate}: month ${month} of BS ${year} has ${maxDay} days.`);
  }
  const row = BS_MONTH_DAYS[year];
  let offset = day - 1;
  for (let m = 0; m < month - 1; m += 1) {
    offset += row[m];
  }
  return epochDayToAdString(BS_YEAR_START_EPOCH[year] + offset);
}

/**
 * Convert Gregorian date-only string (YYYY-MM-DD) -> Bikram Sambat date-only string (YYYY-MM-DD).
 */
export function adToBs(adDate: string): string {
  const { year, month, day } = parseLocalDate(adDate);
  const epochDay = adToEpochDay(year, month, day);
  if (epochDay < ANCHOR_AD_EPOCH_DAY || epochDay > MAX_AD_EPOCH_DAY) {
    throw new UnsupportedBsDateError(
      `Gregorian date ${adDate} is outside supported range ${BS_DATASET_METADATA.minAdDate}..${BS_DATASET_METADATA.maxAdDate}.`,
    );
  }
  // Binary search for the largest supported BS year whose start epoch <= epochDay
  let lo = 0;
  let hi = SUPPORTED_BS_YEARS.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (BS_YEAR_START_EPOCH[SUPPORTED_BS_YEARS[mid]] <= epochDay) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  const bsYear = SUPPORTED_BS_YEARS[lo];
  let remaining = epochDay - BS_YEAR_START_EPOCH[bsYear];
  const row = BS_MONTH_DAYS[bsYear];
  for (let m = 0; m < 12; m += 1) {
    if (remaining < row[m]) {
      return formatLocalDate({ year: bsYear, month: m + 1, day: remaining + 1 });
    }
    remaining -= row[m];
  }
  throw new UnsupportedBsDateError(`Failed to resolve BS date for ${adDate}`);
}

/**
 * Derive local clinic business date (YYYY-MM-DD AD) from a UTC instant in Asia/Kathmandu (UTC+05:45).
 * Ensures UTC midnight is never treated as the Nepal clinic day boundary (FR-PLAT-04).
 */
export function getClinicBusinessDateAd(utcInstant: Date): string {
  const shiftedMs = utcInstant.getTime() + NEPAL_OFFSET_MINUTES * 60_000;
  const shifted = new Date(shiftedMs);
  return formatLocalDate({
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
  });
}

/**
 * Nepal fiscal year runs Shrawan 1 (BS month 4) through Ashadh end (BS month 3 of next BS year).
 * Example: BS 2083-03-31 -> "2082-83"; BS 2083-04-01 -> "2083-84".
 */
export function getNepalFiscalYearBs(bsDate: string): string {
  const { year, month, day } = parseLocalDate(bsDate);
  const maxDay = getBsMonthLength(year, month);
  if (day < 1 || day > maxDay) {
    throw new UnsupportedBsDateError(`Invalid BS date ${bsDate}: month ${month} of BS ${year} has ${maxDay} days.`);
  }
  const startYear = month >= 4 ? year : year - 1;
  const endShort = String((startYear + 1) % 100).padStart(2, '0');
  return `${startYear}-${endShort}`;
}

/**
 * Returns true if the BS date is Baisakh 1 (Nepali New Year rollover).
 */
export function isBaisakhFirst(bsDate: string): boolean {
  const { year, month, day } = parseLocalDate(bsDate);
  getBsMonthLength(year, month);
  return month === 1 && day === 1;
}

/**
 * Computes exact date-only age from DOB (YYYY-MM-DD AD) as of a reference business date (YYYY-MM-DD AD).
 */
export function computeAgeFromDobAd(
  dobAd: string,
  asOfAd: string,
): { years: number; months: number; days: number } {
  const dob = parseLocalDate(dobAd);
  const ref = parseLocalDate(asOfAd);
  const dobEpoch = adToEpochDay(dob.year, dob.month, dob.day);
  const refEpoch = adToEpochDay(ref.year, ref.month, ref.day);
  if (refEpoch < dobEpoch) {
    throw new UnsupportedBsDateError(`Reference date ${asOfAd} precedes DOB ${dobAd}.`);
  }

  let years = ref.year - dob.year;
  let months = ref.month - dob.month;
  let days = ref.day - dob.day;

  if (days < 0) {
    months -= 1;
    const prevMonthYear = ref.month === 1 ? ref.year - 1 : ref.year;
    const prevMonth = ref.month === 1 ? 12 : ref.month - 1;
    days += gregorianDaysInMonth(prevMonthYear, prevMonth);
  }
  if (months < 0) {
    years -= 1;
    months += 12;
  }
  return { years, months, days };
}

/**
 * Formats a dual BS/AD display label honoring the tenant's primary calendar mode.
 */
export function formatDualDate(
  adDate: string,
  primaryMode: 'BS_PRIMARY_DUAL' | 'AD_PRIMARY_DUAL' = 'BS_PRIMARY_DUAL',
): { primary: string; secondary: string; bsDate: string; adDate: string; bsMonthNameEn: string; bsMonthNameNe: string } {
  const bsDate = adToBs(adDate);
  const { month, day, year } = parseLocalDate(bsDate);
  const bsMonthNameEn = BS_MONTH_NAMES_EN[month - 1];
  const bsMonthNameNe = BS_MONTH_NAMES_NE[month - 1];
  const bsLabel = `${year} ${bsMonthNameEn} ${day} BS (${bsDate})`;
  const adLabel = `${adDate} AD`;
  return primaryMode === 'BS_PRIMARY_DUAL'
    ? { primary: bsLabel, secondary: adLabel, bsDate, adDate, bsMonthNameEn, bsMonthNameNe }
    : { primary: adLabel, secondary: bsLabel, bsDate, adDate, bsMonthNameEn, bsMonthNameNe };
}

/**
 * Add calendar months for recall scheduling (FR-COM-02 / FR-PLAT-04) with explicit calendar basis
 * and end-of-month clamping.
 */
export function addMonthsWithClamp(
  dateStr: string,
  monthsToAdd: number,
  calendar: 'BS' | 'AD',
): { resultDate: string; clamped: boolean; calendar: 'BS' | 'AD' } {
  const { year, month, day } = parseLocalDate(dateStr);
  const sourceMax =
    calendar === 'BS' ? getBsMonthLength(year, month) : gregorianDaysInMonth(year, month);
  if (day < 1 || day > sourceMax) {
    throw new UnsupportedBsDateError(`Invalid ${calendar} date ${dateStr}.`);
  }
  const totalMonths = year * 12 + (month - 1) + monthsToAdd;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = (totalMonths % 12) + 1;
  const maxDay =
    calendar === 'BS'
      ? getBsMonthLength(targetYear, targetMonth)
      : gregorianDaysInMonth(targetYear, targetMonth);
  const clamped = day > maxDay;
  const targetDay = Math.min(day, maxDay);
  return {
    resultDate: formatLocalDate({ year: targetYear, month: targetMonth, day: targetDay }),
    clamped,
    calendar,
  };
}
