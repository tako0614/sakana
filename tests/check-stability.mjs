import assert from 'node:assert/strict';
import { stabilityDecision, summarizeStability } from '../constitution/stability.ts';

const summarize = rows => summarizeStability(rows, rows.map(row => row.userId));

const clear = summarize([
  { userId: 'town-a', a: 80, b: 70 },
  { userId: 'town-b', a: 70, b: 65 },
  { userId: 'town-c', a: 60, b: 55 },
]);
// A mean is 70%; per-person minima average 63.33%, then 56.67% after removing the largest positive minimum.
assert.deepEqual(clear, { count: 3, aTenths: 2100, lowerTenths: 1900, neutralizedTenths: 1700 });
assert.equal(stabilityDecision(clear, 'off'), 'pass');
assert.equal(stabilityDecision(clear, 'paired'), 'pass');
assert.equal(stabilityDecision(clear, 'paired_single'), 'pass');

const divergent = summarize([
  { userId: 'town-a', a: 80, b: 40 },
  { userId: 'town-b', a: 60, b: 60 },
  { userId: 'town-c', a: 40, b: 40 },
]);
// The A mean is 60%, while minima average 46.67% and neutralize to 43.33%.
assert.deepEqual(divergent, { count: 3, aTenths: 1800, lowerTenths: 1400, neutralizedTenths: 1300 });
assert.equal(stabilityDecision(divergent, 'off'), 'pass');
assert.equal(stabilityDecision(divergent, 'paired'), 'hold');
assert.equal(stabilityDecision(divergent, 'paired_single'), 'hold');

const exactlyFifty = summarize([
  { userId: 'town-a', a: 50, b: 50 },
  { userId: 'town-b', a: 50, b: 50 },
]);
assert.equal(stabilityDecision(exactlyFifty, 'off'), 'reject');
assert.equal(stabilityDecision(exactlyFifty, 'paired'), 'reject');
assert.deepEqual(summarize([{ userId: 'town-a', a: 0, b: 0 }]), {
  count: 1, aTenths: 0, lowerTenths: 0, neutralizedTenths: 0,
});

const orderRows = [
  { userId: 'anonymous-town-letter-a', a: 50.04, b: 49.96 },
  { userId: 'anonymous-town-letter-b', a: 50.06, b: 50.14 },
  { userId: 'anonymous-town-letter-c', a: 49.95, b: 51.04 },
];
const expectedIds = orderRows.map(row => row.userId);
assert.deepEqual(
  summarizeStability(orderRows, expectedIds),
  summarizeStability([...orderRows].reverse(), [...expectedIds].reverse()),
  'summaries do not depend on roster or response ordering',
);
assert.deepEqual(summarizeStability(orderRows, expectedIds), {
  count: 3, aTenths: 1501, lowerTenths: 1501, neutralizedTenths: 1500,
});

const large = Array.from({ length: 100 }, (_, i) => ({
  userId: `town-${i}`,
  a: i === 99 ? 100 : 50,
  b: i === 99 ? 100 : 50,
}));
const largeSummary = summarize(large);
assert.deepEqual(largeSummary, {
  count: 100, aTenths: 50500, lowerTenths: 50500, neutralizedTenths: 50000,
});
assert.equal(stabilityDecision(largeSummary, 'paired'), 'pass');
assert.equal(stabilityDecision(largeSummary, 'paired_single'), 'hold');

const invalidCases = [
  () => summarizeStability([], []),
  () => summarizeStability([{ userId: 'a', a: 50, b: 50 }], ['a', 'b']),
  () => summarizeStability([{ userId: 'a', a: 50, b: 50 }], ['b']),
  () => summarizeStability([{ userId: 'a', a: 50, b: 50 }], ['a', 'a']),
  () => summarizeStability([{ userId: 'a', a: 50, b: 50 }, { userId: 'a', a: 50, b: 50 }], ['a', 'b']),
  () => summarizeStability([{ userId: 'a', a: 101, b: 50 }], ['a']),
  () => summarizeStability([{ userId: 'a', a: Number.NaN, b: 50 }], ['a']),
  () => stabilityDecision({ count: 1, aTenths: 1001, lowerTenths: 0, neutralizedTenths: 500 }, 'off'),
  () => stabilityDecision({ count: 1, aTenths: 600, lowerTenths: 601, neutralizedTenths: 500 }, 'paired'),
  () => stabilityDecision({ count: 1, aTenths: 1000, lowerTenths: 1000, neutralizedTenths: 0 }, 'paired'),
  () => stabilityDecision(clear, 'unknown'),
];
for (const invalid of invalidCases) assert.throws(invalid);

console.log('[PASS] exact tenths stability summaries, roster validation, and threshold decisions');
