const test = require('node:test');
const assert = require('node:assert/strict');
const moment = require('moment');
const {
  MAX_ANALYTICS_RANGE_DAYS,
  inclusiveRangeDays,
  updateAnalyticsRangeDraft,
  isDateOutsideAnalyticsRange,
} = require('./analyticsDateRange');

function asDates(range) {
  return range.map(date => date && date.format('YYYY-MM-DD'));
}

test('an arbitrary older start date begins a new draft instead of being blocked by the current range', () => {
  const current = [moment('2026-11-07'), moment('2026-12-06')];
  const historicalStart = moment('2026-06-01');
  const result = updateAnalyticsRangeDraft(current, [historicalStart, current[1]], 'start');

  assert.deepEqual(asDates(result.range), ['2026-06-01', null]);
  assert.equal(result.complete, false);
  assert.equal(result.activeEndpoint, 'end');
  assert.equal(isDateOutsideAnalyticsRange(moment('2026-08-29'), result.range, result.activeEndpoint), false);
  assert.equal(isDateOutsideAnalyticsRange(moment('2026-08-30'), result.range, result.activeEndpoint), true);
});

test('a 90-day historical draft completes and a 91-day range remains a draft', () => {
  const start = moment('2026-06-01');
  const base = [start, null];
  const valid = updateAnalyticsRangeDraft(base, [start, moment('2026-08-29')], 'end');
  const invalid = updateAnalyticsRangeDraft(base, [start, moment('2026-08-30')], 'end');

  assert.equal(inclusiveRangeDays(valid.range), MAX_ANALYTICS_RANGE_DAYS);
  assert.equal(valid.complete, true);
  assert.deepEqual(asDates(invalid.range), [null, '2026-08-30']);
  assert.equal(invalid.complete, false);
  assert.equal(invalid.activeEndpoint, 'start');
});

test('editing the end to a date before the old start preserves the clicked date in the end field', () => {
  const current = [moment('2026-11-07'), moment('2026-12-06')];
  const historicalEnd = moment('2026-06-01');
  const result = updateAnalyticsRangeDraft(current, [historicalEnd, current[0]], 'end');

  assert.deepEqual(asDates(result.range), [null, '2026-06-01']);
  assert.equal(result.activeEndpoint, 'start');
  assert.equal(isDateOutsideAnalyticsRange(moment('2026-05-31'), result.range, result.activeEndpoint), false);
  assert.equal(isDateOutsideAnalyticsRange(moment('2026-03-03'), result.range, result.activeEndpoint), true);
});
