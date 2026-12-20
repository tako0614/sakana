import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'civic-sources-'));
process.env.DATABASE_PATH = join(dir, 'governance.sqlite');
try {
  const { ChannelType, MessageType, PermissionFlagsBits } = await import('discord.js');
  const {
    saveConsultationDesk, recordCivicForumThread,
    recordCivicForumReply,
    removeCivicForumReply,
    pruneCivicSourceHistory,
    getCivicSourceOrigin,
    getCivicRestartAt,
    setCivicRestartAt,
    markCivicForumThreadReviewed,
    collectCivicSources,
    collectCivicDiscussion,
  } = await import('../src/governance/civic-sources.js');
  const { validateDailyCivicInput } = await import('../src/governance/civic-review.js');
  const { recordActivity } = await import('../src/governance/db.js');
  const { db } = await import('../src/db.js');
  const { sha256 } = await import('../src/governance/policy.js');
  const t = 1_800_000_000_000;
  const intake = (threadId, now, authorId = 'u') =>
    recordCivicForumThread({
      guildId: 'g',
      threadId,
      authorId,
      createdAt: now,
      now,
      limit: 3,
    });
  assert.equal(intake('a', t).accepted, true);
  assert.equal(intake('a', t).accepted, true, 'retry is idempotent');
  assert.equal(intake('b', t + 1).accepted, true);
  assert.equal(intake('c', t + 2).accepted, true);
  assert.deepEqual(intake('d', t + 3), { accepted: false, nextAt: t + 86_400_000 });
  assert.equal(intake('d', t + 86_400_000).accepted, false, 'a rejected operation stays rejected');
  assert.equal(intake('new', t + 86_400_000).accepted, true, 'the oldest slot returns at exactly 24 hours');
  assert.equal(intake('e', t + 4, 'other').accepted, true, 'guild member quotas are separate');
  assert.equal(
    recordCivicForumThread({
      guildId: 'g',
      threadId: 'stale',
      authorId: 'late',
      createdAt: t,
      now: t + 6 * 86_400_000,
      limit: 3,
    }).accepted,
    true,
    'a public thread can be recovered inside the seven-day scan',
  );
  const backfill = (threadId, createdAt) =>
    recordCivicForumThread({
      guildId: 'g',
      threadId,
      authorId: 'backfill',
      createdAt,
      now: t + 6 * 86_400_000,
      limit: 3,
    });
  assert.equal(backfill('later-1', t + 30).accepted, true);
  assert.equal(backfill('later-2', t + 40).accepted, true);
  assert.equal(backfill('older', t + 10).accepted, true, 'an older post fits before two accepted later posts');
  assert.equal(backfill('later-3', t + 50).accepted, false, 'future accepted windows remain within the cap');
  assert.equal(backfill('earliest', t + 5).accepted, false, 'backfill cannot invalidate already accepted posts');

  const allow = () => ({
    has: (p) =>
      p === PermissionFlagsBits.ViewChannel || p === PermissionFlagsBits.ReadMessageHistory ||
      p === PermissionFlagsBits.SendMessagesInThreads,
  });
  const starter = {
    id: 'starter',
    content: '変更日が分からない',
    createdTimestamp: t,
    editedTimestamp: null,
    author: { id: 'person', bot: false },
    webhookId: null,
  };
  const cachedStarter = { ...starter, content: '削除・編集前のキャッシュ本文' };
  const forumReplies = new Map(Array.from({ length: 30 }, (_, i) => {
    const id = `forum-reply-${i}`;
    return [id, {
      id,
      content: `見落とした点 ${i}`,
      createdTimestamp: t + i + 1,
      editedTimestamp: null,
      author: { id: 'person', bot: false },
      webhookId: null,
    }];
  }));
  forumReplies.get('forum-reply-15').content = '修正済みの見落とし 15';
  const historicalReply = {
    id: 'historical-reply',
    content: '数日前から続く話し合い',
    createdTimestamp: t - 2 * 86_400_000,
    editedTimestamp: null,
    author: { id: 'person', bot: false },
    webhookId: null,
  };
  const forumThread = {
    id: 'fresh',
    name: '法の変更日',
    createdTimestamp: t,
    parentId: 'forum',
    permissionsFor: allow,
    fetchStarterMessage: async (options) => {
      assert.deepEqual(options, { force: true, cache: false });
      return options.force ? starter : cachedStarter;
    },
    messages: {
      fetch: async (options) => {
        assert.equal(options.cache, false);
        if (options.message) {
          assert.equal(options.force, true);
          assert.equal(options.message, historicalReply.id);
          return historicalReply;
        }
        return forumReplies;
      },
    },
  };
  const forumThreads = new Map([['fresh', forumThread]]);
  const forum = {
    id: 'forum',
    type: ChannelType.GuildForum,
    isTextBased: () => false,
    permissionsFor: allow,
    threads: {
      fetchActive: async () => ({ threads: new Map(forumThreads) }),
      fetchArchived: async () => ({ threads: new Map() }),
    },
  };
  const messages = new Map();
  const publicMessages = new Map([
    ['human', {
      id: 'human',
      content: '規則が見つからない <@1234>',
      createdTimestamp: t,
      author: { id: 'person', bot: false },
      webhookId: null,
    }],
    ['human-copy', {
      id: 'human-copy',
      content: '規則が見つからない <@1234>',
      createdTimestamp: t,
      author: { id: 'person', bot: false },
      webhookId: null,
    }],
    ['robot', {
      id: 'robot',
      content: 'bot statement',
      createdTimestamp: t,
      author: { id: 'robot', bot: true },
      webhookId: null,
    }],
    ['hook', {
      id: 'hook',
      content: 'webhook statement',
      createdTimestamp: t,
      author: { id: 'webhook', bot: false },
      webhookId: 'hook',
    }],
  ]);
  for (let i = 0; i < 6; i++) {
    publicMessages.set(`flood-${i}`, {
      id: `flood-${i}`,
      guildId: 'g',
      channelId: 'public',
      type: MessageType.Default,
      content: '同じ公開文を繰り返します',
      createdTimestamp: t - 100 + i,
      editedTimestamp: null,
      author: { id: 'flooder', bot: false, system: false },
      webhookId: null,
      attachments: { size: 0 },
      stickers: { size: 0 },
      reference: null,
      pinned: false,
      mentions: { everyone: false, users: { size: 0 }, roles: { size: 0 }, channels: { size: 0 } },
    });
    recordActivity({
      messageId: `flood-${i}`,
      guildId: 'g',
      channelId: 'public',
      parentId: null,
      userId: 'flooder',
      activityDate: '2027-01-15',
      contentHash: `flood-${i}`,
      content: '同じ公開文を繰り返します',
      createdAt: t - 100 + i,
    });
  }
  for (let i = 0; i < 6; i++) {
    publicMessages.set(`edited-flood-${i}`, {
      id: `edited-flood-${i}`,
      guildId: 'g',
      channelId: 'public',
      type: MessageType.Default,
      content: '編集済みを含む同一投稿群',
      createdTimestamp: t - 50 + i,
      editedTimestamp: i === 0 ? t - 49 : null,
      author: { id: 'edited-flooder', bot: false, system: false },
      webhookId: null,
      attachments: { size: 0 },
      stickers: { size: 0 },
      reference: null,
      pinned: false,
      mentions: { everyone: false, users: { size: 0 }, roles: { size: 0 }, channels: { size: 0 } },
    });
    recordActivity({
      messageId: `edited-flood-${i}`,
      guildId: 'g',
      channelId: 'public',
      parentId: null,
      userId: 'edited-flooder',
      activityDate: '2027-01-15',
      contentHash: `edited-flood-${i}`,
      content: '編集済みを含む同一投稿群',
      createdAt: t - 50 + i,
    });
  }
  const stalePublic = new Map([['removed', {
    id: 'removed',
    content: '削除済みの古い根拠',
    createdTimestamp: t,
    author: { id: 'person', bot: false },
    webhookId: null,
  }]]);
  const publicChannel = {
    id: 'public',
    type: ChannelType.GuildText,
    parentId: null,
    isTextBased: () => true,
    isDMBased: () => false,
    isThread: () => false,
    permissionsFor: allow,
    messages: {
      fetch: async (options) => {
        assert.deepEqual({ force: options.force, cache: options.cache }, { force: true, cache: false });
        const live = publicMessages.get(options.message);
        if (live) return live;
        if (stalePublic.has(options.message)) throw Object.assign(new Error('Unknown Message'), { code: 10008 });
        return null;
      },
    },
  };
  publicMessages.get('human').createdTimestamp = t + 1;
  for (const id of publicMessages.keys()) {
    const message = publicMessages.get(id);
    recordActivity({
      messageId: id,
      guildId: 'g',
      channelId: 'public',
      parentId: null,
      userId: id.startsWith('flood-') || id.startsWith('edited-flood-') ? message.author.id : id,
      activityDate: '2027-01-15',
      contentHash: id,
      content: id.startsWith('flood-') || id.startsWith('edited-flood-') ? message.content : id,
      createdAt: id === 'human' ? t + 1 : t,
    });
  }
  publicMessages.get('human').content = '変更後の現行本文 <@1234>';
  recordActivity({
    messageId: 'removed',
    guildId: 'g',
    channelId: 'public',
    parentId: null,
    userId: 'person',
    activityDate: '2027-01-15',
    contentHash: 'removed',
    content: '削除済みの古い根拠',
    createdAt: t,
  });
  recordActivity({
    messageId: historicalReply.id,
    guildId: 'g',
    channelId: 'fresh',
    parentId: 'forum',
    userId: 'person',
    activityDate: '2027-01-13',
    contentHash: 'historical-reply',
    content: historicalReply.content,
    createdAt: historicalReply.createdTimestamp,
  });
  const discussion = {
    id: 'discussion',
    parentId: 'forum',
    isThread: () => true,
    permissionsFor: allow,
    messages: {
      fetch: async (options) => {
        assert.equal(options.cache, false);
        return new Map([...messages].sort((a, b) => b[1].createdTimestamp - a[1].createdTimestamp));
      },
    },
  };
  let memberPresent = true;
  const guild = {
    id: 'g',
    roles: { everyone: { id: 'everyone' } },
    members: {
      fetchMe: async (options) => {
        assert.deepEqual(options, { force: true, cache: false });
        return { id: 'bot' };
      },
      fetch: async (options) => {
        assert.deepEqual({ force: options.force, cache: options.cache }, { force: true, cache: false });
        return memberPresent ? ({ id: options.user, user: { id: options.user, bot: false } }) : null;
      },
    },
    channels: {
      fetch: async (id, options) => {
        if (id === undefined) {
          assert.deepEqual(options, { cache: false });
          return new Map([['forum', forum], ['public', publicChannel]]);
        }
        assert.deepEqual(options, { force: true, cache: false });
        return ({ forum, discussion, public: publicChannel }[id] ?? null);
      },
    },
  };
  const governance = {
    guild_id: 'g',
    parliament_forum_id: 'forum',
    court_forum_id: '',
    statute_forum_id: '',
    procedure_channel_id: '',
    category_id: null,
  };
  const policy = { recentDays: 7, proposalsPerDay: 3 };
  const constitution = { id: 1, content: 'test constitution' };
  const lawText = '公開された現行条文';
  const provisions = '{}';
  const lawHash = sha256(`${lawText}\n${provisions}`);
  db.prepare(`INSERT INTO governance_laws
    (id,guild_id,proposal_id,code,title,text,provisions_json,content_hash,constitution_id,status,effective_at)
    VALUES(1,'g',1,'TEST-1','公開法',?,?,?,1,'active',?)`).run(lawText, provisions, lawHash, t - 1);
  db.prepare(`INSERT INTO governance_statute_publications
    (guild_id,instrument_type,instrument_id,forum_thread_id,forum_message_id,publication_status,content_hash,created_at,updated_at)
    VALUES('g','law','1','fresh','starter','現行法',?,?,?)`).run(lawHash, t - 1, t - 1);
  db.prepare(`INSERT INTO governance_proposals
    (id,guild_id,kind,source,title,summary,status,constitution_id,vote_scope,forum_thread_id,created_at,updated_at)
    VALUES(100,'g','law','civic_review','意見受付','意見受付','drafting',1,'all','discussion',?,?)`).run(t, t);
  db.prepare(`INSERT INTO governance_civic_issues
    (id,guild_id,day,issue_key,issue_json,issue_hash,sources_json,evidence_hash,proposal_id,created_at,
      opened_at,opinion_until,thread_id)
    VALUES(100,'g','2027-01-15','fixture','{}','hash','[]','hash',100,?,?,?,'discussion')`)
    .run(t, t, t + 100);
  const deskNotes = new Map();
  const desk = {id:'desk',ownerId:'bot',name:'相談・提案',parentId:'forum',createdTimestamp:t-10,
    permissionsFor:allow, messages:{fetch: async () => deskNotes}};
  saveConsultationDesk('g','forum',desk.id);
  forumThreads.set(desk.id,desk);
  for(let i=0;i<6;i++) deskNotes.set('note-'+i,{
    id:'note-'+i,channelId:desk.id,guildId:'g',author:{id:'resident',bot:i===5},content:'相談内容'+i,
    createdTimestamp:t+i,reference:i===4?{messageId:'note-0'}:null
  });
  const readDesk = async () => (await collectCivicSources({guild,governance,constitution,policy,now:t+1000}))
    .filter(x => x.kind==='forum_issue' && x.text.includes('議会への相談'));
  assert.equal((await readDesk()).length,3);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM civic_consultation_messages").get().n,4);
  deskNotes.delete('note-0');
  deskNotes.get('note-1').content='編集後の相談';
  const afterEdit = await readDesk();
  assert.equal(afterEdit.length,2);
  assert.ok(afterEdit.some(s=>s.text.includes('編集後の相談')));
  assert.ok(afterEdit.every(s=>!s.text.includes('相談内容0')&&!s.text.includes('相談内容3')));
  desk.ownerId='not-bot';
  assert.equal((await readDesk()).length,0);
  forumThreads.delete(desk.id);
  const collected = await collectCivicSources({ guild, governance, constitution, policy, now: t + 1000 });
  validateDailyCivicInput({ guildId: 'g', constitution, sources: collected, activeLaws: [], limit: 10 });
  assert.equal(collected.filter((x) => x.kind === 'forum_issue').length, 1);
  assert.equal(
    collected.filter((x) => x.kind === 'current_law').length,
    1,
    'published law in visible parliament thread is readable when statute forum is unset',
  );
  governance.statute_forum_id = 'configured-but-inaccessible';
  assert.equal(
    (await collectCivicSources({ guild, governance, constitution, policy, now: t + 1000 }))
      .filter((x) => x.kind === 'current_law').length,
    0,
    'configured statute forum never falls back',
  );
  governance.statute_forum_id = '';
  assert.equal(collected.filter((x) => x.kind === 'public_message').length, 2, 'bot and webhook are excluded');
  const floodEvidence = collected.find((x) =>
    x.kind === 'public_message' && x.text.includes('匿名の日次集計')
  );
  assert.ok(floodEvidence, 'six identical current public messages create one anonymous daily aggregate');
  assert.ok(!floodEvidence.text.includes('flooder') && !floodEvidence.text.includes('flood-0'));
  assert.ok(!floodEvidence.text.includes('同じ公開文を繰り返します'));
  assert.ok(!floodEvidence.text.includes('edited-flooder'), 'edited messages are not verified evidence');
  assert.ok(
    collected.find((x) => x.kind === 'public_message').text.includes('変更後の現行本文'),
    'the edited live message replaces archived content',
  );
  assert.ok(collected.find((x) => x.kind === 'public_message').text.includes('[参加者]'), 'mention is redacted');
  assert.ok(
    collected.every((x) => !x.text.includes('削除済みの古い根拠')),
    'a deleted cached message is excluded',
  );
  const issue = collected.find((x) => x.kind === 'forum_issue');
  assert.ok(
    issue.text.includes('見落とした点 0') && issue.text.includes('見落とした点 29'),
    'conversation sample includes early and late replies',
  );
  assert.ok(issue.text.includes('数日前から続く話し合い'), 'history uses an uncached current fetch');
  assert.ok(
    issue.text.includes('修正済みの見落とし 15') && !issue.text.includes('削除・編集前のキャッシュ本文'),
    'forum discussion and starter do not reuse stale cache data',
  );
  assert.ok(issue.id && !issue.id.includes('fresh'), 'source ID is opaque');
  assert.equal(getCivicSourceOrigin('g', issue.id)?.originKey, 'g:fresh');
  assert.equal(getCivicSourceOrigin('other', issue.id), null, 'provenance is guild-scoped');
  memberPresent = false;
  assert.equal(
    (await collectCivicSources({ guild, governance, constitution, policy, now: t + 1001 }))
      .filter((x) => x.kind === 'forum_issue').length,
    1,
    'accepted public topic survives author departure',
  );
  memberPresent = true;
  starter.content = '変更日をもっと見つけやすく';
  starter.editedTimestamp = t + 1;
  const revised = (await collectCivicSources({ guild, governance, constitution, policy, now: t + 2 })).find((x) =>
    x.kind === 'forum_issue'
  );
  assert.notEqual(revised.id, issue.id, 'edited source receives a new local ID');
  assert.equal(getCivicSourceOrigin('g', revised.id)?.originKey, 'g:fresh');
  assert.equal(markCivicForumThreadReviewed('g', 'fresh', t + 1), true);
  assert.equal(markCivicForumThreadReviewed('g', 'fresh', t + 1), false, 'review marker is idempotent');
  publicChannel.permissionsFor = () => ({ has: (p) => p === PermissionFlagsBits.ViewChannel });
  assert.equal(
    (await collectCivicSources({ guild, governance, constitution, policy, now: t + 1002 }))
      .filter((x) => x.kind === 'public_message').length,
    0,
    'everyone needs ReadMessageHistory',
  );
  publicChannel.permissionsFor = allow;
  forumThread.permissionsFor = () => ({ has: () => false });
  assert.equal(
    (await collectCivicSources({ guild, governance, constitution, policy, now: t + 2 })).filter((x) =>
      x.kind === 'forum_issue'
    ).length,
    0,
    'a private thread is excluded on readback',
  );

  const oldCreated = t - 8 * 86_400_000;
  const oldMessage = (id, content, createdTimestamp = oldCreated, editedTimestamp = null) => ({
    id,
    content,
    createdTimestamp,
    editedTimestamp,
    author: { id: 'veteran', bot: false },
    webhookId: null,
  });
  const oldThread = (id, starterMessage, replies, permissionsFor = allow) => ({
    id,
    name: `相談 ${id}`,
    createdTimestamp: oldCreated,
    parentId: 'forum',
    permissionsFor,
    fetchStarterMessage: async (options) => {
      assert.deepEqual(options, { force: true, cache: false });
      return starterMessage
        ? { ...starterMessage, author: { ...starterMessage.author, id: 'veteran-' + id } }
        : null;
    },
    messages: {
      fetch: async (options) => {
        assert.equal(options.cache, false);
        assert.equal(options.message, undefined);
        return new Map(replies.map((message) => [message.id, message]));
      },
    },
  });
  const oldCases = [
    oldThread('old-active', oldMessage('old-active', '八日前の投稿'), [
      oldMessage('old-claim', '古い反証', oldCreated + 1),
      oldMessage('old-revised', '今日編集した反証', oldCreated + 2, t + 400),
      oldMessage('new-reply', '今日の新しい反証', t + 300),
    ]),
    oldThread('old-only', oldMessage('old-only', '八日前の投稿だけ'), [
      oldMessage('old-only-reply', '八日前の返信', oldCreated + 1),
    ]),
    oldThread('old-deleted', null, []),
    oldThread('old-deleted-recent', null, [oldMessage('still-live', '今日の返信', t + 350)]),
    oldThread('old-private', oldMessage('old-private', '以前の非公開投稿'), [
      oldMessage('private-reply', '非公開の最近の返信', t + 360),
    ], () => ({ has: () => false })),
    oldThread('old-unaccepted', oldMessage('old-unaccepted', '未受理の投稿'), [
      oldMessage('unaccepted-reply', '未受理の最近の返信', t + 370),
    ]),
  ];
  for (const thread of oldCases) {
    forumThreads.set(thread.id, thread);
    if (thread.id !== 'old-unaccepted') {
      assert.equal(
        recordCivicForumThread({
          guildId: 'g',
          threadId: thread.id,
          authorId: 'veteran-' + thread.id,
          createdAt: oldCreated,
          now: t,
          limit: 3,
        }).accepted,
        true,
      );
    }
  }
  const olderSources = (await collectCivicSources({ guild, governance, constitution, policy, now: t + 1000 }))
    .filter((source) => source.kind === 'forum_issue');
  const olderByOrigin = new Map(
    olderSources.map((source) => [getCivicSourceOrigin('g', source.id)?.originKey, source]),
  );
  assert.deepEqual([...olderByOrigin.keys()].sort(), ['g:old-active', 'g:old-deleted-recent']);
  assert.ok(olderByOrigin.get('g:old-active').text.includes('今日の新しい反証'));
  assert.ok(olderByOrigin.get('g:old-active').text.includes('今日編集した反証'));
  assert.ok(
    !olderByOrigin.get('g:old-active').text.includes('八日前の投稿') &&
      !olderByOrigin.get('g:old-active').text.includes('古い反証'),
    'old starter and unedited replies are not reused as recent evidence',
  );
  assert.ok(
    olderByOrigin.get('g:old-deleted-recent').text.includes('今日の返信'),
    'a deleted starter does not hide a still-public recent reply',
  );

  const reply = (id, content, createdTimestamp, editedTimestamp = null) => ({
    id,
    content,
    createdTimestamp,
    editedTimestamp,
    author: { id: 'person', bot: false },
    webhookId: null,
    guildId: 'g',
    channelId: 'discussion',
  });
  const one = reply('one', '最初の意見', t + 10);
  recordCivicForumReply(one, t + 10);
  messages.set(one.id, one);
  const two = reply('two', '締切前の意見', t + 20);
  recordCivicForumReply(two, t + 20);
  const edited = reply('two', '締切後の編集', t + 20, t + 200);
  recordCivicForumReply(edited, t + 200);
  messages.set(two.id, edited);
  const deleted = reply('three', '削除前の意見', t + 30);
  recordCivicForumReply(deleted, t + 30);
  removeCivicForumReply({ guildId: 'g', threadId: 'discussion', messageId: 'three', deletedAt: t + 200 });
  const before = reply('four', '締切前に削除', t + 40);
  recordCivicForumReply(before, t + 40);
  removeCivicForumReply({ guildId: 'g', threadId: 'discussion', messageId: 'four', deletedAt: t + 80 });
  const sources = await collectCivicDiscussion({
    guild,
    governance,
    threadId: 'discussion',
    openedAt: t,
    cutoff: t + 100,
    now: t + 300,
  });
  assert.deepEqual(sources.map((x) => x.text).sort(), ['最初の意見', '締切前の意見', '削除前の意見'].sort());
  recordCivicForumReply(reply('before-open', '会期前の意見', t - 1), t + 300);
  recordCivicForumReply(reply('after-cutoff', '期限後の意見', t + 100), t + 300);
  assert.equal(
    db.prepare(`SELECT COUNT(*) AS n FROM governance_civic_reply_versions
    WHERE message_id IN ('before-open','after-cutoff')`).get().n,
    0,
    'only messages created inside the announced opinion window are stored',
  );
  const unresolved = reply('unresolved', '現在だけの本文', t + 50, t + 200);
  messages.set(unresolved.id, unresolved);
  await assert.rejects(
    collectCivicDiscussion({
      guild,
      governance,
      threadId: 'discussion',
      openedAt: t,
      cutoff: t + 100,
      now: t + 300,
    }),
    /復元/,
  );
  messages.delete(unresolved.id);
  const atBoundary = reply('boundary', '締切ぴったり', t + 100);
  messages.set(atBoundary.id, atBoundary);
  assert.equal(
    (await collectCivicDiscussion({
      guild,
      governance,
      threadId: 'discussion',
      openedAt: t,
      cutoff: t + 100,
      now: t + 300,
    })).length,
    3,
  );
  messages.delete(atBoundary.id);
  const blank = reply('blank', '   ', t + 60);
  messages.set(blank.id, blank);
  assert.equal(
    (await collectCivicDiscussion({
      guild,
      governance,
      threadId: 'discussion',
      openedAt: t,
      cutoff: t + 100,
      now: t + 300,
    })).length,
    3,
  );
  messages.delete(blank.id);
  const discussionInput = {
    guild,
    governance,
    threadId: 'discussion',
    openedAt: t,
    cutoff: t + 100,
    now: t + 300,
  };
  // Keep the two original live messages available so missing-deletion checks still run.
  const originals = [...messages.values()];
  const many = Array.from({ length: 510 }, (_, index) =>
    reply(
      String(10_000 + index),
      index === 509 ? '意見0' : '意見' + index,
      t + 50,
    ));
  many.push(...originals);
  discussion.messages.fetch = async ({ before, limit }) => {
    const from = before ? many.findIndex((m) => m.id === before) + 1 : 0;
    return new Map(many.slice(from, from + limit).map((m) => [m.id, m]));
  };
  const saved = await collectCivicDiscussion(discussionInput);
  assert.equal(
    saved.filter((s) => s.text.startsWith('意見')).length,
    510,
    'full record retains all timely replies including matching texts',
  );
  assert.equal(new Set(saved.map((s) => s.id)).size, saved.length);
  discussion.messages.fetch = async () => new Map(many.slice(0, 100).map((m) => [m.id, m]));
  await assert.rejects(collectCivicDiscussion(discussionInput), /続きのページ/);
  discussion.permissionsFor = () => ({ has: (p) => p !== PermissionFlagsBits.SendMessagesInThreads });
  await assert.rejects(collectCivicDiscussion(discussionInput), /返信機会/);
  discussion.permissionsFor = allow;
  discussion.archived = true;
  await assert.rejects(collectCivicDiscussion(discussionInput), /返信機会/);
  discussion.archived = false;
  discussion.messages.fetch = async () => {
    throw new Error('permission denied');
  };
  await assert.rejects(
    collectCivicDiscussion({
      guild,
      governance,
      threadId: 'discussion',
      openedAt: t,
      cutoff: t + 100,
      now: t + 300,
    }),
    /permission denied/,
  );
  const versionCount = db.prepare(`SELECT COUNT(*) AS n FROM governance_civic_reply_versions`).get().n;
  db.prepare(`UPDATE governance_civic_issues SET opinions_json='[]' WHERE proposal_id=100`).run();
  recordCivicForumReply(reply('after-freeze', '固定後の意見', t + 50, t + 400), t + 400);
  removeCivicForumReply({ guildId: 'g', threadId: 'discussion', messageId: 'one', deletedAt: t + 400 });
  assert.equal(
    db.prepare(`SELECT COUNT(*) AS n FROM governance_civic_reply_versions`).get().n,
    versionCount,
    'frozen proceedings do not keep adding reply revisions',
  );
  await assert.rejects(
    collectCivicDiscussion({
      guild,
      governance,
      threadId: 'discussion',
      openedAt: t,
      cutoff: t + 100,
      now: t + 400,
    }),
    /事案/,
  );
  assert.deepEqual(
    pruneCivicSourceHistory({
      now: t + 10 * 86_400_000,
      recentDays: 7,
      repliesBefore: t + 1,
      protectedThreadIds: ['discussion'],
    }),
    { intakes: 3, versions: 0, origins: 0 },
  );
  const retainedIntake = db.prepare(`SELECT accepted,author_id FROM governance_civic_forum_intakes
    WHERE thread_id='old-active'`).get();
  assert.equal(retainedIntake.accepted, 1, 'daily pruning keeps accepted old consultations eligible');
  assert.equal(retainedIntake.author_id, '', 'old intake author identifiers are removed');
  oldCases[0].messages.fetch = async (options) => {
    assert.equal(options.cache, false);
    return new Map([['after-prune', oldMessage('after-prune', '後日の新しい反証', t + 10 * 86_400_000 + 200)]]);
  };
  const afterPrune = (await collectCivicSources({
    guild,
    governance,
    constitution,
    policy,
    now: t + 10 * 86_400_000 + 1000,
  })).filter((source) => source.kind === 'forum_issue');
  assert.ok(
    afterPrune.some((source) =>
      getCivicSourceOrigin('g', source.id)?.originKey === 'g:old-active' &&
      source.text.includes('後日の新しい反証')
    ),
    'accepted old consultation remains readable after intake pruning',
  );
  const restartAt = t + 10 * 86_400_000;
  assert.equal(setCivicRestartAt('g', restartAt), restartAt);
  assert.equal(getCivicRestartAt('g'), restartAt);
  assert.equal(getCivicRestartAt('other-guild'), null, 'restart time is guild scoped');
  assert.deepEqual(recordCivicForumThread({
    guildId: 'g', threadId: 'old-replay', authorId: 'old-author', createdAt: t,
    now: restartAt + 1, limit: 3,
  }), { accepted: false, nextAt: null }, 'old thread cannot be newly accepted after restart');
  const restarted = await collectCivicSources({ guild, governance, constitution, policy, now: restartAt + 1000 });
  assert.ok(!restarted.some((source) => source.kind === 'forum_issue'),
    'pre-restart topics and their newer replies are not fresh evidence');
  assert.equal(restarted.filter((source) => source.kind === 'public_message').length, 0,
    'pre-restart public messages are not fresh evidence');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM governance_laws WHERE guild_id=\'g\'').get().n, 1,
    'the pre-restart law remains stored for history/reference');
  const afterRestartAt = restartAt + 200;
  const afterRestart = {
    ...oldThread('after-restart', oldMessage('after-restart', '新法下の新しい相談', afterRestartAt), [
      oldMessage('after-restart-reply', '新しい根拠', afterRestartAt + 20),
    ]),
    createdTimestamp: afterRestartAt,
  };
  forumThreads.set(afterRestart.id, afterRestart);
  assert.equal(recordCivicForumThread({
    guildId: 'g', threadId: afterRestart.id, authorId: 'veteran-after-restart',
    createdAt: afterRestartAt, now: afterRestartAt + 20, limit: 3,
  }).accepted, true, 'new law period accepts new consultation input');
  assert.ok((await collectCivicSources({ guild, governance, constitution, policy, now: restartAt + 1000 }))
    .some((source) => source.kind === 'forum_issue' && getCivicSourceOrigin('g', source.id)?.originKey === 'g:after-restart'));
  console.log('civic sources: quota, visibility, cutoff revisions, deletions, and fetch failure passed');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
