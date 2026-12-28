import './native-storage.mjs';
import assert from 'node:assert/strict';
import { PolityStorage } from '../host/physics/storage.ts';
import { activateConduct } from '../laws/conduct/effect.ts';
import { adjudicatePrivateDefense, applyPoliceSanction, filePoliceCase, expireDuePoliceSanctions, runDueDefaultTrials, liftPoliceCaseSanctions } from '../laws/police/cases.ts';
import { computeEscalatedSanction } from '../laws/police/rules.ts';

process.env.POLITY_POLICE_DRY_RUN = 'false';
const storage = new PolityStorage({ polityDbPath: ':memory:', databaseDbPath: ':memory:', archiveDbPath: ':memory:' });
activateConduct(storage, 1, 'fixture-genesis');
let now = 1_800_000_000_000;
const minute = 60_000;
const ctx = { now: () => now, services: { get: () => undefined }, host: { discord: null }, log() {} };
const spam = 'police/short-burst-flood';
const promo = 'police/sharing-and-promotion';
const identity = { guildId: 'g', targetUserId: 'member' };
const file = (ruleId, severity = 'medium') => filePoliceCase(ctx, storage, {
  ...identity, ruleId, severity, occurredAtMs: now, evidenceSummary: 'fixture',
});
async function judge(record, durationMinutes, expected) {
  const result = await adjudicatePrivateDefense({
    ...ctx, host: { ...ctx.host, canonicalAi: async () => ({
      text: JSON.stringify({ guilty: true, indefiniteBanRole: true, durationMinutes, reason: 'fixture' }),
      finishReason: 'stop', toolCalls: [], usage: { promptTokens: 1, completionTokens: 1, cachedTokens: 0, estimatedUsd: 0 },
    }) },
  }, storage, record.caseId, identity.targetUserId, 'fixture defense');
  assert.equal(result?.status, 'sanctioned');
  const rows = storage.polityDb.prepare("SELECT expires_at_ms FROM law_sanctions WHERE case_id = ? AND status = 'active'").all(record.caseId);
  assert.deepEqual(rows.map(r => (r.expires_at_ms - now) / minute), expected ? [expected] : []);
  assert.equal(result.warningOnly, expected === 0);
  now += minute;
}
try {
  assert.equal(computeEscalatedSanction('high', 0, 'police/phishing-scam-link').maxMinutes, 360);
  assert.equal(computeEscalatedSanction('high', 20, 'police/phishing-scam-link').maxMinutes, 1440);
  const warning = await file(promo);
  await judge(warning, 5000, 0);
  for (const sanctionTier of ['mute', 'ban']) {
    const attempt = await applyPoliceSanction(ctx, storage, {
      ...identity, caseId: warning.caseId, durationMs: minute, kind: 'role', sanctionTier, reason: 'fixture',
    });
    assert.equal(attempt.status, 'failed');
  }
  const earlier = await file(spam);
  now += minute;
  await judge(await file(spam), 9999, 60); // neither promotion nor a pending case can raise the ceiling
  await judge(earlier, 9999, 60); // the newer ruling did not exist at the time of this message
  await judge(await file('police/duplicate-spam'), 9999, 180); // same article, different detector
  await judge(await file(spam), 0, 0); // no mandatory sentence, even on repetition
  await judge(await file(promo), 9999, 15);
  now += 31 * 86400_000;
  await judge(await file(spam), 9999, 60);
  await judge(await file(spam), undefined, 0); // a legacy indefinite flag cannot authorize a restriction
  const post = '複数人で制限を回避して会話を止め続けると予告した投稿';
  const danger = {
    guilty: true, reason: '継続的な妨害を確認しました。', exceptionalEvidence: post,
    exceptionalReason: '複数のアカウントで制限終了後も妨害を続ける具体的な予告があります。',
    indefiniteBanRole: true,
  };
  const model = result => ({
    ...ctx, host: { ...ctx.host, canonicalAi: async () => ({
      text: JSON.stringify(result), finishReason: 'stop', toolCalls: [],
      usage: { promptTokens: 1, completionTokens: 1, cachedTokens: 0, estimatedUsd: 0 },
    }) },
  });
  let seq = 0;
  const serious = (overrides = {}) => filePoliceCase(ctx, storage, {
    guildId: 'g', targetUserId: 'user-' + ++seq, messageId: 'm-' + seq, channelId: 'c',
    ruleId: spam, severity: 'high', occurredAtMs: now, evidenceSummary: '通報者の主張', arrestObservedText: post, ...overrides,
  });
  const active = record => storage.polityDb.prepare(
    "SELECT * FROM law_sanctions WHERE case_id = ? AND status = 'active'",
  ).get(record.caseId);
  for (const [overrides, verdict] of [
    [{}, { ...danger, exceptionalEvidence: '通報者の主張' }],
    [{}, { ...danger, exceptionalReason: '' }],
    [{ severity: 'medium' }, danger],
    [{ ruleId: promo }, danger],
    [{ arrestObservedText: '' }, danger],
  ]) {
    const c = await serious(overrides);
    await adjudicatePrivateDefense(model(verdict), storage, c.caseId, c.targetUserId, 'statement');
    assert.equal(active(c), undefined, 'unverified indefinite requests cannot create a restriction');
  }
  for (const [ruleId, days] of [[spam, 7], ['police/no-od-drugs', 30]]) {
    const c = await serious({ ruleId });
    await adjudicatePrivateDefense(model({ ...danger, indefiniteBanRole: false, durationMinutes: 999999 }),
      storage, c.caseId, c.targetUserId, 'statement');
    assert.equal(active(c).expires_at_ms, now + days * 86400_000);
  }
  // Exercise the real role path against a local Discord fixture.
  process.env.POLITY_INTERNAL_CHANNEL_ID = 'ops';
  process.env.POLITY_BAN_SANCTION_ROLE_ID = 'isolate';
  const added = [], notices = [];
  const client = {
    guilds: { fetch: async () => ({ members: { fetch: async () => ({
      roles: { add: async id => added.push(id) },
    }) } }) },
    channels: { fetch: async id => id === 'ops' ? {
      guildId: 'g', isTextBased: () => true, isDMBased: () => false, send: async payload => notices.push(payload),
    } : null },
  };
  const local = model(danger);
  local.host.discord = { client };
  const liveLike = await serious();
  const result = await adjudicatePrivateDefense(local, storage, liveLike.caseId, liveLike.targetUserId, 'statement');
  assert.match(result.verdictReason, /終身隔離の理由/);
  assert.deepEqual(added, ['isolate']);
  assert.equal(notices.length, 1);
  assert.ok(!notices[0].content.includes(post), 'do not forward the evidence quote');
  assert.deepEqual(notices[0].allowedMentions, { parse: [] });
  process.env.POLITY_POLICE_DRY_RUN = 'true';
  const simulated = await serious();
  await adjudicatePrivateDefense(local, storage, simulated.caseId, simulated.targetUserId, 'statement');
  assert.equal(active(simulated), undefined);
  assert.equal(added.length, 1);
  assert.equal(notices.length, 1);
  process.env.POLITY_POLICE_DRY_RUN = 'false';

  const life = await serious();
  const short = await serious();
  const lifted = await serious();
  now += 86400_000;
  // Submit the finite case separately to make the test independent of scheduler order.
  storage.polityDb.prepare("UPDATE law_cases SET verdict_json = json_set(verdict_json, '$.defenseDeadlineMs', ?) WHERE case_id = ?")
    .run(now + 1000, short.caseId);
  assert.equal(await runDueDefaultTrials(model(danger), storage), 2);
  assert.equal(active(life).expires_at_ms, 0);
  assert.equal(active(lifted).expires_at_ms, 0);
  now += 1000;
  assert.equal(await runDueDefaultTrials(model({ ...danger, indefiniteBanRole: false, durationMinutes: 30 }), storage), 1);
  const deadline = active(short).expires_at_ms;
  await adjudicatePrivateDefense(model({ ...danger, durationMinutes: 9999 }), storage, short.caseId, short.targetUserId, 'appeal');
  assert.equal(active(short).expires_at_ms, deadline, 'a finite appeal cannot become indefinite');
  now += 40 * 86400_000;
  await expireDuePoliceSanctions(ctx, storage);
  assert.equal(active(life).expires_at_ms, 0);
  await adjudicatePrivateDefense(model({ guilty: false, reason: '取消' }), storage, life.caseId, life.targetUserId, 'appeal');
  assert.equal(active(life), undefined);
  await liftPoliceCaseSanctions(ctx, storage, { guildId: 'g', caseId: lifted.caseId, actorUserId: 'observer' });
  assert.equal(active(lifted), undefined);

  console.log('[PASS] proportionate limits, warning-only decisions, article scope, long restrictions, indefinite isolation and appeal');
} finally {
  storage.close();
}
