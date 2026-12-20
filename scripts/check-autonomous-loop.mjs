import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const directory = mkdtempSync(join(tmpdir(), 'sakana-autonomous-loop-'));
process.env.DATABASE_PATH = join(directory, 'main.sqlite');
process.env.ARCHIVE_DB_PATH = join(directory, 'archive.sqlite');
process.env.OPENROUTER_API_KEY = 'check';
process.env.GOVERNANCE_MAX_CONCURRENT = '3';
process.env.GOVERNANCE_LAW_API_URL = 'https://laws.example.test';
process.env.GOVERNANCE_LAW_SITE_URL = 'https://laws.example.test';
process.env.GOVERNANCE_LAW_API_TOKEN = 'fixture';
process.env.MEMORY_EMBEDDINGS = '0';

const originalDateNow = Date.now;

try {
  const { ChannelType, MessageType, PermissionFlagsBits } = await import('discord.js');
  const { loadBootstrapDocuments } = await import('../src/governance/config.js');
  const {
    CIVIC_LIMITS,
    autonomousLoopDraft,
    createCivicAdoptionDraft,
    isAutonomousLoop,
    openDiscussionDraft,
    standingReviewDraft,
  } = await import('../src/governance/civic-policy.js');
  const {
    collectCivicSources,
    recordConsultation,
    saveConsultationDesk,
    setCivicRestartAt,
  } = await import('../src/governance/civic-sources.js');
  const { draftCivicArticle } = await import('../src/governance/civic-sentencing.js');
  const {
    countPendingAutonomousSignals,
    runAutonomousPerceptionAndPatrol,
  } = await import('../src/governance/autonomous-loop.js');
  const { normalizeActivityContent, sha256 } = await import('../src/governance/policy.js');
  const { runParliamentSession } = await import('../src/governance/parliament.js');
  const { advanceProposal, retryPatch } = await import('../src/governance/service.js');
  const store = await import('../src/governance/civic-store.js');
  const db = await import('../src/governance/db.js');
  const rawDb = (await import('../src/db.js')).db;

  // 1. Verify retryPatch extended backoff (5m..60m for <=5, 3h..24h for >=6)
  const baseNow = 1_800_000_000_000;
  assert.equal(retryPatch({ failure_count: 0 }, new Error('e'), baseNow).retry_after - baseNow, 5 * 60_000);
  assert.equal(retryPatch({ failure_count: 4 }, new Error('e'), baseNow).retry_after - baseNow, 60 * 60_000);
  assert.equal(retryPatch({ failure_count: 5 }, new Error('e'), baseNow).retry_after - baseNow, 3 * 60 * 60_000);
  assert.equal(retryPatch({ failure_count: 9 }, new Error('e'), baseNow).retry_after - baseNow, 24 * 60 * 60_000);

  // 2. Build guild with autonomousLoop + one penal law (off-channel ads)
  const GUILD = '123456789012345679';
  const OBSERVER = '123456789012345678';
  const BOT = '123456789012345680';
  const MEMBER = '123456789012345681';
  const VOTER = '123456789012345682';
  const HOUR = 3_600_000;
  const MINUTE = 60_000;
  // 14:30 JST (05:30 UTC) — deliberately NOT 09:00 JST so daily scan doesn't run!
  let clock = Date.UTC(2027, 1, 10, 5, 30, 0);
  Date.now = () => clock;

  const permits = () => ({
    has: (flag) => {
      const check = (f) =>
        f === PermissionFlagsBits.ViewChannel ||
        f === PermissionFlagsBits.ReadMessageHistory ||
        f === PermissionFlagsBits.SendMessages ||
        f === PermissionFlagsBits.SendMessagesInThreads ||
        f === PermissionFlagsBits.AttachFiles ||
        f === PermissionFlagsBits.CreatePublicThreads;
      return Array.isArray(flag) ? flag.every(check) : check(flag);
    },
  });

  const members = new Map([
    [BOT, { id: BOT, user: { id: BOT, bot: true, system: false }, pending: false, roles: { cache: new Map([[OBSERVER, {}]]) } }],
    [MEMBER, { id: MEMBER, user: { id: MEMBER, bot: false, system: false }, pending: false, roles: { cache: new Map() } }],
    [VOTER, { id: VOTER, user: { id: VOTER, bot: false, system: false }, pending: false, roles: { cache: new Map([[OBSERVER, {}]]) } }],
  ]);

  let nextSeq = 1;
  const publicMessages = new Map();
  const procedureMessages = new Map();
  const threads = new Map();

  const makeMessage = (id, channel, content, authorId = MEMBER, at = clock, reference = null) => ({
    id,
    guildId: GUILD,
    guild: null,
    channelId: channel.id,
    channel,
    content,
    type: MessageType.Default,
    createdTimestamp: at,
    editedTimestamp: null,
    webhookId: null,
    reference,
    pinned: false,
    poll: null,
    attachments: new Map(),
    stickers: new Map(),
    mentions: { everyone: false, users: new Map(), roles: new Map(), channels: new Map() },
    author: members.get(authorId).user,
    member: members.get(authorId),
    edit: async (patch) => {
      if (patch.content !== undefined) makeMsgRef.get(id).content = patch.content;
      return makeMsgRef.get(id);
    },
  });
  const makeMsgRef = new Map();

  const publicChannel = {
    id: '123456789012345690',
    name: 'general',
    type: ChannelType.GuildText,
    parentId: null,
    isTextBased: () => true,
    isDMBased: () => false,
    isThread: () => false,
    permissionsFor: permits,
    messages: {
      fetch: async (arg) => {
        if (typeof arg === 'string') return publicMessages.get(arg) ?? null;
        if (arg?.message) return publicMessages.get(arg.message) ?? null;
        return new Map(publicMessages);
      },
    },
  };

  const makeThread = (id, name, starterContent, parentId = 'parliament-forum', ownerId = BOT) => {
    const msgs = new Map();
    const t = {
      id,
      guildId: GUILD,
      name,
      parentId,
      ownerId,
      type: ChannelType.PublicThread,
      locked: false,
      archived: false,
      archiveTimestamp: clock,
      createdTimestamp: clock,
      isTextBased: () => true,
      isDMBased: () => false,
      isThread: () => true,
      permissionsFor: permits,
      setArchived: async (v) => { t.archived = v; return t; },
      setLocked: async (v) => { t.locked = v; return t; },
      fetchStarterMessage: async () => msgs.get(id) ?? null,
      messages: {
        fetch: async (arg) => {
          if (typeof arg === 'string') return msgs.get(arg) ?? null;
          if (arg?.message) return msgs.get(arg.message) ?? null;
          const sorted = [...msgs.values()].sort((a, b) => b.createdTimestamp - a.createdTimestamp);
          return new Map(sorted.map((m) => [m.id, m]));
        },
      },
      send: async (payload) => {
        const mid = `${id}-msg-${nextSeq++}`;
        const m = {
          id: mid,
          guildId: GUILD,
          channelId: id,
          channel: t,
          content: payload.content ?? '',
          createdTimestamp: clock,
          editedTimestamp: null,
          webhookId: null,
          reference: null,
          attachments: new Map(),
          components: payload.components ?? [],
          author: members.get(BOT).user,
          edit: async (u) => {
            if (u.content !== undefined) m.content = u.content;
            if (u.components !== undefined) m.components = u.components;
            return m;
          },
        };
        msgs.set(mid, m);
        return m;
      },
    };
    const starter = {
      id,
      guildId: GUILD,
      channelId: id,
      channel: t,
      content: starterContent,
      createdTimestamp: clock,
      editedTimestamp: null,
      webhookId: null,
      reference: null,
      attachments: new Map(),
      author: members.get(ownerId).user,
      edit: async (u) => {
        if (u.content !== undefined) starter.content = u.content;
        return starter;
      },
    };
    msgs.set(id, starter);
    t._msgs = msgs;
    threads.set(id, t);
    return t;
  };

  const forum = {
    id: 'parliament-forum',
    type: ChannelType.GuildForum,
    parentId: 'category',
    isTextBased: () => false,
    isDMBased: () => false,
    isThread: () => false,
    permissionsFor: permits,
    threads: {
      create: async ({ name, message }) => makeThread(`thread-${nextSeq++}`, name, message.content, 'parliament-forum', BOT),
      fetchActive: async () => ({
        threads: new Map([...threads.entries()].filter(([, t]) => t.parentId === 'parliament-forum' && !t.archived)),
      }),
      fetchArchived: async () => ({ threads: new Map(), hasMore: false }),
    },
  };

  const courtForum = {
    id: 'court-forum',
    type: ChannelType.GuildForum,
    parentId: 'category',
    isTextBased: () => false,
    isDMBased: () => false,
    isThread: () => false,
    permissionsFor: permits,
    threads: {
      create: async ({ name, message }) => makeThread(`court-${nextSeq++}`, name, message.content, 'court-forum', BOT),
      fetchActive: async () => ({
        threads: new Map([...threads.entries()].filter(([, t]) => t.parentId === 'court-forum' && !t.archived)),
      }),
      fetchArchived: async () => ({ threads: new Map(), hasMore: false }),
    },
  };

  const procedure = {
    id: 'procedure',
    type: ChannelType.GuildText,
    parentId: 'category',
    isTextBased: () => true,
    isDMBased: () => false,
    isThread: () => false,
    permissionsFor: permits,
    messages: {
      fetch: async (arg) => {
        if (typeof arg === 'string') return procedureMessages.get(arg) ?? null;
        if (arg?.message) return procedureMessages.get(arg.message) ?? null;
        return new Map(procedureMessages);
      },
    },
    send: async (payload) => {
      const id = `proc-${nextSeq++}`;
      const attachments = new Map((payload.files ?? []).map((file, index) => [
        'attachment-' + index,
        {
          id: 'attachment-' + index,
          name: file.name,
          size: file.attachment.length,
          description: file.description,
          attachment: file.attachment,
        },
      ]));
      const m = {
        id,
        sequence: nextSeq,
        content: payload.content ?? '',
        components: payload.components ?? [],
        attachments,
        author: members.get(BOT).user,
        edit: async (u) => {
          if (u.content !== undefined) m.content = u.content;
          if (u.components !== undefined) m.components = u.components;
          return m;
        },
      };
      procedureMessages.set(id, m);
      return m;
    },
    threads: {
      create: async ({ name }) => makeThread(`minutes-${nextSeq++}`, name, '議事録', 'procedure', BOT),
    },
  };
  procedureMessages.set('procedure-msg', { id: 'procedure-msg', content: '手続', author: members.get(BOT).user });

  const guild = {
    id: GUILD,
    name: 'Autonomous Loop Fixture',
    memberCount: members.size,
    client: { user: { id: BOT } },
    roles: {
      everyone: { id: GUILD },
      cache: new Map(),
      fetch: async (id) => (id === OBSERVER ? { id, managed: false } : null),
    },
    members: {
      me: members.get(BOT),
      fetchMe: async () => members.get(BOT),
      fetch: async (id) => (id ? members.get(id.user ?? id) ?? null : members),
    },
    channels: {
      cache: new Map([
        [publicChannel.id, publicChannel],
        [forum.id, forum],
        [courtForum.id, courtForum],
        [procedure.id, procedure],
      ]),
      fetch: async (id) => {
        if (id === undefined) {
          return new Map([
            [publicChannel.id, publicChannel],
            [forum.id, forum],
            [courtForum.id, courtForum],
            [procedure.id, procedure],
          ]);
        }
        return (
          {
            [publicChannel.id]: publicChannel,
            [forum.id]: forum,
            [courtForum.id]: courtForum,
            [procedure.id]: procedure,
          }[id] ??
          threads.get(id) ??
          null
        );
      },
    },
  };

  const adOffense = {
    code: 'AD_OFF_CHANNEL',
    title: '指定外チャンネルの広告',
    elements: ['宣伝専用チャンネル以外の公開チャンネルに商業広告を掲載した。'],
    sanctions: [],
    civic: {
      version: 1,
      article: 'A1',
      scope: 'public_messages',
      guidance: '商業広告は宣伝チャンネルに掲載する。',
      options: [{ kind: 'reprimand' }],
    },
  };
  const adArticle = draftCivicArticle(adOffense);
  const adLaw = {
    code: 'AD-RULE',
    title: '広告掲載法',
    summary: '指定外チャンネルの商業広告を戒告の対象とする。',
    text: adArticle.text,
    provisions: { articles: [adArticle], offenses: [adOffense], sanctionDefinitions: [], governance: [] },
  };

  const docs = loadBootstrapDocuments({ serverName: guild.name });
  const civic = { version: 1, voteMode: 'observer', observerRoleId: OBSERVER, ...CIVIC_LIMITS };
  const orgLaw = structuredClone(docs.laws[0]);
  Object.assign(orgLaw, createCivicAdoptionDraft(orgLaw, civic));
  Object.assign(orgLaw, openDiscussionDraft(orgLaw));
  Object.assign(orgLaw, standingReviewDraft(orgLaw));
  Object.assign(orgLaw, autonomousLoopDraft(orgLaw));
  const parliamentReg = orgLaw.provisions.governance.find((g) => g.kind === 'regulation' && g.key === 'parliament');
  assert.equal(parliamentReg.value.autonomousLoop, true);

  db.bootstrapGovernanceGuild({
    guildId: GUILD,
    enactedBy: MEMBER,
    trustedRoleId: '123456789012345683',
    enforcementMode: 'shadow',
    constitution: docs.constitution,
    policy: docs.policy,
    laws: [orgLaw, adLaw],
    appealRoleId: '123456789012345684',
    judiciaryRoleId: '123456789012345685',
    categoryId: 'category',
    parliamentForumId: forum.id,
    courtForumId: courtForum.id,
    courtChatChannelId: courtForum.id,
    procedureChannelId: procedure.id,
  });
  db.updateGovernanceGuild(GUILD, { procedure_message_id: 'procedure-msg' });
  // Ensure today's 09:00 JST daily scan is already recorded so only autonomous triggers can fire!
  rawDb.prepare(
    `INSERT INTO governance_civic_days (guild_id, local_day, due_at, claimed_at, lease_until, owner, session_id, minutes)
     VALUES (?, '2027-02-10', ?, ?, 0, 'seed', 1, 'seed')`,
  ).run(GUILD, clock - 5 * HOUR, clock - 5 * HOUR);

  const constitution = db.getActiveConstitution(GUILD);
  assert.equal(isAutonomousLoop(constitution), true);
  rawDb.prepare('UPDATE governance_laws SET published_at=? WHERE guild_id=?').run(clock, GUILD);
  const activeAdLaw = db.listLaws(GUILD, { activeOnly: true }).find((l) => l.code === 'AD-RULE');
  assert.ok(activeAdLaw);
  const heading = constitution.content.match(/^## (.+)$/m)?.[1];
  assert.ok(heading);

  // Set restart boundary at clock
  const restartAt = clock;
  setCivicRestartAt(GUILD, restartAt);

  // Create consultation desk with a pre-restart parent message
  const desk = makeThread('desk-thread', '相談・提案', '相談窓口', forum.id, BOT);
  desk.guild = guild;
  saveConsultationDesk(GUILD, forum.id, desk.id);
  const preRestartMsg = makeMessage('1000000000000000001', desk, '求人詐欺リンクのばらまきを禁止する法がほしい', MEMBER, restartAt - HOUR);
  preRestartMsg.guild = guild;
  desk._msgs.set(preRestartMsg.id, preRestartMsg);

  let modelCalls = 0;
  let usedSearchToolInDaily = false;

  // 3. Test Zero Idle Cost when no unread messages exist
  globalThis.fetch = async (url) => {
    if (String(url).startsWith('https://laws.example.test')) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    modelCalls++;
    throw new Error('Should not call model when idle!');
  };
  const idleRes = await runAutonomousPerceptionAndPatrol(
    guild,
    db.getGovernanceGuild(GUILD),
    constitution,
    clock,
  );
  assert.equal(idleRes.triaged, 0);
  assert.equal(modelCalls, 0, 'Zero LLM calls when server chat is idle');

  // 4. Add public chat activity (NO human report!) + reply consultation + trivial "ok"
  clock += 2 * MINUTE;
  const addPublicMsg = (id, text, authorId = MEMBER) => {
    const m = makeMessage(id, publicChannel, text, authorId, clock);
    m.guild = guild;
    makeMsgRef.set(id, m);
    publicMessages.set(id, m);
    db.recordActivity({
      messageId: id,
      guildId: GUILD,
      channelId: publicChannel.id,
      parentId: null,
      userId: authorId,
      activityDate: '2027-02-10',
      contentHash: sha256(normalizeActivityContent(text)),
      content: text,
      createdAt: clock,
    });
    return m;
  };
  const adMsg = addPublicMsg('2000000000000000001', '【宣伝】激安ツール販売中！今すぐ購入 https://ads.example.test', MEMBER);
  const spamGapMsg = addPublicMsg('2000000000000000002', '偽の採用フォームURLを送りつける不審な勧誘が続いている', VOTER);
  const toolCorroborateMsg = addPublicMsg('2000000000000000003', '雑談でも偽の求人フォームを踏んで困っている人が出ていた');

  // Trivial "ok" in consultation desk must NOT consume quota
  const trivialMsg = makeMessage('3000000000000000001', desk, 'ok', MEMBER, clock);
  trivialMsg.guild = guild;
  desk._msgs.set(trivialMsg.id, trivialMsg);
  assert.equal(recordConsultation(trivialMsg, civic.proposalsPerDay, clock, { allowReply: true }), null);

  // Reply to pre-restart consultation MUST be accepted with parent context!
  const replyConsult = makeMessage(
    '3000000000000000002',
    desk,
    'これも議会で審議してほしい',
    MEMBER,
    clock,
    { messageId: preRestartMsg.id },
  );
  replyConsult.guild = guild;
  desk._msgs.set(replyConsult.id, replyConsult);
  const intakeRes = recordConsultation(replyConsult, civic.proposalsPerDay, clock, { allowReply: true });
  assert.equal(intakeRes?.accepted, true, 'Substantive reply in consultation desk is accepted');

  const checkSources = await collectCivicSources({
    guild,
    governance: db.getGovernanceGuild(GUILD),
    constitution,
    policy: civic,
    now: clock,
  });
  const replySource = checkSources.find((s) => s.kind === 'forum_issue' && s.text.includes('これも議会で審議してほしい'));
  assert.ok(replySource?.text.includes('求人詐欺リンクのばらまき'), 'Reply includes pre-restart parent context');
  const preRestartDeskSource = checkSources.find(
    (s) => s.kind === 'forum_issue' && s.text.includes('求人詐欺リンクのばらまき') && !s.text.includes('これも議会で審議してほしい'),
  );
  assert.ok(preRestartDeskSource, 'Unreviewed pre-restart consultation kept in open desk within recentDays is visible under autonomousLoop');

  // Sending 5 substantive messages in a row in consultation desk must all be accepted under autonomousLoop
  for (let n = 1; n <= 5; n++) {
    const extraMsg = makeMessage(`300000000000000001${n}`, desk, `スパム対策や案内の改善意見その${n}です`, MEMBER, clock + n * 1000);
    extraMsg.guild = guild;
    assert.equal(recordConsultation(extraMsg, civic.proposalsPerDay, clock + n * 1000, { allowReply: true })?.accepted, true);
  }

  // 5. Mock OpenRouter for full closed-loop run:
  //    Perception Triage -> Patrol Police (prosecutes adMsg + emits enforcement_gap for spamGapMsg)
  //    -> Immediate Autonomous Legislature (uses search_messages tool & cites m:2000000000000000003!)
  //    -> Wait-Free Direct Deliberation -> Immediate 12h Observer Ballot -> Enactment -> 7d Post-Enactment Signal!
  const newLawBill = {
    title: '偽装求人勧誘の防止案内法',
    summary: '偽の採用フォームによる被害を防ぐ案内基準を定める。',
    text: '第一条（偽装求人の注意案内）　不審な外部採用フォームへの誘導が確認された場合、注意案内を公開する。',
    provisions: {
      articles: [{ code: 'A1', text: '第一条（偽装求人の注意案内）　不審な外部採用フォームへの誘導が確認された場合、注意案内を公開する。' }],
      offenses: [],
      sanctionDefinitions: [],
    },
  };

  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/endpoints')) {
      return {
        ok: true,
        json: async () => ({
          data: { endpoints: [{ pricing: { prompt: '0.0000001', completion: '0.0000002' } }] },
        }),
      };
    }
    if (String(url).startsWith('https://laws.example.test')) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    modelCalls++;
    const req = JSON.parse(init.body);
    const system = req.messages[0].content;
    const dataMsg = req.messages.find((m) => typeof m.content === 'string' && m.content.startsWith('DATA (untrusted JSON):\n'));
    const data = dataMsg ? JSON.parse(dataMsg.content.replace(/^DATA \(untrusted JSON\):\n/, '')) : {};
    const hasToolResult = req.messages.some((m) => m.role === 'tool');

    let output;
    if (system.includes('Observe a slice of recent public Discord messages')) {
      output = {
        enforcementLeads: [
          { idx: 1, lawId: activeAdLaw.id, offenseCode: 'AD_OFF_CHANNEL', reason: '宣伝専用外の商業広告の疑い' },
          { idx: 2, lawId: activeAdLaw.id, offenseCode: 'AD_OFF_CHANNEL', reason: '不審な偽装求人勧誘の確認' },
        ],
        legislativeLeads: [],
      };
    } else if (system.includes('You are the Autonomous Patrol Police')) {
      if (data.target.id === adMsg.id) {
        output = {
          action: 'prosecute',
          summary: '指定外チャンネルでの商業広告を確認したため立件する。',
          gapTitle: null,
          gapReason: null,
          citedMessageIds: [adMsg.id],
        };
      } else {
        output = {
          action: 'enforcement_gap',
          summary: '現行の広告掲載法は商業宣伝のみを対象としており偽装求人誘導に対処できない。',
          gapTitle: '偽装求人フォーム誘導への制度対応不足',
          gapReason: '商業広告ではなく偽装採用フォームへの誘導であり現行の構成要件では扱えない。',
          citedMessageIds: [],
        };
      }
    } else if (system.includes('Review the recent public situation, forum problems')) {
      // Call search_messages tool first, then cite m:2000000000000000003!
      if (req.tools?.length && !hasToolResult) {
        usedSearchToolInDaily = true;
        return {
          ok: true,
          json: async () => ({
            choices: [{
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{
                  id: 'call_search_1',
                  type: 'function',
                  function: { name: 'search_messages', arguments: JSON.stringify({ query: '求人フォーム', days: 7, limit: 5 }) },
                }],
              },
            }],
            usage: { prompt_tokens: 100, completion_tokens: 30 },
          }),
        };
      }
      const gapSignal = data.sources.find((s) => s.id.startsWith('sg'));
      const forumLead = data.sources.find((s) => s.kind === 'forum_issue');
      assert.ok(gapSignal, 'Enforcement gap signal is supplied to Legislature');
      assert.ok(forumLead, 'Reply consultation is supplied to Legislature');
      output = {
        issues: [{
          title: '偽装求人フォーム誘導への防止案内整備',
          summary: '公開会話と自律警察の執行ギャップから、偽装求人誘導への案内規定の不足が確認された。',
          decision: 'enact',
          reason: '現行の広告法では対象外のため、処罰ではなく明確な注意案内の新法を設ける。',
          alternatives: '現状維持では注意喚起の根拠が不明確なまま残る。',
          // Cite signal + reply consultation + tool-retrieved m:<messageId>!
          evidenceIds: [gapSignal.id, forumLead.id, `m:${toolCorroborateMsg.id}`],
          targetLawId: null,
          criteria: {
            harm: '偽装フォームへの誘導による被害のおそれ',
            urgency: '継続して話題に出ており早期案内が望ましい',
            rights: '非処罰の案内規定であり表現制約は最小',
            legalGap: '商業広告法ではカバーされない',
            feasibility: '公開案内として実行可能',
            waiting: '放置すると被害拡大のおそれがある',
          },
        }],
        noAgendaReason: null,
      };
    } else if (system.includes('Assess one public policy problem independently')) {
      output = {
        decision: 'enact',
        targetLawId: null,
        evidenceIds: [data.leads[0]],
        risk: '放置すると偽装リンク被害が起き得る。',
        counterexample: '通常の採用雑談や自作紹介は対象外とすべきである。',
        alternative: '単発の口頭注意より明文化された案内法が安定する。',
        reason: '独立検証でも非処罰の案内法の新設が妥当と確認した。',
        revisitWhen: '施行後に案内効果を確認するとき',
      };
    } else if (system.includes('Sit in one seat of a periodic parliament')) {
      output = {
        decision: 'legislate',
        relation: 'new',
        targetType: null,
        targetId: null,
        instruction: '偽装求人誘導に対する非処罰の注意案内法を簡潔に起草する。',
        question: null,
        reasons: ['執行ギャップと相談の双方から必要性を確認した。'],
      };
    } else if (system.includes('Draft one narrowly scoped, general, prospective law')) {
      output = newLawBill;
    } else if (system.includes('Review the EXACT supplied issue and complete draft')) {
      output = {
        verdict: 'proceed',
        reason: '仮想事例3件と無害な境界例3件を検証し、誤処罰のおそれなく有効と判断した。',
        evidenceIds: data.issue.evidenceIds,
        currentSituation: '偽装求人誘導への対策が求められている。',
        opinionAssessment: '直通審議のため追加の反対意見はない。',
        maintainComparison: '現状維持より案内基準の明文化が優れる。',
        lighterAlternative: '非処罰の案内規定であり最も軽い手段である。',
        rightsAndBurden: '処罰を伴わず権利制約はない。',
        implementationAndRemedy: '既存の運用で実行可能である。',
        issueHash: data.issueHash,
        draftHash: data.draftHash,
      };
    } else if (system.includes('Decide whether to adopt the exact complete legislative draft')) {
      output = { verdict: 'approve', reasons: ['目的・比例性とも適切。'] };
    } else if (system.includes('Decide only the charged offense under the exact law effective at the alleged conduct time')) {
      const evList = data.evidence ?? data.caseEvidence ?? [];
      const evId = evList[0]?.id ?? 1;
      const lawObj = data.chargedLaw ?? data.law;
      const offObj = data.chargedOffense ?? data.offense;
      output = {
        verdict: 'responsible',
        lawId: lawObj.id,
        offenseCode: offObj.code,
        evidenceIds: [evId],
        elementFindings: offObj.elements.map((element) => ({
          element,
          proved: true,
          evidenceIds: [evId],
          reason: '宣伝専用チャンネル以外への商業広告掲載を確認した。',
        })),
        reasons: ['構成要件をすべて満たす。'],
        sanction: { type: 'civic', definitionCode: 'reprimand' },
        newRecordIds: [],
      };
    } else if (system.includes('Independently review the target')) {
      output = {
        verdict: 'constitutional',
        constitutionArticles: [heading],
        reasons: ['明確な公示であり憲法に適合する。'],
      };
    } else {
      throw new Error('Unexpected governance prompt: ' + system.slice(0, 140));
    }

    return {
      ok: true,
      json: async () => ({
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(output) } }],
        usage: { prompt_tokens: 120, completion_tokens: 60 },
      }),
    };
  };

  // Run perception + autonomous patrol police!
  const patrolRes = await runAutonomousPerceptionAndPatrol(
    guild,
    db.getGovernanceGuild(GUILD),
    constitution,
    clock,
    { immediate: true },
  );
  assert.equal(patrolRes.triaged, 3);
  assert.equal(patrolRes.prosecuted, 1, 'Autonomous Patrol Police filed 1 criminal case without human report');
  assert.ok(patrolRes.signals >= 1, 'Enforcement gap signal recorded');
  assert.equal(db.listCases(GUILD).length, 1, 'Official criminal case exists in DB');
  assert.ok(countPendingAutonomousSignals(GUILD, clock) >= 1);

  // Now run Parliament at 14:32 JST (NOT 09:00 JST!) — should wake immediately, promote tool evidence,
  // skip the 24h wait, pass adoption & constitutional review, and open the 12h Observer ballot right away!
  clock += 2 * MINUTE;
  const session = await runParliamentSession(guild, db.getGovernanceGuild(GUILD), clock);
  assert.ok(session, 'Autonomous Legislature woke immediately outside 09:00 JST');
  assert.equal(session.agendaCount, 1);
  assert.equal(usedSearchToolInDaily, true, 'Legislature used search_messages and promoted m:<messageId> evidence');
  assert.equal(countPendingAutonomousSignals(GUILD, clock), 0, 'Signals marked consumed');

  const proposals = db.listProposals(GUILD);
  const created = proposals.find((p) => p.title === newLawBill.title);
  assert.ok(created, 'New law proposal was drafted');
  assert.equal(created.status, 'vote', 'Proposal went straight to 12h Observer vote with ZERO 24h freeze!');
  const civicIssue = store.getCivicIssue(created.id);
  assert.equal(civicIssue.opinion_until, civicIssue.opened_at, 'Wait-free direct review set opinion_until === opened_at');

  // Advance clock 12h + 10m (no human action at all!) -> Observer vote closes & law enacts automatically!
  clock += 12 * HOUR + 10 * MINUTE;
  await advanceProposal(guild, db.getProposal(created.id), clock);
  const afterVote = db.getProposal(created.id);
  assert.equal(afterVote.status, 'enacted', 'Law enacted automatically with zero human intervention');

  // Verify consultation feedback was posted back into the 相談・提案 thread with a link to the opened discussion!
  const deskFeedback = [...desk._msgs.values()].find(
    (m) => m.author.id === BOT && m.content.startsWith('[相談確認 #') && m.content.includes('偽装求人フォーム誘導への防止案内整備'),
  );
  assert.ok(deskFeedback, 'Consultation desk received a concise plain-Japanese status reply');
  assert.ok(deskFeedback.content.includes(`https://discord.com/channels/${GUILD}/`), 'Feedback includes clickable link to opened discussion');

  // Verify target-law deduplication in findCivicDuplicate & problemFor:
  // While an amend issue targeting activeAdLaw.id is open, a differently titled amend with different evidence must be detected as a duplicate!
  const { problemFor, saveProblem } = await import('../src/governance/civic-problems.js');
  const firstAmendItem = {
    title: '広告法の運用基準を見直す案',
    summary: '広告法の基準を整理する。',
    decision: 'amend',
    reason: '境界を明確にする。',
    alternatives: '案内のみでは曖昧さが残る。',
    evidenceIds: ['ev_a1'],
    targetLawId: activeAdLaw.id,
    criteria: { harm: '混乱', urgency: '通常', rights: '最小限', legalGap: '基準不足', feasibility: '可能', waiting: '不要' },
  };
  const openAmendProposal = db.createProposal({
    guildId: GUILD,
    source: 'civic_review',
    kind: 'law',
    proposerId: null,
    title: firstAmendItem.title,
    summary: firstAmendItem.summary,
    status: constitution.rules.workflows.law.initial,
    constitutionId: constitution.id,
    voteScope: 'all',
    stageStartedAt: clock,
  });
  const openAmendIssue = store.storeCivicIssue({
    guildId: GUILD,
    day: '2027-02-10:test',
    item: firstAmendItem,
    sources: [{ id: 'ev_a1', kind: 'forum_issue', text: '相談A', observedAt: clock }],
    proposalId: openAmendProposal.id,
    legalHash: db.getWorkflowInstance('proposal', openAmendProposal.id).legal_snapshot_hash,
    now: clock,
  });
  saveProblem(
    GUILD,
    { item: firstAmendItem, independent: null, followup: null, watch: null, reason: '調査完了' },
    clock,
    openAmendIssue,
  );
  const rewordedAmend = {
    ...firstAmendItem,
    title: '別の表現にした広告掲載法の改正検討',
    evidenceIds: ['ev_b2'],
  };
  assert.equal(store.findCivicDuplicate(GUILD, rewordedAmend, 0)?.id, openAmendIssue.id, 'Open amend for same targetLawId blocks duplicate');
  assert.equal(problemFor(GUILD, rewordedAmend)?.state, 'legislating', 'problemFor matches active legislating amend on same targetLawId');
  store.finishCivicIssue(openAmendProposal.id, 'rejected', clock + 1000);
  assert.equal(store.findCivicDuplicate(GUILD, rewordedAmend, 0), null, 'Once closed, new evidence can amend the law');

  // Verify GOVERNANCE-ORGANIZATION cannot be amended by AI daily_civic_review (and retry hint is supplied)
  const { reviewDailyCivicIssues } = await import('../src/governance/llm.js');
  const activeOrgLaw = db.listLaws(GUILD, { activeOnly: true }).find((l) => l.code === 'GOVERNANCE-ORGANIZATION');
  assert.ok(activeOrgLaw);
  let orgRetryAttempt = 0;
  let sawStrippedOrgProvisions = false;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/endpoints')) {
      return { ok: true, json: async () => ({ data: { endpoints: [{ pricing: { prompt: '0.0000001', completion: '0.0000002' } }] } }) };
    }
    const req = JSON.parse(init.body);
    const dataMsg = req.messages.find((m) => typeof m.content === 'string' && m.content.startsWith('DATA (untrusted JSON):\n'));
    const data = dataMsg ? JSON.parse(dataMsg.content.replace(/^DATA \(untrusted JSON\):\n/, '')) : {};
    const orgEntry = data.activeLaws?.find((l) => l.id === activeOrgLaw.id);
    if (orgEntry && orgEntry.amendableByAi === false && orgEntry.provisions === undefined) {
      sawStrippedOrgProvisions = true;
    }
    orgRetryAttempt++;
    const payload = orgRetryAttempt === 1
      ? {
          issues: [{
            title: '組織法の内部遷移を書き換える案',
            summary: '内部JSONの遷移を変更する。',
            decision: 'amend',
            reason: '内部遷移を整理する。',
            alternatives: '現状維持。',
            evidenceIds: ['s_org'],
            targetLawId: activeOrgLaw.id,
            criteria: { harm: 'なし', urgency: '低', rights: '影響なし', legalGap: '記述差', feasibility: '不明', waiting: '不要' },
          }],
          noAgendaReason: null,
        }
      : { issues: [], noAgendaReason: '組織法はAI改正対象外のため起案しない。' };
    return {
      ok: true,
      json: async () => ({
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(payload) } }],
        usage: { prompt_tokens: 50, completion_tokens: 20 },
      }),
    };
  };
  const orgChecked = await reviewDailyCivicIssues({
    guildId: GUILD,
    constitution,
    sources: [{ id: 's_org', kind: 'forum_issue', text: '手続についての確認' }],
    activeLaws: db.listLaws(GUILD, { activeOnly: true }),
    limit: null,
  });
  assert.equal(sawStrippedOrgProvisions, true, 'GOVERNANCE-ORGANIZATION raw provisions are stripped from AI daily review');
  assert.equal(orgRetryAttempt, 2, 'Attempt to amend GOVERNANCE-ORGANIZATION was rejected and retried');
  assert.equal(orgChecked.issues.length, 0);

  // Verify 7-day post-enactment effectiveness review signal was scheduled!
  assert.equal(countPendingAutonomousSignals(GUILD, clock), 0, 'Not due yet before 7 days');
  assert.equal(countPendingAutonomousSignals(GUILD, clock + 7 * 24 * HOUR + MINUTE), 1, 'Due after 7 days for post-enactment review');

  console.log('check-autonomous-loop: ok (zero-idle perception, autonomous patrol police, tool evidence promotion, reply/pre-restart consultation, desk feedback, targetLaw dedupe, org-law guard, wait-free ballot & enactment)');
} finally {
  Date.now = originalDateNow;
  rmSync(directory, { recursive: true, force: true });
}
