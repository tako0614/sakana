import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ChannelType, MessageType, MessageFlags } from 'discord.js';
import { PolityStorage } from '../host/physics/storage.ts';
import { complaintRule, assessCharge, independentArticle, complaintForCase } from '../laws/conduct/complaints.ts';
import { TRIAL_DEFENSE_WINDOW_MS } from '../laws/conduct/procedure.ts';
import { createPoliceLaw } from '../laws/police/index.ts';
import { buildRuleGuidePayload } from '../laws/governance/rule-guide.ts';

const storage = new PolityStorage({ polityDbPath: ':memory:', archiveDbPath: ':memory:', databaseDbPath: ':memory:' });
const police = createPoliceLaw();
const guildId = 'g', channelId = '111111111111111111';
const accused = '222222222222222222', recipient = '333333333333333333', outsider = '444444444444444444';
const guild = { id: guildId, roles: { everyone: {} }, members: { fetch: async id => ({ user: { id, bot: false } }) } };
const posts = new Map(), replies = [], audits = [];
let visible = true, investigations = 0, trials = 0, lastButton, nextId = 0;
function capture(payload) {
  replies.push(payload.content);
  lastButton = payload.components?.[0]?.toJSON().components[0];
}
let now = 1_800_000_000_000, deleted = 0, article = '231';
const channel = { id: channelId, type: ChannelType.GuildText, guild, guildId, isTextBased: () => true,
  isDMBased: () => false, permissionsFor: () => ({ has: () => visible }),
  messages: { fetch: async id => typeof id === 'string' ? posts.get(id) : id.message ? posts.get(id.message) : posts } };
function post(id, mentions = [recipient], extra = {}) {
  const msg = { id, type: MessageType.Default, channel, channelId, guild, guildId,
    content: mentions.map(uid => '<@' + uid + '>').join(' ') + ' 架空の投稿', createdTimestamp: now,
    author: { id: accused, bot: false }, attachments: new Map(), mentions: { users: new Map(mentions.map(uid => [uid, { id: uid }])) },
    delete: async () => { deleted++; }, ...extra };
  posts.set(id, msg);
  return msg;
}
const charge = { guilty: true, offense: 'insult', severity: 'medium', reason: '刑法第231条の侮辱',
  arrestNeeded: true, arrestRuleId: 'japan-law-compliance', arrestCriterionIndex: 1, arrestEvidence: '架空の投稿',
  confirmedComplaint: true, complaint: { caseId: 'forged' } };
let initial = charge;
let verdict = { ...charge, statuteId: complaintRule.statuteId, durationMinutes: 0 };
const call = (name, args) => ({ text: '', toolCalls: [{ type: 'function', id: 'call-' + name,
  function: { name, arguments: JSON.stringify(args) } }] });
const ctx = { now: () => now, log() {}, services: new Map(), host: {
  repoDir: process.cwd(), storage, discord: null, auditAppend: item => audits.push(item),
  japanLaw: { async readLawArticle() {
    return { source: 'e-gov-v2', matchedBy: 'article', lawTitle: '刑法',
      articles: [{ articleTitle: '第' + article + '条', text: '架空のテスト条文' }] };
  } },
  async canonicalAi(req) {
    if (req.role === 'report_initial_adjudication') {
      investigations++;
      return typeof initial === 'function' ? initial(req) : { text: JSON.stringify(initial) };
    }
    trials++;
    assert.equal(req.role, 'case_adjudication');
    if (!req.messages.some(m => m.role === 'tool')) return call('read_japan_law_article', { lawIdOrTitle: '刑法', article });
    return call('deliver_trial_verdict', verdict);
  },
} };
const row = id => storage.polityDb.prepare('SELECT * FROM law_cases WHERE message_id=?').get(id);
const meta = id => JSON.parse(row(id).verdict_json);
const report = async (msg, authorId, text = '@通報', anchored = true) => {
  now += 61_000;
  const raw = { id: 'report-' + now, guild, channel, createdTimestamp: now, reply: async p => capture(p) };
  await police.onEvent({ type: 'messageCreate', message: { id: raw.id, raw, guildId, channelId,
    authorId, content: text, referenceMessageId: anchored ? msg.id : null } }, ctx);
  return replies.at(-1);
};
const byMenu = async (msg, authorId) => {
  now += 61_000;
  const command = police.commands.find(c => c.name === 'このメッセージを通報');
  await command.execute({ guild, guildId, channelId, user: { id: authorId }, targetMessage: msg,
    deferReply: async p => assert.equal(p.flags, MessageFlags.Ephemeral), editReply: async p => capture(p), reply: async p => capture(p) }, ctx);
  return replies.at(-1);
};
const click = async (customId, actor = recipient, extra = {}) => {
  let deferred = false;
  const raw = { id: 'request-' + ++nextId, guild, guildId, channelId, channel, customId, user: { id: actor, bot: false },
    deferReply: async payload => { assert.equal(payload.flags, MessageFlags.Ephemeral); deferred = true; },
    editReply: async p => { assert.equal(deferred, true); capture(p); }, ...extra };
  await police.onEvent({ type: 'interaction', kind: 'button', raw }, ctx);
  assert.equal(deferred, true);
  return replies.at(-1);
};
const file = extra => police.api.fileCase({ guildId, channelId, targetUserId: accused,
  ruleId: 'police/member-report', evidenceSummary: 'テストの通報', severity: 'medium', occurredAtMs: now, ...extra });
const oldRunMode = process.env.POLITY_POLICE_DRY_RUN;
try {
  process.env.POLITY_POLICE_DRY_RUN = '1';
  await police.onReconcile(ctx);
  assert.ok(buildRuleGuidePayload(guildId).description.includes(complaintRule.publicRule));
  for (const file of ['index', 'report-intake', 'cases', 'patrol', 'triage', 'api', 'investigation', 'trial', 'sanctions']) {
    const src = readFileSync(new URL('../laws/police/' + file + '.ts', import.meta.url), 'utf8');
    assert.doesNotMatch(src, /侮辱|名誉毀損|insult|defamation|刑法第?23[01]条/iu, file + ' must rely on the statute');
  }
  for (const ref of ['刑法 第２３１条', '刑法第二百三十一条', '刑法第230条', '刑法第二百三十条', '刑法第230条の2', '刑法第232条']) {
    assert.equal(independentArticle(ref), false, ref);
  }
  assert.ok(independentArticle('民法第231条'));
  assert.ok(independentArticle('刑法第222条'));
  for (const reason of ['侮辱罪', '名誉を毀損', '名誉き損罪', '刑法 第２３０条', '刑法第二百三十一条',
      '第231条違反', '第二百三十条による', '刑法第222条の脅迫ではなく刑法第231条の侮辱']) {
    assert.ok(assessCharge({ reason, offense: 'other' }).needsComplaint, reason);
  }

  for (const reason of ['民法第231条違反', '刑事訴訟法第230条', '刑法第231条の侮辱ではなく、刑法第222条の脅迫が成立',
      '名誉毀損とは別に、集団で攻撃した']) {
    assert.equal(assessCharge({ reason, offense: 'other' }).needsComplaint, false, reason);
  }

  // A bystander's report may sort independent harms, but cannot open a complaint
  // or publish a button. The addressed member must report the selected post.
  const directed = post('directed');
  assert.match(await report(directed, outsider), /第三者.*親告/);
  assert.equal(investigations, 1);
  assert.equal(row(directed.id), undefined);
  assert.equal(lastButton, undefined);
  assert.match(await report(directed, recipient), /本人からの通報/);
  assert.equal(row(directed.id), undefined);
  assert.ok(replies.at(-1).includes('discord.com/channels/' + guildId + '/' + channelId + '/' + directed.id));
  assert.equal(lastButton.label, complaintRule.action);
  const action = lastButton.custom_id;
  assert.ok(action.length <= 100 && !action.includes(recipient) && !action.includes(outsider));
  assert.match(await click(action, outsider), /確認できない/);
  assert.equal(investigations, 2);
  assert.equal(row(directed.id), undefined);
  assert.equal(audits.some(a => a.eventType === 'rule_case_filed'), false);
  const legacyButton = 'polity:police:claim:' + guildId + ':' + channelId + ':' + directed.id + ':' + (directed.editedTimestamp ?? 0);
  assert.match(await click(legacyButton, recipient), /確認できない/);
  assert.equal(investigations, 2);
  assert.equal(row(directed.id), undefined);
  assert.match(await click(action), /裁判へ/);
  assert.equal(row(directed.id).status, 'awaiting_defense');
  const receipt = meta(directed.id).complaint;
  assert.equal(receipt.caseId, row(directed.id).case_id);
  assert.equal(receipt.requestId, 'request-' + nextId);
  assert.deepEqual(complaintForCase(row(directed.id), receipt), receipt);
  for (const key of ['guildId', 'channelId', 'caseId', 'messageId', 'targetUserId', 'ruleId']) {
    assert.equal(complaintForCase(row(directed.id), { ...receipt, [key]: 'other' }), undefined);
  }
  assert.equal(meta(directed.id).arrested, false);
  assert.equal((await police.api.applySanction({ guildId, caseId: receipt.caseId, targetUserId: accused,
    kind: 'role', sanctionTier: 'arrest', reason: 'test', durationMs: 60_000 })).status, 'failed');
  assert.equal(JSON.stringify(receipt).includes(outsider), false);
  assert.equal(JSON.stringify(receipt).includes(recipient), false);
  assert.match(await byMenu(directed, recipient), /すでに/);

  // An official article is still required; a complaint alone never convicts.
  now += TRIAL_DEFENSE_WINDOW_MS + 1;
  await police.api.runDueDefaultTrials();
  assert.equal(row(directed.id).status, 'sanctioned', row(directed.id).verdict_json);
  assert.equal(meta(directed.id).warningOnly, true);
  assert.deepEqual(meta(directed.id).complaint, receipt);
  await police.api.submitPrivateDefense(receipt.caseId, accused, '再審をお願いします');
  assert.equal(meta(directed.id).appealed, true);
  assert.deepEqual(meta(directed.id).complaint, receipt);

  // Even the affected member's own report is not yet a request for a public trial.
  const parent = post('parent', [], { author: { id: recipient, bot: false } });
  const reply = post('reply', [], { type: MessageType.Reply, reference: { guildId, channelId, messageId: parent.id } });
  assert.match(await byMenu(reply, recipient), /本人.*裁判/);
  assert.equal(row('reply'), undefined);
  assert.match(await click(lastButton.custom_id), /裁判へ/);
  assert.equal(meta('reply').complaint.messageId, 'reply');
  article = '222';
  await police.api.submitPrivateDefense(row('reply').case_id, accused, '別の条文だけでは判断できません');
  assert.equal(row('reply').status, 'acquitted');

  // A negative preliminary answer and a private bystander's report may not
  // consume a later personal request, even for a formerly unknown offense.
  const named = post('defamation');
  initial = { guilty: false, offense: 'other', reason: '状況が不明' };
  await report(named, outsider);
  assert.equal(row(named.id), undefined);
  initial = { ...charge, offense: 'defamation', reason: '刑法第230条の名誉毀損' };
  verdict = { ...initial, statuteId: complaintRule.statuteId, durationMinutes: 0 };
  article = '230';
  assert.match(await byMenu(named, outsider), /本人/);
  assert.equal(lastButton, undefined);
  assert.equal(row(named.id), undefined);
  assert.match(await report(named, recipient), /本人からの通報/);
  assert.equal(row(named.id), undefined);
  const forMe = lastButton.custom_id;
  assert.match(await click(forMe), /裁判へ/);
  assert.equal(meta(named.id).offense, 'defamation');
  assert.equal(meta(named.id).arrested, false);
  await police.api.submitPrivateDefense(row(named.id).case_id, accused, '確認をお願いします');
  assert.equal(row(named.id).status, 'sanctioned');
  assert.match(meta(named.id).reason, /刑法第230条/);
  now += 61_000;
  assert.match(await click(forMe), /すでに/);
  assert.equal(storage.polityDb.prepare('SELECT COUNT(*) n FROM law_cases WHERE message_id=?').get(named.id).n, 1);

  // Other complaint-required offenses use the same mechanism. The original
  // request is not consent to an unrelated, newly labelled verdict.
  initial = { ...charge, offense: 'complaint_required', reason: '別の親告要件がある行為' };
  const another = post('other-personal');
  assert.match(await report(another, outsider), /第三者.*親告/);
  assert.equal(lastButton, undefined);
  assert.equal(row(another.id), undefined);
  await report(another, recipient);
  assert.match(await click(lastButton.custom_id), /裁判へ/);
  assert.equal(meta(another.id).offense, 'complaint_required');
  assert.equal(meta(another.id).arrested, false);
  article = '222';
  verdict = { guilty: true, offense: 'other', reason: '刑法第222条の脅迫', statuteId: complaintRule.statuteId, durationMinutes: 1 };
  await police.api.submitPrivateDefense(row(another.id).case_id, accused, '別の事実です');
  assert.equal(row(another.id).status, 'acquitted');
  assert.match(meta(another.id).reason, /一致しない/);

  // A confirmation refers to the same unedited post in the same public channel.
  initial = charge;
  verdict = { ...charge, statuteId: complaintRule.statuteId, durationMinutes: 0 };
  const changed = post('changed');
  await report(changed, recipient);
  const oldButton = lastButton.custom_id;
  const before = investigations;
  visible = false;
  assert.match(await click(oldButton), /確認できない/);
  visible = true;
  assert.match(await click(oldButton, recipient, { channelId: 'elsewhere' }), /確認できない/);
  assert.match(await click(oldButton, recipient, { guildId: 'elsewhere' }), /確認できない/);
  changed.editedTimestamp = now;
  assert.match(await click(oldButton), /編集/);
  posts.delete('changed');
  assert.match(await click(oldButton), /確認できない/);
  assert.equal(investigations, before);
  assert.equal(row('changed'), undefined);

  // No user, forwarded reference, unverified mention or ambiguous recipient
  // can be substituted for the affected person. An inferred post is not selected.
  initial = { guilty: true, reason: '刑法 第二百三十一条 に該当' };
  for (const msg of [post('unaddressed', []), post('group', [recipient, outsider]),
      post('fake', [], { content: '<@' + recipient + '> 架空の文字列' }),
      post('missing', [], { type: MessageType.Reply, reference: { messageId: 'gone' } }),
      post('cross', [], { type: MessageType.Reply, reference: { messageId: parent.id, channelId: 'other' } }),
      post('conflict', [outsider], { type: MessageType.Reply, reference: { messageId: parent.id } })]) {
    assert.match(await byMenu(msg, recipient), /特定できない/);
    assert.equal(lastButton, undefined);
    assert.equal(row(msg.id), undefined);
  }
  const inferred = post('inferred');
  assert.match(await report(inferred, recipient, '@通報 <@' + accused + '>', false), /対象の投稿/);
  assert.equal(lastButton, undefined);
  assert.equal(row(inferred.id), undefined);
  assert.match(await report(post('mismatched', [], { guildId: 'other' }), outsider), /確認できません/);
  assert.equal(row('mismatched'), undefined);
  assert.equal(deleted, 0);

  // Neither a forged model field nor replaying a receipt on another case gives standing.
  await assert.rejects(file({ messageId: 'forged', initialVerdictReason: '刑法231条', confirmedComplaint: true,
    complaint: receipt }), /親告/);
  await assert.rejects(file({ messageId: 'short', initialVerdictReason: '第231条違反', offense: 'other' }), /親告/);
  await assert.rejects(file({ messageId: 'alias', ruleId: 'police/defamation', initialVerdictReason: '要確認' }), /親告/);
  article = '231';
  const late = await file({ messageId: 'late', initialVerdictReason: '通報された事実を確認する' });
  storage.polityDb.prepare('UPDATE law_cases SET verdict_json=? WHERE case_id=?')
    .run(JSON.stringify({ ...meta('late'), complaint: receipt }), late.caseId);
  await police.api.submitPrivateDefense(late.caseId, accused, '根拠がありません');
  assert.equal(row('late').status, 'acquitted');
  assert.match(meta('late').reason, /親告/);
  assert.equal(meta('late').complaint, undefined);
  assert.equal(storage.polityDb.prepare('SELECT COUNT(*) n FROM law_sanctions').get().n, 0);
  assert.ok(!JSON.stringify(audits).includes(recipient));

  // Older automatic cases have no receipt. Relabelling the same allegation
  // at trial or requesting a role directly may not resurrect one.
  const legacy = await file({ ruleId: 'police/patrol-harassment', messageId: 'legacy', initialVerdictReason: '審査中' });
  const oldReceipt = { caseId: legacy.caseId, ruleId: 'police/patrol-harassment', guildId, channelId,
    messageId: 'legacy', targetUserId: accused };
  const oldDecision = JSON.stringify({ ...meta('legacy'), appliedLaw: undefined, complaint: oldReceipt, reason: '刑法２３１条に該当すると判断' });
  storage.polityDb.prepare('UPDATE law_cases SET verdict_json=? WHERE case_id=?').run(oldDecision, legacy.caseId);
  verdict = { guilty: true, offense: 'other', reason: '以前の理由のまま', durationMinutes: 5 };
  const previousTrials = trials;
  await police.api.submitPrivateDefense(legacy.caseId, accused, '通報されていません');
  assert.equal(row('legacy').status, 'acquitted');
  assert.match(meta('legacy').reason, /親告/);
  assert.equal(trials, previousTrials, 'do not send an ineligible legacy case for further AI review');
  storage.polityDb.prepare("UPDATE law_cases SET status='sanctioned', verdict_json=? WHERE case_id=?").run(oldDecision, legacy.caseId);
  const sanction = await police.api.applySanction({ guildId, caseId: legacy.caseId, targetUserId: accused,
    kind: 'role', sanctionTier: 'mute', reason: 'test', durationMs: 60_000 });
  assert.equal(sanction.status, 'failed');
  assert.equal(storage.polityDb.prepare('SELECT COUNT(*) n FROM law_sanctions WHERE case_id=?').get(legacy.caseId).n, 0);

  // Only the affected member can add an explicit request to a pending legacy case.
  // The source, deadline and the single case ID survive that report.
  const older = post('older');
  const opened = await file({ ruleId: 'police/patrol-harassment', messageId: older.id, initialVerdictReason: '旧審査' });
  const deadline = meta(older.id).defenseDeadlineMs;
  storage.polityDb.prepare('UPDATE law_cases SET verdict_json=? WHERE case_id=?').run(
    JSON.stringify({ ...meta(older.id), appliedLaw: undefined, reason: '刑法第231条による侮辱' }), opened.caseId);
  assert.match(await report(older, outsider), /第三者.*親告/);
  assert.equal(lastButton, undefined);
  assert.match(await report(older, recipient), /本人からの通報/);
  assert.equal(meta(older.id).complaint, undefined);
  const pending = lastButton.custom_id;
  assert.match(await click(pending, outsider), /確認できない/);
  assert.equal(meta(older.id).complaint, undefined);
  assert.match(await click(pending), /追加しました/);
  assert.equal(row(older.id).case_id, opened.caseId);
  assert.equal(meta(older.id).defenseDeadlineMs, deadline);
  assert.equal(meta(older.id).complaint.ruleId, 'police/patrol-harassment');
  assert.match(await report(older, recipient), /すでに/);
  assert.equal(storage.polityDb.prepare('SELECT COUNT(*) n FROM law_cases WHERE message_id=?').get(older.id).n, 1);
  verdict = { ...charge, statuteId: complaintRule.statuteId, durationMinutes: 0 };
  await police.api.submitPrivateDefense(opened.caseId, accused, '審理してください');
  assert.equal(row(older.id).status, 'sanctioned', row(older.id).verdict_json);
  assert.equal(meta(older.id).statuteId, complaintRule.statuteId);

  const rewritten = post('rewritten');
  const prior = await file({ messageId: rewritten.id, initialVerdictReason: '旧審査' });
  storage.polityDb.prepare('UPDATE law_cases SET verdict_json=? WHERE case_id=?').run(
    JSON.stringify({ ...meta(rewritten.id), appliedLaw: undefined, reason: '刑法第230条' }), prior.caseId);
  rewritten.editedTimestamp = now + 1;
  assert.match(await report(rewritten, recipient), /変更/);
  assert.equal(lastButton, undefined);
  assert.equal(meta(rewritten.id).complaint, undefined);

  // An independent harm in the very same message still follows ordinary procedure.
  article = '222';
  initial = { guilty: true, offense: 'other', reason: '侮辱ではなく具体的な危害の予告がある' };
  verdict = { ...initial, statuteId: complaintRule.statuteId, durationMinutes: 0 };
  const threat = post('threat', [recipient], { content: '<@' + recipient + '> 侮辱の文言と具体的な危害の予告' });
  await file({ ruleId: 'police/japan-law-compliance', messageId: threat.id, offense: 'other', initialVerdictReason: initial.reason });
  assert.equal(meta('threat').complaint, undefined);
  await police.api.submitPrivateDefense(row('threat').case_id, accused, '弁明します');
  assert.equal(row('threat').status, 'sanctioned');
  assert.match(meta('threat').reason, /刑法第222条/);
  assert.equal(meta('threat').offense, 'other');
  console.log('[PASS] public and private reports, explicit recipient request, immutable scope, legacy cases, trial, appeal, independent threat');
} finally {
  if (oldRunMode === undefined) delete process.env.POLITY_POLICE_DRY_RUN;
  else process.env.POLITY_POLICE_DRY_RUN = oldRunMode;
  storage.close();
}
