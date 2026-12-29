import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { renderCourtView } from '../worker/src/polity/views/court.ts';

const syncSource = readFileSync(new URL('../host/sync.ts', import.meta.url), 'utf8');
assert.match(syncSource, /police_cases_sync_watermark_v4:/, 'sensitive legacy rows must be replayed');
assert.match(syncSource, /evidenceSummary: webCaseSource\(lc, notice.evidenceSummary\)/, 'raw evidence summaries must not leave the host');
assert.match(syncSource, /verdictReason: notice.verdictReason/, 'free-form verdict reasons must not leave the host');
assert.doesNotMatch(syncSource, /activeSanction\.reason/, 'free-form sanction reasons must not leave the host');

const html = renderCourtView({
  guildId: 'guild',
  session: { g: 'guild', uid: 'case-owner', name: 'Owner', avatar: null, exp: Date.now() + 60_000 },
  myCases: [{
    case_id: 'case-1', rule_id: 'police/test', status: 'awaiting_defense', severity: 'medium',
    evidence_summary: '対象発言: 当事者の投稿\n通報メモ: PRIVATE_EVIDENCE_SENTINEL', defense_text: null,
    verdict_reason: 'PRIVATE_VERDICT_REASON_SENTINEL', defense_deadline_ms: null,
    active_sanction_summary: '', active_sanction_expires_at_ms: null,
    court_thread_url: 'https://discord.com/channels/guild/thread',
    created_at_ms: Date.now(), updated_at_ms: Date.now(),
  }],
  petitions: [], courtRulings: [], caseStats: [], returnTo: '/guild/court',
});
assert.match(html, /\/appeal status/, 'owner should be told how to inspect the case in Discord');
assert.match(html, /自分の案件/);
assert.match(html, /当事者の投稿/);
assert.match(html, /https:\/\/discord\.com\/channels\/guild\/thread/);
assert.doesNotMatch(html, /PRIVATE_EVIDENCE_SENTINEL|PRIVATE_VERDICT_REASON_SENTINEL/);

const guild = '123456789012345678';
const source = 'https://discord.com/channels/' + guild + '/234567890123456789/345678901234567890';
const owner = renderCourtView({
  guildId: guild, session: {g:guild,uid:'member',exp:Date.now()+60000},
  myCases:[{case_id:'test',rule_id:'police/test',status:'awaiting_defense',severity:'low',
    evidence_summary:'第1条。投稿の原文と通報内容は公開しません。\n'+source,
    verdict_reason:'確認済みの起訴理由',created_at_ms:Date.now(),updated_at_ms:Date.now()}],
  petitions:[],courtRulings:[],caseStats:[],returnTo:'/court',
});
assert.ok(owner.includes(source));
assert.match(owner,/確認済みの起訴理由/);
const loggedOut = renderCourtView({
  guildId: 'guild', session: null, myCases: [], petitions: [], courtRulings: [], caseStats: [], returnTo: '/guild/court',
});
assert.match(loggedOut, /Discord でログイン/, 'existing Web identity gate remains in place');
console.log('[PASS] evidence sync strips free-form private text; court Web guides the signed-in owner to Discord');
