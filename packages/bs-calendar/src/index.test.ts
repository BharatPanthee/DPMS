import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BS_DATASET_METADATA,
  UnsupportedBsDateError,
  adToBs,
  addMonthsWithClamp,
  bsToAd,
  getBsMonthLength,
  getClinicBusinessDateAd,
  getNepalFiscalYearBs,
} from './index';

test('Exhaustive roundtrip across every day in supported BS 2070..2090 dataset (AT-PLAT-04)', () => {
  let count = 0;
  for (let yr = 2070; yr <= 2090; yr += 1) {
    for (let m = 1; m <= 12; m += 1) {
      const days = getBsMonthLength(yr, m);
      for (let d = 1; d <= days; d += 1) {
        const bs = `${yr}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
        const ad = bsToAd(bs);
        const back = adToBs(ad);
        assert.equal(back, bs, `Roundtrip failed for ${bs} -> ${ad} -> ${back}`);
        count += 1;
      }
    }
  }
  assert.ok(count > 7600, `Expected >7600 verified days, got ${count}`);
  assert.equal(BS_DATASET_METADATA.checksum.length, 16);
});

test('Gregorian leap day and Nepal local midnight business-date boundaries', () => {
  // Leap days roundtrip cleanly
  for (const leapAd of ['2016-02-29', '2020-02-29', '2024-02-29', '2028-02-29']) {
    const bs = adToBs(leapAd);
    assert.equal(bsToAd(bs), leapAd);
  }

  // 2026-07-16T18:14:59Z is 2026-07-16 23:59:59 Asia/Kathmandu (UTC+05:45)
  assert.equal(getClinicBusinessDateAd(new Date('2026-07-16T18:14:59Z')), '2026-07-16');
  // 1 second later is 2026-07-17 00:00:00 Asia/Kathmandu -> next clinic business date!
  assert.equal(getClinicBusinessDateAd(new Date('2026-07-16T18:15:00Z')), '2026-07-17');
});

test('Shrawan 1 fiscal year boundary and 6-month recall clamping', () => {
  assert.equal(getNepalFiscalYearBs('2083-03-31'), '2082-83');
  assert.equal(getNepalFiscalYearBs('2083-04-01'), '2083-84');
  assert.equal(getNepalFiscalYearBs('2083-01-01'), '2082-83');

  // 6-month BS recall from Shrawan 32 (if a 32-day month) clamps to Magh month length
  const recall = addMonthsWithClamp('2083-03-32', 6, 'BS');
  assert.equal(recall.calendar, 'BS');
  assert.equal(recall.clamped, true);
  assert.equal(recall.resultDate, '2083-09-30');
});

test('Unsupported dates fail explicitly with UnsupportedBsDateError', () => {
  assert.throws(() => bsToAd('1969-01-01'), UnsupportedBsDateError);
  assert.throws(() => bsToAd('2091-01-01'), UnsupportedBsDateError);
  assert.throws(() => bsToAd('2083-02-32'), UnsupportedBsDateError);
  assert.throws(() => adToBs('2000-01-01'), UnsupportedBsDateError);
});
