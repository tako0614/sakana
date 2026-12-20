import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const directory = mkdtempSync(join(tmpdir(), 'sakana-civic-forum-'));
process.env.DATABASE_PATH = join(directory, 'main.sqlite');
process.env.ARCHIVE_DB_PATH = join(directory, 'archive.sqlite');
process.env.MEMORY_DB_PATH = join(directory, 'memory.sqlite');
process.env.MEMORY_EMBEDDINGS = '0';
process.env.OPENROUTER_API_KEY = 'check';

const originalNow = Date.now;
try {
  const { ChannelType, PermissionFlagsBits, PermissionsBitField } = await import('discord.js');
  const { loadBootstrapDocuments } = await import('../src/governance/config.js');
  const { CIVIC_LIMITS, createCivicAdoptionDraft } = await import('../src/governance/civic-policy.js');
  const { ensureGovernanceParliamentForum } = await import('../src/governance/discord.js');
  const { ensureCivicPost } = await import('../src/governance/civic-parliament.js');
  const { recordGovernanceMessage, recordGovernanceDeletion } = await import('../src/governance/service.js');
  const { storeCivicIssue, getCivicIssue } = await import('../src/governance/civic-store.js');
  const governanceDb = await import('../src/governance/db.js');

  const NOW = Date.UTC(2027, 0, 15, 0, 0, 0);
  Date.now = () => NOW + 10_000;
  const BOT = 'bot';
  const MEMBER = 'member';
  const civic = { version: 1, voteMode: 'all', observerRoleId: null, ...CIVIC_LIMITS };
  const docs = loadBootstrapDocuments({ serverName: 'Forum Integration Fixture' });
  const bitfield = (flags) => new PermissionsBitField(flags);
  const view = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory];
  const write = [
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.SendMessagesInThreads,
    PermissionFlagsBits.CreatePublicThreads,
  ];

  function fixture(guildId, { newRules, publicForum = true }) {
    const edits = [];
    const overwrite = {
      allow: bitfield(publicForum ? view : []),
      deny: bitfield(write),
    };
    const created = [];
    const threads = new Map();
    const botMember = { id: BOT, user: { id: BOT, bot: true } };
    const human = { id: MEMBER, user: { id: MEMBER, bot: false } };
    const forum = {
      id: `${guildId}-forum`, guildId,
      type: ChannelType.GuildForum,
      topic: '旧議会の説明',
      availableTags: [{ id: 'tag-1', name: '議題', moderated: true, emoji: null }],
      permissionOverwrites: {
        cache: new Map([[guildId, overwrite],[BOT,{allow:bitfield([PermissionFlagsBits.ManageThreads])}]]),
        edit: async (id, state) => {
          assert.equal(id, guildId);
          edits.push({ ...state });
          for (const [name, enabled] of Object.entries(state)) {
            const flag = PermissionFlagsBits[name];
            if (enabled) {
              overwrite.allow.add(flag);
              overwrite.deny.remove(flag);
            } else {
              overwrite.deny.add(flag);
              overwrite.allow.remove(flag);
            }
          }
        },
      },
      permissionsFor: (subject) => ({
        has: (flag) => {
          if (subject?.id === BOT) return true;
          if (
            flag === PermissionFlagsBits.ViewChannel || flag === PermissionFlagsBits.ReadMessageHistory
          ) return publicForum;
          return overwrite.allow.has(flag) && !overwrite.deny.has(flag);
        },
      }),
      setTopic: async (topic) => {
        forum.topic = topic;
        return forum;
      },
      setAvailableTags: async (tags) => {
        forum.availableTags = tags.map((tag, index) => ({ id: tag.id ?? `tag-${index + 1}`, ...tag }));
        return forum;
      },
      threads: {
        fetchActive: async () => ({ threads: new Map(threads) }),
        fetchArchived: async () => ({ threads: new Map(), hasMore: false }),
        create: async (input) => {
          const id = `${guildId}-official-${threads.size + 1}`;
          const starter = {
            id,
            content: input.message.content,
            createdTimestamp: NOW + 10_000,
            author: { id: BOT, bot: true },
            edit: async ({ content }) => {
              starter.content = content;
              return starter;
            },
          };
          const thread = {
            id,
            parentId: forum.id, ownerId: BOT,
            flags: { has: () => thread.pinned }, pin: async () => { thread.pinned = true; },
            setArchived: async value => { thread.archived = value; },
            name: input.name,
            locked: false,
            archived: false,
            isThread: () => true,
            permissionsFor: forum.permissionsFor,
            fetchStarterMessage: async () => starter,
          };
          threads.set(id, thread);
          created.push({ id, input, thread, starter });
          return thread;
        },
      },
    };
    const guild = {
      id: guildId,
      name: 'Forum Integration Fixture',
      roles: { everyone: { id: guildId } },
      members: {
        me: botMember,
        fetchMe: async () => botMember,
        fetch: async (id) => id === MEMBER ? human : null,
      },
      channels: { fetch: async (id) => id === forum.id ? forum : threads.get(id) ?? null },
    };
    const laws = newRules ? [createCivicAdoptionDraft(docs.laws[0], civic), ...docs.laws.slice(1)] : docs.laws;
    governanceDb.bootstrapGovernanceGuild({
      guildId,
      enactedBy: 'operator',
      constitution: docs.constitution,
      policy: docs.policy,
      laws,
      enforcementMode: 'shadow',
      trustedRoleId: 'trusted',
      appealRoleId: 'appeal',
      judiciaryRoleId: 'judge',
      parliamentForumId: forum.id,
      courtForumId: 'court',
      courtChatChannelId: 'court',
    });
    return {
      guild,
      forum,
      edits,
      created,
      threads,
      human,
      botMember,
      governance: governanceDb.getGovernanceGuild(guildId),
      constitution: governanceDb.getActiveConstitution(guildId),
    };
  }

  const legacy = fixture('g-legacy', { newRules: false });
  await ensureGovernanceParliamentForum(legacy.guild, legacy.governance);
  await ensureGovernanceParliamentForum(legacy.guild, legacy.governance);
  assert.equal(legacy.edits.length, 0, 'legacy forum never receives a write-permission edit');
  assert.equal(
    legacy.forum.permissionsFor(legacy.guild.roles.everyone).has(PermissionFlagsBits.CreatePublicThreads),
    false,
  );

  const hidden = fixture('g-hidden', { newRules: true, publicForum: false });
  await assert.rejects(ensureGovernanceParliamentForum(hidden.guild, hidden.governance), /非公開/);
  assert.equal(hidden.edits.length, 0, 'a private forum is not made public');
  assert.equal(
    hidden.forum.permissionsFor(hidden.guild.roles.everyone).has(PermissionFlagsBits.ViewChannel),
    false,
  );

  const paused = fixture('g-paused', { newRules: true });
  const pausedGovernance = governanceDb.updateGovernanceGuild(paused.guild.id, { status: 'paused' });
  await ensureGovernanceParliamentForum(paused.guild, pausedGovernance);
  assert.equal(paused.edits.length, 0, 'paused civic rules do not authorize discussion permissions');

  const current = fixture('g-current', { newRules: true });
  await ensureGovernanceParliamentForum(current.guild, current.governance);
  assert.equal(current.edits.length, 1, 'current public civic forum gains discussion access once');
  assert.deepEqual(current.edits[0], {
    SendMessages: false, SendMessagesInThreads: true, CreatePublicThreads: false,
    CreatePrivateThreads: false, ManageThreads: false,
  });
  const everyone = current.forum.permissionsFor(current.guild.roles.everyone);
  assert.equal(everyone.has(PermissionFlagsBits.CreatePublicThreads), false);
  assert.equal(everyone.has(PermissionFlagsBits.SendMessages), false);
  assert.equal(everyone.has(PermissionFlagsBits.ManageThreads), false);
  assert.equal(current.created.length, 1);
  const desk = current.created.shift();
  assert.equal(desk.thread.name,'相談・提案');
  assert.equal(desk.thread.pinned,true);
  assert.deepEqual(desk.input.message.allowedMentions.parse,[]);
  desk.thread.archived = true;
  assert.equal(everyone.has(PermissionFlagsBits.SendMessagesInThreads), true);
  assert.match(current.forum.topic, /相談・提案/);
  assert.ok(desk.starter.content.includes(`24時間に${civic.proposalsPerDay}件`));
  assert.ok(current.forum.topic.includes(`公示から${civic.discussionHours}時間`));
  const { renderGovernanceProcedureHub } = await import('../src/governance/ux.js');
  const hub = await renderGovernanceProcedureHub(current.guild, current.governance);
  assert.ok(hub.content.startsWith(`# ${current.guild.name} 手続`));
  assert.ok(hub.content.includes(`<#${current.forum.id}>`));
  assert.match(hub.content, /全体投票/);
  assert.match(hub.content, /<@&judge>/);
  assert.ok(hub.content.split('\n').length <= 5, 'keep the public guide short');
  assert.deepEqual(hub.allowedMentions.parse, []);
  const links = hub.components[0].toJSON().components.map((button) => button.url);
  for (const id of [current.forum.id, 'court']) {
    assert.ok(links.includes(`https://discord.com/channels/${current.guild.id}/${id}`));
  }
  await ensureGovernanceParliamentForum(current.guild, current.governance);
  assert.equal(desk.thread.archived,false);
  assert.equal(current.created.length,0);
  const fetchChannel = current.guild.channels.fetch;
  current.guild.channels.fetch = async id => { if(id === desk.id) throw Error('unavailable'); return fetchChannel(id); };
  await assert.rejects(ensureGovernanceParliamentForum(current.guild,current.governance),/unavailable/);
  assert.equal(current.created.length,0);
  current.guild.channels.fetch = fetchChannel;
  assert.equal(current.edits.length, 1, 'reconciling the same permissions is idempotent');

  function message(id, threadId, content, options = {}) {
    const authorId = options.authorId ?? MEMBER;
    const member = options.member === false ? null : current.human;
    const channel = {
      id: threadId,
      parentId: current.forum.id,
      isThread: () => true,
      isDMBased: () => false,
      permissionsFor: current.forum.permissionsFor,
    };
    return {
      id,
      guildId: current.guild.id,
      channelId: threadId,
      channel,
      guild: current.guild,
      member,
      author: { id: authorId, bot: authorId === BOT, system: false },
      webhookId: options.webhookId ?? null,
      content,
      createdTimestamp: options.createdAt ?? NOW + 1000,
      editedTimestamp: options.editedAt ?? null,
    };
  }
  for (let i = 1; i <= 4; i++) {
    const id = `member-topic-${i}`;
    assert.equal(
      recordGovernanceMessage(
        message(id, id, `困りごと ${i}。ルールの変更日をもっと探しやすくしてほしい。`, {
          createdAt: NOW + i * 1000,
        }),
      ),
      true,
    );
  }
  const intake = governanceDb.governanceDatabase.prepare(
    `SELECT thread_id,accepted FROM governance_civic_forum_intakes
    WHERE guild_id=? ORDER BY created_at`,
  ).all(current.guild.id);
  assert.deepEqual(
    intake.map((row) => row.accepted),
    [1, 1, 1, 0],
    'the fourth new topic is refused while replies remain unrestricted',
  );
  assert.equal(
    recordGovernanceMessage(
      message('reply-to-fourth', 'member-topic-4', '新しい相談が上限でも、この話題では普通に話し合える。', {
        createdAt: NOW + 5000,
      }),
    ),
    true,
  );
  assert.equal(
    recordGovernanceMessage(
      message('member-topic-1', 'member-topic-1', '困りごと 1。ルールの変更日をもっと探しやすくしてほしい。', {
        createdAt: NOW + 1000,
      }),
    ),
    false,
  );
  assert.equal(
    governanceDb.governanceDatabase.prepare(`SELECT COUNT(*) AS n FROM governance_civic_forum_intakes
    WHERE guild_id=?`).get(current.guild.id).n,
    4,
    'replayed starter does not consume another slot',
  );
  assert.equal(
    recordGovernanceMessage(
      message('bot-topic', 'bot-topic', 'botが作った議題です。', { authorId: BOT, createdAt: NOW + 5000 }),
    ),
    false,
  );
  assert.equal(
    recordGovernanceMessage(
      message('hook-topic', 'hook-topic', 'Webhookが作った議題です。', {
        webhookId: 'hook',
        createdAt: NOW + 6000,
      }),
    ),
    false,
  );
  assert.equal(
    governanceDb.governanceDatabase.prepare(`SELECT COUNT(*) AS n FROM governance_civic_forum_intakes
    WHERE guild_id=?`).get(current.guild.id).n,
    4,
    'bot and webhook never enter intake',
  );
  assert.equal(
    governanceDb.governanceDatabase.prepare(`SELECT COUNT(*) AS n FROM governance_civic_reply_versions`).get().n,
    0,
    'ordinary and refused forum topics are not stored as formal civic opinions',
  );
  recordGovernanceMessage(
    message('not-a-member', 'not-a-member', 'これは在籍しない人の相談として受理しない。', {
      member: false,
      createdAt: NOW + 7000,
    }),
  );
  assert.equal(
    governanceDb.governanceDatabase.prepare(`SELECT COUNT(*) AS n FROM governance_civic_forum_intakes
    WHERE guild_id=?`).get(current.guild.id).n,
    4,
    'a missing member cannot open a consultation',
  );

  const proposal = governanceDb.createProposal({
    guildId: current.guild.id,
    constitutionId: current.constitution.id,
    source: 'civic_review',
    kind: 'law',
    title: '公開の変更日',
    summary: '変更日を案内する。',
    status: current.constitution.rules.workflows.law.initial,
  });
  const source = { id: 'cforumfixture', kind: 'forum_issue', text: '変更日が分かりにくい。' };
  const issue = {
    title: '変更日の案内',
    summary: '変更日を探しやすくする。',
    decision: 'enact',
    reason: '変更日を確認できない参加者がいる。',
    alternatives: '現状維持と案内改善を比較する。',
    evidenceIds: [source.id],
    targetLawId: null,
    criteria: {
      harm: '変更日を確認できない。',
      urgency: '日次で点検する。',
      rights: '知る機会に関係する。',
      legalGap: '案内が不足する。',
      feasibility: '掲示可能。',
      waiting: '今回確認する。',
    },
  };
  const legalHash = governanceDb.getWorkflowInstance('proposal', proposal.id)?.legal_snapshot_hash;
  assert.ok(legalHash);
  storeCivicIssue({
    guildId: current.guild.id,
    day: '2027-01-15',
    item: issue,
    sources: [source],
    proposalId: proposal.id,
    legalHash,
    now: NOW + 5000,
  });
  const opened = await ensureCivicPost(current.guild, current.governance, proposal, NOW + 10_000);
  assert.equal(current.created.length, 1, 'one bot-owned public discussion is posted');
  assert.ok(getCivicIssue(proposal.id).opened_at);
  assert.equal(current.created[0].input.message.allowedMentions.parse.length, 0);
  const notice = current.created[0].starter.content;
  assert.match(notice, /返信やリアクションは票に数えません/);
  assert.ok(notice.includes(`<t:${Math.ceil(getCivicIssue(proposal.id).opinion_until / 1000)}:F>`));
  const again = await ensureCivicPost(current.guild, current.governance, opened, NOW + 20_000);
  assert.equal(again.forum_thread_id, opened.forum_thread_id);
  assert.equal(current.created.length, 1, 'retry keeps the same discussion thread');

  const threadId = opened.forum_thread_id;
  recordGovernanceMessage(
    message('before-opening', threadId, '公示前の古い返信を意見として受理しない。', {
      createdAt: getCivicIssue(proposal.id).opened_at - 1,
    }),
  );
  recordGovernanceMessage(
    message('after-deadline', threadId, '期限後の通常会話は意見台帳へ入れない。', {
      createdAt: getCivicIssue(proposal.id).opinion_until,
    }),
  );
  assert.equal(
    governanceDb.governanceDatabase.prepare(`SELECT COUNT(*) AS n FROM governance_civic_reply_versions`).get().n,
    0,
    'only the announced opinion interval can produce civic reply versions',
  );
  const first = message('member-reply', threadId, 'この案内なら変更日を確認しやすい。', {
    createdAt: NOW + 11_000,
  });
  assert.equal(recordGovernanceMessage(first), true);
  for (let i = 0; i < 5; i++) {
    assert.equal(
      recordGovernanceMessage(
        message(`ordinary-reply-${i}`, threadId, `追加の意見 ${i}。この事案について自由に話し合う。`, {
          createdAt: NOW + 11_100 + i,
        }),
      ),
      true,
    );
  }
  assert.equal(
    recordGovernanceMessage(
      message('bot-reply', threadId, 'Botによる議会記録', { authorId: BOT, createdAt: NOW + 11_200 }),
    ),
    false,
  );
  assert.equal(
    recordGovernanceMessage(
      message('webhook-reply', threadId, 'Webhookによる議会記録', { webhookId: 'hook', createdAt: NOW + 11_300 }),
    ),
    false,
  );
  assert.equal(
    recordGovernanceMessage(
      message('member-reply', threadId, '案内の場所をもう少し分かりやすくしてほしい。', {
        createdAt: NOW + 11_000,
        editedAt: NOW + 12_000,
      }),
    ),
    true,
  );
  recordGovernanceDeletion(first, NOW + 13_000);
  const versions = governanceDb.governanceDatabase.prepare(
    `SELECT kind,event_at FROM governance_civic_reply_versions
    WHERE message_id='member-reply' ORDER BY event_at`,
  ).all();
  assert.deepEqual(
    versions.map((row) => row.kind),
    ['upsert', 'upsert', 'delete'],
    'human reply creation, edit, and deletion are retained as separate revisions',
  );
  assert.equal(versions[1].event_at, NOW + 12_000);
  assert.equal(
    governanceDb.governanceDatabase.prepare(`SELECT COUNT(*) AS n FROM governance_civic_forum_intakes
    WHERE guild_id=?`).get(current.guild.id).n,
    4,
    'reply and edit do not consume another new-topic slot',
  );
  recordGovernanceDeletion(first, NOW + 13_000);
  assert.equal(
    governanceDb.governanceDatabase.prepare(`SELECT COUNT(*) AS n FROM governance_civic_reply_versions
    WHERE message_id='member-reply' AND kind='delete'`).get().n,
    1,
    'replayed deletion is idempotent',
  );
  const deskReply = message('free-reply',desk.id,'返信には件数制限がない。');
  deskReply.reference = {messageId:'earlier'};
  recordGovernanceMessage(deskReply);
  const newNote = message('desk-note',desk.id,'旧方式の受付数と合算する。',{ createdAt: NOW+9000 });
  recordGovernanceMessage(newNote);
  const row = governanceDb.governanceDatabase.prepare('SELECT accepted FROM governance_civic_forum_intakes WHERE thread_id=?');
  assert.equal(row.get('free-reply'),undefined);
  assert.equal(row.get('desk-note').accepted,0);
  const concurrent = fixture('g-desk-test',{newRules:true});
  await Promise.all([1,2].map(()=>ensureGovernanceParliamentForum(concurrent.guild,concurrent.governance)));
  assert.equal(concurrent.created.length,1);
  const managed = concurrent.created[0];
  managed.thread.ownerId = 'stranger';
  await assert.rejects(ensureGovernanceParliamentForum(concurrent.guild,concurrent.governance),/相談窓口/);
  assert.equal(concurrent.created.length,1);
  console.log('check-civic-forum: public/current permissions, intake, idempotent post, reply revisions passed');
} finally {
  Date.now = originalNow;
  rmSync(directory, { recursive: true, force: true });
}
