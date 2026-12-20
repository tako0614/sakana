import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = mkdtempSync(join(tmpdir(), 'sakana-civic-legality-'));
process.env.DATABASE_PATH = ':memory:';
process.env.ARCHIVE_DB_PATH = join(root, 'archive.sqlite');
process.env.MEMORY_EMBEDDINGS = '0';
try {
  const { civicPunishableFrom, civicLawForAct, civicDetectionWindow } = await import(
    '../src/governance/civic-legality.js'
  );
  const {
    governanceDatabase: db,
    getLaw,
    civicLawAtTime,
    recordLawPromulgation,
    enactLaw,
    createCase,
    lawForCase,
  } = await import('../src/governance/db.js');
  const { publishFormalLawNotice } = await import('../src/governance/lawsite.js');
  const { sha256 } = await import('../src/governance/policy.js');
  const { ChannelType, PermissionFlagsBits } = await import('discord.js');
  const lawHash = sha256('全文\n{}');

  db.prepare(`INSERT INTO governance_guilds
    (guild_id,trusted_role_id,appeal_role_id,parliament_forum_id,court_forum_id,court_chat_channel_id,created_at,updated_at)
    VALUES ('g1','r1','r2','parliament','court','court-chat',1,1)`).run();
  db.prepare(`INSERT INTO governance_laws
    (id,guild_id,proposal_id,code,title,text,provisions_json,content_hash,constitution_id,status,effective_at,ended_at,enacted_at)
    VALUES (1,'g1',1,'L1','試験法','全文','{}',?,1,'active',120,200,100)`).run(lawHash);
  const beforeEnact = Date.now();
  const newlyEnacted = enactLaw({
    guildId: 'g1',
    proposalId: 2,
    code: 'L2',
    title: '新法',
    text: '新法本文',
    provisions: {},
    constitutionId: 1,
    effectiveAt: 50,
  });
  assert.ok(newlyEnacted.enacted_at >= beforeEnact && newlyEnacted.enacted_at <= Date.now());
  assert.equal(newlyEnacted.published_at, null);
  assert.equal(civicLawAtTime('g1', newlyEnacted.id, 150), null, 'past effectiveAt cannot bypass publication');
  assert.equal(civicLawAtTime('g1', 1, 150), null, 'unknown publication time blocks new civic case');
  const law = { ...getLaw(1), enacted_at: 100, published_at: 130 };
  const act = { guildId: 'g1', lawId: 1, lawHash, occurredAt: 130, scopeVerified: true };
  assert.equal(civicPunishableFrom(law), 130);
  assert.deepEqual(civicLawForAct(law, act), { allowed: true, punishableFrom: 130 });
  for (
    const [patch, reason] of [
      [{ occurredAt: 129 }, 'before_law'],
      [{ occurredAt: 200 }, 'after_law'],
      [{ occurredAt: null }, 'unknown_time'],
      [{ lawHash: 'version-b' }, 'wrong_version'],
      [{ lawId: 2 }, 'wrong_law'],
      [{ guildId: 'g2' }, 'wrong_law'],
      [{ scopeVerified: false }, 'outside_scope'],
    ]
  ) assert.equal(civicLawForAct(law, { ...act, ...patch }).reason, reason);
  for (const key of ['enacted_at', 'published_at', 'effective_at']) {
    assert.equal(civicLawForAct({ ...law, [key]: null }, act).reason, 'unknown_time', key);
  }
  assert.equal(civicLawForAct({ ...law, ended_at: null }, { ...act, occurredAt: 200 }).allowed, true);
  const events = [100, 129, 130, 150, 199, 200, 201].map((created_at) => ({ created_at }));
  assert.deepEqual(civicDetectionWindow(law, events, 90, 200).map((x) => x.created_at), [130, 150, 199]);
  assert.deepEqual(civicDetectionWindow({ ...law, published_at: null }, events, 90, 200), []);
  assert.deepEqual(civicDetectionWindow(law, events, 201, 199), []);

  let posts = 0;
  const marker = `[sakana-law:g1:1:${lawHash}]`;
  const noticeText = [
    marker,
    '## 正式法令公示 #1',
    law.title,
    `法令版 SHA-256: ${lawHash}`,
    '施行時刻: <t:0:F>',
    '全文と実行定義は添付の JSON に収録しています。',
  ].join('\n');
  const fileBytes = Buffer.from(
    JSON.stringify({
      guildId: 'g1',
      lawId: 1,
      contentHash: lawHash,
      title: law.title,
      text: law.text,
      provisions: law.provisions,
    }),
  );
  const fileSize = fileBytes.length;
  const digest = sha256(fileBytes);
  const starter = {
    id: 'message-1',
    guildId: 'g1',
    channelId: 'thread-1',
    author: { id: 'app' },
    content: noticeText,
    createdTimestamp: 130,
    attachments: new Map([['attachment', { name: 'law-1.json', size: fileSize, description: digest }]]),
  };
  let starterReads = 0;
  const thread = {
    id: 'thread-1',
    guildId: 'g1',
    parentId: 'parliament',
    ownerId: 'app',
    name: '法令公示 #1 試験法',
    isThread: () => true,
    fetchStarterMessage: async () => {
      starterReads += 1;
      return starter;
    },
  };
  let activeThreads = [];
  let archivedThreads = [];
  const forum = {
    type: ChannelType.GuildForum,
    guildId: 'g1',
    permissionsFor: () => ({
      has: (permission) =>
        permission === PermissionFlagsBits.ViewChannel || permission === PermissionFlagsBits.ReadMessageHistory,
    }),
    threads: {
      fetchActive: async () => ({ threads: new Map(activeThreads.map((row) => [row.id, row])) }),
      fetchArchived: async () => ({
        threads: new Map(archivedThreads.map((row) => [row.id, row])),
        hasMore: false,
      }),
      create: async (input) => {
        posts += 1;
        assert.match(input.message.content, /正式法令公示/);
        assert.match(input.message.content, new RegExp(lawHash));
        assert.deepEqual(input.message.allowedMentions, { parse: [] });
        assert.equal(input.message.files.length, 1);
        assert.equal(input.message.files[0].description, digest);
        assert.deepEqual(input.message.files[0].attachment, fileBytes);
        return thread;
      },
    },
  };
  const guild = {
    id: 'g1',
    client: { user: { id: 'app' } },
    roles: { everyone: {} },
    channels: { fetch: async (id) => id === 'parliament' ? forum : id === 'thread-1' ? thread : null },
  };
  const first = await publishFormalLawNotice(guild, law);
  assert.equal(first.publishedAt, 130, 'Discord message time is the fact, not the local clock');
  assert.equal(posts, 1);
  activeThreads = [thread];
  assert.deepEqual(await publishFormalLawNotice(guild, law), first, 'post before DB write is recovered');
  assert.equal(posts, 1);
  const fake = {
    ...thread,
    id: 'fake-thread',
    ownerId: 'other',
    fetchStarterMessage: async () => {
      throw new Error('foreign posts must not be fetched');
    },
  };
  const unrelated = {
    ...thread,
    id: 'unrelated-thread',
    name: '別の法令公示',
    fetchStarterMessage: async () => {
      throw new Error('unrelated posts must not be fetched');
    },
  };
  activeThreads = [fake, unrelated, thread];
  const readsBefore = starterReads;
  assert.deepEqual(await publishFormalLawNotice(guild, law), first);
  assert.equal(starterReads, readsBefore + 1, 'search fetches only bot-owned candidate starters');
  const impersonation = {
    ...thread,
    id: 'fake-thread',
    fetchStarterMessage: async () => ({ ...starter, channelId: 'fake-thread', author: { id: 'other' } }),
  };
  activeThreads = [impersonation, thread];
  assert.deepEqual(await publishFormalLawNotice(guild, law), first, 'same-name impostor is ignored');
  activeThreads = [];
  archivedThreads = [thread];
  assert.deepEqual(await publishFormalLawNotice(guild, law), first, 'archived public notice is recovered');
  assert.equal(posts, 1);
  assert.equal(recordLawPromulgation(first).published_at, 130);
  assert.equal(civicLawAtTime('g1', 1, 129), null);
  assert.equal(civicLawAtTime('g1', 1, 130)?.id, 1);
  assert.equal(civicLawAtTime('g1', 1, 200), null);
  assert.equal(civicLawAtTime('g2', 1, 150), null);
  assert.equal(recordLawPromulgation(first).published_at, 130, 'receipt replay is idempotent');
  assert.throws(() => recordLawPromulgation({ ...first, publishedAt: 131 }), /競合/);
  assert.throws(() => recordLawPromulgation({ ...first, contentHash: 'wrong' }), /一致/);
  assert.throws(() => recordLawPromulgation({ ...first, forumMessageId: 'other' }), /一致/);
  const civic = {
    version: 1,
    voteMode: 'all',
    observerRoleId: null,
    recentDays: 7,
    discussionHours: 24,
    reviewHours: 48,
    proposalsPerDay: 3,
    ballotHours: 12,
    maxBallots: 5,
    hourJst: 9,
  };
  db.prepare(`INSERT INTO governance_constitutions
    (id,guild_id,version,content,policy_json,content_hash,policy_hash,status,enacted_by,enacted_at,
     rules_json,rules_hash,compiler_version)
    VALUES (2,'g1',2,'civic','{"schemaVersion":1}','civic-hash','policy-hash','active','fixture',1,?,'rules-hash',1)`)
    .run(JSON.stringify({ $schema: 'sakana.legal-system/v2', parliament: { civic } }));
  const caseInput = {
    guildId: 'g1',
    kind: 'criminal',
    reporterId: 'reporter',
    accusedId: 'accused',
    lawId: 1,
    offenseCode: 'O1',
    summary: '境界試験',
    constitutionId: 2,
  };
  const casesBefore = db.prepare('SELECT COUNT(*) AS n FROM governance_cases').get().n;
  assert.throws(() => createCase({ ...caseInput, allegedAt: 129 }), /成立・正式公示/);
  assert.equal(
    db.prepare('SELECT COUNT(*) AS n FROM governance_cases').get().n,
    casesBefore,
    'pre-publication conduct must be refused before INSERT',
  );
  const acceptedCase = createCase({ ...caseInput, allegedAt: 130 });
  assert.equal(lawForCase(acceptedCase).id, 1);
  assert.throws(() => lawForCase({ ...acceptedCase, alleged_at: 200 }), /行為時/);
  db.prepare('UPDATE governance_laws SET published_at = NULL WHERE id = 1').run();
  assert.throws(() => lawForCase(acceptedCase), /成立・正式公示/);
  assert.equal(
    lawForCase({ ...acceptedCase, constitution_id: null }).id,
    1,
    'a case pinned to pre-civic rules keeps its existing time rule',
  );
  db.prepare('UPDATE governance_laws SET published_at = 130 WHERE id = 1').run();
  activeThreads = [];
  assert.deepEqual(await publishFormalLawNotice(guild, law), first, 'saved public notice is read back');
  assert.equal(posts, 1);
  starter.author.id = 'other';
  await assert.rejects(() => publishFormalLawNotice(guild, law), /内容を確認/);
  starter.author.id = 'app';
  starter.attachments = new Map([['attachment', { name: 'wrong.json', size: fileSize }]]);
  await assert.rejects(() => publishFormalLawNotice(guild, law), /内容を確認/);
  starter.attachments = new Map([['attachment', { name: 'law-1.json', size: fileSize, description: digest }]]);
  starter.createdTimestamp = 99;
  await assert.rejects(() => publishFormalLawNotice(guild, law), /内容を確認/);
  starter.createdTimestamp = 130;
  starter.attachments = new Map([['attachment', { name: 'law-1.json', size: fileSize + 1 }]]);
  await assert.rejects(() => publishFormalLawNotice(guild, law), /内容を確認/);
  starter.attachments = new Map([['attachment', { name: 'law-1.json', size: fileSize, description: digest }]]);
  starter.attachments.get('attachment').description = '0'.repeat(64);
  await assert.rejects(() => publishFormalLawNotice(guild, law), /内容を確認/);
  starter.attachments.get('attachment').description = digest;
  starter.guildId = 'g2';
  await assert.rejects(() => publishFormalLawNotice(guild, law), /内容を確認/);
  starter.guildId = 'g1';
  starter.content = `${noticeText}\n追記`;
  await assert.rejects(() => publishFormalLawNotice(guild, law), /内容を確認/);
  starter.content = noticeText;
  await assert.rejects(() => publishFormalLawNotice({ ...guild, id: 'g2' }, law), /対象法令/);
  await assert.rejects(() => publishFormalLawNotice(guild, { ...law, text: '改ざん' }), /版ハッシュ/);
  await assert.rejects(
    () =>
      publishFormalLawNotice({
        ...guild,
        channels: {
          fetch: async () => ({
            ...forum,
            permissionsFor: () => ({ has: () => false }),
          }),
        },
      }, law),
    /閲覧/,
  );
  console.log('check-civic-legality: ok');
} finally {
  rmSync(root, { recursive: true, force: true });
}
