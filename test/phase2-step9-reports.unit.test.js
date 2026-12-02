import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DHAKA_OFFSET_MS, MAX_RANGE_MS, REPORT_TYPES,
  dhakaDayRange, dhakaMonthRange, sumPoisha, validateReportRange,
} from '../src/modules/report.service.js';
import { ValidationError } from '../src/errors.js';

// Pure unit tests — no MongoDB required.

test('Dhaka day range: UTC evening is already the next Dhaka day', () => {
  // 2026-01-15T19:30:00Z = 2026-01-16 01:30 in Dhaka (UTC+6).
  const { start, end } = dhakaDayRange(new Date('2026-01-15T19:30:00.000Z'));
  assert.equal(start.toISOString(), '2026-01-15T18:00:00.000Z'); // Dhaka 2026-01-16 00:00
  assert.equal(end.toISOString(), '2026-01-16T18:00:00.000Z');
  assert.equal(end - start, 24 * 60 * 60 * 1000);
});

test('Dhaka day range: instant exactly at Dhaka midnight starts a new day', () => {
  const atMidnight = new Date(Date.UTC(2026, 0, 15, 18, 0, 0)); // Dhaka 2026-01-16 00:00
  const { start } = dhakaDayRange(atMidnight);
  assert.equal(start.getTime(), atMidnight.getTime());
  const justBefore = new Date(atMidnight.getTime() - 1);
  assert.equal(dhakaDayRange(justBefore).start.getTime(), atMidnight.getTime() - 24 * 60 * 60 * 1000);
});

test('Dhaka day range: offset constant is +06:00', () => {
  assert.equal(DHAKA_OFFSET_MS, 6 * 60 * 60 * 1000);
});

test('Dhaka month range: spans the Dhaka calendar month, incl. year rollover', () => {
  // 2026-12-15T20:00Z = 2026-12-16 02:00 Dhaka -> December 2026 in Dhaka.
  const { start, end } = dhakaMonthRange(new Date('2026-12-15T20:00:00.000Z'));
  assert.equal(start.toISOString(), '2026-11-30T18:00:00.000Z'); // Dhaka 2026-12-01 00:00
  assert.equal(end.toISOString(), '2026-12-31T18:00:00.000Z'); // Dhaka 2027-01-01 00:00
});

test('Dhaka month range: February (non-leap) has 28 days', () => {
  const { start, end } = dhakaMonthRange(new Date('2026-02-10T00:00:00.000Z'));
  assert.equal((end - start) / (24 * 60 * 60 * 1000), 28);
});

test('dhaka helpers reject invalid dates', () => {
  assert.throws(() => dhakaDayRange('not-a-date'), ValidationError);
  assert.throws(() => dhakaMonthRange(NaN), ValidationError);
});

test('validateReportRange: valid range returns inclusive bounds + exclusive end', () => {
  const { from, to, toExclusive } = validateReportRange('2026-01-01T00:00:00.000Z', '2026-01-31T00:00:00.000Z');
  assert.equal(from.toISOString(), '2026-01-01T00:00:00.000Z');
  assert.equal(to.getTime(), new Date('2026-01-31T00:00:00.000Z').getTime());
  assert.equal(toExclusive.getTime(), to.getTime() + 1);
});

test('validateReportRange: rejects reversed, invalid and >366-day ranges', () => {
  assert.throws(() => validateReportRange('2026-02-01', '2026-01-01'), (e) => e.code === 'INVALID_DATE_RANGE');
  assert.throws(() => validateReportRange('junk', '2026-01-01'), (e) => e.code === 'INVALID_DATE_RANGE');
  assert.throws(() => validateReportRange('2025-01-01', '2026-06-01'), (e) => e.code === 'DATE_RANGE_TOO_LARGE');
  // Exactly 366 days is allowed.
  const ok = validateReportRange(new Date(0), new Date(MAX_RANGE_MS));
  assert.equal(ok.to - ok.from, MAX_RANGE_MS);
});

test('sumPoisha: exact integer sums; rejects floats and unsafe totals', () => {
  assert.equal(sumPoisha([]), 0);
  assert.equal(sumPoisha([100, 250, 50]), 400);
  assert.throws(() => sumPoisha([1.5]), /safe integers/);
  assert.throws(() => sumPoisha([Number.MAX_SAFE_INTEGER, 1]), /exceeds/);
});

test('REPORT_TYPES covers the Step 9 report set plus Step 8 expenses', () => {
  assert.deepEqual([...REPORT_TYPES], ['purchases', 'sales', 'refills', 'expenses', 'customer-due', 'supplier-due', 'stock-movements', 'current-stock']);
});
