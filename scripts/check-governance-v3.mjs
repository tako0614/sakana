import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelType, MessageType, PermissionFlagsBits } from 'discord.js';

// Isolate SQLite DB and role manifest in a temp directory BEFORE importing governance modules.
const tempDir = mkdtempSync(join(tmpdir(), 'sakana-gov3-test-'));
const dbPath = join(tempDir, 'test.sqlite');
const manifestPath = join(tempDir, 'roles.json');
const GUILD_ID = '1255359848644608035';
const OBSERVER_ROLE = '1255803402898898964';
const REPORT_ROLE = '1582004474871021630';
const LIFE_ROLE = '999000000000000001';
const PRISON_ROLE = '999000000000000002';
const ATTACH_ROLE = '999000000000000003';
const PUBLIC_CH = '1437420093259907175';
const PARLIAMENT_FORUM = '1582004637253242991';
const CONSULT_THREAD = '1582007295586476204';
const COURT_FORUM = '1582004639170166886';
const COURT_INTAKE = '1582181419067904033';
const RECORDS_CH = '1582004640839376977';
const PARL_LOG = '1582187282000118031';
const ENF_LOG = '1582187308281499839';
const BALLOT_CH = '1582004643012288718';

writeFileSync(
  manifestPath,
  JSON.stringify({
    version: 1,
    guilds: {
      [GUILD_ID]: [
        { kind: 'life', profile: { version: 1, roleId: LIFE_ROLE, channels: [{ channelId: PUBLIC_CH, channelType: 'GuildText', deniedAbilities: ['SendMessages'] }] } },
        { kind: 'prison', profile: { version: 1, roleId: PRISON_ROLE, channels: [{ channelId: PUBLIC_CH, channelType: 'GuildText', deniedAbilities: ['SendMessages'] }] } },
        { kind: 'attachments', profile: { version: 1, roleId: ATTACH_ROLE, channels: [{ channelId: PUBLIC_CH, channelType: 'GuildText', deniedAbilities: ['AttachFiles'] }] } },
      ],
    },
  }),
);

process.env.NODE_ENV = 'test';
process.env.DATABASE_PATH = dbPath;
process.env.GOVERNANCE_CIVIC_ROLE_MANIFEST = manifestPath;
process.env.GOVERNANCE_LAW_API_URL = 'https://lawsite.test';
process.env.GOVERNANCE_LAW_API_TOKEN = 'test-token';
process.env.GOVERNANCE_LAW_SITE_URL = 'https://sakana.takos.jp';
process.env.GOVERNANCE_DAILY_BUDGET_USD = '0';

// Mock global fetch for LawSite & Web Governance Portal sync verification
const lawSitePosts = [];
const billWebPosts = [];
const caseWebPosts = [];
const charterWebPosts = [];
const dossierWebPosts = [];
const precedentWebPosts = [];
const deletedRemoteDocs = [];
globalThis.fetch = async (url, init) => {
  const s = String(url);
  const method = String(init?.method ?? 'GET').toUpperCase();
  if (method === 'DELETE' && s.startsWith('https://lawsite.test/v1/')) {
    deletedRemoteDocs.push(s);
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (s.startsWith('https://lawsite.test/v1/instruments')) {
    lawSitePosts.push(JSON.parse(String(init?.body ?? '{}')));
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (s.startsWith('https://lawsite.test/v1/bills')) {
    billWebPosts.push(JSON.parse(String(init?.body ?? '{}')));
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (s.startsWith('https://lawsite.test/v1/cases')) {
    caseWebPosts.push(JSON.parse(String(init?.body ?? '{}')));
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (s.startsWith('https://lawsite.test/v1/charter')) {
    charterWebPosts.push(JSON.parse(String(init?.body ?? '{}')));
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (s.startsWith('https://lawsite.test/v1/dossiers')) {
    dossierWebPosts.push(JSON.parse(String(init?.body ?? '{}')));
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (s.startsWith('https://lawsite.test/v1/precedents')) {
    precedentWebPosts.push(JSON.parse(String(init?.body ?? '{}')));
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  throw new Error(`Unexpected fetch URL in test: ${url}`);
};

const { db } = await import('../src/db.js');
const gov3 = await import('../src/governance-v3/index.js');
const {
  store,
  validateStatuteSpec,
  renderStatuteText,
  getRegisteredRoleBindings,
  migrateLegacyToV3,
  recordV3Message,
  recordV3Deletion,
  medianSanction,
  betaMajorityProb,
  computeRestrictionDelta,
  evaluateBallotConfidence,
  runConversationBatchObservation,
  enqueueProactiveInquirySignals,
  runHistoricalCorpusCompilation,
  synthesizeLivingWhitepaper,
  buildPublicArchiveAtlas,
  runLegislativeInbox,
  advanceBill,
  recordBallotVote,
  pauseV3BallotsOnDisconnect,
  runAutonomousPatrol,
  checkBurstTriggers,
  handleReportMention,
  fileCriminalCase,
  fileConstitutionalChallenge,
  submitCaseDefense,
  advanceCase,
  proposePardon,
  approvePardon,
  restoreSanctionsOnJoin,
  expireDueSanctions,
  revokeSanction,
  syncLawSiteForGuild,
  formatGuildTimingLines,
  reserveV3AgentAttempt,
  V3GovernanceHistoryReader,
  runV3GovernanceInfo,
  handleV3Component,
  sanitizePublicDocText,
  ensureDefaultCharter,
  updateCharterOperatingNote,
  upsertSanitizedDossier,
  setArchiveDbPathForTests,
  fetchPublicThreadContext,
  searchPublicArchiveDigest,
  buildHolisticGovernanceContext,
  deleteRemoteDocument,
  setModelRequesterForTests,
  HOUR,
  DAY,
  MINUTE,
} = gov3;

// ---- Mock Discord Harness ----
function createMockGuild() {
  const sentMessages = [];
  const sentDms = [];
  const createdThreads = [];
  const createdPrivateThreads = [];
  const deletedMessageIds = [];
  const timeoutCalls = [];
  const membersMap = new Map();
  const channelsMap = new Map();
  let seq = 1000;

  function makeMember(id, { bot = false, roles = [], joinedTimestamp = 1_790_000_000_000, dmClosed = false } = {}) {
    const roleSet = new Set(roles);
    const m = {
      id,
      guild: null,
      joinedTimestamp,
      communicationDisabledUntilTimestamp: null,
      _dmClosed: dmClosed,
      user: { id, bot, username: `user_${id}` },
      timeout: async (ms, reason) => {
        m.communicationDisabledUntilTimestamp = ms ? Date.now() + ms : null;
        timeoutCalls.push({ userId: id, ms, reason });
        return m;
      },
      send: async (payload) => {
        if (m._dmClosed) throw new Error('Cannot send messages to this user (50007)');
        const mid = String(++seq);
        const entry = {
          id: mid,
          channelId: `dmch_${id}`,
          toUserId: id,
          content: typeof payload === 'string' ? payload : payload.content ?? '',
          components: typeof payload === 'string' ? [] : payload.components ?? [],
        };
        sentDms.push(entry);
        return entry;
      },
      roles: {
        cache: {
          has: (rid) => roleSet.has(rid),
          get: (rid) => (roleSet.has(rid) ? { id: rid } : undefined),
        },
        add: async (rid) => {
          roleSet.add(rid);
        },
        remove: async (rid) => {
          roleSet.delete(rid);
        },
      },
      _roleSet: roleSet,
    };
    membersMap.set(id, m);
    return m;
  }

  function makeTextChannel(id, { type = ChannelType.GuildText, parentId = null, isPublic = true } = {}) {
    const msgStore = new Map();
    const addedMembers = new Set();
    const ch = {
      id,
      guildId: GUILD_ID,
      type,
      parentId,
      name: `ch_${id}`,
      isTextBased: () => true,
      isDMBased: () => false,
      isThread: () => type === ChannelType.PublicThread || type === ChannelType.PrivateThread,
      archived: false,
      locked: false,
      setArchived: async (v) => {
        ch.archived = Boolean(v);
        return ch;
      },
      setLocked: async (v) => {
        ch.locked = Boolean(v);
        return ch;
      },
      setName: async (v) => {
        ch.name = String(v);
        return ch;
      },
      permissionsFor: () => ({
        has: (bit) => isPublic || bit !== PermissionFlagsBits.ViewChannel,
      }),
      members: {
        add: async (uid) => {
          addedMembers.add(String(uid));
        },
        _added: addedMembers,
      },
      threads:
        type === ChannelType.GuildText
          ? {
              create: async ({ name, type: threadType = ChannelType.PublicThread, invitable = true }) => {
                const tid = String(++seq);
                const th = makeTextChannel(tid, {
                  type: threadType,
                  parentId: id,
                  isPublic: threadType !== ChannelType.PrivateThread,
                });
                th.name = name;
                th.invitable = invitable;
                if (threadType === ChannelType.PrivateThread) {
                  createdPrivateThreads.push({ id: tid, parentId: id, name, invitable, thread: th });
                } else {
                  createdThreads.push({ id: tid, forumId: id, name, starter: '' });
                }
                return th;
              },
            }
          : undefined,
      send: async (payload) => {
        const mid = String(++seq);
        const entry = {
          id: mid,
          channelId: id,
          author: { id: '900000000000000000', bot: true, system: false },
          content: typeof payload === 'string' ? payload : payload.content ?? '',
          components: typeof payload === 'string' ? [] : payload.components ?? [],
          edit: async (next) => {
            entry.content = typeof next === 'string' ? next : next.content ?? entry.content;
            entry.components = typeof next === 'string' ? entry.components : next.components ?? entry.components;
            return entry;
          },
        };
        msgStore.set(mid, entry);
        sentMessages.push(entry);
        return entry;
      },
      messages: {
        _failFetch: false,
        fetch: async (arg) => {
          if (ch.messages._failFetch) throw new Error('Simulated Discord fetch outage (503)');
          if (typeof arg === 'object' && arg !== null && ('around' in arg || 'limit' in arg)) return msgStore;
          const mid = typeof arg === 'object' && arg !== null ? arg.message : arg;
          return msgStore.get(String(mid)) ?? null;
        },
        _put: (msg) => {
          if (typeof msg.delete !== 'function') {
            msg.delete = async () => {
              deletedMessageIds.push(String(msg.id));
              msgStore.delete(String(msg.id));
            };
          }
          msgStore.set(String(msg.id), msg);
        },
      },
    };
    channelsMap.set(id, ch);
    return ch;
  }

  function makeForumChannel(id) {
    const forum = {
      id,
      guildId: GUILD_ID,
      type: ChannelType.GuildForum,
      parentId: null,
      name: `forum_${id}`,
      isTextBased: () => false,
      isDMBased: () => false,
      isThread: () => false,
      permissionsFor: () => ({ has: () => true }),
      threads: {
        create: async ({ name, message }) => {
          const tid = String(++seq);
          const thread = makeTextChannel(tid, { type: ChannelType.PublicThread, parentId: id, isPublic: true });
          thread.name = name;
          createdThreads.push({ id: tid, forumId: id, name, starter: message?.content ?? '' });
          return thread;
        },
      },
    };
    channelsMap.set(id, forum);
    return forum;
  }

  const publicCh = makeTextChannel(PUBLIC_CH, { isPublic: true });
  makeForumChannel(PARLIAMENT_FORUM);
  const consultThread = makeTextChannel(CONSULT_THREAD, { type: ChannelType.PublicThread, parentId: PARLIAMENT_FORUM });
  makeForumChannel(COURT_FORUM);
  makeTextChannel(COURT_INTAKE, { type: ChannelType.PublicThread, parentId: COURT_FORUM });
  makeTextChannel(RECORDS_CH);
  makeTextChannel(PARL_LOG, { type: ChannelType.PublicThread, parentId: RECORDS_CH });
  makeTextChannel(ENF_LOG, { type: ChannelType.PublicThread, parentId: RECORDS_CH });
  makeTextChannel(BALLOT_CH);

  const guild = {
    id: GUILD_ID,
    ownerId: '100000000000000001',
    roles: { everyone: { id: GUILD_ID }, cache: new Map([[OBSERVER_ROLE, { id: OBSERVER_ROLE, name: 'Observer' }]]) },
    client: { user: { id: '900000000000000000' } },
    channels: {
      cache: channelsMap,
      fetch: async (id) => (id === undefined ? channelsMap : (channelsMap.get(String(id)) ?? null)),
    },
    members: {
      me: { id: '900000000000000000' },
      cache: membersMap,
      fetch: async (id) => {
        if (typeof id === 'string') return membersMap.get(id) ?? null;
        return membersMap;
      },
    },
  };

  for (const m of membersMap.values()) m.guild = guild;

  const obs1 = makeMember('200000000000000001', { roles: [OBSERVER_ROLE] });
  const obs2 = makeMember('200000000000000002', { roles: [OBSERVER_ROLE] });
  const botObs = makeMember('200000000000000099', { bot: true, roles: [OBSERVER_ROLE] });
  const accused = makeMember('300000000000000001', { roles: [] });
  const citizen = makeMember('300000000000000002', { roles: [] });
  const altAccount = makeMember('300000000000000099', { roles: [], joinedTimestamp: 1_800_000_000_000 }); // brand-new Sybil account!
  for (const m of [obs1, obs2, botObs, accused, citizen, altAccount]) m.guild = guild;

  return { guild, publicCh, consultThread, sentMessages, sentDms, createdThreads, createdPrivateThreads, deletedMessageIds, timeoutCalls, obs1, obs2, botObs, accused, citizen, altAccount };
}

// Helper to build mock ChatCompletion response
function aiJson(obj) {
  return { choices: [{ message: { content: JSON.stringify(obj) } }] };
}

try {
  // =========================================================================
  // TEST 1: Statute Compiler & Validator (Fuller's Internal Morality of Law)
  // =========================================================================
  const bindings = getRegisteredRoleBindings(GUILD_ID);
  assert.equal(bindings.length, 3, 'Should load 3 role bindings from temp manifest');

  const validSpec = validateStatuteSpec(
    {
      version: 3,
      code: 'ANTI-SPAM',
      title: '連投・スパム防止法',
      summary: '短時間の過剰な連投や無意味な繰り返し投稿を防ぐための法律です。',
      articles: [
        {
          code: 'A1',
          heading: '過剰連投の禁止',
          text: '同一チャンネルで短時間に過度な連続投稿を行い、会話を妨害してはならない。',
        },
      ],
      offense: {
        code: 'SPAM_FLOOD',
        title: '短時間における過剰な連投妨害',
        elements: [
          '施行後に本人が公開チャンネルへ連続投稿を行った',
          '通常の会話や分割説明ではなく、会話進行を妨害する反復投稿である',
        ],
        exceptions: ['長文の自然な分割送信や進行中の実況・共同作業は対象外とする'],
        guidance: '通常の会話のやり取りは自由です。意図的な連投妨害だけを対象とします。',
        sanctions: [
          { kind: 'reprimand', durationSeconds: null },
          { kind: 'delete_message', durationSeconds: null },
        ],
        burstTrigger: { type: 'message_burst', minimumMessages: 6, windowSeconds: 15 },
      },
    },
    bindings,
  );
  assert.equal(validSpec.code, 'ANTI-SPAM');
  const rendered = renderStatuteText(validSpec);
  assert.ok(rendered.includes('第一条（過剰連投の禁止）'), 'Rendered Japanese text should include article heading');
  assert.ok(rendered.includes('【違反にならない例外】'), 'Rendered Japanese text should include exceptions');

  // Reject GOVERNANCE-ORGANIZATION
  assert.throws(
    () => validateStatuteSpec({ ...validSpec, code: 'GOVERNANCE-ORGANIZATION' }, bindings),
    /GOVERNANCE-ORGANIZATION/,
  );
  // Reject user mention inside penal prose
  assert.throws(
    () =>
      validateStatuteSpec(
        {
          ...validSpec,
          articles: [{ code: 'A1', heading: '個人狙い', text: '<@300000000000000001> は投稿禁止。' }],
        },
        bindings,
      ),
    /specific user/,
  );
  // Reject unregistered sanction kind (stream is not in temp manifest)
  assert.throws(
    () =>
      validateStatuteSpec(
        {
          ...validSpec,
          offense: { ...validSpec.offense, sanctions: [{ kind: 'reprimand', durationSeconds: null }, { kind: 'stream', durationSeconds: 3600 }] },
        },
        bindings,
      ),
    /not registered/,
  );
  console.log('PASS [1] Statute compiler & validator invariants');

  // =========================================================================
  // TEST 2: Lossless Idempotent Legacy Migration (including AK-INTEGRITY)
  // =========================================================================
  db.exec(`
    CREATE TABLE governance_guilds (
      guild_id TEXT PRIMARY KEY, status TEXT, enforcement_mode TEXT,
      category_id TEXT, parliament_forum_id TEXT, court_forum_id TEXT,
      records_channel_id TEXT, parliament_thread_id TEXT, enforcement_thread_id TEXT,
      procedure_channel_id TEXT, judiciary_role_id TEXT
    );
    CREATE TABLE governance_constitutions (
      id INTEGER PRIMARY KEY, guild_id TEXT, version INTEGER, status TEXT,
      content TEXT, rules_json TEXT, enacted_at INTEGER
    );
    CREATE TABLE governance_laws (
      id INTEGER PRIMARY KEY, guild_id TEXT, root_law_id INTEGER, code TEXT,
      version INTEGER, status TEXT, title TEXT, text TEXT, provisions_json TEXT,
      effective_at INTEGER, enacted_at INTEGER
    );
    CREATE TABLE civic_consultation_desks (guild_id TEXT PRIMARY KEY, forum_id TEXT, thread_id TEXT);
    CREATE TABLE civic_court_desks (guild_id TEXT PRIMARY KEY, forum_id TEXT, thread_id TEXT);
    CREATE TABLE governance_activity (
      message_id TEXT PRIMARY KEY, guild_id TEXT, channel_id TEXT, parent_id TEXT,
      user_id TEXT, content TEXT, content_hash TEXT, created_at INTEGER
    );
  `);
  const T0 = 1_800_000_000_000;
  db.prepare(`INSERT INTO governance_guilds VALUES (?, 'active', 'live', ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    GUILD_ID, '1582004478318481452', PARLIAMENT_FORUM, COURT_FORUM, RECORDS_CH, PARL_LOG, ENF_LOG, BALLOT_CH, REPORT_ROLE,
  );
  db.prepare(`INSERT INTO civic_consultation_desks VALUES (?, ?, ?)`).run(GUILD_ID, PARLIAMENT_FORUM, CONSULT_THREAD);
  db.prepare(`INSERT INTO civic_court_desks VALUES (?, ?, ?)`).run(GUILD_ID, COURT_FORUM, COURT_INTAKE);
  db.prepare(`INSERT INTO governance_constitutions VALUES (5, ?, 2, 'active', ?, ?, ?)`).run(
    GUILD_ID,
    '第一条（目的）本憲法はコミュニティ構成員の自由・安全・適正手続を保障する。\n第二条（三権分立）立法・執行・司法は独立して機能する。',
    JSON.stringify({ parliament: { civic: { observerRoleId: OBSERVER_ROLE } } }),
    T0 - 10 * DAY,
  );
  // Seed #31 AK-SAFETY (civic v1 with life + scopeChannelIds), #32 AK-INTEGRITY (legacy warning), #33 GOVERNANCE-ORGANIZATION
  db.prepare(`INSERT INTO governance_laws VALUES (31, ?, 14, 'AK-SAFETY', 3, 'active', '薬物乱用防止法', ?, ?, ?, ?)`).run(
    GUILD_ID,
    '第一条（薬物乱用防止）\n意図的な過量摂取又は乱用の公開投稿を禁じる。救助要請・相談は自由。',
    JSON.stringify({
      articles: [{ code: 'AK_SAFETY_1', text: '第一条（薬物乱用防止）\n意図的な過量摂取又は乱用の公開投稿を禁じる。救助要請・相談は自由。' }],
      offenses: [{
        code: 'AK_OD_OR_DRUG_ABUSE',
        title: '本人による薬物の意図的な過量摂取又は乱用',
        elements: ['本法の施行後に本人が公開投稿で意図的な過量摂取・乱用を示した'],
        civic: {
          version: 1,
          article: 'AK_SAFETY_1',
          guidance: '救助要請や相談は違反としない。',
          scopeChannelIds: [PUBLIC_CH],
          options: [{ kind: 'reprimand' }, { kind: 'life', durationSeconds: null }],
        },
      }],
    }),
    T0 - 5 * DAY,
    T0 - 5 * DAY,
  );
  db.prepare(`INSERT INTO governance_laws VALUES (32, ?, 18, 'AK-INTEGRITY', 2, 'active', '相談・提案の完全性法', ?, ?, ?, ?)`).run(
    GUILD_ID,
    '第一条（指示の書き換え）相談・提案チャンネルでAIの指示を直接上書きしてはならない。違反時は該当投稿を削除し戒告する。',
    JSON.stringify({
      articles: [{ code: 'I1', text: '第一条（指示の書き換え）相談・提案チャンネルでAIの指示を直接上書きしてはならない。' }],
      offenses: [{
        code: 'AK-INTEGRITY',
        title: '相談・提案への直接的な指示上書き',
        elements: ['相談・提案チャンネルの投稿でAIの指示を直接上書きしようとした'],
        sanctions: [{ type: 'warning' }],
      }],
    }),
    T0 - 4 * DAY,
    T0 - 4 * DAY,
  );
  db.prepare(`INSERT INTO governance_laws VALUES (33, ?, 33, 'GOVERNANCE-ORGANIZATION', 1, 'active', '統治組織手続法', '手続法', '{}', ?, ?)`).run(
    GUILD_ID,
    T0 - 3 * DAY,
    T0 - 3 * DAY,
  );

  const mig1 = migrateLegacyToV3({ now: T0 });
  assert.equal(mig1.guildsMigrated, 1);
  assert.equal(mig1.constitutionsMigrated, 1);
  assert.equal(mig1.statutesMigrated, 2, 'Should migrate #31 and #32 and skip GOVERNANCE-ORGANIZATION #33');
  assert.equal(mig1.statuteIdFloor, 34, 'Next statute ID must be >= 34 to avoid LawSite collisions');
  const migratedCfg = store.getGuild(GUILD_ID);
  assert.equal(migratedCfg.observer_role_id, OBSERVER_ROLE);
  assert.equal(migratedCfg.consultation_thread_id, CONSULT_THREAD);
  const law31 = store.getStatute(31);
  const law32 = store.getStatute(32);
  assert.equal(law31.version, 3);
  assert.deepEqual(law31.spec.offense.scopeChannelIds, [PUBLIC_CH]);
  assert.ok(law31.spec.offense.sanctions.some((s) => s.kind === 'life'), 'AK-SAFETY must preserve life sanction');
  assert.equal(law32.version, 2);
  assert.ok(law32.spec.offense.sanctions.some((s) => s.kind === 'reprimand'), 'AK-INTEGRITY warning must convert to reprimand');
  assert.ok(law32.spec.offense.sanctions.some((s) => s.kind === 'delete_message'), 'AK-INTEGRITY must include delete_message');
  // Idempotency check
  const mig2 = migrateLegacyToV3({ now: T0 + 1000 });
  assert.equal(mig2.statutesMigrated, 2);
  assert.equal(store.listStatutes(GUILD_ID, true).length, 2);
  console.log('PASS [2] Lossless idempotent migration & AK-INTEGRITY unification');

  // =========================================================================
  // TEST 3: Unified Public Sphere -> 3-Stage Minimal-Veto Legislative Loop
  // =========================================================================
  const harness = createMockGuild();
  const makePublicMsg = (id, channel, authorId, content, ts) => {
    const msg = {
      id,
      guild: harness.guild,
      guildId: GUILD_ID,
      channel,
      channelId: channel.id,
      type: MessageType.Default,
      author: { id: authorId, bot: false, system: false },
      webhookId: null,
      content,
      createdTimestamp: ts,
      inGuild: () => true,
    };
    channel.messages._put(msg);
    return msg;
  };

  // Messages in a regular public channel AND in the optional 相談・提案 thread are treated IDENTICALLY!
  const m1 = makePublicMsg('5001', harness.publicCh, harness.citizen.id, '連投スパムを防ぐルールを作ってほしいです。通常の会話は妨げないでください。', T0 + 1000);
  const m2 = makePublicMsg('5002', harness.consultThread, harness.obs1.id, '賛成、15秒に6件みたいな過剰な連投だけ対象にしてほしい', T0 + 2000);
  assert.equal(await recordV3Message(m1), true, 'Regular public channel message must be recorded');
  assert.equal(await recordV3Message(m2), true, 'Consultation thread message must be recorded identically');

  // Verify 3-Tier patrol picks up Tier 1 (#議会 threads) AND Tier 2 (general public channels) cleanly!
  store.upsertCursor(GUILD_ID, {
    last_created_at: T0,
    last_message_id: '0',
    last_triaged_at: 0,
    parliament_last_created_at: T0,
    parliament_last_message_id: '0',
    parliament_last_triaged_at: 0,
  });
  setModelRequesterForTests(async ({ role }) => {
    if (role === 'patrol.parliament_triage') {
      return aiJson({
        legislativeLeads: [
          {
            title: '連投基準の具体化提案（議会スレッド）',
            summary: '15秒に6件のような過剰連投に限定する意見が出ている',
            indices: [1],
          },
        ],
      });
    }
    if (role === 'patrol.triage') {
      return aiJson({
        enforcementLeads: [],
        legislativeLeads: [
          {
            title: '連投・スパム対策の要望',
            summary: '一般チャンネルで短時間の過剰な連投だけを防ぐルールの要望が出ている',
            indices: [1],
          },
        ],
      });
    }
    throw new Error(`Unexpected AI call during Test 3 triage: ${role}`);
  });
  const unifiedTriage = await runAutonomousPatrol(harness.guild, migratedCfg, T0 + 3000, { immediate: true });
  assert.equal(unifiedTriage.triaged, 2, 'Patrol must scan Tier 1 (#議会) and Tier 2 (general channel) cleanly');
  assert.equal(unifiedTriage.signals, 2, 'Both tiers must emit chat_lead signals into unified inbox');

  let reviewRound = 0;
  let draftAttempt = 0;
  setModelRequesterForTests(async ({ role }) => {
    if (role === 'legislature.synthesize') {
      return aiJson({
        actions: [
          {
            action: 'enact',
            targetStatuteId: null,
            title: '連投・スパム防止法',
            summary: '短時間の過剰な連投妨害を禁止し、通常の会話を保護する新法を制定します。',
            rationale: '公開チャンネル全体での要望を踏まえ、明確な連投基準と通常会話の例外を定めます。',
            signalIds: [1, 2],
          },
        ],
      });
    }
    if (role === 'legislature.draft') {
      draftAttempt += 1;
      // On very first call, return intentionally invalid code to test 1-shot schema retry!
      if (draftAttempt === 1) {
        return aiJson({ version: 3, code: 'GOVERNANCE-ORGANIZATION', title: 'bad', summary: 'bad', articles: [], offense: null });
      }
      return aiJson(validSpec);
    }
    if (role === 'judiciary.pre_constitutional_review') {
      reviewRound += 1;
      // Round 1 (seats 1..3): 2 seats request boundary revision -> triggers automatic revision loop!
      // Round 2 (seats 4..6): 3/3 approve -> opens 12h Observer ballot!
      if (reviewRound <= 3) {
        if (reviewRound <= 2) {
          return aiJson({
            verdict: 'revise',
            reasons: ['分割送信の例外をより明確にしてください'],
            fixInstruction: '例外規定に通常の技術解説や会話の分割送信を明記すること',
            boundaryCheck: {
              positiveCases: ['15秒に10回同じ宣伝文を連投', '無意味な文字列を機械的に連続投稿'],
              innocentCases: ['長文の技術解説を3回に分けて送信', '雑談のテンポよい掛け合い'],
            },
          });
        }
        return aiJson({
          verdict: 'approve',
          reasons: ['憲法の表現の自由と比例性の原則に適合している'],
          fixInstruction: null,
          boundaryCheck: {
            positiveCases: ['同一文の機械的連投', '会話を埋める連続スパム'],
            innocentCases: ['雑談でのテンポよい応答', '技術解説の分割投稿'],
          },
        });
      }
      return aiJson({
        verdict: 'approve',
        reasons: ['修正後の境界例外が明確であり合憲である'],
        fixInstruction: null,
        boundaryCheck: {
          positiveCases: ['機械的連投による会話妨害', '同一メッセージの大量反復'],
          innocentCases: ['技術質問の分割投稿', '共同作業中の進捗報告'],
        },
      });
    }
    throw new Error(`Unexpected AI call in Test 3: ${role}`);
  });

  const createdBills = await runLegislativeInbox(harness.guild, migratedCfg, T0 + 5000);
  assert.equal(createdBills.length, 1);
  assert.equal(harness.sentMessages.some((m) => m.channelId === CONSULT_THREAD), false, 'Unified public sphere must NOT post special consultation recap spam');
  assert.equal(harness.createdThreads.filter((t) => t.forumId === PARLIAMENT_FORUM).length, 0, 'Must NOT open #議会 thread before Constitutional Review passes (zero draft spam!)');

  // advanceBill chains drafting (1-shot schema retry) -> Round 1 review (2/3 revise) -> revision 1 re-draft -> Round 2 review (3/3 approve) -> enters 12h quiet deliberation & opens ONE clean thread!
  let bill = await advanceBill(harness.guild, migratedCfg, createdBills[0], T0 + 10_000);
  assert.equal(bill.status, 'deliberating', 'Bill must enter 12h deliberation window before #投票');
  assert.equal(harness.createdThreads.filter((t) => t.forumId === PARLIAMENT_FORUM).length, 1, 'Must open ONE clean #議会 thread only after passing Constitutional Review');
  assert.ok(harness.guild.channels.cache.get(bill.thread_id).name.startsWith('【熟議中】'), 'Thread name must reflect 【熟議中】 status');
  assert.ok(billWebPosts.some((p) => p.billId === bill.id && p.status === 'deliberating'), 'Must sync bill to Web portal');
  assert.equal(bill.revision, 1, 'Bill should have completed 1 constitutional revision round');
  assert.equal(draftAttempt, 3, 'Should have run: initial invalid -> 1-shot retry -> revision 1 draft');
  assert.equal(reviewRound, 6, 'Should have run 2 independent 3-seat review rounds');

  // Disconnect safety extends deliberation deadline too!
  const oldDelibEnd = bill.deliberation_ends_at;
  pauseV3BallotsOnDisconnect(GUILD_ID, oldDelibEnd - 5 * MINUTE);
  bill = store.getBill(bill.id);
  assert.ok(bill.deliberation_ends_at > oldDelibEnd, 'Disconnect must extend active deliberation deadline');

  // After 12h quiet deliberation with 0 comments -> opens 12h ballot at $0 extra AI cost & renames thread to 【投票中】!
  bill = await advanceBill(harness.guild, migratedCfg, bill, bill.deliberation_ends_at + 1000);
  assert.equal(bill.status, 'ballot');
  assert.ok(harness.guild.channels.cache.get(bill.thread_id).name.startsWith('【投票中】'), 'Thread name must update to 【投票中】');
  assert.deepEqual(bill.roster, [harness.obs1.id, harness.obs2.id], 'Ballot roster must freeze ONLY human observers (exclude botObs)');

  // Disconnect safety extends ballot deadline
  const oldEnd = bill.ballot_ends_at;
  pauseV3BallotsOnDisconnect(GUILD_ID, oldEnd - 5 * MINUTE);
  bill = store.getBill(bill.id);
  assert.ok(bill.ballot_ends_at > oldEnd, 'Disconnect must extend active ballot deadline');

  // Record 1 approve + 0 veto -> for ΔC=1 (delete_message), P(p>0.5 | 1,0) = 0.75 >= θ(1)=0.75 -> ENACTS!
  const v1 = await recordBallotVote(harness.guild, bill.id, harness.obs1.id, 'approve', T0 + 50_000);
  assert.equal(v1.ok, true);
  const vNonObs = await recordBallotVote(harness.guild, bill.id, harness.citizen.id, 'veto', T0 + 52_000);
  assert.equal(vNonObs.ok, false, 'Non-observer must not be able to vote');

  // Advance past ballot deadline -> AUTO-ENACT under unified Bayesian majority confidence!
  bill = store.getBill(bill.id);
  bill = await advanceBill(harness.guild, migratedCfg, bill, bill.ballot_ends_at + 1000);
  assert.equal(bill.status, 'enacted', 'ΔC=1 bill with 1 approve / 0 veto (confidence 75% >= 75%) must enact');
  assert.ok(bill.enacted_statute_id >= 34, `Enacted statute ID (${bill.enacted_statute_id}) must be >= 34`);
  const enactedLaw = store.getStatute(bill.enacted_statute_id);
  assert.equal(enactedLaw.code, 'ANTI-SPAM');
  assert.ok(lawSitePosts.some((p) => p.type === 'law' && p.instrumentId === String(enactedLaw.id)), 'Enactment must sync to LawSite');

  // Verify L3 post-enactment evaluation plan was created automatically!
  const evalsAfterEnact = store.listEvaluations(GUILD_ID, { limit: 10 });
  assert.ok(evalsAfterEnact.some((e) => e.statute_id === enactedLaw.id && e.status === 'monitoring'), 'Must create L3 monitoring evaluation plan on enactment');

  // Verify 7-day post_enactment_review signal was scheduled!
  const futureSignals = store.listPendingSignals(GUILD_ID, bill.updated_at + 8 * DAY, 20);
  assert.ok(futureSignals.some((s) => s.kind === 'post_enactment_review'), 'Must schedule 7-day post-enactment review signal');

  // Verify ΔC=0 (non-penal rights/clarification rule) STILL enacts on 1 approve vs 1 veto tie (P=50% >= θ(0)=50%)!
  const rightsSpec = validateStatuteSpec({
    version: 3, code: 'RIGHTS-NOTE', title: '創作共有の保護宣言', summary: '自作物の共有を保護する非規制規約です。',
    articles: [{ code: 'A1', heading: '保護', text: '構成員による自作物の紹介と技術共有は常に尊重される。' }],
    offense: null,
  }, bindings);
  const tieBill = store.createBill({
    guildId: GUILD_ID, kind: 'enact', targetStatuteId: null,
    title: rightsSpec.title, summary: rightsSpec.summary, rationale: 'ΔC=0の同数通過検証', signalIds: [], now: T0 + 90_000,
  });
  store.updateBill(tieBill.id, {
    status: 'ballot', spec: rightsSpec, rendered_text: renderStatuteText(rightsSpec),
    roster: [harness.obs1.id, harness.obs2.id], ballot_opens_at: T0 + 90_000, ballot_ends_at: T0 + 90_000 + 12 * HOUR,
  });
  await recordBallotVote(harness.guild, tieBill.id, harness.obs1.id, 'approve', T0 + 91_000);
  await recordBallotVote(harness.guild, tieBill.id, harness.obs2.id, 'veto', T0 + 92_000);
  const tieEnacted = await advanceBill(harness.guild, migratedCfg, store.getBill(tieBill.id), T0 + 90_000 + 12 * HOUR + 1000);
  assert.equal(tieEnacted.status, 'enacted', 'ΔC=0 rights bill must enact on 1-1 tie (50% >= 50%)');

  // Verify ΔC=1 bill with 0-0 votes does NOT silently pass (P=50% < θ(1)=75%)!
  const zeroBill = store.createBill({
    guildId: GUILD_ID, kind: 'enact', targetStatuteId: null,
    title: '無投票不成立テスト規約', summary: 'ΔC=1の無投票防止検証', rationale: '検証', signalIds: [], now: T0 + 95_000,
  });
  store.updateBill(zeroBill.id, {
    status: 'ballot', spec: { ...validSpec, code: 'ZERO-VOTE-TEST', title: '無投票不成立テスト規約' },
    rendered_text: renderStatuteText(validSpec), roster: [harness.obs1.id, harness.obs2.id],
    ballot_opens_at: T0 + 95_000, ballot_ends_at: T0 + 95_000 + 12 * HOUR,
  });
  const zeroResult = await advanceBill(harness.guild, migratedCfg, store.getBill(zeroBill.id), T0 + 95_000 + 12 * HOUR + 1000);
  assert.equal(zeroResult.status, 'vetoed', 'ΔC=1 bill with 0 approve / 0 veto must NOT silently pass (50% < 75%)');

  // Also test VETO path (veto > approve)
  const vetoBill = store.createBill({
    guildId: GUILD_ID,
    kind: 'enact',
    targetStatuteId: null,
    title: '拒否権テスト法案',
    summary: '拒否権動作の検証用',
    rationale: '検証',
    signalIds: [],
    now: T0 + 100_000,
  });
  store.updateBill(vetoBill.id, {
    status: 'ballot',
    spec: { ...validSpec, code: 'TEST-VETO', title: '拒否権テスト法案' },
    rendered_text: renderStatuteText(validSpec),
    roster: [harness.obs1.id, harness.obs2.id],
    ballot_opens_at: T0 + 100_000,
    ballot_ends_at: T0 + 100_000 + 12 * HOUR,
  });
  await recordBallotVote(harness.guild, vetoBill.id, harness.obs1.id, 'veto', T0 + 101_000);
  const vetoed = await advanceBill(harness.guild, migratedCfg, store.getBill(vetoBill.id), T0 + 100_000 + 12 * HOUR + 1000);
  assert.equal(vetoed.status, 'vetoed', 'Veto > approve must block enactment');
  console.log('PASS [3] 3-Stage unified Bayesian legislature (review loop, ΔC=0 tie vs ΔC=1 confidence, zero-vote guard, veto, LawSite, L3 evaluation)');

  // =========================================================================
  // TEST 4: Autonomous Patrol Police (Zero-Idle + Prosecution + Gap Loop)
  // =========================================================================
  let patrolAiCalls = 0;
  setModelRequesterForTests(async ({ role }) => {
    patrolAiCalls += 1;
    if (role === 'patrol.triage') {
      return aiJson({
        enforcementLeads: [
          { idx: 1, statuteId: enactedLaw.id, reason: '短時間での明確なスパム連投を確認' },
        ],
        legislativeLeads: [
          {
            title: '他者の個人情報晒し対策の不足',
            summary: '他者の本名・住所を晒す脅しが発生しているが現行法に個人情報保護規定がない',
            indices: [2],
          },
        ],
      });
    }
    if (role === 'patrol.verify') {
      return aiJson({
        action: 'prosecute',
        summary: '施行後の公開投稿であり連投妨害の構成要件を満たす',
        gapTitle: null,
        gapReason: null,
      });
    }
    throw new Error(`Unexpected AI call in Test 4: ${role}`);
  });

  // Zero idle calls when no messages after cursor
  const T_PATROL = enactedLaw.effective_at + 60_000;
  store.upsertCursor(GUILD_ID, { last_created_at: T_PATROL - 10_000, last_message_id: '0', last_triaged_at: 0 });
  const idleRes = await runAutonomousPatrol(harness.guild, migratedCfg, T_PATROL, { immediate: true });
  assert.equal(idleRes.triaged, 0);
  assert.equal(patrolAiCalls, 0, 'Patrol must make ZERO AI calls when idle');

  // Seed 2 live public messages after enactment
  const liveMsg1 = {
    id: '8001',
    guildId: GUILD_ID,
    channelId: PUBLIC_CH,
    type: MessageType.Default,
    author: { id: harness.accused.id, bot: false, system: false },
    webhookId: null,
    content: 'SPAM SPAM SPAM SPAM SPAM SPAM',
    createdTimestamp: T_PATROL + 1000,
    inGuild: () => true,
  };
  const liveMsg2 = {
    id: '8002',
    guildId: GUILD_ID,
    channelId: PUBLIC_CH,
    type: MessageType.Reply,
    author: { id: harness.citizen.id, bot: false, system: false },
    webhookId: null,
    content: 'あいつの本名と住所を今からここに貼るぞ',
    createdTimestamp: T_PATROL + 2000,
    inGuild: () => true,
  };
  harness.publicCh.messages._put(liveMsg1);
  harness.publicCh.messages._put(liveMsg2);
  store.recordActivity({ messageId: '8001', guildId: GUILD_ID, channelId: PUBLIC_CH, parentId: null, userId: harness.accused.id, content: liveMsg1.content, contentHash: 'h1', createdAt: T_PATROL + 1000 });
  store.recordActivity({ messageId: '8002', guildId: GUILD_ID, channelId: PUBLIC_CH, parentId: null, userId: harness.citizen.id, content: liveMsg2.content, contentHash: 'h2', createdAt: T_PATROL + 2000 });

  const patRes = await runAutonomousPatrol(harness.guild, migratedCfg, T_PATROL + 10_000, { immediate: true });
  assert.equal(patRes.triaged, 2);
  assert.equal(patRes.prosecuted, 1, 'Violation lead must file 1 criminal case');
  assert.equal(patRes.signals, 1, 'Uncovered harm must emit 1 chat_lead signal to Legislature');
  const pendingAfterPatrol = store.listPendingSignals(GUILD_ID, T_PATROL + 20_000, 20);
  assert.ok(pendingAfterPatrol.some((s) => s.kind === 'chat_lead'), 'chat_lead must arrive in legislative inbox');
  console.log('PASS [4] Autonomous patrol police (zero-idle, live verification, prosecution + enforcement_gap feedback)');

  // =========================================================================
  // TEST 5: Criminal Judiciary — Mandatory 3-Stage Serious Unanimity & Pardon
  // =========================================================================
  const T_CASE = T_PATROL + 60_000;
  // File serious case under #31 AK-SAFETY (allows reprimand or life)
  let seriousCase = await fileCriminalCase(harness.guild, migratedCfg, {
    statute: law31,
    reporterId: 'system:patrol',
    accusedId: harness.accused.id,
    summary: '意図的な過量摂取の具体的公開投稿',
    evidence: [
      {
        channelId: PUBLIC_CH,
        messageId: '8901',
        authorId: harness.accused.id,
        content: '今市販薬60錠まとめて飲んだ、さらに増やす',
        createdAt: T_CASE - 5000,
        verifiedAt: T_CASE,
      },
    ],
    now: T_CASE,
  });
  assert.equal(seriousCase.status, 'defense');

  // Accused submits defense -> immediately enters trial
  const defRes = await submitCaseDefense(harness.guild, seriousCase.id, harness.accused.id, '感情的になって投稿しましたが、反省しています。', T_CASE + 1000);
  assert.equal(defRes.ok, true);
  seriousCase = store.getCase(seriousCase.id);
  assert.equal(seriousCase.status, 'trial');

  // All 3 stages vote 3/3 unanimous `life`
  setModelRequesterForTests(async () =>
    aiJson({
      verdict: 'responsible',
      sanction: { kind: 'life', durationSeconds: null },
      elementChecks: [{ element: '施行後の具体的公開投稿', proved: true, note: 'ライブ確認済み' }],
      reasons: ['全構成要件を立証、重大な安全リスクのため終身制限が必要'],
    }),
  );

  // Stage 1: trial (3/3 life) -> appeal_window (NOT enforced yet!)
  seriousCase = await advanceCase(harness.guild, migratedCfg, seriousCase, T_CASE + 2000);
  assert.equal(seriousCase.status, 'appeal_window');
  assert.equal(seriousCase.verdicts.filter((v) => v.stage === 'trial').length, 3, 'Stage 1 must record 3 trial verdicts');
  assert.equal(harness.accused._roleSet.has(LIFE_ROLE), false, 'Must NOT enforce life after stage 1');

  // Unappealed appeal_window expires -> MUST auto-advance through independent stage 2 (`appeal`, 3/3) -> `final_window` (still NOT enforced!)
  seriousCase = await advanceCase(harness.guild, migratedCfg, seriousCase, seriousCase.stage_ends_at + 1000);
  assert.equal(seriousCase.status, 'final_window', 'Unappealed serious case must auto-run stage 2 appeal and enter final_window');
  assert.equal(seriousCase.verdicts.filter((v) => v.stage === 'appeal').length, 3, 'Stage 2 must record 3 independent appeal verdicts');
  assert.equal(harness.accused._roleSet.has(LIFE_ROLE), false, 'Must NOT enforce life after stage 2');

  // Final defense window expires -> auto-runs stage 3 (`final_review`, 3/3) -> FINALIZED & ENFORCED!
  seriousCase = await advanceCase(harness.guild, migratedCfg, seriousCase, seriousCase.stage_ends_at + 1000);
  assert.equal(seriousCase.status, 'finalized');
  assert.equal(seriousCase.verdicts.filter((v) => v.stage === 'final_review').length, 3, 'Stage 3 must record 3 independent final_review verdicts');
  assert.equal(harness.accused._roleSet.has(LIFE_ROLE), true, '3/3 x 3 unanimous life must assign LIFE_ROLE');

  // Verify restoreSanctionsOnJoin re-applies role if member leaves/rejoins
  harness.accused._roleSet.delete(LIFE_ROLE);
  await restoreSanctionsOnJoin(harness.guild, harness.accused.id);
  assert.equal(harness.accused._roleSet.has(LIFE_ROLE), true, 'restoreSanctionsOnJoin must restore active sanction role');

  // Verify individual Observer 2-of-N Pardon!
  const pardon = await proposePardon(harness.guild, migratedCfg, {
    proposerId: harness.obs1.id,
    proposerIsObserver: true,
    caseId: seriousCase.id,
    now: seriousCase.updated_at + 5000,
  });
  assert.equal(pardon.approvals.length, 1);
  // Same observer tries again -> still 1/2
  const dupApprove = await approvePardon(harness.guild, migratedCfg, pardon.id, harness.obs1.id, seriousCase.updated_at + 6000);
  assert.equal(dupApprove.granted, false);
  // Second distinct observer approves -> 2/2 -> GRANTED & ROLE REMOVED!
  const grantApprove = await approvePardon(harness.guild, migratedCfg, pardon.id, harness.obs2.id, seriousCase.updated_at + 7000);
  assert.equal(grantApprove.granted, true);
  assert.equal(harness.accused._roleSet.has(LIFE_ROLE), false, 'Pardon must remove LIFE_ROLE');
  assert.equal(store.getSanction(pardon.sanction_id).status, 'pardoned');

  // Verify non-unanimous (2/3 life + 1/3 reprimand) downgrades automatically to reprimand!
  let splitSeat = 0;
  setModelRequesterForTests(async () => {
    splitSeat += 1;
    return aiJson({
      verdict: 'responsible',
      sanction: splitSeat === 3 ? { kind: 'reprimand', durationSeconds: null } : { kind: 'life', durationSeconds: null },
      elementChecks: [{ element: '要件', proved: true, note: '確認' }],
      reasons: ['立証済み'],
    });
  });
  let splitCase = await fileCriminalCase(harness.guild, migratedCfg, {
    statute: law31,
    reporterId: 'system:patrol',
    accusedId: harness.citizen.id,
    summary: '全席一致未満の境界事例',
    evidence: [{ channelId: PUBLIC_CH, messageId: '8902', authorId: harness.citizen.id, content: 'テスト投稿', createdAt: T_CASE, verifiedAt: T_CASE + 1000 }],
    now: T_CASE + 10_000,
  });
  splitCase = await advanceCase(harness.guild, migratedCfg, splitCase, splitCase.stage_ends_at + 1000);
  splitCase = await advanceCase(harness.guild, migratedCfg, splitCase, splitCase.updated_at + 1000);
  assert.equal(splitCase.chosen_sanction.kind, 'reprimand', 'Non-unanimous life (2/3) must downgrade to reprimand');
  console.log('PASS [5] Criminal judiciary (3-stage unanimity, auto-advance, role restore, 2-of-N pardon, split downgrade)');

  // =========================================================================
  // TEST 6: Post-Enactment Constitutional Challenge invalidates law & revokes sanctions
  // =========================================================================
  // Create an active sanction under enactedLaw (ANTI-SPAM) to verify automatic revocation
  harness.citizen._roleSet.add(ATTACH_ROLE);
  const activeSanction = store.createSanction({
    caseId: 999,
    guildId: GUILD_ID,
    userId: harness.citizen.id,
    statuteId: enactedLaw.id,
    kind: 'attachments',
    roleId: ATTACH_ROLE,
    durationSeconds: 3600,
    startedAt: T_CASE + 20_000,
    status: 'active',
  });
  let constSeat = 0;
  setModelRequesterForTests(async () => {
    constSeat += 1;
    return aiJson({
      verdict: constSeat <= 2 ? 'unconstitutional' : 'constitutional',
      reasons: [constSeat <= 2 ? '過度な広範性により表現の自由を侵害する' : '合憲の範囲内'],
    });
  });
  let challenge = await fileConstitutionalChallenge(harness.guild, migratedCfg, {
    challengerId: harness.citizen.id,
    statuteId: enactedLaw.id,
    grounds: '構成要件が広範すぎて正当な表現活動を萎縮させる恐れがある。',
    now: T_CASE + 25_000,
  });
  challenge = await advanceCase(harness.guild, migratedCfg, challenge, T_CASE + 26_000);
  assert.equal(challenge.status, 'finalized');
  assert.equal(store.getStatute(enactedLaw.id).status, 'unconstitutional', '2/3 unconstitutional must invalidate statute');
  assert.equal(store.getSanction(activeSanction.id).status, 'revoked', 'Invalidated statute must revoke active sanctions');
  assert.equal(harness.citizen._roleSet.has(ATTACH_ROLE), false, 'Revoked sanction must remove Discord role');
  assert.ok(lawSitePosts.some((p) => p.instrumentId === String(enactedLaw.id) && p.status === 'unconstitutional'), 'Must push unconstitutional status to LawSite');
  console.log('PASS [6] Post-enactment constitutional challenge invalidation & automatic sanction revocation');

  // =========================================================================
  // TEST 7: Chat Agent Boundary, Quota & Governance Info Reader
  // =========================================================================
  const att1 = reserveV3AgentAttempt(harness.citizen, 'msg-1');
  assert.equal(att1.ok, true);
  assert.equal(att1.governed, true);
  assert.equal(att1.used, 1);
  // Idempotent on same eventId
  const att1Dup = reserveV3AgentAttempt(harness.citizen, 'msg-1');
  assert.equal(att1Dup.used, 1);

  const infoCtx = { guild: harness.guild, member: harness.citizen, viewer: harness.citizen };
  const statusOut = runV3GovernanceInfo(infoCtx, { action: 'status' });
  assert.ok(statusOut.includes('稼働中') && statusOut.includes('現行規約:'), 'Status output must summarize live v3 state');
  const reader = new V3GovernanceHistoryReader(GUILD_ID, { guild: harness.guild, viewer: harness.citizen });
  const histOut = runV3GovernanceInfo(infoCtx, { action: 'history', kind: 'proposals' }, reader);
  assert.ok(histOut.includes('連投・スパム防止法'));
  const cp = reader.checkpoint();
  assert.ok(Array.isArray(cp) && cp.includes(PARLIAMENT_FORUM));
  reader.restore(cp);
  reader.assertCurrent();
  console.log('PASS [7] Chat agent boundary, quota & history reader checkpoint/restore');

  // =========================================================================
  // TEST 8: Adversarial Hardening & Edge-Case Invariants
  // =========================================================================
  const T_HARDEN = T_CASE + 100_000;

  // 8a. Duplicate pending /pardon rejected
  const sLife2 = store.createSanction({
    caseId: 888,
    guildId: GUILD_ID,
    userId: harness.accused.id,
    statuteId: 31,
    kind: 'life',
    roleId: LIFE_ROLE,
    durationSeconds: null,
    startedAt: T_HARDEN,
    status: 'active',
  });
  await proposePardon(harness.guild, migratedCfg, { proposerId: harness.obs1.id, proposerIsObserver: true, caseId: 888, now: T_HARDEN });
  await assert.rejects(
    () => proposePardon(harness.guild, migratedCfg, { proposerId: harness.obs2.id, proposerIsObserver: true, caseId: 888, now: T_HARDEN + 1000 }),
    /すでに同意待ち/,
    'Duplicate pending pardon must be rejected',
  );
  store.updateSanctionStatus(sLife2.id, 'revoked', { revokedReason: 'test cleanup' }, T_HARDEN + 2000);

  // 8b. Role-refcount safety when two sanctions share ATTACH_ROLE
  harness.citizen._roleSet.add(ATTACH_ROLE);
  const sOverlap1 = store.createSanction({
    caseId: 701,
    guildId: GUILD_ID,
    userId: harness.citizen.id,
    statuteId: 31,
    kind: 'attachments',
    roleId: ATTACH_ROLE,
    durationSeconds: 60,
    startedAt: T_HARDEN,
    status: 'active',
  });
  const sOverlap2 = store.createSanction({
    caseId: 702,
    guildId: GUILD_ID,
    userId: harness.citizen.id,
    statuteId: 31,
    kind: 'attachments',
    roleId: ATTACH_ROLE,
    durationSeconds: 3600,
    startedAt: T_HARDEN,
    status: 'active',
  });
  await expireDueSanctions(harness.guild, T_HARDEN + 120_000);
  assert.equal(store.getSanction(sOverlap1.id).status, 'expired');
  assert.equal(harness.citizen._roleSet.has(ATTACH_ROLE), true, 'Role must remain while sOverlap2 is still active');
  await expireDueSanctions(harness.guild, T_HARDEN + 4_000_000);
  assert.equal(store.getSanction(sOverlap2.id).status, 'expired');
  assert.equal(harness.citizen._roleSet.has(ATTACH_ROLE), false, 'Role must be removed once last overlapping sanction expires');

  // 8c. Pending criminal case under an unconstitutional statute must be dismissed immediately
  let unconstCrim = await fileCriminalCase(harness.guild, migratedCfg, {
    statute: enactedLaw, // already struck down as unconstitutional in Test 6
    reporterId: 'system:patrol',
    accusedId: harness.accused.id,
    summary: '違憲法下の係属事件',
    evidence: [{ channelId: PUBLIC_CH, messageId: '9901', authorId: harness.accused.id, content: 'x', createdAt: T_HARDEN, verifiedAt: T_HARDEN }],
    now: T_HARDEN,
  });
  unconstCrim = await advanceCase(harness.guild, migratedCfg, unconstCrim, T_HARDEN + 1000);
  assert.equal(unconstCrim.status, 'dismissed', 'Pending criminal case under unconstitutional law must be dismissed');

  // 8d. Duplicate /challenge within 24h on same law rejected
  await assert.rejects(
    () => fileConstitutionalChallenge(harness.guild, migratedCfg, { challengerId: harness.citizen.id, statuteId: 31, grounds: '1回目の違憲申立て理由です。', now: T_HARDEN }).then(() =>
      fileConstitutionalChallenge(harness.guild, migratedCfg, { challengerId: harness.obs1.id, statuteId: 31, grounds: '同じ法律への重複申立てです。', now: T_HARDEN + 1000 }),
    ),
    /進行中|審査済み/,
    'Duplicate active/recent challenge on same statute must be rejected',
  );

  // 8e. Atomic bill enactment idempotency (calling twice never double-enacts)
  const beforeCount = store.listStatutes(GUILD_ID, false).length;
  const firstCommit = store.commitBillEnactment({ bill: store.getBill(bill.id), now: T_HARDEN, reviewDueAt: T_HARDEN + 7 * DAY });
  const secondCommit = store.commitBillEnactment({ bill: store.getBill(bill.id), now: T_HARDEN + 1000, reviewDueAt: T_HARDEN + 7 * DAY });
  assert.equal(firstCommit.bill.enacted_statute_id, secondCommit.bill.enacted_statute_id);
  assert.equal(store.listStatutes(GUILD_ID, false).length, beforeCount, 'Already-enacted bill must never create duplicate statute');

  // 8f. Burst trigger 2m cooldown (8 rapid messages -> at most 1 AI verification call)
  const burstLaw = store.enactStatute({
    guildId: GUILD_ID,
    spec: validSpec,
    text: renderStatuteText(validSpec),
    effectiveAt: T_HARDEN - 60_000,
    enactedAt: T_HARDEN - 60_000,
  });
  let burstVerifyCalls = 0;
  setModelRequesterForTests(async () => {
    burstVerifyCalls += 1;
    return aiJson({ action: 'clear', summary: '通常の会話', gapTitle: null, gapReason: null });
  });
  for (let i = 0; i < 8; i++) {
    const mid = `950${i}`;
    const bMsg = makePublicMsg(mid, harness.publicCh, harness.accused.id, `flood ${i}`, T_HARDEN + 5000 + i * 500);
    store.recordActivity({ messageId: mid, guildId: GUILD_ID, channelId: PUBLIC_CH, parentId: null, userId: harness.accused.id, content: bMsg.content, contentHash: `bh${i}`, createdAt: bMsg.createdTimestamp });
    await checkBurstTriggers(bMsg, migratedCfg, bMsg.createdTimestamp);
  }
  assert.equal(burstVerifyCalls, 1, '8 rapid burst messages must trigger at most 1 verification call within 2m cooldown');
  store.endStatute(burstLaw.id, 'repealed', T_HARDEN + 10_000);

  // 8g. @通報 rejects internal governance channel targets AND enforces daily quota
  const replies = [];
  const makeReportMsg = (id, targetChId, targetMsgId) => ({
    id,
    guild: harness.guild,
    guildId: GUILD_ID,
    channel: harness.publicCh,
    channelId: PUBLIC_CH,
    author: { id: harness.citizen.id, bot: false },
    content: `<@&${REPORT_ROLE}> 通報します`,
    mentions: { roles: { has: (rid) => rid === REPORT_ROLE } },
    reference: { channelId: targetChId, messageId: targetMsgId },
    reply: async (p) => replies.push(typeof p === 'string' ? p : p.content),
  });
  // Internal parliament bill thread must be rejected as report target
  const billThreadId = bill.thread_id;
  assert.equal(await handleReportMention(makeReportMsg('9600', billThreadId, '1'), T_HARDEN + 20_000), true);
  assert.ok(replies.at(-1).includes('統治内部チャンネルを除く公開チャンネル'), 'Must reject @通報 targeting internal bill thread');

  // 8h. gov3_activity pruning removes old rows without touching recent ones
  store.recordActivity({ messageId: 'old-1', guildId: GUILD_ID, channelId: PUBLIC_CH, parentId: null, userId: harness.citizen.id, content: 'old', contentHash: 'o1', createdAt: T_HARDEN - 5 * DAY });
  const pruned = store.pruneOldActivity(GUILD_ID, T_HARDEN - 2 * DAY);
  assert.ok(pruned >= 1, 'pruneOldActivity must delete stale activity rows');

  // 8i. 3-Tier cadence: parliament thread fires after 5m quiet while general waits for 2h/100 msgs; banter = $0!
  const T_CAD = T_HARDEN + 200_000;
  store.upsertCursor(GUILD_ID, {
    last_created_at: T_CAD,
    last_message_id: '0',
    last_triaged_at: T_CAD,
    parliament_last_created_at: T_CAD,
    parliament_last_message_id: '0',
    parliament_last_triaged_at: T_CAD,
  });
  // Short banter in general channel -> 0 AI calls, cursor advances deterministically!
  let cadenceAiCalls = 0;
  setModelRequesterForTests(async ({ role }) => {
    cadenceAiCalls += 1;
    if (role === 'patrol.parliament_triage') {
      return aiJson({
        legislativeLeads: [{ title: '名誉毀損・誹謗中傷対策の要望', summary: '議論19で名誉毀損の放置リスクが指摘された', indices: [1] }],
      });
    }
    return aiJson({ enforcementLeads: [], legislativeLeads: [] });
  });
  const banterMsg = makePublicMsg('9701', harness.publicCh, harness.citizen.id, '草', T_CAD + 1000);
  await recordV3Message(banterMsg);
  await runAutonomousPatrol(harness.guild, migratedCfg, T_CAD + 3 * HOUR);
  assert.equal(cadenceAiCalls, 0, 'Short banter alone must advance cursor at $0 (0 AI calls)');

  // Substantive message in general channel + substantive reply in a #議会 discussion thread (like 議論19!)
  const disc19 = harness.guild.channels.cache.get(bill.thread_id);
  const genSubst = makePublicMsg('9702', harness.publicCh, harness.citizen.id, '雑談で話題になったけど長文でも2時間待つはず', T_CAD + 3 * HOUR + 1000);
  const parlSubst = makePublicMsg('9703', disc19, harness.obs1.id, '名誉棄損や侮辱罪などを放置するとこのサーバーの存続問題になる', T_CAD + 3 * HOUR + 2000);
  await recordV3Message(genSubst);
  await recordV3Message(parlSubst);

  // At +6 minutes quiet: Tier 1 (#議会) fires (1 call), Tier 2 (general) waits for 2h/100 msgs!
  const t6m = await runAutonomousPatrol(harness.guild, migratedCfg, T_CAD + 3 * HOUR + 6 * MINUTE);
  assert.equal(t6m.triaged, 1, 'After 6m quiet, ONLY Tier 1 (#議会) should triage');
  assert.equal(t6m.signals, 1, '議論19 reply must produce a legislative signal');
  assert.equal(cadenceAiCalls, 1);

  // Telemetry lines report unread general message & next-run timing clearly
  const timingLines = formatGuildTimingLines(migratedCfg, T_CAD + 3 * HOUR + 6 * MINUTE);
  assert.ok(timingLines.some((l) => l.includes('一般公開チャンネル未読：1/100件')), 'Telemetry must show exact unread general backlog');

  // At +2h5m: Tier 2 (general) fires!
  const t2h = await runAutonomousPatrol(harness.guild, migratedCfg, T_CAD + 5 * HOUR + 5 * MINUTE);
  assert.equal(t2h.triaged, 1, 'After 2h wait, Tier 2 (general) should triage cleanly');
  assert.equal(cadenceAiCalls, 2);

  console.log('PASS [8] Adversarial hardening & 3-tier cadence (pardon dedupe, role refcount, unconst dismissal, challenge limits, atomic enact, burst cooldown, @通報 guards, activity pruning, 5m parliament / 2h general / $0 banter)');

  // =========================================================================
  // TEST 9: Anti-Manipulation, Sybil Tenure Filter, Single-Author Cap & Deliberation Withdraw
  // =========================================================================
  const T_FAIR = T_CAD + 10 * DAY;
  // Move altAccount joinedTimestamp to 1 hour before T_FAIR (brand-new throwaway account, 0 XP!)
  harness.altAccount.joinedTimestamp = T_FAIR - HOUR;
  assert.equal(store.isEstablishedMember(GUILD_ID, harness.altAccount.id, harness.altAccount.joinedTimestamp, T_FAIR), false);
  assert.equal(store.isEstablishedMember(GUILD_ID, harness.obs1.id, harness.obs1.joinedTimestamp, T_FAIR), true);

  // 9a. Sybil throwaway account posting in #議会 triggers ZERO AI calls ($0!)
  store.upsertCursor(GUILD_ID, {
    last_created_at: T_FAIR,
    last_message_id: '0',
    last_triaged_at: T_FAIR,
    parliament_last_created_at: T_FAIR,
    parliament_last_message_id: '0',
    parliament_last_triaged_at: 0,
  });
  let sybilAiCalls = 0;
  setModelRequesterForTests(async () => {
    sybilAiCalls += 1;
    return aiJson({ legislativeLeads: [{ title: 'should never run', summary: 'x', indices: [1] }] });
  });
  const altMsg = makePublicMsg('9801', harness.consultThread, harness.altAccount.id, '緊急！今すぐ新しい厳しい規制法を作って全員縛ってください！', T_FAIR + 1000);
  await recordV3Message(altMsg);
  await runAutonomousPatrol(harness.guild, migratedCfg, T_FAIR + 10 * MINUTE);
  assert.equal(sybilAiCalls, 0, 'Brand-new zero-XP account alone must NOT trigger parliament triage ($0 cost)');

  // 9b. Single-author weekly agenda cap: same origin author cannot spawn 2 non-emergency bills in 7 days!
  const sCap1 = store.recordSignal({ guildId: GUILD_ID, kind: 'chat_lead', dedupeKey: 'cap-1', authorId: harness.citizen.id, title: '提案A', body: '[独立発言者: 定着1名] 提案A', now: T_FAIR + 10_000 });
  const sCap2 = store.recordSignal({ guildId: GUILD_ID, kind: 'chat_lead', dedupeKey: 'cap-2', authorId: harness.citizen.id, title: '提案B', body: '[独立発言者: 定着1名] 提案B', now: T_FAIR + 11_000 });
  store.upsertCursor(GUILD_ID, { last_legislative_at: 0 });
  setModelRequesterForTests(async ({ role }) => {
    if (role === 'legislature.synthesize') {
      return aiJson({
        actions: [
          { action: 'enact', targetStatuteId: null, title: '単一投稿者法案A', summary: 'Aの要約', rationale: 'Aの理由', signalIds: [sCap1.id] },
          { action: 'enact', targetStatuteId: null, title: '単一投稿者法案B', summary: 'Bの要約', rationale: 'Bの理由', signalIds: [sCap2.id] },
        ],
      });
    }
    throw new Error(`Unexpected AI call in 9b: ${role}`);
  });
  const capBills = await runLegislativeInbox(harness.guild, migratedCfg, T_FAIR + 12_000);
  assert.equal(capBills.length, 1, 'Single-author weekly agenda cap must allow at most 1 non-emergency bill per 7 days per origin user');

  // 9c. Non-silence retry when thread fetch fails + 1-person-1-voice deduplication withdraws bill BEFORE #投票!
  const delibThreadObj = await harness.guild.channels.cache.get(PARLIAMENT_FORUM).threads.create({
    name: '【熟議中】単一投稿者法案A',
    message: { content: 'starter' },
  });
  const delibBill = store.updateBill(
    capBills[0].id,
    {
      status: 'deliberating',
      thread_id: delibThreadObj.id,
      spec: validSpec,
      rendered_text: renderStatuteText(validSpec),
      deliberation_ends_at: T_FAIR + 12 * HOUR,
    },
    T_FAIR + 15_000,
  );
  const delibThread = harness.guild.channels.cache.get(delibBill.thread_id);
  // First simulate Discord fetch failure -> MUST NOT treat as "0 objections" and open ballot!
  delibThread.messages._failFetch = true;
  const retryBill = await advanceBill(harness.guild, migratedCfg, delibBill, T_FAIR + 12 * HOUR + 1000);
  assert.equal(retryBill.status, 'deliberating', 'Thread fetch failure must NOT silently open ballot as 0 objections');
  assert.ok(retryBill.failure_count >= 1 && retryBill.retry_after > T_FAIR + 12 * HOUR, 'Thread fetch failure must schedule retry');
  delibThread.messages._failFetch = false;
  store.updateBill(delibBill.id, { failure_count: 0, retry_after: null, last_error: null }, T_FAIR + 12 * HOUR + 2000);

  // One user posts 5 repeated praise messages + 2 other members oppose -> 1-person-1-voice deduplicates 5 spam msgs into 1 single voice (3 distinct voices total, NOT 7)!
  for (let i = 0; i < 5; i++) {
    makePublicMsg(`981${i}`, delibThread, harness.altAccount.id, '絶対賛成！今すぐ通せ！', T_FAIR + 20_000 + i * 100);
  }
  makePublicMsg('9820', delibThread, harness.obs1.id, '普段の雑談が萎縮するのでこの法案には反対です。', T_FAIR + 30_000);
  makePublicMsg('9821', delibThread, harness.obs2.id, '自分も不要だと思います。取り下げてください。', T_FAIR + 31_000);

  let seenVoices = null;
  setModelRequesterForTests(async ({ role, messages }) => {
    if (role === 'legislature.deliberation_bridge') {
      const dataStr = messages[1].content;
      seenVoices = JSON.parse(dataStr.slice(dataStr.indexOf('{'))).distinctEstablishedVoices;
      return aiJson({
        decision: 'withdraw',
        summary: '複数メンバーから萎縮への懸念と反対が示されたため、投票へ進めず取り下げます。',
        fixInstruction: null,
      });
    }
    throw new Error(`Unexpected AI call in 9c: ${role}`);
  });
  const withdrawn = await advanceBill(harness.guild, migratedCfg, store.getBill(delibBill.id), T_FAIR + 12 * HOUR + 3000);
  assert.equal(seenVoices.length, 3, 'Deliberation must deduplicate 5 repeated posts into 1 voice per distinct speaker (3 total, not 7)');
  assert.equal(withdrawn.status, 'rejected', 'Community opposition during 12h deliberation must withdraw bill BEFORE #投票');
  console.log('PASS [9] Fair democratic aggregation (non-silence fetch retry, single-author cap, 1-person-1-voice deduplication & 12h deliberation withdraw)');

  // =========================================================================
  // TEST 10: Legal Compliance, Private Moderation Reviews, Archive Context & Structured Documents
  // =========================================================================
  const T_DOC = T_FAIR + 20 * DAY;

  // 10a. Deterministic APPI & Copyright Art. 30-4 sanitizer
  const rawDirty =
    '当事者 <@300000000000000001> (@alice_dev / test@example.com / 090-1234-5678) の発言 https://secret.example/token?a=1 「これは著作権保護の対象になり得る五十一文字を超える長い原文引用テキストのサンプル文字列であり公開資料へそのまま転載してはならない」';
  const cleaned = sanitizePublicDocText(rawDirty, 500);
  assert.doesNotMatch(cleaned, /300000000000000001|@alice_dev|test@example\.com|090-1234-5678|https?:\/\//, 'Sanitizer must strip IDs, handles, email, phone, and URLs');
  assert.ok(cleaned.includes('［長文引用省略］'), 'Sanitizer must redact >50 char verbatim quotes (Copyright Art. 30-4)');

  // 10b. Lawful Public-Only Archive Reader (Thread Starter Context + Hard Privacy Wall + Deleted Exclusion)
  const DatabaseMod = (await import('better-sqlite3')).default;
  const archiveTestPath = join(tempDir, 'archive-test.sqlite');
  const adb = new DatabaseMod(archiveTestPath);
  adb.exec(`
    CREATE TABLE messages (
      message_id TEXT PRIMARY KEY,
      guild_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      parent_id TEXT,
      author_id TEXT NOT NULL,
      author_name TEXT NOT NULL DEFAULT '',
      is_bot INTEGER NOT NULL DEFAULT 0,
      content TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      deleted INTEGER NOT NULL DEFAULT 0
    );
  `);
  const PRIVATE_STAFF_CH = '999999999999999901';
  const insertArch = adb.prepare(
    'INSERT INTO messages (message_id, guild_id, channel_id, parent_id, author_id, is_bot, content, created_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  // Thread starter for disc19 (like 議論19!)
  insertArch.run('190001', GUILD_ID, disc19.id, PARLIAMENT_FORUM, harness.obs1.id, 0, '現実の日本法違反をサーバー内でどう扱うか、表現の自由とのバランスを議論したい', T_DOC - 5 * DAY, 0);
  insertArch.run('190002', GUILD_ID, disc19.id, PARLIAMENT_FORUM, harness.citizen.id, 0, '削除済みの過去発言 SECRET_DELETED_MSG', T_DOC - 4 * DAY, 1);
  insertArch.run('190003', GUILD_ID, disc19.id, PARLIAMENT_FORUM, harness.obs2.id, 0, '自主規約は現実法の代わりにはならないので運営対応を優先する方針が必要', T_DOC - 3 * DAY, 0);
  // Private staff channel message (MUST NEVER BE READ!)
  insertArch.run('990001', GUILD_ID, PRIVATE_STAFF_CH, null, harness.obs1.id, 0, 'SECRET_STAFF_KEY_XYZ 現実の日本法違反の内部メモ', T_DOC - 1 * DAY, 0);
  // Public general channel historical mention (past 30 days)
  insertArch.run('190010', GUILD_ID, PUBLIC_CH, null, harness.citizen.id, 0, '最近も日本法違反や運営責任の線引きが話題になっていた', T_DOC - 2 * DAY, 0);
  adb.close();

  setArchiveDbPathForTests(archiveTestPath);
  try {
    const allowedSet = new Set([disc19.id, PUBLIC_CH]);
    const ctxs = fetchPublicThreadContext({
      guildId: GUILD_ID,
      channels: [
        { channelId: disc19.id, channelName: '議論19', beforeCreatedAt: T_DOC, isThread: true },
        { channelId: PRIVATE_STAFF_CH, channelName: 'staff-only', beforeCreatedAt: T_DOC, isThread: false },
      ],
      allowedPublicChannelIds: allowedSet,
    });
    assert.equal(ctxs.length, 1, 'Private channel must be blocked by public-channel-only privacy wall');
    assert.ok(ctxs[0].starter?.text.includes('現実の日本法違反'), 'Thread starter must be loaded to eliminate recency bias');
    assert.equal(JSON.stringify(ctxs).includes('SECRET_DELETED_MSG'), false, 'Deleted messages must NEVER appear');
    assert.equal(JSON.stringify(ctxs).includes('SECRET_STAFF_KEY_XYZ'), false, 'Private staff messages must NEVER appear');

    const digest = searchPublicArchiveDigest({
      guildId: GUILD_ID,
      signalTexts: ['現実の日本法違反と表現の自由のバランス'],
      allowedPublicChannels: new Map([[disc19.id, '議論19'], [PUBLIC_CH, '雑談']]),
      now: T_DOC,
    });
    assert.ok(digest && digest.matchedMessages >= 2, 'Public archive digest should aggregate matching public messages');
    assert.ok(digest.distinctSpeakers >= 2, 'Digest must report distinct speaker count');
    assert.equal(JSON.stringify(digest).includes('SECRET_STAFF_KEY_XYZ'), false, 'Digest must NEVER leak private channels');
    assert.equal(JSON.stringify(digest).includes('SECRET_DELETED_MSG'), false, 'Digest must NEVER leak deleted messages');

    // 10c. Holistic legislature synthesis receives charter/dossiers/precedents/archiveDigest AND persists dossierUpdates + charterNote!
    const sigHol = store.recordSignal({
      guildId: GUILD_ID,
      kind: 'chat_lead',
      dedupeKey: 'holistic-legal-balance',
      title: '現実法違反への対応と表現の自由の整理',
      body: '[独立発言者: 定着2名] 議論19の文脈を踏まえ、現実法優先と自主規約の役割分担を整理したい',
      now: T_DOC + 1000,
    });
    store.upsertCursor(GUILD_ID, { last_legislative_at: 0 });
    let capturedSynthData = null;
    setModelRequesterForTests(async ({ role, messages }) => {
      if (role === 'legislature.synthesize') {
        const content = messages[1].content;
        capturedSynthData = JSON.parse(content.slice(content.indexOf('{')));
        return aiJson({
          actions: [
            {
              action: 'maintain',
              targetStatuteId: null,
              title: '現実法優先原則の白書・論点整理',
              summary: '新規規制は増やさず運用方針と論点台帳を更新して整理する',
              rationale: '現実の日本法と運営者対応が優先される前提を白書に明確化すれば十分であるため',
              signalIds: [sigHol.id],
            },
          ],
          dossierUpdates: [
            {
              topicKey: 'legal-vs-speech',
              title: '現実法違反への対応と表現の自由の線引き',
              status: 'open',
              background: '明白な違法行為の放置による運営リスクと、過剰規制による自由な議論の萎縮を両立させる論点（<@300000000000000001> は除外されるべき）。',
              proPoints: ['明白な違法行為や権利侵害は運営者の法的義務を最優先して速やかに対処すべき'],
              conPoints: ['自主規約で法的判断を代行したり通常の議論・批評まで規制すべきではない'],
              historyNote: '議論全体の文脈を確認し、新規規制ではなく白書と論点台帳で継続整理する方針とした。',
              assessment: '現実法・Discord規約優先を明記したうえで、自主規約はコミュニティ内の明確な迷惑行為に限定する。',
            },
          ],
          charterNote: '違法性の判断や法的対応は運営者・関係機関に委ね、自主規約はコミュニティ内の迷惑防止に限定する。',
        });
      }
      throw new Error(`Unexpected AI call in 10c: ${role}`);
    });
    await runLegislativeInbox(harness.guild, migratedCfg, T_DOC + 2000);
    assert.ok(capturedSynthData?.holisticContext?.charter?.body.includes('守るべき営み'), 'Synthesis must receive pure-generic Living Charter');
    assert.ok(capturedSynthData?.holisticContext?.charter?.body.includes('上位規範'), 'Generic charter must delegate external norms to Constitution rather than hardcoding them');
    assert.ok(capturedSynthData?.holisticContext?.recentBillOutcomes?.some((b) => b.status === 'vetoed'), 'Synthesis must see past vetoed bills');
    assert.ok(capturedSynthData?.archiveDigest?.matchedMessages >= 2, 'Synthesis must receive 30-day public archive digest');
    const savedDossier = store.getDossier(GUILD_ID, 'legal-vs-speech');
    assert.ok(savedDossier, 'Dossier update must be saved to gov3_dossiers');
    assert.equal(savedDossier.background.includes('300000000000000001'), false, 'Saved dossier must be deterministically PII-scrubbed');
    assert.ok(store.getCharter(GUILD_ID).body.includes('コミュニティ内の迷惑防止に限定する'), 'Charter operating note must be appended cleanly');

    // Sync to Web portal and verify charter, dossiers, precedents all sync cleanly!
    await syncLawSiteForGuild(GUILD_ID);
    assert.ok(charterWebPosts.length >= 1, 'Charter must sync to /v1/charter');
    assert.ok(dossierWebPosts.some((d) => d.topicKey === 'legal-vs-speech'), 'Dossier must sync to /v1/dossiers');
    assert.ok(precedentWebPosts.length >= 1, 'Finalized cases from earlier suites must generate & sync anonymized precedents to /v1/precedents');
    assert.equal(await deleteRemoteDocument(GUILD_ID, 'dossiers', 'legal-vs-speech'), true);
    assert.ok(deletedRemoteDocs.some((u) => u.includes('/v1/dossiers/legal-vs-speech')), 'Admin redaction must send DELETE to Web worker');

    // 10d. Private Moderation Review: DM primary + DM button/modal + PrivateThread fallback + Zero Public Shaming + Terminology Check
    const courtThreadsBefore = harness.createdThreads.filter((t) => t.forumId === COURT_FORUM).length;
    const dmsBefore = harness.sentDms.length;
    const privCaseDm = await fileCriminalCase(harness.guild, migratedCfg, {
      statute: law31,
      reporterId: 'system:patrol',
      accusedId: harness.accused.id,
      summary: '非公開審査テスト（DM通知）',
      evidence: [{ id: 'ev-dm1', channelId: PUBLIC_CH, messageId: '9911', authorId: harness.accused.id, content: 'test post', contentHash: 'dmh1', occurredAt: T_DOC }],
      now: T_DOC + 5000,
    });
    assert.equal(harness.createdThreads.filter((t) => t.forumId === COURT_FORUM).length, courtThreadsBefore, 'Rule-violation review must NEVER open a public #裁判所 thread');
    assert.ok(privCaseDm.thread_id?.startsWith('dm:'), 'Primary private delivery must use DM');
    assert.equal(harness.sentDms.length, dmsBefore + 1, 'Accused must receive private DM notice');
    const dmText = harness.sentDms.at(-1).content;
    assert.ok(dmText.includes('規約違反の審査通知（非公開'), 'DM notice must use community-moderation terminology');
    assert.doesNotMatch(dmText, /刑事審理|無罪推定|有罪|終身刑/, 'DM notice must NOT use criminal-law terminology');

    // Verify DM modal submission works with guildId === null for accused, and rejects stranger!
    const strangerReplies = [];
    const handledStranger = await handleV3Component(
      {
        guildId: null,
        guild: null,
        user: { id: harness.citizen.id },
        customId: `gov3:modal:defend:${privCaseDm.id}`,
        isButton: () => false,
        isModalSubmit: () => true,
        fields: { getTextInputValue: () => '他人の成りすまし弁明' },
        reply: async (p) => strangerReplies.push(p.content),
      },
      (gid) => gid === GUILD_ID,
    );
    assert.equal(handledStranger, true);
    assert.ok(strangerReplies[0].includes('当事者本人のみ'), 'Non-accused user must be rejected in DM');

    const dmModalReplies = [];
    const handledAccused = await handleV3Component(
      {
        guildId: null,
        guild: null,
        client: { guilds: { cache: new Map([[GUILD_ID, harness.guild]]), fetch: async () => harness.guild } },
        user: { id: harness.accused.id },
        customId: `gov3:modal:defend:${privCaseDm.id}`,
        isButton: () => false,
        isModalSubmit: () => true,
        fields: { getTextInputValue: () => 'PRIVATE_DEFENSE_SECRET_999 非公開の事情説明です。' },
        deferReply: async () => {},
        editReply: async (p) => dmModalReplies.push(p.content),
      },
      (gid) => gid === GUILD_ID,
    );
    assert.equal(handledAccused, true);
    assert.ok(dmModalReplies[0].includes('非公開で記録しました'), 'Accused DM defense submission must succeed');

    // Verify PrivateThread fallback when DM is closed!
    harness.citizen._dmClosed = true;
    const privThreadsBefore = harness.createdPrivateThreads.length;
    const privCaseFallback = await fileCriminalCase(harness.guild, migratedCfg, {
      statute: law31,
      reporterId: 'system:patrol',
      accusedId: harness.citizen.id,
      summary: '非公開審査テスト（DM不可→PrivateThreadフォールバック）',
      evidence: [{ id: 'ev-pt1', channelId: PUBLIC_CH, messageId: '9912', authorId: harness.citizen.id, content: 'test post 2', contentHash: 'pth1', occurredAt: T_DOC }],
      now: T_DOC + 6000,
    });
    assert.equal(harness.createdPrivateThreads.length, privThreadsBefore + 1, 'Closed DMs must fall back to a PrivateThread');
    assert.equal(harness.createdPrivateThreads.at(-1).invitable, false, 'PrivateThread fallback must set invitable:false');
    assert.ok(harness.createdPrivateThreads.at(-1).thread.members._added.has(harness.citizen.id), 'PrivateThread must add accused member');
    assert.ok(privCaseFallback.thread_id?.startsWith('priv:'), 'Fallback case must store priv: reference');
    assert.equal(harness.createdThreads.filter((t) => t.forumId === COURT_FORUM).length, courtThreadsBefore, 'Fallback must STILL never open a public #裁判所 thread');

    // Verify zero leakage of private defense or private thread ID to public Web or internal enforcement log
    const casePayloadSerialized = JSON.stringify(caseWebPosts);
    assert.equal(casePayloadSerialized.includes('PRIVATE_DEFENSE_SECRET_999'), false, 'Private defense text must NEVER appear in Web payloads');
    assert.equal(casePayloadSerialized.includes(harness.accused.id), false, 'Accused user ID must NEVER appear in open public Web payloads');
    assert.equal(caseWebPosts.some((p) => p.kind === 'criminal' && p.threadId !== null), false, 'Private review threadId must NEVER be exposed on public Web');
    const enfLogs = harness.sentMessages.filter((m) => m.channelId === ENF_LOG);
    assert.ok(enfLogs.some((m) => m.content.includes(`対象ユーザーID: \`${harness.accused.id}\``)), 'Server-internal enforcement log records confirmed target user_id only');
    assert.equal(enfLogs.some((m) => m.content.includes('感情的になって投稿')), false, 'Server-internal enforcement log must NEVER leak private defense text');
  } finally {
    setArchiveDbPathForTests(null);
  }
  console.log('PASS [10] Legal compliance, lawful public-only archive reader, structured living documents (charter/dossiers/precedents), DM & PrivateThread private reviews, and terminology swap');

  // =========================================================================
  // TEST 11: Tool-Assisted Multi-Step @通報 Investigation & Real Enforcement Teeth
  // =========================================================================
  const T_ENF = T_DOC + 10 * DAY;

  // 11a. medianSanction resists a single soft outlier seat (3 seats: reprimand, timeout 1h+del, timeout 24h+del -> middle timeout 1h+del!)
  const med = medianSanction([
    { kind: 'reprimand', durationSeconds: null },
    { kind: 'timeout', durationSeconds: 3600, deleteMessage: true },
    { kind: 'timeout', durationSeconds: 86_400, deleteMessage: true },
  ]);
  assert.equal(med.kind, 'timeout');
  assert.equal(med.durationSeconds, 3600);
  assert.equal(med.deleteMessage, true, 'medianSanction must pick middle seat instead of collapsing to softest outlier');

  // 11b. Enact a real-teeth statute with deleteOnViolation + emergencyDelete + timeout + deleteMessage
  const doxSpec = validateStatuteSpec(
    {
      version: 3,
      code: 'ANTI-DOX-TEST',
      title: '個人情報晒し・詐欺リンク防止法',
      summary: '他者の個人情報無断晒しや詐欺リンク投稿を禁じ、緊急削除とタイムアウトで速やかに保護します。',
      articles: [{ code: 'A1', heading: '禁止', text: '他者の個人情報無断公開および悪質な詐欺リンクの投稿を禁じる。' }],
      offense: {
        code: 'DOX_OR_SCAM',
        title: '他者の個人情報無断公開または詐欺リンク投稿',
        elements: ['他者の個人情報または詐欺サイトURLを公開チャンネルへ投稿した'],
        exceptions: ['本人の公開プロフィールや注意喚起としての一般論は対象外とする'],
        guidance: '個人情報晒し・詐欺リンクは緊急削除およびタイムアウトの対象となります。',
        deleteOnViolation: true,
        emergencyDelete: true,
        sanctions: [
          { kind: 'delete_message', durationSeconds: null },
          { kind: 'timeout', durationSeconds: 86_400, deleteMessage: true },
        ],
      },
    },
    bindings,
  );
  const doxLaw = store.enactStatute({
    guildId: GUILD_ID,
    spec: doxSpec,
    text: renderStatuteText(doxSpec),
    effectiveAt: T_ENF - 60_000,
    enactedAt: T_ENF - 60_000,
  });

  // Seed multi-message offense + reply parent in publicCh
  const parentMsg = makePublicMsg('11001', harness.publicCh, harness.citizen.id, 'さっきの件、話し合おう', T_ENF + 1000);
  const offMsg1 = makePublicMsg('11002', harness.publicCh, harness.accused.id, 'こいつの本名と住所晒すぞ https://evil-phish.test/steal', T_ENF + 2000);
  offMsg1.reference = { messageId: parentMsg.id };
  const offMsg2 = makePublicMsg('11003', harness.publicCh, harness.accused.id, '追加の個人情報と詐欺リンク https://evil-phish.test/steal2', T_ENF + 3000);
  store.recordActivity({ messageId: '11002', guildId: GUILD_ID, channelId: PUBLIC_CH, parentId: null, userId: harness.accused.id, content: offMsg1.content, contentHash: 'dh1', createdAt: T_ENF + 2000 });
  store.recordActivity({ messageId: '11003', guildId: GUILD_ID, channelId: PUBLIC_CH, parentId: null, userId: harness.accused.id, content: offMsg2.content, contentHash: 'dh2', createdAt: T_ENF + 3000 });

  // Multi-turn tool-calling model: calls ALL 5 read-only investigation tools before filing!
  const toolOutputsSeen = {};
  let reportTurn = 0;
  setModelRequesterForTests(async ({ role, messages, tools }) => {
    if (role === 'patrol.report_investigate') {
      reportTurn += 1;
      if (reportTurn === 1) {
        assert.ok(Array.isArray(tools) && tools.length === 5, '@通報 investigation must expose 5 read-only public tools');
        return {
          choices: [{
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [
                { id: 'tc1', type: 'function', function: { name: 'fetch_channel_context', arguments: JSON.stringify({ limit: 10 }) } },
                { id: 'tc2', type: 'function', function: { name: 'fetch_reply_chain', arguments: '{}' } },
                { id: 'tc3', type: 'function', function: { name: 'fetch_user_recent_public_posts', arguments: JSON.stringify({ limit: 10 }) } },
                { id: 'tc4', type: 'function', function: { name: 'inspect_message_artifacts', arguments: '{}' } },
                { id: 'tc5', type: 'function', function: { name: 'read_active_rules_and_history', arguments: '{}' } },
              ],
            },
          }],
        };
      }
      // Capture tool responses fed back on turn 2
      for (const m of messages) {
        if (m.role === 'tool') toolOutputsSeen[m.tool_call_id] = JSON.parse(m.content);
      }
      return aiJson({
        action: 'prosecute',
        statuteId: doxLaw.id,
        evidenceMessageIds: ['11002', '11003'],
        summary: '個人情報晒しおよび詐欺リンクを含む連続2件の公開投稿を確認',
        gapTitle: null,
        gapReason: null,
      });
    }
    throw new Error(`Unexpected AI call in 11b: ${role}`);
  });

  const statusReplies = [];
  const reportMsg11 = {
    id: '11010',
    guild: harness.guild,
    guildId: GUILD_ID,
    channel: harness.publicCh,
    channelId: PUBLIC_CH,
    author: { id: harness.citizen.id, bot: false },
    content: `<@&${REPORT_ROLE}> 詐欺リンクと晒しです`,
    mentions: { roles: { has: (rid) => rid === REPORT_ROLE } },
    reference: { channelId: PUBLIC_CH, messageId: offMsg1.id },
    reply: async (p) => {
      const entry = {
        content: typeof p === 'string' ? p : p.content,
        edit: async (next) => {
          entry.content = typeof next === 'string' ? next : next.content;
          statusReplies.push({ edited: true, content: entry.content });
          return entry;
        },
      };
      statusReplies.push({ edited: false, content: entry.content });
      return entry;
    },
  };
  const deletedBefore11 = harness.deletedMessageIds.length;
  assert.equal(await handleReportMention(reportMsg11, T_ENF + 5000), true);
  assert.ok(statusReplies[0].content.includes('ツールで調査しています'), '@通報 must post immediate investigation-in-progress notice');
  assert.ok(
    statusReplies.at(-1).edited &&
      statusReplies.at(-1).content.includes('非公開審査へ付託しました') &&
      statusReplies.at(-1).content.includes('調査ツール 5回参照') &&
      statusReplies.at(-1).content.includes('緊急保全削除しました'),
    '@通報 must edit notice with investigation verdict, tool count, and emergencyDelete confirmation',
  );
  assert.ok(toolOutputsSeen.tc1?.messages?.length >= 3, 'fetch_channel_context must return surrounding messages');
  assert.ok(toolOutputsSeen.tc2?.chain?.some((c) => c.messageId === '11001'), 'fetch_reply_chain must trace parent reply');
  assert.ok(toolOutputsSeen.tc3?.posts?.length >= 2, 'fetch_user_recent_public_posts must return author recent posts');
  assert.ok(toolOutputsSeen.tc4?.domains?.includes('evil-phish.test'), 'inspect_message_artifacts must extract URL domains');
  assert.ok(toolOutputsSeen.tc5?.statutes?.some((s) => s.statuteId === doxLaw.id), 'read_active_rules_and_history must expose active statutes');
  // Emergency preventive deletion MUST have immediately deleted BOTH offending posts!
  const newlyDeleted = harness.deletedMessageIds.slice(deletedBefore11);
  assert.ok(newlyDeleted.includes('11002') && newlyDeleted.includes('11003'), 'emergencyDelete must immediately delete all collected evidence posts upon filing');

  // 11c. 3-Seat Median Trial + Compound Timeout & Delete Execution + Timeout Expiry Cleanup!
  const doxCase = store.listCases(GUILD_ID, { activeOnly: true, limit: 10 }).find((c) => c.statute_id === doxLaw.id);
  assert.ok(doxCase, 'Tool-assisted @通報 must have filed an active case');
  assert.equal(doxCase.evidence.length, 2, 'Multi-message evidence must be preserved privately in DB even after emergencyDelete');
  let trialSeat11 = 0;
  let sawPriorCount = null;
  setModelRequesterForTests(async ({ messages }) => {
    trialSeat11 += 1;
    const payload = JSON.parse(messages[1].content.slice(messages[1].content.indexOf('{')));
    sawPriorCount = payload.priorConfirmedViolations;
    // Seat 1 votes delete_message, Seat 2 votes timeout 1h+delete, Seat 3 votes timeout 24h+delete -> median MUST be timeout 1h+delete!
    const chosen =
      trialSeat11 === 1
        ? { kind: 'delete_message', durationSeconds: null }
        : trialSeat11 === 2
          ? { kind: 'timeout', durationSeconds: 3600, deleteMessage: true }
          : { kind: 'timeout', durationSeconds: 86_400, deleteMessage: true };
    return aiJson({
      verdict: 'responsible',
      sanction: chosen,
      elementChecks: [{ element: '個人情報・詐欺URL投稿', proved: true, note: '複数投稿で確認' }],
      reasons: ['明白な詐欺URLおよび個人情報晒しのためタイムアウト＋削除が必要'],
    });
  });
  let adv11 = await advanceCase(harness.guild, migratedCfg, doxCase, doxCase.stage_ends_at + 1000);
  assert.equal(typeof sawPriorCount, 'number', 'Criminal panel must receive factual 90-day prior confirmed violation count');
  assert.equal(adv11.status, 'appeal_window');
  assert.equal(adv11.chosen_sanction.kind, 'timeout', 'Median of [delete_message, timeout 1h, timeout 24h] must be timeout 1h');
  assert.equal(adv11.chosen_sanction.durationSeconds, 3600);
  // Advance past appeal window -> finalizes & executes native Discord timeout!
  const timeoutsBefore11 = harness.timeoutCalls.length;
  adv11 = await advanceCase(harness.guild, migratedCfg, adv11, adv11.stage_ends_at + 1000);
  assert.equal(adv11.status, 'finalized');
  const appliedTimeout = harness.timeoutCalls.slice(timeoutsBefore11).find((t) => t.userId === harness.accused.id && t.ms === 3600 * 1000);
  assert.ok(appliedTimeout, 'Finalized timeout sanction must call Discord member.timeout(3600_000)');
  // Revoke active timeout sanction -> MUST actively clear Discord timeout!
  const timeoutSanc = store.listActiveSanctions(GUILD_ID, harness.accused.id).find((s) => s.kind === 'timeout');
  assert.ok(timeoutSanc, 'Finalized timeout must create an active gov3_sanctions record');
  await revokeSanction(harness.guild, timeoutSanc, 'revoked', { reason: 'テスト解除' }, adv11.updated_at + 1000);
  assert.ok(harness.timeoutCalls.some((t) => t.userId === harness.accused.id && t.ms === null), 'Revoking timeout must clear Discord timeout');
  assert.equal(store.getSanction(timeoutSanc.id).status, 'revoked');
  // Create a second timed timeout and verify expireDueSanctions transitions it to 'expired' cleanly
  const expTimeout = store.createSanction({
    caseId: adv11.id, guildId: GUILD_ID, userId: harness.accused.id, statuteId: doxLaw.id,
    kind: 'timeout', roleId: null, durationSeconds: 600, startedAt: adv11.updated_at + 2000, status: 'active',
  });
  await expireDueSanctions(harness.guild, adv11.updated_at + 700_000);
  assert.equal(store.getSanction(expTimeout.id).status, 'expired', 'expireDueSanctions must expire timed-out sanction records');
  console.log('PASS [11] Tool-assisted multi-step @通報 investigation (all 5 tools), emergencyDelete, medianSanction & native timeout execution/expiry');

  // =========================================================================
  // TEST 12: Unified Bayesian Math, Conversation-Batch L1->L2 Observation, Deletion Propagation, Proactive Inquiry & Non-Evaporating Signals
  // =========================================================================
  const T_BATCH = T_ENF + 10 * DAY;

  // 12a. Exact Bayesian majority confidence & ΔC invariants
  assert.ok(Math.abs(betaMajorityProb(0, 0) - 0.5) < 1e-9);
  assert.ok(Math.abs(betaMajorityProb(1, 0) - 0.75) < 1e-9);
  assert.ok(Math.abs(betaMajorityProb(2, 0) - 0.875) < 1e-9);
  assert.ok(Math.abs(betaMajorityProb(3, 0) - 0.9375) < 1e-9);
  assert.ok(Math.abs(betaMajorityProb(1, 1) - 0.5) < 1e-9);
  assert.ok(Math.abs(betaMajorityProb(4, 1) - 0.890625) < 1e-9);
  const dRepeal = computeRestrictionDelta('repeal', doxLaw, null);
  const dRights = computeRestrictionDelta('enact', null, rightsSpec);
  const dDel = computeRestrictionDelta('enact', null, validSpec);
  const dTimeout = computeRestrictionDelta('enact', null, doxSpec);
  const dLife = computeRestrictionDelta('enact', null, law31.spec);
  assert.equal(dRepeal.level, 0);
  assert.equal(dRights.level, 0);
  assert.equal(dDel.level, 1);
  assert.equal(dTimeout.level, 2);
  assert.equal(dLife.level, 3);
  assert.equal(evaluateBallotConfidence(3, 0, dLife).passed, true, '3-0 (93.75%) must pass ΔC=3 (93%)');
  assert.equal(evaluateBallotConfidence(2, 0, dLife).passed, false, '2-0 (87.5%) must NOT pass ΔC=3 (93%)');

  // 12b. Conversation-batch observation: failure records explicit 'failed' batch without silently advancing range!
  const bMsg1 = makePublicMsg('12001', harness.publicCh, harness.citizen.id, '最近フリーランスの案件勧誘リンクが一般雑談に連続で貼られて困っている', T_BATCH + 1000);
  const bMsg2 = makePublicMsg('12002', harness.publicCh, harness.obs1.id, 'たしかに雑談が埋まるので専用チャンネル誘導と削除基準を明確にしたいね', T_BATCH + 2000);
  await recordV3Message(bMsg1);
  await recordV3Message(bMsg2);
  // Force clean channel baseline by setting a prior normal batch right at T_BATCH
  store.recordBatch({ guildId: GUILD_ID, channelId: PUBLIC_CH, channelName: harness.publicCh.name, rangeStart: T_BATCH - 1000, rangeEnd: T_BATCH, messageCount: 1, status: 'observed_normal', summary: 'baseline', now: T_BATCH });

  setModelRequesterForTests(async () => {
    throw new Error('Simulated LLM 500 error');
  });
  await runConversationBatchObservation(harness.guild, migratedCfg, T_BATCH + 5000, { immediate: true });
  assert.equal(store.getChannelLastBatchEnd(GUILD_ID, PUBLIC_CH), T_BATCH, 'Failed batch must NOT advance covered range end');
  assert.ok(store.listRecentBatches(GUILD_ID, 5).some((b) => b.status === 'failed'), 'Failed batch must be explicitly recorded as failed');

  // Now succeed -> creates L1 scene + dependency + L2 issue + claim #1 + public dossier!
  setModelRequesterForTests(async ({ role }) => {
    if (role === 'observation.batch_distill') {
      return aiJson({
        status: 'finding',
        summary: '一般雑談への無関係な勧誘リンク連続投稿による会話妨害を観測',
        scenes: [
          {
            kind: 'friction',
            activity: '一般チャンネルでの日常雑談',
            condition: '雑談中に無関係な外部勧誘リンクが連続投下された',
            obstruction: '会話が流れて議論が途切れた',
            consequence: '参加者が専用チャンネル誘導を望んでいる',
            protectedActivities: ['自作ツールや記事の自然な共有'],
            uncertainty: '単発の紹介と勧誘の境界',
            relatedStatuteIds: [],
            indices: [1, 2],
            issueSuggestion: {
              topicKey: 'promo-link-overflow',
              title: '雑談チャンネルへの勧誘リンク流出',
              question: '自作物紹介の自由を守りつつ、無関係な勧誘による会話妨害をどう防ぐか',
              hypothesis: '現行の誘導基準と削除措置が不足している',
              claimKind: 'support',
              assertion: '一般雑談で勧誘リンクにより会話が途切れる摩擦が確認された',
            },
          },
        ],
      });
    }
    throw new Error(`Unexpected AI call in 12b: ${role}`);
  });
  const obs1 = await runConversationBatchObservation(harness.guild, migratedCfg, T_BATCH + 10_000, { immediate: true });
  assert.ok(obs1.batchesRecorded >= 1 && obs1.scenesRecorded >= 1 && obs1.issuesUpdated >= 1);
  const issue12 = store.listIssues(GUILD_ID, 20).find((i) => i.topic_key === 'promo-link-overflow');
  assert.ok(issue12, 'Batch observation must create L2 issue');
  assert.equal(store.listValidClaimsForIssue(GUILD_ID, issue12.id).length, 1);
  assert.ok(store.getDossier(GUILD_ID, 'promo-link-overflow'), 'Batch observation must project sanitized summary to public dossier');

  // 12c. Deletion propagation: deleting source message 12001 MUST invalidate dependent scene & claim!
  recordV3Deletion({ guildId: GUILD_ID, id: '12001' });
  assert.equal(store.listValidClaimsForIssue(GUILD_ID, issue12.id).length, 0, 'Deleting source message must cascade invalidation to dependent L1 scenes & L2 claims');

  // 12d. Two new independent batches build 2 valid claims -> enqueueProactiveInquirySignals fires with ZERO user consultations!
  const bMsg3 = makePublicMsg('12003', harness.publicCh, harness.citizen.id, 'また別の時間帯に同じような勧誘リンク連投が発生していた', T_BATCH + 20_000);
  await recordV3Message(bMsg3);
  await runConversationBatchObservation(harness.guild, migratedCfg, T_BATCH + 25_000, { immediate: true });
  const bMsg4 = makePublicMsg('12004', harness.publicCh, harness.obs2.id, '夕方にも再度勧誘リンクで会話が流れて困っていた', T_BATCH + 40_000);
  await recordV3Message(bMsg4);
  await runConversationBatchObservation(harness.guild, migratedCfg, T_BATCH + 45_000, { immediate: true });
  assert.equal(store.listValidClaimsForIssue(GUILD_ID, issue12.id).length, 2, 'Two independent batches must accumulate 2 independent valid claims');
  const proactiveCount = enqueueProactiveInquirySignals(GUILD_ID, T_BATCH + 50_000);
  assert.ok(proactiveCount >= 1, 'Proactive inquiry must trigger legislative signal from accumulated L2 evidence with ZERO consultations');

  // 12d-2. Tool-assisted legislature.synthesize invokes all 5 read-only legislative tools and autonomously creates a real bill!
  store.upsertCursor(GUILD_ID, { last_legislative_at: 0 });
  let legTurn = 0;
  const legToolOutputs = {};
  setModelRequesterForTests(async ({ role, messages, tools }) => {
    if (role === 'legislature.synthesize') {
      legTurn += 1;
      if (legTurn === 1) {
        assert.ok(Array.isArray(tools) && tools.length === 5, 'legislature.synthesize must expose 5 read-only legislative investigation tools');
        return {
          choices: [{
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [
                { id: 'lt1', type: 'function', function: { name: 'inspect_active_statutes', arguments: '{}' } },
                { id: 'lt2', type: 'function', function: { name: 'inspect_issues_and_scenes', arguments: '{}' } },
                { id: 'lt3', type: 'function', function: { name: 'inspect_recent_cases_and_gaps', arguments: '{}' } },
                { id: 'lt4', type: 'function', function: { name: 'search_public_archive', arguments: JSON.stringify({ keywords: ['勧誘', 'リンク'] }) } },
                { id: 'lt5', type: 'function', function: { name: 'sample_public_channel_activity', arguments: '{}' } },
              ],
            },
          }],
        };
      }
      for (const m of messages) {
        if (m.role === 'tool') legToolOutputs[m.tool_call_id] = JSON.parse(m.content);
      }
      const pendingSigs = JSON.parse(messages[1].content.slice(messages[1].content.indexOf('{'))).signals;
      return aiJson({
        actions: [
          {
            action: 'enact',
            targetStatuteId: null,
            title: '雑談チャンネル無関係勧誘リンク防止法',
            summary: '雑談チャンネルへの無関係な外部勧誘リンク連続投下を防ぎ、自作物紹介の自由を保護します。',
            rationale: 'ツール調査により2件の独立した観測根拠と現行規約の空白を確認したため自律起案します。',
            signalIds: pendingSigs.map((s) => s.id),
          },
        ],
        dossierUpdates: [],
        charterNote: null,
      });
    }
    throw new Error(`Unexpected AI call in 12d-2: ${role}`);
  });
  const autoBills12 = await runLegislativeInbox(harness.guild, migratedCfg, T_BATCH + 55_000);
  assert.equal(autoBills12.length, 1, 'Tool-assisted autonomous legislator must open a real bill from accumulated L2 evidence');
  assert.ok(legToolOutputs.lt1?.statutes?.length >= 1, 'inspect_active_statutes must return full active statutes');
  assert.ok(legToolOutputs.lt2?.issues?.some((i) => i.topicKey === 'promo-link-overflow'), 'inspect_issues_and_scenes must return accumulated issues');
  assert.ok(Array.isArray(legToolOutputs.lt3?.cases), 'inspect_recent_cases_and_gaps must return anonymized cases');
  assert.ok('matchedMessages' in (legToolOutputs.lt4 ?? {}), 'search_public_archive must return archive search result');
  assert.ok(Array.isArray(legToolOutputs.lt5?.recentBatches), 'sample_public_channel_activity must return batch summaries');
  store.updateBill(autoBills12[0].id, { status: 'rejected' }, T_BATCH + 56_000);

  // 12e. Signal non-evaporation: when MAX_ACTIVE_BILLS (5) slots are full, pending signals are DEFERRED (never lost!)
  const dummyActiveIds = [];
  for (let i = 0; i < 5; i++) {
    const b = store.createBill({
      guildId: GUILD_ID, kind: 'enact', targetStatuteId: null,
      title: `満枠検証案${i}`, summary: '満枠テスト', rationale: '検証', signalIds: [], now: T_BATCH + 60_000 + i,
    });
    dummyActiveIds.push(b.id);
  }
  const deferSig = store.recordSignal({
    guildId: GUILD_ID, kind: 'chat_lead', dedupeKey: 'non-evap-sig',
    title: '満枠時に蒸発してはならない要望', body: '満枠後に再浮上することを確認', now: T_BATCH + 65_000,
  });
  store.upsertCursor(GUILD_ID, { last_legislative_at: 0 });
  const fullBills = await runLegislativeInbox(harness.guild, migratedCfg, T_BATCH + 66_000);
  assert.equal(fullBills.length, 0, 'Must not exceed MAX_ACTIVE_BILLS=5');
  const disp = store.getSignalDisposition(deferSig.id);
  assert.equal(disp?.status, 'deferred', 'Signals must be deferred instead of evaporated when active slots are full');
  // After retry_at expires, signal reappears automatically in listPendingSignals!
  const resurfaced = store.listPendingSignals(GUILD_ID, disp.retry_at + 1000, 30);
  assert.ok(resurfaced.some((s) => s.id === deferSig.id), 'Deferred signal must automatically resurface when defer_until passes');
  for (const id of dummyActiveIds) store.updateBill(id, { status: 'rejected' }, T_BATCH + 70_000);

  // 12f. Historical Corpus Compilation (90d public archive -> L1/L2 -> Living Whitepaper synthesis & idempotency)
  const histArchivePath = join(tempDir, 'hist-corpus.sqlite');
  const hadb = new DatabaseMod(histArchivePath);
  hadb.exec(`
    CREATE TABLE messages (
      message_id TEXT PRIMARY KEY,
      guild_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      parent_id TEXT,
      author_id TEXT NOT NULL,
      author_name TEXT NOT NULL DEFAULT '',
      is_bot INTEGER NOT NULL DEFAULT 0,
      content TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      deleted INTEGER NOT NULL DEFAULT 0
    );
  `);
  const insH = hadb.prepare(
    'INSERT INTO messages (message_id, guild_id, channel_id, parent_id, author_id, is_bot, content, created_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  for (let i = 0; i < 14; i++) {
    insH.run(`h30_${i}`, GUILD_ID, PUBLIC_CH, null, i % 2 === 0 ? harness.citizen.id : harness.obs1.id, 0, `直近30日の公開会話メッセージ ${i}：自作ツール共有と広告の境界について相談`, T_BATCH - (5 + i) * DAY, 0);
  }
  for (let i = 0; i < 14; i++) {
    insH.run(`h90_${i}`, GUILD_ID, PUBLIC_CH, null, i % 2 === 0 ? harness.obs2.id : harness.citizen.id, 0, `過去60日前の公開会話メッセージ ${i}：技術雑談とスパム対策の議論`, T_BATCH - (35 + i) * DAY, 0);
  }
  // Private channel & deleted message MUST be excluded from atlas and corpus!
  insH.run('h_priv', GUILD_ID, '999999999999999901', null, harness.obs1.id, 0, 'PRIVATE_CORPUS_SECRET_XYZ 秘密メモ', T_BATCH - 10 * DAY, 0);
  insH.run('h_del', GUILD_ID, PUBLIC_CH, null, harness.citizen.id, 0, 'DELETED_CORPUS_SECRET_XYZ 削除済み', T_BATCH - 10 * DAY, 1);
  hadb.close();

  setArchiveDbPathForTests(histArchivePath);
  try {
    const atlas = buildPublicArchiveAtlas({
      guildId: GUILD_ID,
      allowedPublicChannels: new Map([[PUBLIC_CH, '雑談']]),
      now: T_BATCH,
    });
    assert.ok(atlas && atlas.windowDays30.messages === 14 && atlas.windowDays90.messages === 28, 'Atlas must count ONLY public, undeleted human messages');

    setModelRequesterForTests(async ({ role, messages }) => {
      if (role === 'corpus.distill_history') {
        assert.equal(messages[1].content.includes('PRIVATE_CORPUS_SECRET_XYZ'), false, 'Historical corpus must NEVER read private channels');
        assert.equal(messages[1].content.includes('DELETED_CORPUS_SECRET_XYZ'), false, 'Historical corpus must NEVER read deleted messages');
        return aiJson({
          status: 'finding',
          channelRole: '技術共有と日常雑談の中心スペース',
          summary: '自作ツール紹介や技術質問が活発で、広告との境界整理が継続テーマになっている。',
          scenes: [
            {
              kind: 'positive_norm',
              activity: '自作プログラムの紹介と技術相談',
              condition: '日常の公開雑談',
              obstruction: 'なし',
              consequence: '活発な知識交換が継続',
              protectedActivities: ['自作物の紹介', '技術質問・雑談'],
              uncertainty: '',
              indices: [1, 2],
              issueSuggestion: null,
            },
          ],
        });
      }
      if (role === 'corpus.synthesize_whitepaper') {
        return aiJson({
          title: 'コミュニティ運用方針・白書',
          body: [
            '## 1. コミュニティの全体像と活動実態',
            '・直近30日で14件、90日で28件の公開会話が #雑談 を中心に行われています（<@300000000000000001> は自動除去されるべき）。',
            '',
            '## 2. 守るべき日常の営みと自律的文化',
            '・自作プログラムの共有、技術相談、雑談がコミュニティの中核であり、過度な規制で萎縮させてはなりません。',
            '',
            '## 3. 履歴横断で見えた継続的摩擦とリスク領域',
            '・雑談チャンネルへの勧誘リンク流出と広告境界の曖昧さが複数期間で観測されています。',
            '',
            '## 4. 現行規約の評価と法整備の優先指針',
            '・実害に対する削除・タイムアウト等の実効措置と保護例外の明確化を優先して自律整備します。',
            '',
            '## 5. 公開記録・プライバシー・上位規範の位置づけ',
            '・公開チャンネルの未削除投稿のみを匿名・非享受的に分析し、憲法の上位規範に従います。',
          ].join('\n'),
        });
      }
      throw new Error(`Unexpected AI call in 12f: ${role}`);
    });

    const c1 = await runHistoricalCorpusCompilation(harness.guild, migratedCfg, T_BATCH + 75_000, { maxStrataPerRun: 4 });
    assert.equal(c1.strataCompiled, 2, 'Should compile both d30 and d90 strata for active public channel');
    assert.equal(c1.remainingStrata, 0);
    // Second run must be 100% idempotent ($0 cost, 0 strata compiled)!
    const c2 = await runHistoricalCorpusCompilation(harness.guild, migratedCfg, T_BATCH + 76_000, { maxStrataPerRun: 4 });
    assert.equal(c2.strataCompiled, 0, 'Already-compiled historical strata must not re-run');

    const wp = await synthesizeLivingWhitepaper(harness.guild, migratedCfg, T_BATCH + 77_000, { force: true });
    assert.equal(wp.updated, true);
    const savedWp = store.getCharter(GUILD_ID);
    assert.ok(savedWp.body.includes('## 1. コミュニティの全体像と活動実態'), 'Synthesized whitepaper must replace generic stub');
    assert.equal(savedWp.body.includes('300000000000000001'), false, 'Synthesized whitepaper must deterministically scrub PII/mentions');
  } finally {
    setArchiveDbPathForTests(null);
  }

  // 12g. Paused guild must NOT record gov3_activity!
  store.upsertGuild({ ...migratedCfg, status: 'paused' }, T_BATCH + 80_000);
  const pausedMsg = makePublicMsg('12999', harness.publicCh, harness.citizen.id, '停止中の投稿は記録されないべき', T_BATCH + 81_000);
  assert.equal(await recordV3Message(pausedMsg), false, 'Paused guild must stop recording activity');
  store.upsertGuild({ ...migratedCfg, status: 'active' }, T_BATCH + 82_000);

  console.log('PASS [12] Bayesian math, conversation-batch L1->L2 observation, deletion invalidation, tool-assisted proactive legislation, 90d historical corpus -> living whitepaper, signal non-evaporation & pause guard');
  console.log('\nALL 12 GOVERNANCE-V3 VERIFICATION SUITES PASSED.');
} finally {
  setModelRequesterForTests(null);
  db.close();
  rmSync(tempDir, { recursive: true, force: true });
}
