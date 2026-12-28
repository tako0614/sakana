import assert from 'node:assert/strict';
import { PolityStorage } from '../host/physics/storage.ts';
import { activateConduct } from '../laws/conduct/effect.ts';
import { adjudicatePrivateDefense, applyPoliceSanction, filePoliceCase, TRIAL_DEFENSE_WINDOW_MS } from '../laws/police/cases.ts';
import { caseSubmission } from '../worker/src/polity/case-submission.ts';

const storage = new PolityStorage({ polityDbPath: ':memory:', databaseDbPath: ':memory:', archiveDbPath: ':memory:' });
activateConduct(storage, 1, 'fixture-genesis');
const start = 1_800_000_000_000;
let now = start;
const ctx = { now: () => now, services: { get: () => undefined }, host: { discord: null }, log() {} };
const identity = { guildId: 'g', targetUserId: 'person' };
const file = (opts = {}) => filePoliceCase(ctx, storage, {
  ...identity, ruleId: 'police/short-burst-flood', severity: 'high', occurredAtMs: now, evidenceSummary: 'test', ...opts,
});
const apply = (c, opts = {}) => applyPoliceSanction(ctx, storage, {
  ...identity, caseId: c.caseId, reason: 'test', sanctionTier: 'arrest', durationMs: 100 * TRIAL_DEFENSE_WINDOW_MS, ...opts,
});

const original = process.env.POLITY_POLICE_DRY_RUN;
try {
  process.env.POLITY_POLICE_DRY_RUN = '0';
  const ordinary = await file();
  assert.equal(ordinary.status, 'awaiting_defense');
  for (const sanctionTier of ['mute', 'ban', 'arrest']) {
    assert.equal((await apply(ordinary, { sanctionTier })).status, 'failed');
  }
  const unexplained = await file({ arrested: true, arrestReason: '  ' });
  const promotion = await file({ ruleId: 'police/sharing-and-promotion', arrested: true, arrestReason: 'test' });
  for (const c of [unexplained, promotion, { caseId: 'missing' }]) assert.equal((await apply(c)).status, 'failed');
  const urgent = await file({ arrested: true, arrestCriterionIndex: 1, arrestEvidence: '連投', arrestObservedText: '連投', arrestReason: '複数のチャンネルで連投が続いている' });
  for (const opts of [{ guildId: 'other' }, { targetUserId: 'other' }, { indefinite: true }, { roleId: 'other' }]) {
    assert.equal((await apply(urgent, opts)).status, 'failed');
  }
  assert.equal(storage.polityDb.prepare('SELECT count(*) AS n FROM law_sanctions').get().n, 0);
  const judgment = async (ruleId, reason) => {
    const pending = await file({ ruleId });
    return adjudicatePrivateDefense({
      ...ctx,
      host: { discord: null, canonicalAi: async () => ({
        provider: 'openai', model: 'test', text: JSON.stringify({ guilty: true, reason, durationMinutes: 60 }),
        finishReason: 'stop', toolCalls: [], usage: { promptTokens: 1, completionTokens: 1, cachedTokens: 0, estimatedUsd: 0 },
      }) },
    }, storage, pending.caseId, identity.targetUserId, '事情の説明');
  };
  const unverified = await judgment('police/japan-law-compliance', '根拠の確認なし');
  assert.equal(unverified.status, 'acquitted');
  assert.match(unverified.verdictReason, /条文を確認できなかった/);
  const empty = await judgment('police/short-burst-flood', ' ');
  assert.equal(empty.status, 'acquitted');
  assert.match(empty.verdictReason, /理由が示されなかった/);
  now += 60_000;
  const arrest = await apply(urgent);
  assert.equal(arrest.status, 'active');
  assert.equal(arrest.expiresAtMs, start + 30 * 60_000);
  now = arrest.expiresAtMs;
  assert.equal((await apply(urgent)).status, 'failed');
  process.env.POLITY_POLICE_DRY_RUN = '1';
  assert.equal((await apply(await file({ arrested: true, arrestReason: 'test' }))).status, 'expired');
} finally {
  storage.close();
  if (original === undefined) delete process.env.POLITY_POLICE_DRY_RUN;
  else process.env.POLITY_POLICE_DRY_RUN = original;
}

const deadline = start + 7 * 86400_000;
const row = { status: 'sanctioned', created_at_ms: start, defense_text: null, active_sanction_expires_at_ms: null };
assert.deepEqual(caseSubmission(row, deadline), { kind: 'appeal', deadline });
assert.equal(caseSubmission(row, deadline + 1), null);
assert.equal(caseSubmission({ ...row, status: 'awaiting_defense' }, start).kind, 'defense');
assert.equal(caseSubmission({ ...row, defense_text: 'submitted' }, start), null);
assert.equal(caseSubmission({ ...row, status: 'adjudicating' }, start), null);
assert.deepEqual(caseSubmission({ ...row, active_sanction_expires_at_ms: 0 }, deadline + 1), { kind: 'appeal', deadline: null });
console.log('[PASS] trial, detention, identity, expiry and Web submission boundaries');
