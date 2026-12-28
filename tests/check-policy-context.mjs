import './native-storage.mjs';
import { COMMUNITY_PURPOSE, CONSTITUTIONAL_ARTICLES } from '../constitution/charter.ts';
import { buildRuleGuidePayload } from '../laws/governance/rule-guide.ts';
import { setParticipation } from '../laws/democracy/store.ts';
import assert from 'node:assert/strict';
import { PolityStorage } from '../host/physics/storage.ts';
import { attachPolicyReview, buildPolicyContext, communityVision, policyContextPrompt, preparePolicyReview,
  readPolicyRecord, savePolicyFrame, sourceMessageIds, validatePolicyRationale } from '../laws/governance/policy-context.ts';
import { createPlannerToolExecutor, PLANNER_TOOLS } from '../laws/governance/planner-tools.ts';

const storage = new PolityStorage({ polityDbPath: ':memory:', databaseDbPath: ':memory:', archiveDbPath: ':memory:' });
const guildId = 'test-guild';
const now = 1_800_000_000_000;
const history = { messageCount: 2300, uniqueAuthors: 2001, earliestAtMs: 1, latestAtMs: 2300,
  buckets: Array.from({ length: 23 }, (_, i) => ({ startMs: i * 100 + 1, endMs: (i + 1) * 100, messageCount: 100, uniqueAuthors: 99 })) };
let visible = true;
const archive = {
  getPublicHistoryCoverage: () => history,
  getPublicMessagesAround: (guild, id, options) => {
    assert.equal(guild, guildId);
    assert.equal(options.excludeBots, true);
    const msg = { guildId, channelId: 'public', authorId: 'not-for-export', createdAtMs: now, id: 'source', content: 'source-text' };
    return [...(visible ? [msg] : []), { ...msg, id: 'other', content: 'neighbor' },
      { ...msg, guildId: 'foreign', content: 'never-expose' }];
  },
};
const democracy = { listActiveContexts: (_, limit) => {
  assert.equal(limit, Infinity);
  return [{ source: 'human', effectiveText: 'private-policy' }, { source: 'auto_draft', effectiveText: 'inferred-policy' }];
} };
const ctx = { now: () => now, host: { activeCommit: 'current' }, services: { get: name => ({
  'society/archive': archive, democracy,
})[name] } };
try {
  storage.polityDb.prepare("INSERT INTO chronicle_docs VALUES ('whitepaper:test-guild', ?, 'whitepaper', 'report', 'sample report', 3, 12, 13)").run(guildId);
  assert.throws(() => sourceMessageIds(['valid', 'invalid id']), /ID/);
  assert.throws(() => sourceMessageIds(Array.from({length: 7}, (_, i) => 'id-' + i)), /6件/);
  assert.deepEqual(sourceMessageIds(['one', 'one', 'two']), ['one', 'two']);
  const previous = { direction: 'FORGED_AI_DIRECTION', updatedAtMs: now };
  storage.setLawKv('governance', 'policy_direction:' + guildId, previous, now);
  assert.ok(!PLANNER_TOOLS.some(t => t.function.name === 'set_policy_direction'));
  assert.ok(Object.isFrozen(communityVision));
  assert.ok(CONSTITUTIONAL_ARTICLES.find(a => a.number === 3).text.startsWith(COMMUNITY_PURPOSE));
  const guide = buildRuleGuidePayload(guildId);
  assert.ok([guide.content, ...guide.embeds.map(e => e.data.description)].join('\n').includes(COMMUNITY_PURPOSE));
  const frame = buildPolicyContext(ctx, storage, guildId);
  assert.equal(frame.evidence.speakers, 2);
  const prompt = policyContextPrompt(frame);
  assert.match(prompt, /sample report/);
  assert.ok(prompt.includes(COMMUNITY_PURPOSE));
  assert.doesNotMatch(prompt, /FORGED_AI_DIRECTION|directionUpdatedAtMs/);
  assert.equal(frame.evidence.visionDigest, communityVision.digest);
  assert.equal(frame.evidence.society.counts.proposals, 0);
  assert.ok(frame.evidence.society.currentArticles.length > 0);
  const tampered = structuredClone(frame);
  tampered.evidence.visionDigest = 'invented';
  assert.throws(() => savePolicyFrame(storage, tampered), /frame changed/);
  tampered.evidence.visionDigest = communityVision.digest;
  tampered.evidence.society.counts.proposals++;
  assert.throws(() => savePolicyFrame(storage, tampered), /frame changed/);
  assert.doesNotMatch(prompt, /private-policy|inferred-policy/);
  const rationale = { issue: '通知が多い', currentState: '既定ですべて通知', proposedChange: '通知をまとめる',
    expectedBurden: '見落としが少し増える', observableResult: '通知件数を前後で観測する' };
  assert.deepEqual(validatePolicyRationale(rationale), rationale);
  assert.equal(validatePolicyRationale({ ...rationale, currentState: ' ' }), undefined);
  assert.equal(validatePolicyRationale(null), undefined);
  assert.equal(validatePolicyRationale({ ...rationale, issue: 'x'.repeat(600) }).issue.length, 500);
  const input = { guildId, proposalId: 'p', sourceMessageIds: ['source', 'source', 'missing'], rationale, planningFrameId: frame.id };
  const review = preparePolicyReview(ctx, storage, frame, input, 'diff', { deliberationId: 'topic', topicSummary: 'issue' },
    { petitionId: 'case', rulingSummary: 'ruling' });
  assert.deepEqual(review.sources.map(s => s.available), [true, false]);
  assert.match(JSON.stringify(review.sources), /source-text/);
  assert.doesNotMatch(JSON.stringify(review.sources), /not-for-export|never-expose/);
  assert.equal('publicContext' in review, false, 'No secondary proposer-selected context for inference');
  assert.doesNotMatch(JSON.stringify(review.record), /private-policy|inferred-policy|source-text|neighbor|not-for-export/);
  const saved = readPolicyRecord(storage, guildId, 'p');
  assert.equal(saved.record.frameId, frame.id);
  assert.equal(saved.frame.documents[0].version, 3);
  assert.equal(saved.record.discussionId, 'topic');
  assert.equal(saved.record.petitionId, 'case');
  assert.deepEqual(saved.record.rationale, rationale);
  assert.doesNotMatch(JSON.stringify(saved), /source-text|neighbor|private-policy|inferred-policy|sample report/);
  assert.equal(readPolicyRecord(storage, 'foreign', 'p'), null);
  const execute = createPlannerToolExecutor({ ctx, storage, guildId, guild: null, frame, reason: 'test', actions: [], amendmentPlans: [] });
  assert.equal(JSON.parse(await execute('set_policy_direction', { direction: 'NEW_AI_DIRECTION' })).ok, false);
  assert.deepEqual(storage.getLawKv('governance', 'policy_direction:' + guildId), previous);
  assert.equal((await execute('read_policy_record', { proposalId: 'p' })).includes(COMMUNITY_PURPOSE), true);
  const page = async offset => JSON.parse((await execute('read_policy_record', { proposalId: 'p', offset })).match(/\{.*\}/s)[0]);
  assert.equal((await page(0)).history.nextOffset, 20);
  assert.equal((await page(20)).history.buckets.length, 3);
  setParticipation(storage, guildId, 'not-for-export', false, now);
  assert.equal(preparePolicyReview(ctx, storage, frame, input, 'disabled').sources[0].available, false);
  setParticipation(storage, guildId, 'not-for-export', true, now + 1);
  assert.throws(() => preparePolicyReview({ ...ctx, host: {activeCommit: 'different'} }, storage, frame, input, 'diff'), /base changed/);
  visible = false;
  const retry = preparePolicyReview(ctx, storage, frame, input, 'revised diff');
  assert.equal(retry.sources[0].available, false);
  assert.doesNotMatch(JSON.stringify(retry), /source-text|neighbor/);
  assert.notEqual(retry.record.diffHash, saved.record.diffHash);
  const reference = { revision: 1, baseCommit: 'base', tree: 'tree', diffDigest: 'a'.repeat(64), reviewId: 'review-1' };
  const attached = attachPolicyReview(storage, guildId, 'p', reference);
  assert.deepEqual(attached.review, reference);
  assert.deepEqual(attachPolicyReview(storage, guildId, 'p', reference).review, reference);
  assert.throws(() => attachPolicyReview(storage, guildId, 'p', { ...reference, reviewId: 'different' }), /Conflicting/);
  assert.throws(() => attachPolicyReview(storage, guildId, 'p', { ...reference, revision: 0 }), /Invalid/);
  assert.throws(() => attachPolicyReview(storage, guildId, 'missing', reference), /missing/);
  assert.throws(() => preparePolicyReview(ctx, storage, frame, { ...input, guildId: 'foreign' }, 'diff'));
  storage.setLawKv('governance', 'policy_frame:' + guildId + ':' + frame.id, tampered.evidence, now);
  assert.equal(readPolicyRecord(storage, guildId, 'p'), null);
  console.log('[PASS] policy evidence, current visibility, cross-guild isolation and historical source links');
} finally { storage.close(); }
