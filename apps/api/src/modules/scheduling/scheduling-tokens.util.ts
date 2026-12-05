import { createHmac, timingSafeEqual } from 'node:crypto';
import { adToBs, bsToAd } from '@dpms/bs-calendar';

export const DEFAULT_PROCEDURE_DURATIONS: Readonly<Record<string, { label: string; durationMinutes: number }>> = {
  CONSULT: { label: 'Dental Consultation', durationMinutes: 15 },
  SCALING: { label: 'Ultrasonic Scaling & Polishing', durationMinutes: 30 },
  FILLING: { label: 'Composite Restoration / Filling', durationMinutes: 30 },
  EXTRACTION: { label: 'Simple Tooth Extraction', durationMinutes: 30 },
  RCT_SITTING: { label: 'Root Canal Treatment (RCT) Sitting', durationMinutes: 45 },
  CROWN_PREP: { label: 'Crown Preparation & Impression', durationMinutes: 60 },
  ORTHO_ADJUST: { label: 'Orthodontic Monthly Adjustment', durationMinutes: 20 },
  EMERGENCY_TRIAGE: { label: 'Emergency Pain / Trauma Triage', durationMinutes: 20 },
};

export interface SchedulingTokenPayload {
  purpose: 'CONFIRM' | 'WAITLIST_CLAIM';
  tid: string;
  targetId: string; // appointmentId for CONFIRM, offerId for WAITLIST_CLAIM
  ver: number;
  nonce: string;
  exp: number; // Unix epoch seconds
}

export function signSchedulingToken(payload: SchedulingTokenPayload, secret: Buffer): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = createHmac('sha256', secret).update(`dpms:sched:${encoded}`).digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifySchedulingToken(
  token: string,
  secret: Buffer,
  nowMs = Date.now(),
): { valid: true; payload: SchedulingTokenPayload } | { valid: false; reason: 'MALFORMED' | 'BAD_SIGNATURE' | 'EXPIRED' } {
  if (!token || typeof token !== 'string') {
    return { valid: false, reason: 'MALFORMED' };
  }
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { valid: false, reason: 'MALFORMED' };
  }
  const [encoded, sig] = parts;
  const expected = createHmac('sha256', secret).update(`dpms:sched:${encoded}`).digest('base64url');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(sig, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { valid: false, reason: 'BAD_SIGNATURE' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    return { valid: false, reason: 'MALFORMED' };
  }
  if (!parsed || typeof parsed !== 'object') {
    return { valid: false, reason: 'MALFORMED' };
  }
  const p = parsed as Partial<SchedulingTokenPayload>;
  if (
    (p.purpose !== 'CONFIRM' && p.purpose !== 'WAITLIST_CLAIM') ||
    typeof p.tid !== 'string' ||
    typeof p.targetId !== 'string' ||
    typeof p.ver !== 'number' ||
    typeof p.nonce !== 'string' ||
    typeof p.exp !== 'number'
  ) {
    return { valid: false, reason: 'MALFORMED' };
  }
  if (p.exp * 1000 <= nowMs) {
    return { valid: false, reason: 'EXPIRED' };
  }
  return { valid: true, payload: p as SchedulingTokenPayload };
}

export interface TimeIntervalMs {
  startMs: number;
  endMs: number;
}

export interface ImmediateGapCandidate {
  doctorId: string;
  doctorName: string;
  chairId: string;
  chairLabel: string;
  freeFromUtc: string;
  freeUntilUtc: string;
  freeMinutes: number;
}

/**
 * Pure interval-subtraction gap finder (FR-SCH-02 / US-P2-004).
 * Computes currently open `(Doctor, Chair)` pairs starting at `nowMs` up to `horizonEndMs`,
 * factoring in doctor shift windows, lunch breaks, leaves/holidays, maintenance blocks,
 * active reservations, and cleanup buffers.
 */
export function computeImmediateChairGaps(params: {
  nowMs: number;
  horizonEndMs: number;
  minGapMinutes: number;
  doctors: Array<{
    doctorId: string;
    doctorName: string;
    shiftWindow: TimeIntervalMs | null;
    busyIntervals: TimeIntervalMs[];
  }>;
  chairs: Array<{
    chairId: string;
    chairLabel: string;
    cleanupBufferMinutes: number;
    busyIntervals: TimeIntervalMs[];
  }>;
}): ImmediateGapCandidate[] {
  const gaps: ImmediateGapCandidate[] = [];
  const { nowMs, horizonEndMs, minGapMinutes } = params;

  const findAvailableUntil = (window: TimeIntervalMs, busy: TimeIntervalMs[]): number => {
    if (nowMs < window.startMs || nowMs >= window.endMs) return nowMs;
    let limit = Math.min(window.endMs, horizonEndMs);
    for (const b of busy) {
      if (b.startMs <= nowMs && b.endMs > nowMs) {
        return nowMs; // Currently occupied!
      }
      if (b.startMs > nowMs && b.startMs < limit) {
        limit = b.startMs;
      }
    }
    return limit;
  };

  for (const doc of params.doctors) {
    if (!doc.shiftWindow) continue;
    const docFreeUntil = findAvailableUntil(doc.shiftWindow, doc.busyIntervals);
    if (docFreeUntil <= nowMs) continue;

    for (const chair of params.chairs) {
      const chairFreeUntil = findAvailableUntil({ startMs: nowMs, endMs: horizonEndMs }, chair.busyIntervals);
      if (chairFreeUntil <= nowMs) continue;

      const combinedUntil = Math.min(docFreeUntil, chairFreeUntil);
      const effectiveUntil = combinedUntil - chair.cleanupBufferMinutes * 60_000;
      const freeMinutes = Math.floor((effectiveUntil - nowMs) / 60_000);
      if (freeMinutes >= minGapMinutes) {
        gaps.push({
          doctorId: doc.doctorId,
          doctorName: doc.doctorName,
          chairId: chair.chairId,
          chairLabel: chair.chairLabel,
          freeFromUtc: new Date(nowMs).toISOString(),
          freeUntilUtc: new Date(effectiveUntil).toISOString(),
          freeMinutes,
        });
      }
    }
  }

  gaps.sort((a, b) => b.freeMinutes - a.freeMinutes);
  return gaps;
}

/**
 * Generates deterministic recurring appointment start/end UTC timestamps in either
 * Bikram Sambat (`BS` monthly — e.g., orthodontic adjustments) or Gregorian (`AD` weekly/monthly).
 */
export function generateRecurringSlots(params: {
  startAtUtc: Date;
  durationMinutes: number;
  occurrenceCount: number;
  seriesCalendar: 'BS' | 'AD';
  intervalType: 'WEEKLY' | 'MONTHLY';
}): Array<{ startAtUtc: Date; endAtUtc: Date; bsDateFormatted: string }> {
  const count = Math.max(1, Math.min(params.occurrenceCount, 24));
  const durationMs = params.durationMinutes * 60_000;
  const results: Array<{ startAtUtc: Date; endAtUtc: Date; bsDateFormatted: string }> = [];

  // Nepal is UTC+05:45 (20,700,000 ms) with no DST
  const NEPAL_OFFSET_MS = 5 * 3600_000 + 45 * 60_000;
  const baseNepalMs = params.startAtUtc.getTime() + NEPAL_OFFSET_MS;
  const baseNepalDate = new Date(baseNepalMs);
  const baseAdDateStr = baseNepalDate.toISOString().slice(0, 10);
  const timeOfDayMs = baseNepalMs - Date.UTC(
    baseNepalDate.getUTCFullYear(),
    baseNepalDate.getUTCMonth(),
    baseNepalDate.getUTCDate(),
  );
  const baseBs = adToBs(baseAdDateStr);
  const [baseBsYear, baseBsMonth, baseBsDay] = baseBs.split('-').map(Number);

  for (let i = 0; i < count; i += 1) {
    let occStart: Date;
    if (i === 0) {
      occStart = new Date(params.startAtUtc.getTime());
    } else if (params.intervalType === 'WEEKLY') {
      occStart = new Date(params.startAtUtc.getTime() + i * 7 * 86_400_000);
    } else if (params.seriesCalendar === 'BS') {
      const totalMonths = (baseBsMonth - 1) + i;
      const targetYear = baseBsYear + Math.floor(totalMonths / 12);
      const targetMonth = (totalMonths % 12) + 1;
      // Preserve baseBsDay unless it exceeds the target BS month's length (clamp downward only if invalid)
      let adDateStr: string | null = null;
      for (let d = baseBsDay; d >= 1; d -= 1) {
        const candidateBs = `${String(targetYear).padStart(4, '0')}-${String(targetMonth).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
        try {
          adDateStr = bsToAd(candidateBs);
          break;
        } catch {
          // Try previous day for shorter BS months (e.g. 32 -> 31 -> 30 -> 29)
        }
      }
      if (!adDateStr) {
        throw new Error(`Unable to resolve BS recurring date for ${targetYear}-${targetMonth}-${baseBsDay}`);
      }
      const [y, m, d] = adDateStr.split('-').map(Number);
      const nepalMidnightUtc = Date.UTC(y, m - 1, d) - NEPAL_OFFSET_MS;
      occStart = new Date(nepalMidnightUtc + timeOfDayMs);
    } else {
      const y = baseNepalDate.getUTCFullYear();
      const m = baseNepalDate.getUTCMonth() + i;
      const d = baseNepalDate.getUTCDate();
      const targetYear = y + Math.floor(m / 12);
      const targetMonth = ((m % 12) + 12) % 12;
      const lastDayOfMonth = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
      const clampedDay = Math.min(d, lastDayOfMonth);
      const nepalMidnightUtc = Date.UTC(targetYear, targetMonth, clampedDay) - NEPAL_OFFSET_MS;
      occStart = new Date(nepalMidnightUtc + timeOfDayMs);
    }

    const occNepalAd = new Date(occStart.getTime() + NEPAL_OFFSET_MS).toISOString().slice(0, 10);
    results.push({
      startAtUtc: occStart,
      endAtUtc: new Date(occStart.getTime() + durationMs),
      bsDateFormatted: adToBs(occNepalAd),
    });
  }

  return results;
}
