import assert from 'node:assert/strict';
import { PolityStorage } from '../host/physics/storage.ts';
import { activateConduct } from '../laws/conduct/effect.ts';
import { filePoliceCase, recordOngoingPoliceEvidence, TRIAL_DEFENSE_WINDOW_MS } from '../laws/police/cases.ts';
import { PoliceRuleEngine } from '../laws/police/rules.ts';

const storage = new PolityStorage({ polityDbPath: ':memory:', databaseDbPath: ':memory:', archiveDbPath: ':memory:' });
activateConduct(storage, 1, 'fixture-genesis');
const start = 1_800_000_000_000;
let now = start;
const ctx = { now: () => now, services: { get: () => undefined }, host: { discord: null }, log() {} };
const previousDryRun = process.env.POLITY_POLICE_DRY_RUN;
process.env.POLITY_POLICE_DRY_RUN = '1';
try {
  const engine = new PoliceRuleEngine();
  const message = (messageId, nowMs) => ({
    guildId: 'guild', channelId: 'general', messageId, authorId: 'user',
    content: 'gift https://dlscord.com/nitro-free', nowMs,
  });
  const single = engine.evaluate(message('m1', start));
  assert.equal(single?.arrestRecommended, false, 'single harmful post is removable but not detainable');
  const singleCase = await filePoliceCase(ctx, storage, {
    guildId: 'guild', ruleId: single.ruleId, targetUserId: 'user', channelId: 'general', messageId: 'm1',
    occurredAtMs: start, severity: single.severity, evidenceSummary: single.evidenceSummary, initialStatus: 'awaiting_defense',
    defenseDeadlineMs: start + TRIAL_DEFENSE_WINDOW_MS,
  });
  assert.equal(singleCase.status, 'awaiting_defense');

  now += 1_000;
  const continued = engine.evaluate(message('m2', now));
  assert.equal(continued?.deleteMessageRecommended, true);
  assert.equal(continued?.suppressCase, true, 'cooldown suppresses duplicate case creation');
  assert.equal(continued?.arrestRecommended, true, 'distinct same-rule continuation remains actionable during cooldown');
  const evidence = recordOngoingPoliceEvidence(ctx, storage, {
    guildId: 'guild', ruleId: continued.ruleId, targetUserId: 'user', channelId: 'general', messageId: 'm2', occurredAtMs: now,
    evidenceSummary: continued.evidenceSummary, arrestRecommended: continued.arrestRecommended,
    arrestReason: '同じ種類の投稿が別メッセージで続いている', arrestCriterionIndex: 2,
    arrestEvidence: 'gift https://dlscord.com/nitro-free', arrestObservedText: 'gift https://dlscord.com/nitro-free',
  });
  assert.equal(evidence?.caseId, singleCase.caseId);
  assert.match(evidence.evidenceSummary, /m2/);
  assert.equal(recordOngoingPoliceEvidence(ctx, storage, {
    guildId: 'guild', ruleId: continued.ruleId, targetUserId: 'user', channelId: 'general', messageId: 'm2', occurredAtMs: now,
    evidenceSummary: '重複イベント', arrestRecommended: true, arrestReason: 'duplicate',
  }), null, 'the same message cannot be appended twice');
  const row = storage.polityDb.prepare('SELECT verdict_json, created_at_ms FROM law_cases WHERE case_id = ?').get(singleCase.caseId);
  const verdict = JSON.parse(row.verdict_json);
  assert.equal(verdict.arrested, true);
  assert.equal(verdict.defenseDeadlineMs, start + TRIAL_DEFENSE_WINDOW_MS, 'continuation must not extend trial or detention deadline');
  assert.deepEqual(verdict.ongoingMessageIds, ['m2']);
  assert.equal(storage.polityDb.prepare('SELECT count(*) AS n FROM law_cases').get().n, 1, 'continuation reuses the pending case');

  storage.polityDb.prepare("UPDATE law_cases SET status = 'acquitted', verdict_json = '{}' WHERE case_id = ?").run(singleCase.caseId);
  const reportedAgain = await filePoliceCase(ctx, storage, {
    guildId: 'guild', targetUserId: 'user', ruleId: 'police/member-report', channelId: 'general',
    messageId: 'm2', occurredAtMs: now, severity: 'medium', evidenceSummary: 'later report',
  });
  assert.equal(reportedAgain.duplicate, true);
  assert.equal(reportedAgain.caseId, singleCase.caseId);
  assert.equal(reportedAgain.status, 'acquitted');

  const duplicate = new PoliceRuleEngine();
  duplicate.evaluate(message('same', start));
  assert.equal(duplicate.evaluate(message('same', start + 500))?.arrestRecommended, false, 'same message ID is not a distinct continuation');
} finally {
  storage.close();
  if (previousDryRun === undefined) delete process.env.POLITY_POLICE_DRY_RUN;
  else process.env.POLITY_POLICE_DRY_RUN = previousDryRun;
}
console.log('[PASS] ongoing harmful messages are deleted, deduplicated into pending evidence, and only distinct continuation supports temporary detention');
