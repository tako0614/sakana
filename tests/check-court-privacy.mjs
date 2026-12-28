import './native-storage.mjs';
import { casePicker } from '../laws/police/case-picker.ts';
import assert from 'node:assert/strict';
import { ChannelType } from 'discord.js';
import { PolityStorage } from '../host/physics/storage.ts';
import { activateConduct } from '../laws/conduct/effect.ts';
import { filePoliceCase } from '../laws/police/cases.ts';
import { syncPoliceCaseCourtThread } from '../laws/police/court-channel.ts';
import { publicCaseNotice, syncPoliceCaseToWeb } from '../laws/police/case-notifications.ts';

process.env.POLITY_COURT_CHANNEL_ID = 'court';
process.env.POLITY_POLICE_DRY_RUN = 'false';
const storage = new PolityStorage({ polityDbPath: ':memory:', databaseDbPath: ':memory:', archiveDbPath: ':memory:' });
activateConduct(storage, 1, 'fixture-genesis');
const discord = [], web = [];
const starter = { id: 'starter', edit: async payload => discord.push(payload) };
const thread = {
  id: 'thread', parentId: 'court', guildId: 'guild', isThread: () => true,
  messages: { fetch: async () => starter }, fetchStarterMessage: async () => starter,
  send: async payload => discord.push(payload),
};
const forum = {
  type: ChannelType.GuildForum, guildId: 'guild',
  threads: { create: async ({ message }) => { discord.push(message); return thread; } },
};
const client = { channels: { fetch: async id => id === 'court' ? forum : thread } };
const portal = { isConfigured: () => true, syncPoliceCase: async payload => web.push(payload) };
const ctx = {
  now: Date.now, host: { discord: { client } }, log() {},
  services: { get: name => name === 'society/web-portal' ? portal : null },
};
const evidenceSummary = '対象発言: 秘密の対象投稿 @everyone 090-1234-5678\n通報メモ: 非公開の通報文章';
const ruleId = 'police/japan-law-compliance';
const targetUserId = '123456789012345678';
try {
  const picker = casePicker('guild', [{ case_id: 'case', status: 'awaiting_defense', rule_id: ruleId, evidence_summary: evidenceSummary }]);
  assert.match(picker.content, /秘密の対象投稿/);
  assert.doesNotMatch(picker.content, /通報メモ|非公開の通報文章/);
  const record = await filePoliceCase(ctx, storage, {
    guildId: 'guild', targetUserId, ruleId, severity: 'high', occurredAtMs: ctx.now(), evidenceSummary,
    initialVerdictReason: '秘密の対象投稿を確認しました。',
  });
  assert.match(web[0].evidenceSummary, /第1条/);
  assert.ok(discord[0].content.includes(web[0].evidenceSummary));
  const defenseText = '公開を了承した弁明です。';
  const reason = '非公開の通報文章を根拠に認定。';
  const verdict = { reason, exceptional: { evidence: '私的な証拠' }, indefiniteBanRole: true };
  storage.polityDb.prepare("UPDATE law_cases SET status='sanctioned', verdict_json=?, defense_text=? WHERE case_id=?")
    .run(JSON.stringify(verdict), defenseText, record.caseId);
  storage.polityDb.prepare(`INSERT INTO law_sanctions
    (sanction_id,guild_id,case_id,target_user_id,kind,reason,expires_at_ms,status,created_at_ms,updated_at_ms)
    VALUES ('s','guild',?,?,'role','内部処分メモ',0,'active',1,1)`).run(record.caseId, targetUserId);
  const decided = { ...record, status: 'sanctioned', defenseText, verdictReason: reason };
  await syncPoliceCaseCourtThread(ctx, storage, decided, { trialCompleted: true, recommendedIndefinite: true });
  syncPoliceCaseToWeb(ctx, storage, record.caseId);
  assert.equal(discord.length, 3);
  assert.deepEqual(discord.map(p => p.allowedMentions.users), [[targetUserId], undefined, [targetUserId]]);
  assert.ok(discord[1].content.includes(defenseText));
  assert.equal(web[1].defenseText, defenseText);
  assert.match(web[1].verdictReason, /特別な制限の基準/);
  assert.ok(discord[2].content.includes(web[1].verdictReason));
  assert.doesNotMatch(JSON.stringify([discord, web]), /秘密の対象投稿|@everyone|090-1234|非公開の通報文章|内部処分メモ|私的な証拠/);
  assert.equal(storage.polityDb.prepare('SELECT evidence_summary FROM law_cases WHERE case_id=?').get(record.caseId).evidence_summary, evidenceSummary);
  const safe = '誘導を繰り返し、被害を拡大させました。（参照条文　刑法第246条）\n長期制限の理由　中止の求めに応じず再開したため。';
  assert.equal(publicCaseNotice(ruleId, evidenceSummary, safe).verdictReason, safe);
  assert.equal(publicCaseNotice(ruleId, safe + '\n対象発言: 元の投稿', safe).verdictReason, safe);
  assert.doesNotMatch(publicCaseNotice('police/member-report', evidenceSummary, '', { statuteId: 'japan-law-compliance' }).label, /案件/);
  for (const unsafe of ['０９０－１２３４－５６７８', 'user@example.org', 'https://example.org', '私的な証拠']) {
    assert.ok(!publicCaseNotice(ruleId, evidenceSummary, unsafe, verdict).verdictReason.includes(unsafe));
  }
  thread.guildId = 'other';
  assert.equal(await syncPoliceCaseCourtThread(ctx, storage, { ...decided, status: 'revoked' }), null);
  thread.guildId = 'guild';
  thread.parentId = 'other';
  assert.equal(await syncPoliceCaseCourtThread(ctx, storage, { ...decided, status: 'revoked' }), null);
  assert.equal(discord.length, 3);
} finally {
  storage.close();
}
console.log('[PASS] court notices keep evidence private across Discord and Web');
