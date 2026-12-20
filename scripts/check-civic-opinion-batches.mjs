import assert from 'node:assert/strict';

const {
  aggregateCivicNecessity,
  planCivicOpinionBatches,
  selectCivicAgendaSources,
  sourcesForCivicOpinionBatch,
  CIVIC_REVIEW_MAX_SOURCES,
  CIVIC_REVIEW_MAX_SOURCE_TEXT,
} = await import('../src/governance/civic-opinion-batches.ts');

const requiredEvidence = [{ id: 'law1', kind: 'current_law', text: '現行法の根拠', observedAt: 1 }];
const opinions = Array.from({ length: 512 }, (_, i) => ({
  id: `op${String(i).padStart(3, '0')}`,
  kind: 'opinion',
  text: i === 511 ? 'この案では検証できない問題が残る。' : `意見 ${i} の内容`,
  observedAt: 100 + i,
}));
const batches = planCivicOpinionBatches({ requiredEvidence, opinions });
assert.ok(batches.length > 1, 'more than 500 opinions must be reviewed in multiple batches');
assert.deepEqual(
  batches.flatMap((batch) => batch.opinions.map((opinion) => opinion.id)),
  opinions.map((opinion) => opinion.id),
  'every distinct opinion is retained oldest first',
);

const requests = batches.map((batch) => {
  const sources = sourcesForCivicOpinionBatch({ requiredEvidence, opinions: batch.opinions, context: [] });
  assert.ok(sources.some((source) => source.id === 'law1'), 'required evidence appears in every batch');
  assert.ok(sources.length <= CIVIC_REVIEW_MAX_SOURCES, 'source count stays within the API ceiling');
  assert.ok(sources.reduce((sum, source) => sum + source.text.length, 0) <= CIVIC_REVIEW_MAX_SOURCE_TEXT);
  return sources;
});
assert.equal(requests.at(-1).at(-1).id, 'op511', 'the decisive late reply reaches the final batch');

const reviewed = batches.map((batch) => ({
  verdict: batch.opinions.some((opinion) => opinion.id === 'op511') ? 'close' : 'proceed',
  reason: batch.opinions.some((opinion) => opinion.id === 'op511')
    ? '最後の意見が重要な反例を示した。'
    : '進行可能。',
  evidenceIds: batch.opinions.some((opinion) => opinion.id === 'op511') ? ['op511'] : ['law1'],
  currentSituation: '現状を確認した。',
  opinionAssessment: 'この群を確認した。',
  maintainComparison: '現状維持と比較した。',
  lighterAlternative: '軽い代替案も確認した。',
  rightsAndBurden: '権利と負担を確認した。',
  implementationAndRemedy: '実施方法を確認した。',
  issueHash: 'issue-hash',
  draftHash: 'draft-hash',
}));
assert.equal(aggregateCivicNecessity(reviewed).verdict, 'revise', 'a late counterexample creates a disagreement to resolve');
assert.ok(aggregateCivicNecessity(reviewed).evidenceIds.includes('op511'));
assert.equal(
  aggregateCivicNecessity([
    { ...reviewed[0], verdict: 'close' },
    { ...reviewed[1], verdict: 'proceed' },
  ]).verdict,
  'revise',
  'a split close and proceed result must return for revision',
);
assert.equal(
  aggregateCivicNecessity(reviewed.map((review) => ({ ...review, verdict: 'close' }))).verdict,
  'close',
  'a close aggregate requires unanimous close results',
);
assert.equal(
  aggregateCivicNecessity(reviewed.map((review) => ({ ...review, verdict: 'revise' }))).verdict,
  'revise',
  'unanimous revision remains revision',
);
assert.equal(
  aggregateCivicNecessity(reviewed.map((review) => ({ ...review, verdict: 'proceed' }))).verdict,
  'proceed',
  'normal multi-batch behavior proceeds only on unanimous proceed',
);

const zeroOpinion = planCivicOpinionBatches({ requiredEvidence, opinions: [] });
assert.equal(zeroOpinion.length, 1, 'zero opinions still produces one ordinary review');
assert.deepEqual(zeroOpinion[0].opinions, []);
const duplicates = planCivicOpinionBatches({
  requiredEvidence,
  opinions: [opinions[0], { ...opinions[0], id: 'op-copy', observedAt: 999 }],
});
assert.equal(duplicates.length, 1);
assert.equal(duplicates[0].opinions.length, 1, 'identical opinion text is sent once');
assert.equal(duplicates[0].duplicateOpinionIds[0].id, 'op-copy');
assert.equal(duplicates[0].duplicateOpinionIds[0].duplicateOf, opinions[0].id);
assert.match(duplicates[0].duplicateOpinionIds[0].textHash, /^[0-9a-f]{64}$/);

const agenda = selectCivicAgendaSources(Array.from({ length: 505 }, (_, i) => ({
  id: `agenda${i}`,
  kind: 'forum_issue',
  text: `議題 ${i}`,
  observedAt: i,
})));
assert.equal(agenda.length, 500);
assert.equal(agenda[0].id, 'agenda504', 'agenda input prefers the most recent bounded sources');

console.log('civic opinion batch checks passed');
