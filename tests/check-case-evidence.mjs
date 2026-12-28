import assert from 'node:assert/strict';
import { pendingTrialNotice } from '../laws/police/case-picker.ts';
import { PolityStorage } from '../host/physics/storage.ts';
import { activateConduct } from '../laws/conduct/effect.ts';
import { adjudicatePrivateDefense, filePoliceCase, runDueDefaultTrials, TRIAL_DEFENSE_WINDOW_MS } from '../laws/police/cases.ts';
import { readAnchoredPublicMessageContext } from '../laws/police/procedure.ts';

const messages = [
  { id: 'parent', guildId: 'g', channelId: 'c', authorId: 'a', content: '質問の文脈', createdAtMs: 1_700_000_000_000 },
  { id: 'anchor', guildId: 'g', channelId: 'c', authorId: 'person', content: '対象投稿', createdAtMs: 1_700_000_001_000, replyToMessageId: 'parent' },
  { id: 'after', guildId: 'g', channelId: 'c', authorId: 'c', content: '訂正', createdAtMs: 1_700_000_002_000 },
];
let call;
const ctx = (archive) => ({ services: { get: (key) => key === 'society/archive' ? archive : undefined } });
const archive = {
  getPublicMessagesAround(guildId, messageId, options) {
    call = { guildId, messageId, options };
    return messages;
  },
  getRecentPublicMessages() { throw new Error('must not substitute recent messages'); },
};

const found = readAnchoredPublicMessageContext(ctx(archive), 'g', 'anchor');
assert.equal(found.status, 'available');
assert.equal(found.messages.find((message) => message.isAnchor).id, 'anchor');
assert.equal(found.messages[1].replyToMessageId, 'parent');
assert.equal(call.messageId, 'anchor');
assert.equal(call.options.includeReplyParent, true);
assert.equal(call.options.before, 5);
assert.equal(call.options.after, 5);

const absentAnchor = readAnchoredPublicMessageContext(ctx({
  getPublicMessagesAround: () => [messages[0], messages[2]],
}), 'g', 'anchor');
assert.deepEqual(absentAnchor, { status: 'anchor_missing', anchorId: 'anchor', messages: [] });
assert.deepEqual(
  readAnchoredPublicMessageContext(ctx({}), 'g', 'anchor'),
  { status: 'unavailable', anchorId: 'anchor', messages: [] },
);
assert.deepEqual(
  readAnchoredPublicMessageContext(ctx(archive), 'g', null),
  { status: 'anchor_missing', anchorId: null, messages: [] },
);

const storage = new PolityStorage({ polityDbPath: ':memory:', databaseDbPath: ':memory:', archiveDbPath: ':memory:' });
activateConduct(storage, 1, 'fixture-genesis');
const start = 1_800_000_000_000;
let now = start;
let lastAiInput = '';
const caseCtx = {
  now: () => now,
  services: { get: () => undefined },
  host: { discord: null, canonicalAi: async (input) => { lastAiInput = JSON.stringify(input); throw new Error('temporary provider failure'); } },
  log() {},
};
try {
  const pendingCase = await filePoliceCase(caseCtx, storage, {
    guildId: 'g', targetUserId: 'person', ruleId: 'police/short-burst-flood', severity: 'medium',
    channelId: 'c', messageId: 'anchor', occurredAtMs: messages[1].createdAtMs, evidenceSummary: 'saved evidence',
  });
  const outcome = await adjudicatePrivateDefense(caseCtx, storage, pendingCase.caseId, 'person', '弁明を保持してください');
  assert.equal(outcome, null);
  const row = storage.polityDb.prepare('SELECT status, defense_text, verdict_json FROM law_cases WHERE case_id = ?').get(pendingCase.caseId);
  assert.equal(row.status, 'awaiting_defense');
  assert.equal(row.defense_text, '弁明を保持してください');
  const retry = JSON.parse(row.verdict_json);
  assert.equal(retry.trialPending, true);
  assert.equal(retry.trialRetryCount, 1);
  assert.equal(retry.trialRetryAtMs, start + 60_000);
  assert.equal(retry.defenseDeadlineMs, start + TRIAL_DEFENSE_WINDOW_MS);
  now += 60_000;
  assert.equal(await runDueDefaultTrials(caseCtx, storage), 0);
  assert.match(lastAiInput, /弁明を保持してください/);
  const retried = JSON.parse(storage.polityDb.prepare('SELECT verdict_json FROM law_cases WHERE case_id = ?').get(pendingCase.caseId).verdict_json);
  assert.equal(retried.trialRetryCount, 2);
  assert.equal(retried.defenseDeadlineMs, start + TRIAL_DEFENSE_WINDOW_MS);
  assert.match(pendingTrialNotice(storage, pendingCase.caseId, 'person'), /再提出は不要/);
  assert.equal(pendingTrialNotice(storage, pendingCase.caseId, 'other'), null);
  assert.equal(await adjudicatePrivateDefense(caseCtx, storage, pendingCase.caseId, 'person', '二重送信'), null);
  now = retried.trialRetryAtMs;
  caseCtx.services.get = key => key === 'society/archive' ? archive : undefined;
  caseCtx.host.canonicalAi = async req => {
    lastAiInput = req.messages[1].content;
    return {text:JSON.stringify({guilty:false,reason:'会話と弁明を確認'}),finishReason:'stop',toolCalls:[]};
  };
  assert.equal(await runDueDefaultTrials(caseCtx, storage), 1);
  assert.match(lastAiInput, /弁明を保持してください/);
  assert.match(lastAiInput, /質問の文脈/);
  assert.match(lastAiInput, /訂正/);
  assert.doesNotMatch(lastAiInput, /欠席裁判|二重送信/);
  assert.equal(pendingTrialNotice(storage, pendingCase.caseId, 'person'), null);
  assert.equal(await runDueDefaultTrials(caseCtx, storage), 0);
  assert.equal(storage.polityDb.prepare('SELECT status FROM law_cases WHERE case_id=?').get(pendingCase.caseId).status, 'acquitted');
} finally {
  storage.close();
}
console.log('[PASS] case evidence stays anchored and includes reply context without substitution');
