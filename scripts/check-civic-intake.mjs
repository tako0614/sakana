import assert from 'node:assert/strict';

process.env.DATABASE_PATH = ':memory:';
process.env.ARCHIVE_DB_PATH = ':memory:';
process.env.MEMORY_DB_PATH = ':memory:';
process.env.MEMORY_EMBEDDINGS = '0';

const { loadBootstrapDocuments } = await import('../src/governance/config.js');
const { createCivicAdoptionDraft, CIVIC_LIMITS, getCivicPolicy } = await import(
  '../src/governance/civic-policy.js'
);
const {
  bootstrapGovernanceGuild,
  getActiveConstitution,
  getGovernanceGuild,
  governanceDatabase,
  listLaws,
  getCase,
} = await import('../src/governance/db.js');
const { fetchSourceMessage, fetchPublicEvidenceMessage, governanceMentionBranch, handleGovernanceMention, selectNearbyReportCandidate } = await import('../src/governance/intake.js');
const { fileConstitutionalChallenge, reserveGovernanceIntakeAttempt } = await import(
  '../src/governance/service.js'
);
const { reserveRestrictedAgentCall } = await import('../src/governance/restrictions.js');
const { PermissionFlagsBits } = await import('discord.js');

const docs = loadBootstrapDocuments({ serverName: 'Civic Intake Test' });
const civic = { version: 1, voteMode: 'all', observerRoleId: null, ...CIVIC_LIMITS };
const guilds = [
  { id: 'g-civic', laws: [createCivicAdoptionDraft(docs.laws[0], civic)] },
  { id: 'g-legacy', laws: docs.laws },
];
for (const entry of guilds) {
  bootstrapGovernanceGuild({
    guildId: entry.id,
    enactedBy: 'operator',
    constitution: docs.constitution,
    policy: docs.policy,
    laws: entry.laws,
    enforcementMode: 'shadow',
    trustedRoleId: 'trusted',
    appealRoleId: 'appeal',
    judiciaryRoleId: 'judge',
    parliamentForumId: 'parliament',
    courtForumId: 'court',
    courtChatChannelId: 'court-chat',
  });
}
assert.ok(getCivicPolicy(getActiveConstitution('g-civic')));
assert.equal(getCivicPolicy(getActiveConstitution('g-legacy')), null);

const member = { id: 'member', guild: { id: 'g-civic' } };
const replies = [];
function message(guildId, content, options = {}) {
  const parentId = options.parentId ?? 'court';
  const visible = options.visible ?? true;
  const channel = {
    id: 'forum-thread',
    guildId,
    parentId,
    isThread: () => options.thread ?? true,
    permissionsFor: () => ({
      has: (permission) =>
        visible &&
        (permission === PermissionFlagsBits.ViewChannel || permission === PermissionFlagsBits.ReadMessageHistory
          || permission === PermissionFlagsBits.SendMessagesInThreads),
    }),
  };
  const guild = { id: guildId, roles: { everyone: { id: 'everyone' } }, members: { fetch: async () => member } };
  return {
    id: options.id ?? 'source-1',
    guildId,
    guild,
    channel,
    channelId: channel.id,
    content,
    author: { id: 'member', bot: false },
    member,
    client: { user: { id: 'app' } },
    mentions: { roles: { has: (id) => options.roleMention && id === 'judge' } },
    reply: async (payload) => {
      replies.push(payload);
      return { id: 'reply-1' };
    },
  };
}
const explicit = '法律 #1 について違憲審査を申し立てます。理由は権利を制限しすぎるためです。';
assert.equal(governanceMentionBranch(message('g-civic', explicit)), null, 'court forms own civic filings');
const nearby = [
  { id: 'self', author: { id: 'member' }, createdTimestamp: 400 },
  { id: 'a-old', author: { id: 'a' }, createdTimestamp: 500 },
  { id: 'a-new', author: { id: 'a' }, createdTimestamp: 600 },
  { id: 'b-new', author: { id: 'b' }, createdTimestamp: 700 },
];
assert.equal(selectNearbyReportCandidate(nearby.slice(0, 3), 'member')?.id, 'a-new', 'same-author follow-ups select the newest post');
assert.equal(selectNearbyReportCandidate(nearby, 'member'), null, 'different possible authors require a reply');
assert.equal(selectNearbyReportCandidate(nearby, 'member', ['a'])?.id, 'a-new', 'one mentioned target selects only that author');
assert.equal(selectNearbyReportCandidate(nearby, 'member', ['missing']), null, 'an unmatched mention cannot select another author');
assert.equal(selectNearbyReportCandidate(nearby.slice(0,3), 'member', ['a','b']), null);
for (const text of ['基本的に<@&judge>で可能','「<@&judge>」を使う','<@&judge> の使い方']) {
  assert.equal(governanceMentionBranch(message('g-civic',text,{roleMention:true})),null);
}
assert.equal(governanceMentionBranch(message('g-civic','<@&judge>',{roleMention:true})),'judiciary');
const naked=message('g-civic','<@&judge>',{roleMention:true,thread:false,parentId:'chat'});
naked.createdTimestamp=1000000;
const post={id:'target-post',guildId:naked.guildId,channelId:naked.channelId,author:{id:'other',bot:false},
  content:'対象',attachments:new Map(),createdTimestamp:999999};
const others=[{...post,id:'bot',author:{id:'bot',bot:true}},{...post,id:'mine',author:naked.author},
  {...post,id:'expired',author:{id:'earlier'},createdTimestamp:879999}];
let recent=[post,...others];
Object.assign(naked.channel,{isTextBased:()=>true,isDMBased:()=>false,messages:{fetch:async arg=>{
  if(arg.message)return recent.find(m=>m.id===arg.message);
  assert.equal(arg.before,naked.id); assert.equal(arg.limit,8);
  return new Map(recent.map(m=>[m.id,m]));
}}});
naked.guild.channels={fetch:async()=>naked.channel};
const pick=()=>fetchSourceMessage(naked,getGovernanceGuild('g-civic'));
assert.equal((await pick()).messageId,post.id);
recent.push({...post,id:'other-post',author:{id:'other-2'}});
await assert.rejects(pick,/特定できません/);
naked.reference={channelId:naked.channelId,messageId:post.id};
assert.equal((await pick()).messageId,post.id);
delete naked.reference;
recent=others;
await assert.rejects(pick,/特定できません/);
const evidenceGuild = {
  id: '111111111111111111',
  roles: { everyone: { id: 'everyone' } },
  members: { fetch: async (id) => ({ id }) },
  channels: { fetch: async () => ({
    isTextBased: () => true,
    isDMBased: () => false,
    permissionsFor: () => ({ has: () => true }),
    messages: { fetch: async () => ({
      id: '333333333333333333', channelId: '222222222222222222', guildId: '111111111111111111',
      author: { id: 'target', bot: false }, content: '公開の証拠投稿', createdTimestamp: 123,
      attachments: new Map(),
    }) },
  }) },
};
const linkedEvidence = await fetchPublicEvidenceMessage(
  evidenceGuild,
  { id: 'requester' },
  'https://discord.com/channels/111111111111111111/222222222222222222/333333333333333333',
  ['target'],
);
assert.equal(linkedEvidence.authorId, 'target');
assert.equal(linkedEvidence.content, '公開の証拠投稿');
await assert.rejects(() => fetchPublicEvidenceMessage(
  { ...evidenceGuild, channels: { fetch: async () => ({
    isTextBased: () => true,
    isDMBased: () => false,
    permissionsFor: (role) => ({ has: (permission) => role.id !== 'everyone' || permission !== PermissionFlagsBits.ViewChannel }),
    messages: { fetch: async () => null },
  }) } },
  { id: 'requester' },
  'https://discord.com/channels/111111111111111111/222222222222222222/333333333333333333',
), /非公開/);
for (
  const text of [
    'これは違憲では？',
    '違憲という意見を引用しました',
    '法律を変えてほしい',
    '「違憲審査を申し立てます」と書かれていました。',
    '> 違憲審査を申し立てます\nこれは引用です。',
  ]
) {
  assert.equal(governanceMentionBranch(message('g-civic', text)), null, text);
}
assert.equal(governanceMentionBranch(message('g-civic', explicit, { roleMention: true })), 'judiciary');
assert.equal(governanceMentionBranch(message('g-civic', explicit, { parentId: 'parliament' })), null);
assert.equal(governanceMentionBranch(message('g-legacy', explicit)), null);
assert.equal(governanceMentionBranch(message('g-legacy', '@通報 違憲審査', { roleMention: true })), 'judiciary');
assert.equal(governanceMentionBranch(message('g-civic', explicit, { thread: false })), null);
const self = message('g-civic', explicit);
self.author = { id: 'app', bot: true };
assert.equal(governanceMentionBranch(self), null);

for (const request of ['裁判を開いて', '違憲審査を申し立てます', '上告します', '証拠を提出します']) {
  assert.equal(await handleGovernanceMention(message('g-civic',request,{roleMention:true})),true);
  assert.match(replies.at(-1).content,/裁判所/);
}
const redirected = message('g-civic', '上訴したいです。', { roleMention: true });
assert.equal(await handleGovernanceMention(redirected), true);
assert.match(replies.at(-1).content, /裁判所で該当する手続/);
assert.match(replies.at(-1).content, /channels\/g-civic\/court/);
assert.equal(governanceDatabase.prepare('SELECT COUNT(*) AS n FROM governance_mention_investigations').get().n, 0);

function mockGuild(id) {
  const created = [];
  const threads = new Map();
  const makeForum = (forumId) => ({
    id: forumId,
    availableTags: [],
    threads: {
      create: async (payload) => {
        const threadId = `${id}-case-${created.length + 1}`;
        const thread = {
          id: threadId,
          guildId: id,
          parentId: forumId,
          isThread: () => true,
          isTextBased: () => true,
          locked: false,
          archived: false,
          appliedTags: [],
          parent: { availableTags: [] },
          messages: { fetch: async () => ({ find: () => null }) },
          fetchStarterMessage: async () => ({ edit: async () => {} }),
          send: async () => ({ id: `${threadId}-reply`, channelId: threadId }),
          setAppliedTags: async () => {},
          setLocked: async () => {},
          setArchived: async () => {},
        };
        created.push({ parentId: forumId, payload });
        threads.set(threadId, thread);
        return thread;
      },
    },
  });
  const forums = new Map([['parliament', makeForum('parliament')], ['court', makeForum('court')]]);
  const guild = {
    id,
    name: 'Civic Intake Test',
    client: { user: { id: 'app' } },
    roles: { everyone: { id: 'everyone' } },
    members: { fetch: async (userId) => ({ id: userId, guild, user: { bot: false }, send: async () => {} }) },
    channels: { fetch: async (channelId) => forums.get(channelId) ?? threads.get(channelId) ?? null },
  };
  return { guild, created };
}

const civicTarget = listLaws('g-civic')[0];
const civicGuild = mockGuild('g-civic');
const challenge = {
  targetType: 'law',
  targetId: civicTarget.id,
  reason: '権利制限が強すぎるため独立審査を求めます。',
  eventId: 'civic-request-1',
  attemptReserved: true,
};
const firstCase = await fileConstitutionalChallenge(civicGuild.guild, { id: 'member' }, challenge);
assert.equal(firstCase.reporter_id, 'member');
assert.equal(firstCase.kind, 'constitutional');
assert.equal(civicGuild.created.length, 1);
assert.equal(civicGuild.created[0].parentId, 'court', 'civic review is published in court');
assert.equal(getCase(firstCase.id).public_thread_id, firstCase.public_thread_id);
const repeatedCase = await fileConstitutionalChallenge(civicGuild.guild, { id: 'member' }, challenge);
assert.equal(repeatedCase.id, firstCase.id, 'the same requester and event must reuse the case');
assert.equal(civicGuild.created.length, 1, 'the replay must not create a second public thread');
assert.equal(
  governanceDatabase.prepare("SELECT COUNT(*) AS n FROM governance_cases WHERE guild_id='g-civic'").get().n,
  1,
);
await assert.rejects(() =>
  fileConstitutionalChallenge(civicGuild.guild, { id: 'member' }, {
    ...challenge,
    targetType: 'case',
    targetId: firstCase.id,
  }), /対象を変更できません/);
await assert.rejects(() => fileConstitutionalChallenge(civicGuild.guild, { id: 'other' }, challenge), /進行中/);

const legacyTarget = listLaws('g-legacy')[0];
const legacyGuild = mockGuild('g-legacy');
const legacyCase = await fileConstitutionalChallenge(legacyGuild.guild, { id: 'app' }, {
  targetType: 'law',
  targetId: legacyTarget.id,
  reason: '旧制度の審査',
  eventId: 'legacy-request-1',
  attemptReserved: true,
  official: true,
});
assert.equal(legacyCase.reporter_id, 'app');
assert.equal(legacyGuild.created[0].parentId, 'court', 'pinned legacy review stays in court forum');
await assert.rejects(() =>
  fileConstitutionalChallenge(legacyGuild.guild, { id: 'app' }, {
    targetType: 'law',
    targetId: legacyTarget.id,
    reason: '旧制度の審査',
    eventId: 'legacy-request-1',
    attemptReserved: true,
    official: true,
  }), /進行中/);

const civicMember = { id: 'member', guild: civicGuild.guild };
const legacyRestrictionCase = Number(
  governanceDatabase.prepare(`INSERT INTO governance_cases
  (guild_id,kind,reporter_id,summary,status,created_at,updated_at)
  VALUES ('g-civic','criminal','fixture','既存の拘留','final',1,1)`).run().lastInsertRowid,
);
const now = Date.now();
governanceDatabase.prepare(`INSERT INTO governance_detentions
  (case_id,guild_id,user_id,reason,duration_seconds,started_at,ends_at,status,created_at)
  VALUES (?,'g-civic','member','fixture',600,?,?,'active',?)`)
  .run(legacyRestrictionCase, now, now + 600_000, now);
assert.equal(
  reserveRestrictedAgentCall('g-civic', 'member', 'ordinary-call').ok,
  true,
  'an obsolete detention does not gain a new effect after civic adoption',
);
const reservation = reserveGovernanceIntakeAttempt(civicMember, 'civic-quota-1', { constitutional: true });
assert.equal(reservation.ok, true);
assert.equal(reservation.scope, 'constitutional_challenge');
const limit = getActiveConstitution('g-civic').policy.judiciary.constitutionalChallengesPerMemberPerDay;
for (let i = 1; i < limit; i++) {
  assert.equal(reserveGovernanceIntakeAttempt(civicMember, 'challenge-' + i, { constitutional: true }).ok, true);
}
assert.equal(
  reserveGovernanceIntakeAttempt(civicMember, 'challenge-over', { constitutional: true }).ok,
  false,
  'an independent review keeps its own statutory quota',
);
console.log('check-civic-intake: ok (report routing, court redirect, case identity, replay, forum, legacy, quota)');
