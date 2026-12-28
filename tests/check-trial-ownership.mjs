import './native-storage.mjs';
import assert from 'node:assert/strict';
import { PolityStorage } from '../host/physics/storage.ts';
import { activateConduct } from '../laws/conduct/effect.ts';
import {
  adjudicatePrivateDefense,
  applyPoliceSanction,
  expireDuePoliceSanctions,
  filePoliceCase,
  liftPoliceCaseSanctions,
  runDueDefaultTrials,
} from '../laws/police/cases.ts';

const storage = new PolityStorage({ polityDbPath: ':memory:', databaseDbPath: ':memory:', archiveDbPath: ':memory:' });
activateConduct(storage, 1, 'fixture-genesis');
let now = 1_800_000_000_000;
const auditEvents = [];
const baseCtx = {
  now: () => now,
  services: { get: () => undefined },
  host: { discord: null, auditAppend(event) { auditEvents.push(event); } },
  log() {},
};
const pending = [];
const aiCtx = {
  ...baseCtx,
  host: {
    ...baseCtx.host,
    canonicalAi: (input) => new Promise((resolve, reject) => pending.push({ input, resolve, reject })),
  },
};
const makeCase = (opts = {}) => filePoliceCase(baseCtx, storage, {
  guildId: 'g', targetUserId: 'person', ruleId: 'police/short-burst-flood', severity: 'medium',
  occurredAtMs: now, evidenceSummary: 'trial ownership fixture', ...opts,
});
const row = (caseId) => storage.polityDb.prepare('SELECT * FROM law_cases WHERE case_id = ?').get(caseId);
const verdict = (caseId) => JSON.parse(row(caseId).verdict_json ?? '{}');
const aiResult = (guilty, reason = 'fixture judgment') => ({
  text: JSON.stringify({ guilty, reason, durationMinutes: 30 }), finishReason: 'stop', toolCalls: [],
  usage: { promptTokens: 1, completionTokens: 1, cachedTokens: 0, estimatedUsd: 0 },
});

try {
  // Persist the defense before starting the deferred model request. A stale claim is
  // recovered as retryable work, and the retry immediately uses the saved defense.
  const savedDefenseCase = await makeCase();
  const originalSubmit = adjudicatePrivateDefense(aiCtx, storage, savedDefenseCase.caseId, 'person', '保存済みの弁明');
  assert.equal(pending.length, 1, 'the first submission should start exactly one model request');
  assert.equal(row(savedDefenseCase.caseId).defense_text, '保存済みの弁明', 'defense must be durable before AI awaits');
  assert.equal(row(savedDefenseCase.caseId).status, 'adjudicating');

  now += 5 * 60_000 + 1;
  const expiryCallsBeforeRecovery = pending.length;
  await expireDuePoliceSanctions(baseCtx, storage);
  assert.equal(pending.length, expiryCallsBeforeRecovery, 'expiry/recovery must not run the trial itself');
  assert.equal(row(savedDefenseCase.caseId).status, 'awaiting_defense');
  assert.equal(verdict(savedDefenseCase.caseId).trialPending, true, 'stale adjudication should become pending retry');
  assert.equal(verdict(savedDefenseCase.caseId).trialRetryAtMs, now, 'recovered retry should be due immediately');

  const beforeManualReplacement = pending.length;
  assert.equal(await adjudicatePrivateDefense(aiCtx, storage, savedDefenseCase.caseId, 'person', '後から差し替える弁明'), null);
  assert.equal(pending.length, beforeManualReplacement, 'a pending retry cannot be replaced by another manual submission');
  assert.equal(row(savedDefenseCase.caseId).defense_text, '保存済みの弁明');
  const recoveredRetry = runDueDefaultTrials(aiCtx, storage);
  assert.equal(pending.length, beforeManualReplacement + 1);
  assert.match(pending.at(-1).input.messages.at(-1).content, /保存済みの弁明/);
  assert.doesNotMatch(pending.at(-1).input.messages.at(-1).content, /後から差し替える弁明/);
  pending.at(-1).resolve(aiResult(false, 'retry judgment'));
  assert.equal(await recoveredRetry, 1, 'the recovered trial can finish from its own retry result');
  pending[0].resolve(aiResult(true, 'late first-attempt result'));
  assert.equal(await originalSubmit, null, 'the first request loses ownership after stale recovery');
  assert.equal(row(savedDefenseCase.caseId).status, 'acquitted');
  assert.equal(verdict(savedDefenseCase.caseId).reason, 'retry judgment');

  const lateFailureCase = await makeCase();
  const lateFailureIndex = pending.length;
  const staleFailure = adjudicatePrivateDefense(aiCtx, storage, lateFailureCase.caseId, 'person', '失敗待ちの弁明');
  now += 5 * 60_000 + 1;
  await expireDuePoliceSanctions(baseCtx, storage);
  const retryAfterFailure = runDueDefaultTrials(aiCtx, storage);
  pending.at(-1).resolve(aiResult(false, 'retry survives late failure'));
  assert.equal(await retryAfterFailure, 1);
  const completedBeforeFailure = { status: row(lateFailureCase.caseId).status, verdict: row(lateFailureCase.caseId).verdict_json };
  const auditsBeforeFailure = auditEvents.length;
  pending[lateFailureIndex].reject(new Error('old request failed late'));
  assert.equal(await staleFailure, null);
  assert.equal(row(lateFailureCase.caseId).status, completedBeforeFailure.status);
  assert.equal(row(lateFailureCase.caseId).verdict_json, completedBeforeFailure.verdict);
  assert.equal(auditEvents.length, auditsBeforeFailure, 'late failure must not emit a second decision');

  // A manual lift owns the case after it changes the case to revoked. The old model
  // response must not replace that state, add a sanction, or emit trial side effects.
  const liftedCase = await makeCase();
  const liftRequestStart = pending.length;
  const inFlightLifted = adjudicatePrivateDefense(aiCtx, storage, liftedCase.caseId, 'person', '弁明中に解除');
  assert.equal(pending.length, liftRequestStart + 1);
  storage.polityDb.prepare(`INSERT INTO law_sanctions
    (sanction_id, guild_id, case_id, target_user_id, kind, role_id, reason, expires_at_ms, status, created_at_ms, updated_at_ms)
    VALUES (?, ?, ?, ?, 'role', 'fixture-role', 'fixture', 0, 'active', ?, ?)`)
    .run('lift-in-flight', 'g', liftedCase.caseId, 'person', now, now);
  const lift = await liftPoliceCaseSanctions(baseCtx, storage, {
    guildId: 'g', caseId: liftedCase.caseId, actorUserId: 'observer', reason: 'manual lift while trial is running',
  });
  assert.deepEqual(lift, { lifted: true, revokedCount: 1 });
  assert.equal(row(liftedCase.caseId).status, 'revoked');
  const auditBeforeLateResult = auditEvents.length;
  pending.at(-1).resolve(aiResult(true, 'late guilty result'));
  assert.equal(await inFlightLifted, null, 'a stale result after manual lift is discarded');
  assert.equal(row(liftedCase.caseId).status, 'revoked');
  assert.equal(storage.polityDb.prepare("SELECT COUNT(*) AS n FROM law_sanctions WHERE case_id = ? AND status = 'active'").get(liftedCase.caseId).n, 0);
  assert.equal(storage.polityDb.prepare('SELECT COUNT(*) AS n FROM law_sanctions WHERE case_id = ?').get(liftedCase.caseId).n, 1,
    'late success must not create another sanction');
  const auditAfterLateResult = auditEvents.length;
  assert.equal(auditAfterLateResult, auditBeforeLateResult, 'late result must not emit adjudication side effects');

  // An appeal claim recovers to sanctioned and retries as an appeal, preserving its
  // submitted statement and appeal metadata.
  const appealCase = await makeCase({ initialStatus: 'sanctioned', initialVerdictReason: 'original conviction' });
  storage.polityDb.prepare('UPDATE law_cases SET defense_text = ? WHERE case_id = ?').run('保存済みの異議', appealCase.caseId);
  const appealMeta = { ...verdict(appealCase.caseId), appealed: true };
  storage.polityDb.prepare('UPDATE law_cases SET verdict_json = ?, status = ?, updated_at_ms = ? WHERE case_id = ?')
    .run(JSON.stringify(appealMeta), 'adjudicating', now - 5 * 60_000 - 1, appealCase.caseId);
  await expireDuePoliceSanctions(baseCtx, storage);
  assert.equal(row(appealCase.caseId).status, 'sanctioned');
  assert.equal(verdict(appealCase.caseId).appealed, true);
  assert.equal(verdict(appealCase.caseId).trialPending, true);
  const appealRequestCount = pending.length;
  const appealRetry = runDueDefaultTrials(aiCtx, storage);
  assert.equal(pending.length, appealRequestCount + 1);
  assert.match(pending.at(-1).input.messages.at(-1).content, /保存済みの異議/);
  pending.at(-1).resolve(aiResult(false, 'appeal accepted'));
  assert.equal(await appealRetry, 1);
  assert.equal(row(appealCase.caseId).status, 'acquitted');
  assert.equal(verdict(appealCase.caseId).appealed, true, 'the completed retry must remain an appeal decision');

  // Simultaneous manual submissions still have a single atomic adjudication owner.
  const raceCase = await makeCase();
  const raceStart = pending.length;
  const first = adjudicatePrivateDefense(aiCtx, storage, raceCase.caseId, 'person', '先着の弁明');
  const second = await adjudicatePrivateDefense(aiCtx, storage, raceCase.caseId, 'person', '同時の別弁明');
  assert.equal(second, null);
  assert.equal(pending.length, raceStart + 1, 'simultaneous submit should create one model decision');
  assert.equal(row(raceCase.caseId).defense_text, '先着の弁明');
  pending.at(-1).reject(new Error('late provider failure'));
  assert.equal(await first, null);
  assert.equal(row(raceCase.caseId).defense_text, '先着の弁明', 'late failure must retain the accepted defense');

  // Expiring a timed sanction is independent of default-trial scheduling.
  storage.polityDb.prepare(`INSERT INTO law_sanctions
    (sanction_id, guild_id, case_id, target_user_id, kind, role_id, reason, expires_at_ms, status, created_at_ms, updated_at_ms)
    VALUES ('overdue-fixture', 'g', ?, 'person', 'role', 'fixture-role', 'fixture', ?, 'active', ?, ?)`)
    .run(appealCase.caseId, now - 1, now - 100, now - 100);
  const decisionCountBeforeExpiry = pending.length;
  await expireDuePoliceSanctions(baseCtx, storage);
  assert.equal(pending.length, decisionCountBeforeExpiry, 'sanction expiry must not implicitly request an AI trial');
  assert.equal(storage.polityDb.prepare("SELECT status FROM law_sanctions WHERE sanction_id = 'overdue-fixture'").get().status, 'expired');

  // Discord can acknowledge an old role addition after the observer has lifted the case.
  process.env.POLITY_POLICE_DRY_RUN = 'false';
  const delayed = await makeCase({ initialStatus: 'sanctioned' });
  const added = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const removed = [];
  let additions = 0;
  const member = { roles: {
    async add(id) { additions++; added.resolve(id); await resume.promise; },
    async remove(id) { removed.push(id); },
  } };
  const client = { guilds: { fetch: async () => ({ members: { fetch: async () => member } }) } };
  const discordCtx = { ...baseCtx, host: { ...baseCtx.host, discord: { client } } };
  const input = {
    caseId: delayed.caseId, guildId: 'g', targetUserId: 'person', kind: 'role',
    sanctionTier: 'mute', roleId: 'delayed-mute', reason: 'test', durationMs: 1_800_000,
  };
  const applying = applyPoliceSanction(discordCtx, storage, input);
  const repeated = applyPoliceSanction(discordCtx, storage, input);
  assert.equal(await Promise.race([added.promise, applying]), 'delayed-mute');
  await liftPoliceCaseSanctions(baseCtx, storage, { guildId: 'g', caseId: delayed.caseId, actorUserId: 'observer' });
  resume.resolve();
  assert.equal((await applying).status, 'revoked');
  assert.equal((await repeated).status, 'revoked');
  assert.equal(additions, 1);
  assert.deepEqual(removed, ['delayed-mute']);
  assert.equal(storage.polityDb.prepare('SELECT COUNT(*) AS n FROM law_sanctions WHERE case_id = ?').get(delayed.caseId).n, 0);

  // Even the minimum duration must not round the last seconds of an appeal up to a minute.
  const nearlyDone = await makeCase({ initialStatus: 'sanctioned' });
  const sentence = { ...input, caseId: nearlyDone.caseId };
  const firstSentence = await applyPoliceSanction(baseCtx, storage, sentence);
  assert.equal(firstSentence.status, 'active');
  assert.equal((await applyPoliceSanction(baseCtx, storage, sentence)).sanctionId, firstSentence.sanctionId);
  now = firstSentence.expiresAtMs - 5_000;
  const appeal = adjudicatePrivateDefense(aiCtx, storage, nearlyDone.caseId, 'person', '残り時間の確認');
  pending.at(-1).resolve(aiResult(true));
  assert.equal((await appeal)?.status, 'sanctioned');
  assert.equal(storage.polityDb.prepare("SELECT expires_at_ms FROM law_sanctions WHERE case_id = ? AND status = 'active'")
    .get(nearlyDone.caseId)?.expires_at_ms, firstSentence.expiresAtMs);

  console.log('[PASS] trial claims persist defenses, recover to explicit retry, and discard stale completions');
} finally {
  storage.close();
}
