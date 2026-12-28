import './native-storage.mjs';
import { publicPetitions, reviewRulings } from '../laws/governance/petition-visibility.ts';
import assert from 'node:assert/strict';
import { PolityStorage } from '../host/physics/storage.ts';
import { setParticipation } from '../laws/democracy/store.ts';
import { policySourceDigest } from '../laws/governance/policy-store.ts';
import { ChannelType, MessageFlags } from 'discord.js';

process.env.POLITY_PARLIAMENT_CHANNEL_ID = '99999999999999991';
process.env.POLITY_COURT_CHANNEL_ID = '99999999999999992';
const { societyOverview, societyOverviewForDisplay, readSocietyRecord } = await import('../laws/governance/society-records.ts');

const storage = new PolityStorage({ polityDbPath: ':memory:', databaseDbPath: ':memory:', archiveDbPath: ':memory:' });
const db = storage.polityDb;
const guild = '11111111111111111';
const otherGuild = '22222222222222222';
const now = 2_000_000_000_000;
const event = now - 35 * 24 * 60 * 60_000;
const commit = 'a'.repeat(40);
const sourceId = '33333333333333333';
const channelId = '44444444444444444';
let visible = true;
let bodyText = '本人が書いた公開原文。断片化せず全文を保持する。';
const { readPolicyRecordTool } = await import('../laws/governance/policy-record-tool.ts');
const { handleProposalPanel } = await import('../laws/governance/proposal-panel.ts');
const archive = {
  getPublicMessagesAround: (requestedGuild, id, options) => {
    assert.equal(options.before, 0);
    assert.equal(options.after, 0);
    assert.equal(options.excludeBots, true);
    if (requestedGuild !== guild || !visible || id !== sourceId) return [];
    return [{ id, guildId: guild, channelId, authorId: '55555555555555555', createdAtMs: event,
      content: bodyText, replyToMessageId: null }];
  },
};
const thread = (id, parentId) => ({ id, parentId, type: ChannelType.PublicThread, isThread: () => true,
  permissionsFor: () => ({ has: () => true }) });
const threads = new Map([
  ['77777777777777777', thread('77777777777777777', '99999999999999991')],
  ['88888888888888888', thread('88888888888888888', '99999999999999992')],
]);
const guildObj = { roles: { everyone: {} }, channels: { cache: { get: id => threads.get(id) } } };
const client = { isReady: () => true, guilds: { cache: { get: id => id === guild ? guildObj : undefined } } };
const ctx = { now: () => now, host: { discord: { client } }, services: { get: name => name === 'society/archive' ? archive : undefined } };

function proposal(id, guildId = guild, status = 'finalized', enactedAt = event) {
  db.prepare(`INSERT INTO proposals
    (proposal_id,guild_id,tier,status,title,summary,proposer_domain,base_commit,candidate_commit,
     court_approved,court_notes,created_at_ms,enacted_at_ms)
    VALUES (?,?,'ordinary',?,'公開議案','公開要約','governance',?,?,1,'法案審査の公開判断',?,?)`)
    .run(id, guildId, status, 'b'.repeat(40), commit, event - 1000, enactedAt);
}

function caseRow(id, at, guildId = guild) {
  db.prepare(`INSERT INTO law_cases
    (case_id,guild_id,rule_id,target_user_id,status,severity,evidence_summary,verdict_json,created_at_ms,updated_at_ms)
    VALUES (?,?,'article-1','SECRET_USER','sanctioned','low','SECRET_CASE_TEXT','{}',?,?)`)
    .run(id, guildId, at, at);
}

try {
  proposal('proposal-main');
  proposal('proposal-other', otherGuild);
  for (const [id, at] of [['b1', event - 4 * 86400000], ['b2', event - 86400000], ['a1', event + 86400000], ['a2', event + 4 * 86400000]]) caseRow(id, at);
  caseRow('foreign-case', event + 86400000, otherGuild);

  storage.setLawKv('governance', `policy_frame:${guild}:frame-main`, {
    guildId: guild, asOfMs: event, baseCommit: 'b'.repeat(40), visionDigest: 'vision-7',
    history: null, speakers: 3, directionUpdatedAtMs: event - 1, documents: [], outcomes: [],
  }, event);
  storage.setLawKv('governance', `policy_record:${guild}:proposal-main`, {
    frameId: 'frame-main', planningFrameId: 'frame-plan',
    sources: [{ id: sourceId, available: true, atMs: event }, { id: '66666666666666666', available: true, atMs: event }],
    discussionId: 'delib-main', petitionId: 'petition-public', diffHash: 'diff-hash',
    rationale: { issue: '公開論点', currentState: '現在', proposedChange: '変更', expectedBurden: '小', observableResult: '件数' },
  }, now);
  storage.setLawKv('governance', `public_deliberations:${guild}`, [{
    deliberationId: 'delib-main', guildId: guild, threadId: '77777777777777777', starterMessageId: null,
    title: '公開議論', topicSummary: '議論の公開要約', questions: [], targetPaths: [], status: 'drafting',
    openedAtMs: event - 500, closesAtMs: event + 86400000, linkedProposalId: 'proposal-main',
  }], now);
  storage.setLawKv('governance', `court_petitions:${guild}`, [
    { petitionId: 'petition-public', guildId: guild, petitionerUserId: 'SECRET_PETITIONER', privateAssessment: false,
      threadId: '88888888888888888', subject: '公開判決の対象', reason: 'PRIVATE_REASON', verdict: 'unconstitutional',
      tagName: '違憲', rulingSummary: '公開された是正判断', rulingNotes: 'PRIVATE_NOTES', recommendedRemediationPaths: [],
      remediationPending: true, createdAtMs: event + 1000 },
    { petitionId: 'petition-ac-private', guildId: guild, petitionerUserId: 'SECRET_PRIVATE_USER', privateAssessment: true,
      threadId: '', subject: 'PRIVATE_SUBJECT', reason: 'PRIVATE_REASON', verdict: 'unconstitutional', tagName: '違憲',
      rulingSummary: 'PRIVATE_RULING', rulingNotes: 'PRIVATE_NOTES', recommendedRemediationPaths: [], remediationPending: true, createdAtMs: event },
    { petitionId: 'petition-foreign', guildId: otherGuild, petitionerUserId: 'FOREIGN_USER', privateAssessment: false,
      threadId: '', subject: 'FOREIGN_SUBJECT', reason: '', verdict: 'dismissed', tagName: '棄却', rulingSummary: '', rulingNotes: '',
      recommendedRemediationPaths: [], remediationPending: false, createdAtMs: event },
  ], now);

  assert.deepEqual(publicPetitions(storage, guild).map(p => p.petitionId), ['petition-public']);
  assert.doesNotMatch(JSON.stringify(reviewRulings(storage, guild)), /PRIVATE_|FOREIGN|SECRET|petition-ac-/);
  const detail = async () => {
    let response;
    await handleProposalPanel(ctx, storage, {
      guildId: guild, user: { id: 'reader' }, isStringSelectMenu: () => false,
      customId: 'polity:bills:open:proposal-main', reply: async payload => { response = payload; },
    });
    assert.ok(response.flags & MessageFlags.Ephemeral);
    const content = JSON.stringify(response);
    assert.doesNotMatch(content, /SECRET_USER|PRIVATE_|SECRET_PETITIONER|SECRET_CASE_TEXT|本人が書いた公開原文/);
    return content;
  };
  const original = () => readPolicyRecordTool(ctx, storage, guild, { proposalId: 'proposal-main', sourceIndex: 0 });
  assert.match(original(), /本人が書いた公開原文/);
  const tool = readPolicyRecordTool(ctx, storage, guild, { proposalId: 'proposal-main' });
  assert.match(tool, /公開された是正判断/);
  assert.doesNotMatch(tool, /本人が書いた公開原文|PRIVATE_|SECRET_USER/);
  assert.equal(JSON.parse(readPolicyRecordTool(ctx, storage, guild, {proposalId:'proposal-main',stage:'planning'})).ok, false);
  const view = await detail();
  assert.match(view, /AIの提案理由/);
  assert.match(view, /今も確認できる発言 1\/2件/);
  assert.match(view, /施行前後の各14日間/);
  assert.ok(view.includes(sourceId));
  assert.match(view, /関連する判決/);
  assert.match(view, /話し合いを見る/);
  const record = readSocietyRecord(ctx, storage, guild, 'proposal-main');
  assert.ok(record);
  assert.equal(record.proposal.courtReview.notes, '法案審査の公開判断');
  assert.equal(record.policy.visionDigest, 'vision-7');
  assert.deepEqual(record.policy.sources[0], {
    id: sourceId, available: true, atMs: event,
    url: `https://discord.com/channels/${guild}/${channelId}/${sourceId}`,
    text: '本人が書いた公開原文。断片化せず全文を保持する。',
  });
  assert.equal(record.policy.sources[1].available, false);
  assert.equal(record.policy.sources[1].reason, 'source_unavailable');
  assert.equal(record.deliberation.id, 'delib-main');
  assert.equal(record.deliberation.url, `https://discord.com/channels/${guild}/77777777777777777`);
  assert.equal(record.petition.id, 'petition-public');
  assert.equal(record.petition.rulingSummary, '公開された是正判断');
  assert.equal(record.outcomes.find(x => x.id === 'proposal-main').evidence, 'observed');
  threads.delete('77777777777777777');
  const uncachedThread = readSocietyRecord(ctx, storage, guild, 'proposal-main');
  assert.doesNotMatch(JSON.stringify(uncachedThread), /議論の公開要約|公開議論/);
  assert.equal(uncachedThread.deliberation.url, undefined, 'no link is returned without current public-thread evidence');
  threads.set('77777777777777777', thread('77777777777777777', '99999999999999991'));
  assert.equal(readSocietyRecord(ctx, storage, otherGuild, 'proposal-main'), null);
  assert.equal(readSocietyRecord(ctx, storage, guild, 'missing'), null);

  const output = JSON.stringify(record);
  assert.doesNotMatch(output, /SECRET_USER|SECRET_CASE_TEXT|SECRET_PETITIONER|SECRET_PRIVATE_USER|PRIVATE_|petition-ac-private|petition-foreign|FOREIGN_/);
  assert.doesNotMatch(output, /55555555555555555/, 'source author identity is not returned');

  setParticipation(storage, guild, '55555555555555555', false, now);
  assert.doesNotMatch(await detail(), new RegExp(sourceId));
  assert.equal(JSON.parse(original()).ok, false);
  const withdrawn = readSocietyRecord(ctx, storage, guild, 'proposal-main');
  assert.deepEqual(withdrawn.policy.sources[0], { available: false, reason: 'source_not_currently_permitted' });
  assert.doesNotMatch(JSON.stringify(withdrawn), /本人が書いた公開原文/);
  setParticipation(storage, guild, '55555555555555555', true, now + 1);

  const overview = societyOverview(storage, guild, now);
  assert.equal(overview.counts.proposals, 1);
  assert.equal(overview.counts.publicPetitions, 1);
  assert.equal(overview.counts.pendingJudgments, 1);
  assert.equal(overview.counts.enactedChanges, 1);
  assert.equal(overview.counts.incidents.sanctioned, 4);
  assert.ok(overview.currentArticles.some(a => a.id === 'no-od-drugs'));
  assert.ok(overview.recent.some(item => item.kind === 'deliberation' && item.linkedProposalId === 'proposal-main'));
  assert.ok(overview.recent.some(item => item.kind === 'proposal' && item.linkedDeliberationId === 'delib-main' && item.linkedPetitionId === 'petition-public'));
  assert.ok(overview.recent.some(item => item.kind === 'judgment' && item.linkedProposalId === 'proposal-main'));
  assert.ok(!JSON.stringify(overview).includes('FOREIGN'));
  const display = societyOverviewForDisplay(overview);
  assert.equal('guildId' in display, false);
  assert.equal('url' in display.recent[0], false);
  assert.doesNotMatch(JSON.stringify(display), /petition-public|delib-main|proposal-main/);

  const saved = storage.getLawKv('governance', 'policy_record:' + guild + ':proposal-main');
  const [message] = archive.getPublicMessagesAround(guild, sourceId, {before:0,after:0,excludeBots:true});
  saved.sources[0].digest = policySourceDigest(message);
  storage.setLawKv('governance', 'policy_record:' + guild + ':proposal-main', saved, now);
  const initial = bodyText;
  bodyText = '後から書き換えた発言';
  assert.equal(JSON.parse(original()).ok, false);
  assert.doesNotMatch(await detail(), new RegExp(sourceId));
  bodyText = initial;
  assert.match(original(), /本人が書いた公開原文/);
  const before = societyOverview(storage, guild, event - 1);
  assert.equal(before.counts.enactedChanges, 0);
  assert.equal(before.counts.publicPetitions, 0);
  assert.ok(!JSON.stringify(before).includes('petition-public'));
  assert.ok(!before.recent.some(item => 'linkedPetitionId' in item || 'linkedDeliberationId' in item));
  visible = false;
  const hidden = readSocietyRecord(ctx, storage, guild, 'proposal-main');
  assert.equal(hidden.policy.sources[0].available, false);
  assert.equal(hidden.policy.sources[0].reason, 'source_unavailable');
  assert.equal(hidden.policy.sources[0].id, undefined);
  console.log('[PASS] unified society record provenance, privacy, current visibility, withdrawal, guild/time boundaries and outcomes');
} finally {
  storage.close();
}
