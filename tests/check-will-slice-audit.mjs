import assert from 'node:assert/strict';
import { sliceWillHitsWithOracle } from '../laws/democracy/ballot.ts';

const hits = Array.from({ length: 100 }, (_, i) => ({
  userId: `u${i}`, source: 'public', text: `synthetic position ${i}`,
  relevanceScore: 1 - i / 1000, matchedVia: 'fts',
}));
let calls = 0;
const logs = [];
const ctx = {
  host: { ballotDecide: async () => {
    const call = calls++;
    if (call === 0) throw new Error('synthetic capacity error');
    if (call === 1) return { answers: { u0: { choice: 'unrecognized' } } };
    return { answers: { u0: { choice: 'c0' } } };
  } },
  log: (...args) => logs.push(args),
};
const result = await sliceWillHitsWithOracle({
  ctx, guildId: 'fixture', query: 'synthetic', hits,
  categories: ['c0'], eligibleCitizens: 240, hitCap: 100,
});
assert.equal(result.scope, 'topic_search_hits');
assert.equal(result.eligibleCitizens, 240);
assert.equal(result.totalHits, 100);
assert.equal(result.mayBeTruncated, true);
assert.equal(result.unclassifiedHits, 2);
assert.equal(result.classifiedHits, 98);
assert.equal(result.classificationComplete, false);
assert.equal(result.buckets.reduce((n, b) => n + b.citizenCount, 0), 98);
assert.ok(result.buckets.every(b => b.category !== 'その他・該当なし'));
assert.equal(result.buckets.find(b => b.category === 'c0').shareOfHitsPercent, 98);
assert.equal(result.buckets.find(b => b.category === 'c0').shareOfClassifiedPercent, 100);
assert.equal(logs.length, 1);
const small = await sliceWillHitsWithOracle({
  ctx: null, guildId: 'fixture', query: 'synthetic', hits: hits.slice(0, 10),
  categories: ['c0'], eligibleCitizens: 240, hitCap: 100,
});
assert.equal(small.scope, 'topic_search_hits');
assert.equal(small.eligibleCitizens, 240);
assert.equal(small.classifiedHits, 0);
assert.equal(small.unclassifiedHits, 10);
assert.equal(small.rawEntries.length, 10);
const offline = await sliceWillHitsWithOracle({
  ctx: null, guildId: 'fixture', query: 'synthetic', hits,
  categories: ['c0'], eligibleCitizens: 240, hitCap: 100,
});
assert.equal(offline.usedOracle, false);
assert.equal(offline.unclassifiedHits, 100);
assert.deepEqual(offline.buckets, []);
const genuineOther = await sliceWillHitsWithOracle({
  ctx: { host: { ballotDecide: async () => ({ answers: { u0: { choice: 'other' } } }) } },
  guildId: 'fixture', query: 'synthetic', hits, categories: ['c0'], eligibleCitizens: 240, hitCap: 100,
});
assert.equal(genuineOther.buckets[0].category, 'その他・該当なし');
assert.equal(genuineOther.buckets[0].shareOfHitsPercent, 100);
assert.equal(genuineOther.classificationComplete, true);
console.log('PASS topic-slice scope, cap and unclassified handling');
