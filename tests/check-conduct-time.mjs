import assert from 'node:assert/strict';
import { ChannelType, SnowflakeUtil } from 'discord.js';
import { PolityStorage } from '../host/physics/storage.ts';
import { activateConduct, effectiveDates, effectRule, eventTime, lawAtEvent } from '../laws/conduct/effect.ts';
import { buildRuleGuidePayload, ruleDetailsPanel } from '../laws/governance/rule-guide.ts';
import { renderRulesView } from '../worker/src/polity/views/rules.ts';
import { formatJst } from '../worker/src/polity/security.ts';
import { getStatuteById, publicRule } from '../laws/conduct/index.ts';
import { createPoliceLaw } from '../laws/police/index.ts';
import { investigateChannelReport, recordOngoingPoliceEvidence } from '../laws/police/cases.ts';
import { runPolicePatrol } from '../laws/police/patrol.ts';
import { resetRealtimeTriageState, triageRealtimeSignal } from '../laws/police/triage.ts';

const storage = new PolityStorage({ polityDbPath: ':memory:', databaseDbPath: ':memory:', archiveDbPath: ':memory:' });
const police = createPoliceLaw();
const guildId = 'g', channelId = 'c';
const start = 1_800_000_000_000;
let now = start, commit = 'initial', calls = 0, deletions = 0, nudges = 0;
const guild = { id: guildId, roles: { everyone: {} } };
const channel = { id: channelId, type: ChannelType.GuildText, guild, guildId,
  isTextBased: () => true, isDMBased: () => false, permissionsFor: () => ({ has: () => true }) };
const replies = [], audits = [];
const ctx = {
  now: () => now, log() {}, services: new Map(),
  host: { repoDir: process.cwd(), get activeCommit() { return commit; }, storage, discord: null,
    auditAppend: audit => audits.push(audit),
    canonicalAi: async request => { calls++; return answer(request); } },
};
const spam = 'anti-spam-harassment', other = 'no-od-drugs';
const law = getStatuteById(spam), elements = law.elements;
const file = (messageId, occurredAtMs, user, rule = spam) => police.api.fileCase({
  guildId, targetUserId: user, channelId, messageId, occurredAtMs, ruleId: 'police/' + rule,
  severity: 'medium', evidenceSummary: '合成事例', initialVerdictReason: '規範に該当', offense: 'other',
});
const row = id => storage.polityDb.prepare('SELECT * FROM law_cases WHERE message_id=?').get(id);
const meta = id => JSON.parse(row(id).verdict_json);
const tryCase = item => police.api.submitPrivateDefense(item.caseId, item.targetUserId, '合成の弁明');
const tool = (name, args) => ({ id: name, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const tools = (...toolCalls) => ({ text: '', finishReason: 'tool_calls', toolCalls });
const accused = (id, at, author = 'author-' + id) => ({ id, guild, guildId, channelId, channel,
  content: '合成のテスト投稿', author: { id: author, bot: false }, createdTimestamp: at,
  attachments: new Map(), delete: async () => { deletions++; } });
async function report(post) {
  now += 6001;
  await police.commands.find(c => c.name === 'このメッセージを通報').execute({
    targetMessage: post, guildId, guild, channelId, user: { id: 'reviewer' },
    deferReply: async () => {}, editReply: async p => replies.push(p.content),
  }, ctx);
  return replies.at(-1);
}
async function receive(post) {
  await police.onEvent({ type: 'messageCreate', message: { guildId, channelId, raw: post, id: post.id,
    content: post.content, createdAtMs: post.createdTimestamp, authorId: post.author.id } }, ctx);
}
const decision = statuteId => ({ text: JSON.stringify({
  guilty: true, statuteId, offense: 'other', severity: 'medium', durationMinutes: 9999, reason: '合成の違反理由',
}) });
let answer = () => decision(spam);
function hold(item, id) {
  storage.polityDb.prepare(
    "INSERT INTO law_sanctions (sanction_id,guild_id,case_id,target_user_id,kind,role_id,reason,expires_at_ms,status,created_at_ms,updated_at_ms) " +
    "VALUES (?,?,?,?,'role','hold','fixture',?,'active',?,?)",
  ).run(id, guildId, item.caseId, item.targetUserId, now + 60_000, now, now);
}
const oldMode = process.env.POLITY_POLICE_DRY_RUN;
try {
  process.env.POLITY_POLICE_DRY_RUN = 'false';
  const early = start - 1;
  const snowflake = SnowflakeUtil.generate({ timestamp: early }).toString();
  assert.equal(eventTime({ messageId: snowflake, occurredAtMs: now }, now), early);
  assert.equal(eventTime({ messageId: snowflake }, now), early);
  assert.equal(eventTime({ messageId: 'unknown' }, now), null);
  assert.equal(lawAtEvent(storage, { occurredAtMs: now }, spam, now), null);
  await police.onReconcile(ctx);
  const registered = lawAtEvent(storage, { occurredAtMs: now }, spam, now);
  assert.equal(registered.appliedLaw.effectiveAtMs, start);
  assert.equal(registered.appliedLaw.commit, 'initial');
  for (const [id, at] of [['earlier', early], [snowflake, now], ['unknown', undefined], ['future', now + 1]]) {
    await assert.rejects(file(id, at, 'user'), /投稿時/);
    assert.equal(row(id), undefined);
  }

  const outdated = accused('outdated', early);
  outdated.editedTimestamp = now;
  assert.equal(await report(outdated), effectRule.declined);
  assert.equal(await report(accused('no-date', undefined)), effectRule.declined);
  assert.equal(calls, 0, 'unverifiable evidence never reaches the model');
  const link = 'gift https://dlscord.com/nitro-free';
  await receive({ ...accused('old-scam', early, 'sender'), content: link });
  assert.equal(deletions, 0);
  assert.equal(row('old-scam'), undefined);
  assert.equal(audits.some(a => a.eventType === 'rule_case_filed'), false);
  await receive({ ...accused('new-scam', start, 'sender'), content: link });
  assert.equal(deletions, 1);
  assert.equal(meta('new-scam').arrested, false, 'no evidence from before the law is counted');
  assert.equal(meta('new-scam').occurredAtMs, start);

  now += 1000;
  commit = 'unrelated-release';
  await police.onReconcile(ctx);
  assert.deepEqual(lawAtEvent(storage, { occurredAtMs: start }, spam, now), registered);
  const pending = await file('pending', start, 'pending-user');
  const legacy = await file('legacy-unknown-article', start, 'legacy-user', 'member-report');
  const mislabel = await file('conflicting-article', start, 'another-user', other);
  hold(pending, 'temporary');
  assert.equal(police.api.hasActiveSanction(guildId, pending.targetUserId), true);
  await receive({ ...accused('before-restriction', start, pending.targetUserId), content: '古い非違反投稿' });
  assert.equal(deletions, 1, 'a subsequent role cannot delete an earlier post');
  now += 5000;
  const amendment = now;
  law.elements = [...elements, 'この時点で追加されたテスト条項'];
  commit = 'new-article-3';
  await police.onReconcile(ctx);
  assert.equal(lawAtEvent(storage, { occurredAtMs: amendment - 1 }, spam, now), null);
  assert.equal(lawAtEvent(storage, { occurredAtMs: amendment }, spam, now).appliedLaw.commit, commit);
  assert.equal(lawAtEvent(storage, { occurredAtMs: start }, other, now).appliedLaw.commit, 'initial');
  assert.equal(police.api.hasActiveSanction(guildId, pending.targetUserId), false);
  assert.equal(await police.api.restoreSanctionsOnJoin(guildId, pending.targetUserId), 0);
  await police.api.expireDueSanctions();
  assert.equal(storage.polityDb.prepare("SELECT status FROM law_sanctions WHERE sanction_id='temporary'").get().status, 'revoked');
  const dates = effectiveDates(storage);
  assert.equal(dates[spam], amendment);
  const details = ruleDetailsPanel(guildId, spam, true, storage).embeds[0].toJSON();
  assert.ok(details.fields.some(f => f.value.includes('<t:' + Math.floor(amendment / 1000) + ':F>')));
  assert.ok(buildRuleGuidePayload(guildId).description.includes(effectRule.text));
  const web = renderRulesView({ guildId, temporalRule: effectRule.text, rules: [{...publicRule(law), effectiveAtMs: dates[spam]}] });
  assert.ok(web.includes(effectRule.text) && web.includes(formatJst(amendment) + ' JST'));
  const before = calls;
  await tryCase(pending);
  assert.equal(row('pending').status, 'acquitted');
  assert.equal(meta('pending').reason, effectRule.dismissal);
  assert.equal(calls, before, 'a superseded charge is closed without trial inference');
  assert.equal(await report(accused('old-rule', amendment - 1)), effectRule.declined);
  assert.equal(row('old-rule'), undefined);
  answer = () => decision(undefined);
  assert.doesNotMatch(await report(accused('no-statute', amendment)), /裁判へ/);
  assert.equal(row('no-statute'), undefined, 'an unclassified new accusation has no authority');
  answer = () => decision(spam);
  await tryCase(mislabel);
  assert.equal(row('conflicting-article').status, 'acquitted');
  answer = () => decision(other);
  process.env.POLITY_POLICE_DRY_RUN = '1';
  await tryCase(legacy);
  assert.equal(row('legacy-unknown-article').status, 'sanctioned', 'an unrelated amendment cannot erase an eligible older charge');
  assert.equal(meta('legacy-unknown-article').appliedLaw.statuteId, other);
  process.env.POLITY_POLICE_DRY_RUN = 'false';
  assert.match(await report(accused('unrelated', start)), /裁判へ/);
  assert.equal(meta('unrelated').statuteId, other);
  assert.equal(meta('unrelated').appliedLaw.effectiveAtMs, start);

  const candidate = (id, createdAtMs) => ({ messageId: id, createdAtMs,
    authorId: 'author-' + id, authorName: '合成', content: 'テスト用の投稿', isReporter: false });
  answer = () => tools(
    ...['invalid', 'valid'].map(messageId => tool('report_violation',
      { messageId, statuteId: spam, reason: 'テスト用の違反', offense: 'other' })),
    tool('finish_investigation', { summary: '完了' }));
  const channelResult = await investigateChannelReport(ctx, storage, {
    guildId, channelId, reporterUserId: 'r', reportMessageText: '確認',
    candidates: [candidate('invalid', amendment - 1), candidate('valid', amendment)],
  });
  assert.equal(channelResult.inapplicable, true);
  assert.deepEqual(channelResult.findings.map(r => r.messageId), ['valid']);

  const archivePosts = [candidate('first-ever', early), candidate('old-patrol', amendment - 1), candidate('valid-patrol', amendment)]
    .map(m => ({ ...m, id: m.messageId, guildId, channelId }));
  ctx.services.set('society/archive', {
    getPublicMessagesAfter() { return archivePosts; }, getRecentPublicMessages() { return archivePosts; },
    getPublicMessagesAround() { return []; },
  });
  const patrolTurns = [tools(...archivePosts.map(m => tool('file_patrol_violation', {
    messageId: m.id, ruleId: 'police/' + spam, offense: 'other', severity: 'medium', reason: '違反の疑い',
  }))), tools(tool('finish_patrol', { summary: '完了' }))];
  answer = req => {
    assert.ok(!req.messages.filter(m => m.role === 'user').some(m => m.content.includes('first-ever')));
    return patrolTurns.shift();
  };
  const patrol = await runPolicePatrol(ctx, storage, guildId, { force: true });
  assert.equal(patrol.casesFiled, 1, JSON.stringify(patrol));
  assert.equal(row('first-ever'), undefined);
  assert.equal(row('old-patrol'), undefined);
  assert.equal(meta('valid-patrol').occurredAtMs, amendment);
  assert.equal(recordOngoingPoliceEvidence(ctx, storage, {
    ruleId: 'police/' + spam, channelId, guildId, targetUserId: 'author-valid-patrol',
    messageId: 'continued', occurredAtMs: amendment - 1, arrestRecommended: true, evidenceSummary: '古い発言',
  }), null);
  assert.equal(meta('valid-patrol').ongoingMessageIds, undefined);

  // These sentencing fixtures need a verifiable source, independently of the patrol feed.
  const trialPosts = new Map();
  ctx.services.get('society/archive').getPublicMessagesAround = (_guildId, id) =>
    trialPosts.has(id) ? [trialPosts.get(id)] : [];
  const trialPost = (id, at, authorId) => {
    trialPosts.set(id, { id, guildId, channelId, authorId, createdAtMs: at, content: '合成事例' });
    return file(id, at, authorId);
  };

  // Filing later cannot import a judgment that did not yet exist at the time of the post.
  process.env.POLITY_POLICE_DRY_RUN = '1';
  answer = () => decision(spam);
  const first = await trialPost('first', amendment + 2, 'repeat-user');
  now += 100;
  await tryCase(first);
  assert.equal(meta('first').recommendedDurationMinutes, 60);
  now += 100;
  const delayed = await trialPost('delayed', amendment + 1, 'repeat-user');
  await tryCase(delayed);
  assert.equal(meta('delayed').recommendedDurationMinutes, 60);
  assert.equal(meta('delayed').occurredAtMs, amendment + 1);
  now += 100;
  const repeat = await trialPost('repeat', now, 'repeat-user');
  await tryCase(repeat);
  assert.equal(meta('repeat').recommendedDurationMinutes, 180);

  hold(first, 'final');
  const changing = await trialPost('in-flight', now, 'in-flight');
  answer = () => {
    now += 1;
    law.elements = [...elements, '審理中に別の改正が施行された'];
    activateConduct(storage, now, 'during-review');
    return decision(spam);
  };
  await tryCase(changing);
  assert.equal(row('in-flight').status, 'acquitted');
  assert.equal(meta('in-flight').reason, effectRule.dismissal);
  const denied = await police.api.applySanction({ guildId, targetUserId: repeat.targetUserId, caseId: repeat.caseId,
    durationMs: 60_000, kind: 'role', sanctionTier: 'mute', reason: '再執行テスト' });
  assert.equal(denied.status, 'failed');
  await police.api.expireDueSanctions();
  assert.equal(police.api.hasActiveSanction(guildId, 'repeat-user'), true, 'a subsequent amendment does not silently pardon a final ruling');
  storage.polityDb.prepare("UPDATE law_cases SET verdict_json=json_set(verdict_json,'$.appliedLaw.effectiveAtMs',?) WHERE case_id=?")
    .run(now, first.caseId);
  assert.equal(police.api.hasActiveSanction(guildId, 'repeat-user'), false, 'a record proving the post predates the applied rule cannot authorize a role');
  await police.api.expireDueSanctions();
  assert.equal(storage.polityDb.prepare("SELECT status FROM law_sanctions WHERE sanction_id='final'").get().status, 'revoked');

  // A decision arriving after an amendment cannot trigger a nudge or delete.
  resetRealtimeTriageState();
  const aiLaw = getStatuteById('ai-safety');
  const priorElements = aiLaw.elements;
  process.env.POLITY_POLICE_DRY_RUN = 'false';
  try {
    const input = { guildId, channelId, authorId: 'signal-author', messageId: 'signal', occurredAtMs: now, content: '合成事例',
      signal: { signalKind: 'ai-injection', statuteId: 'ai-safety', confidence: 'high', summary: 'test', matchedCues: [] },
      rawMessage: { reply: async () => nudges++, delete: async () => deletions++ }, api: police.api };
    answer = () => {
      now += 10;
      aiLaw.elements = [...priorElements, '新しい要件'];
      activateConduct(storage, now, 'changed-during-triage');
      return tools(tool('decide_realtime_triage', { decision: 'soft_nudge', severity: 'low',
        reason: '要確認', offense: 'other', nudgeMessage: '通知' }));
    };
    assert.equal((await triageRealtimeSignal(ctx, storage, input)).reason, 'law_not_in_force');
    const callCount = calls;
    resetRealtimeTriageState();
    assert.equal((await triageRealtimeSignal(ctx, storage, input)).reason, 'law_not_in_force');
    assert.equal(calls, callCount);
    assert.equal(nudges, 0);
    assert.equal(deletions, 1);
  } finally { aiLaw.elements = priorElements; }

  // Reinstating an earlier definition does not reopen the old interval.
  now += 100;
  law.elements = elements;
  activateConduct(storage, now, 'reinstatement');
  assert.equal(lawAtEvent(storage, { occurredAtMs: start }, spam, now), null);
  assert.equal(lawAtEvent(storage, { occurredAtMs: now }, spam, now).appliedLaw.effectiveAtMs, now);
  console.log('[PASS] effective dates by statute, original posts, reports, patrol, triage, trial races, sanctions and prior judgments');
} finally {
  law.elements = elements;
  if (oldMode == null) delete process.env.POLITY_POLICE_DRY_RUN;
  else process.env.POLITY_POLICE_DRY_RUN = oldMode;
  storage.close();
}
