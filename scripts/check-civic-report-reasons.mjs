import assert from 'node:assert/strict';
import { ChannelType } from 'discord.js';

process.env.DATABASE_PATH = ':memory:';
process.env.ARCHIVE_DB_PATH = ':memory:';
process.env.MEMORY_DB_PATH = ':memory:';
process.env.MEMORY_EMBEDDINGS = '0';

const { reportRejectionNotice, publishReportRejection, safeReportEvidenceRejection } = await import('../src/governance/intake.ts');

for (const outcome of ['no_case', 'invalid_evidence', 'needs_anchor', 'failed_closed', 'limited']) {
  const notice = reportRejectionNotice(outcome);
  assert.ok(notice?.startsWith('通報の確認結果:'), `${outcome} gets a specific reason`);
  assert.ok(!/<@|discord\.com|AIの内部|ログ/.test(notice), `${outcome} does not expose links, mentions, or internal logs`);
}
const {screeningDeclineReason} = await import('../src/governance/screening-reasons.ts');
for (const kind of ['no_rule','context','unavailable','outside_period']) {
  const seat = {candidates:[], decline:{kind}};
  const reason = screeningDeclineReason({required:2,candidates:[],outputs:[seat,seat]},[]);
  const result = reportRejectionNotice('no_case', {declineReason:reason});
  assert.ok(result.includes(reason.split('。')[0]) && result.includes('\n'), kind);
}
assert.equal(reportRejectionNotice('filed'), null, 'accepted decisions do not get rejection notices');
assert.match(safeReportEvidenceRejection(new Error('botの投稿は通報対象にできません。')), /bot の投稿/);
assert.equal(safeReportEvidenceRejection(new Error('DiscordAPIError[50013]: Missing Permissions')), null, 'technical failures are not substantive rejection grounds');
const specific = '適用候補の「共有法」（法律 #23）では、「出典を偽ったこと」が違反の成立に必要です。今回の確認では、その要件を裏づける公開記録が見つかりませんでした。事件化はしていません。該当要件を確認できる公開記録があれば、対象投稿への返信で @通報 を再度実行してください。';
assert.match(reportRejectionNotice('no_case', { declineReason: specific }), /出典を偽ったこと/);
assert.doesNotMatch(reportRejectionNotice('no_case', { declineReason: 'AIの分析結果: @everyone user 123456789012345678' }), /AIの分析結果|@everyone|123456789012345678/);
assert.match(reportRejectionNotice('failed_closed', { failedSeats: 2, required: 3, totalSeats: 5 }), /確認できた席: 3\/5（必要数 3）/);

const edits = [];
const threadedProgress = {
  channel: { isThread: () => true },
  edit: async (payload) => edits.push(payload)
};
await publishReportRejection(threadedProgress, '通報の確認結果: 対象を特定できませんでした。', '確認を完了できませんでした。');
assert.equal(edits.length, 1, 'existing thread gets one progress edit');
assert.match(edits[0].content, /対象を特定できませんでした/);
assert.deepEqual(edits[0].allowedMentions, { parse: [], repliedUser: true });

const publicPosts = [];
const publicProgress = {
  content: '確認しました。',
  channel: { isThread: () => false, isTextBased: () => true, isDMBased: () => false, type: ChannelType.GuildText, guild: { roles: { everyone: {} } }, permissionsFor: () => ({ has: () => true }) },
  startThread: async (options) => {
    assert.equal(options.name, '通報の確認理由');
    return { send: async (payload) => publicPosts.push(payload) };
  },
  edit: async (payload) => { publicProgress.content = payload.content; }
};
await publishReportRejection(publicProgress, '通報の確認結果: 成立法上の要件を確認できませんでした。', '確認しました。');
assert.equal(publicPosts.length, 1, 'public channel gets a thread attached to the progress reply');
assert.match(publicProgress.content, /確認しました/);

let fallbackText = '';
const unavailableProgress = {
  content: '確認しました。',
  channel: { isThread: () => false, isTextBased: () => true, isDMBased: () => false, type: ChannelType.GuildText, guild: { roles: { everyone: {} } }, permissionsFor: () => ({ has: () => true }) },
  startThread: async () => { throw new Error('forbidden'); },
  edit: async (payload) => { fallbackText = payload.content; }
};
await publishReportRejection(unavailableProgress, '通報の確認結果: 投稿を一意に特定できませんでした。', '確認しました。');
assert.match(fallbackText, /一意に特定できませんでした/);
assert.match(fallbackText, /確認しました/);
console.log('civic report rejection reasons ok');
