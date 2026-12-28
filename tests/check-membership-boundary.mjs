import { memoryArchive } from './public-memory.mjs';
import './native-storage.mjs';
import assert from 'node:assert/strict';
import { INITIAL_CONSTITUTION } from '../constitution/charter.ts';
import { PolityStorage } from '../host/physics/storage.ts';
import { createDemocracyLaw } from '../laws/democracy/index.ts';
import { runFinalProposalBallot } from '../laws/democracy/ballot.ts';

const storage = new PolityStorage({ polityDbPath: ':memory:', databaseDbPath: ':memory:', archiveDbPath: ':memory:' });
const guildId = 'guild';
const proposal = { proposalId: 'proposal', title: '提案', summary: '要約', diffText: '+変更' };
let now = 1_800_000_000_000;
let ready = true;
let roster = null;
let decisions = 0;
let failEvaluation = false;
const client = {
  isReady: () => ready,
  guilds: { fetch: async () => ({ members: { fetch: async () => {
    if (!roster) throw new Error('gateway unavailable');
    return new Map(roster.map(id => [id, { id, user: { bot: id === 'bot' } }]));
  } } }) },
};
const rows = [];
const add = authorId => rows.push({ authorId, id: 'm-' + authorId, guildId, channelId: 'public', createdAtMs: now, content: '自由に話せる場所' });
const archive = memoryArchive(rows);
const ctx = {
  now: () => now,
  log() {},
  services: { get: name => name === 'society/archive' ? archive : undefined },
  host: {
    storage, discord: { client },
    canonicalAi: async req => {
      if (req.role === 'ballot_impact_brief') return {
        provider: req.spec.provider, model: req.spec.model,
        text: JSON.stringify({ impactBrief: '【変わること】変更を追加します。\n【対象・対象外】提案の差分が対象です。\n【良い点】希望を反映できます。\n【懸念・制約】運用を確認します。' }),
        toolCalls: [], finishReason: 'stop', usage: { promptTokens: 1, completionTokens: 1, cachedTokens: 0, estimatedUsd: 0 },
      };
      assert.ok(['citizen_slot_eval', 'citizen_slot_eval_b'].includes(req.role));
      assert.deepEqual(req.spec, INITIAL_CONSTITUTION.canonicalBallotModel);
      assert.deepEqual(req.tools.map(tool => tool.function.name).sort(), ['read_personal_history', 'submit_assessment']);
      decisions++;
      if (failEvaluation) throw new Error('simulated Agentic evaluation failure');
      return { provider: req.spec.provider, model: req.spec.model,
        text: JSON.stringify({ approvalPct: 100, reason: '本人の希望と変更が合う' }), toolCalls: [], finishReason: 'stop',
        usage: { promptTokens: 1, completionTokens: 1, cachedTokens: 0, estimatedUsd: 0 } };
    },
  },
};
const law = createDemocracyLaw();
const vote = () => law.api.evaluateProposal(guildId, proposal);
try {
  await law.onReconcile(ctx);
  for (const id of ['member', 'departed', 'bot']) add(id);
  await assert.rejects(vote, /roster unavailable/);
  await assert.rejects(runFinalProposalBallot({ ctx, storage, guildId, proposal }), /roster required/);
  assert.equal(decisions, 0);

  roster = ['member', 'bot'];
  assert.deepEqual((await vote()).entries.map(e => e.userId), ['member']);
  assert.equal(decisions, 1);
  roster = ['bot'];
  assert.equal((await vote()).totalActiveCitizens, 0, 'a departure within the cache TTL must invalidate a cached vote');
  assert.deepEqual(law.api.listActiveContexts(guildId), []);

  roster = ['member'];
  assert.equal((await vote()).totalActiveCitizens, 1);
  now += 6 * 60_000;
  roster = null;
  assert.deepEqual(law.api.listActiveContexts(guildId), []);
  await assert.rejects(vote, /roster unavailable/);
  roster = ['member'];
  assert.equal((await vote()).totalActiveCitizens, 1);
  ready = false;
  await assert.rejects(vote, /roster unavailable/);
  assert.deepEqual(law.api.listActiveContexts(guildId), []);
  await law.onReconcile({ ...ctx, host: { ...ctx.host, discord: {} } });
  await assert.rejects(vote, /roster unavailable/);
  assert.equal(decisions, 2, 'unknown membership must not trigger evaluation');
  await law.onReconcile({ ...ctx, host: { ...ctx.host, discord: null } });
  assert.equal((await vote()).totalActiveCitizens, 3, 'the explicitly offline fixture can use local contexts');
  failEvaluation = true;
  const missing = await runFinalProposalBallot({
    ctx: { ...ctx, host: { ...ctx.host, discord: null } },
    storage, guildId, proposal: { ...proposal, proposalId: 'missing', diffText: '+別の変更' },
  });
  failEvaluation = false;
  assert.equal(missing.consistencyChecksPassed, false);
  assert.equal(missing.evaluatedCitizens, 0);
  assert.equal(missing.recommended, false);
  for (let i = 0; i < 1998; i++) add('extra-' + i);
  const full = await vote();
  assert.equal(full.totalActiveCitizens, 2001);
  assert.equal(full.evaluatedCitizens, 2001);
  assert.equal(full.approvalRatePct, 100);
  console.log('[PASS] Discord membership at ballot time, empty and unavailable rosters, offline fixtures');
} finally {
  storage.close();
}
