import assert from 'node:assert/strict';

import { aggregateSocialScores, approvalFromDecision } from '../laws/democracy/ballot-math.ts';
import { summarizeDiffForBallot } from '../laws/democracy/ballot.ts';


const noVoters = aggregateSocialScores([]);
assert.equal(noVoters.recommended, false);
assert.equal(noVoters.evaluatedCitizens, 0);
assert.notEqual(noVoters.approvalRatePct, 100);
assert.equal(aggregateSocialScores([], { totalActiveCitizens: 8 }).recommended, false);

const multiFileDiff = Array.from({ length: 25 }, (_, i) => {
  const name = `policy-${String(i + 1).padStart(2, '0')}.ts`;
  return `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1,2 +1,2 @@\n-${'old change '.repeat(24)}\n+${'new change '.repeat(24)}\n`;
}).join('\n');

const digest = summarizeDiffForBallot(multiFileDiff, 4_000);
assert.ok(digest.length <= 4_000, `diff digest exceeded budget: ${digest.length}`);
assert.match(digest, /全25ファイル変更/);
for (let i = 1; i <= 25; i += 1) {
  assert.ok(digest.includes(`policy-${String(i).padStart(2, '0')}.ts`), `missing file coverage ${i}`);
}
assert.match(digest, /未確認/, 'omitted diff content must be disclosed');

const score = (...values) => aggregateSocialScores(values.map((value, i) => ({
  userId: String(i), ...approvalFromDecision({ type: 'noul', noul: value }),
})));
assert.equal(score(0, 0.5, 1).approvalRatePct, 50);
assert.equal(score(0.8, 0.5, 0.5).approvalRatePct, 60);
assert.equal(score(0.5, 0.5).recommended, false);
assert.equal(score(...Array(110).fill(0.505)).approvalRatePct, 50.5);
assert.equal(score(...Array(110).fill(0.5), 0).recommended, false);
assert.equal(score(...Array(1999).fill(0.5), 0.501).approvalRatePct, 50.00005);
assert.equal(score(0.3, 0.7).recommended, false);
assert.equal('abstainCount' in score(0.5), false);
assert.equal('weight' in score(0.5).entries[0], false);
assert.throws(() => approvalFromDecision({ type: 'choice', choice: 'support' }));
for (const noul of [undefined, null, NaN, -0.1, 1.001]) assert.throws(() => approvalFromDecision({ type: 'noul', noul }));
const single = score(1).entries[0];
assert.equal(aggregateSocialScores([single, single]).recommended, false);
assert.equal(aggregateSocialScores([single], { totalActiveCitizens: 2 }).recommended, false);

console.log('democracy evidence input checks passed');
