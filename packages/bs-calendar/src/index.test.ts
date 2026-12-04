import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BS_DATASET_METADATA,
  BS_MONTH_NAMES_EN,
  BS_MONTH_NAMES_NE,
  MAX_BS_YEAR,
  MIN_BS_YEAR,
  UnsupportedBsDateError,
  adToBs,
  addMonthsWithClamp,
  bsToAd,
  computeAgeFromDobAd,
  formatDualDate,
  getBsMonthLength,
  getClinicBusinessDateAd,
  getNepalFiscalYearBs,
  isBaisakhFirst,
} from './index';

test('Exhaustive roundtrip across every single day in verified BS 1975..2100 dataset (US-P0-010 / AT-PLAT-04)', () => {
  let count = 0;
  for (let yr = MIN_BS_YEAR; yr <= MAX_BS_YEAR; yr += 1) {
    for (let m = 1; m <= 12; m += 1) {
      const days = getBsMonthLength(yr, m);
      assert.ok(days >= 29 && days <= 32, `BS month length out of 29..32 at ${yr}-${m}: ${days}`);
      for (let d = 1; d <= days; d += 1) {
        const bs = `${yr}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
        const ad = bsToAd(bs);
        const back = adToBs(ad);
        assert.equal(back, bs, `Roundtrip failed for ${bs} -> ${ad} -> ${back}`);
        count += 1;
      }
    }
  }
  assert.equal(MIN_BS_YEAR, 1975);
  assert.equal(MAX_BS_YEAR, 2100);
  assert.equal(count, BS_DATASET_METADATA.totalSupportedDays);
  assert.equal(count, 46022);
  assert.equal(BS_DATASET_METADATA.checksum.length, 16);
  assert.equal(BS_MONTH_NAMES_EN.length, 12);
  assert.equal(BS_MONTH_NAMES_NE.length, 12);
});

test('Known Nepal Panchanga Baisakh 1 anchor dates match authoritative Gregorian dates', () => {
  const knownAnchors: ReadonlyArray<[string, string]> = [
    ['1975-01-01', '1918-04-13'],
    ['2000-01-01', '1943-04-14'],
    ['2070-01-01', '2013-04-14'],
    ['2080-01-01', '2023-04-14'],
    ['2081-01-01', '2024-04-13'],
    ['2082-01-01', '2025-04-14'],
    ['2083-01-01', '2026-04-14'],
    ['2090-01-01', '2033-04-14'],
    ['2100-01-01', '2043-04-14'],
  ];
  for (const [bs, expectedAd] of knownAnchors) {
    assert.equal(bsToAd(bs), expectedAd, `Anchor mismatch for BS ${bs}`);
    assert.equal(adToBs(expectedAd), bs, `Reverse anchor mismatch for AD ${expectedAd}`);
    assert.equal(isBaisakhFirst(bs), true);
  }
  assert.equal(isBaisakhFirst('2083-01-02'), false);
});

test('Gregorian leap day, Nepal local midnight boundaries, and date-only age computation', () => {
  for (const leapAd of ['1920-02-29', '1960-02-29', '2000-02-29', '2016-02-29', '2024-02-29', '2044-02-29']) {
    const bs = adToBs(leapAd);
    assert.equal(bsToAd(bs), leapAd);
  }

  // 2026-07-16T18:14:59Z is 2026-07-16 23:59:59 Asia/Kathmandu (UTC+05:45)
  assert.equal(getClinicBusinessDateAd(new Date('2026-07-16T18:14:59Z')), '2026-07-16');
  // 1 second later is 2026-07-17 00:00:00 Asia/Kathmandu -> next clinic business date!
  assert.equal(getClinicBusinessDateAd(new Date('2026-07-16T18:15:00Z')), '2026-07-17');

  // Exact date-only age calculation
  assert.deepEqual(computeAgeFromDobAd('1995-04-14', '2026-04-14'), { years: 31, months: 0, days: 0 });
  assert.deepEqual(computeAgeFromDobAd('2024-02-29', '2026-02-28'), { years: 1, months: 11, days: 30 });
});

test('Shrawan 1 fiscal year boundary, dual-date display, and 6-month recall clamping', () => {
  assert.equal(getNepalFiscalYearBs('2083-03-31'), '2082-83');
  assert.equal(getNepalFiscalYearBs('2083-04-01'), '2083-84');
  assert.equal(getNepalFiscalYearBs('2083-01-01'), '2082-83');

  // Last day of Ashadh -> Shrawan 1 transition
  const ashadhEnd = getBsMonthLength(2083, 3);
  assert.equal(getNepalFiscalYearBs(`2083-03-${String(ashadhEnd).padStart(2, '0')}`), '2082-83');

  // 6-month BS recall from a 32-day month clamps cleanly to Poush/Magh length
  const recallBs = addMonthsWithClamp('2083-03-32', 6, 'BS');
  assert.equal(recallBs.calendar, 'BS');
  assert.equal(recallBs.clamped, true);
  assert.equal(recallBs.resultDate, `2083-09-${String(getBsMonthLength(2083, 9)).padStart(2, '0')}`);

  // 6-month AD recall from Aug 31 clamps cleanly to Feb 28 (non-leap)
  const recallAd = addMonthsWithClamp('2026-08-31', 6, 'AD');
  assert.equal(recallAd.calendar, 'AD');
  assert.equal(recallAd.clamped, true);
  assert.equal(recallAd.resultDate, '2027-02-28');

  // Dual formatting
  const dualBs = formatDualDate('2026-04-14', 'BS_PRIMARY_DUAL');
  assert.equal(dualBs.bsDate, '2083-01-01');
  assert.equal(dualBs.bsMonthNameEn, 'Baisakh');
  assert.ok(dualBs.primary.includes('2083 Baisakh 1 BS'));
  const dualAd = formatDualDate('2026-04-14', 'AD_PRIMARY_DUAL');
  assert.equal(dualAd.primary, '2026-04-14 AD');
});

test('Unsupported dates fail explicitly with UnsupportedBsDateError', () => {
  assert.throws(() => bsToAd('1974-12-30'), UnsupportedBsDateError);
  assert.throws(() => bsToAd('2101-01-01'), UnsupportedBsDateError);
  assert.throws(() => bsToAd('2083-02-32'), UnsupportedBsDateError);
  assert.throws(() => adToBs('1918-04-12'), UnsupportedBsDateError);
  assert.throws(() => adToBs('2044-04-13'), UnsupportedBsDateError);
});
