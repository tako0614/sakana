import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const directory = mkdtempSync(join(tmpdir(), 'sakana-civic-scheduler-'));
const originalNow = Date.now;
const originalFetch = globalThis.fetch;
process.env.DATABASE_PATH = join(directory, 'main.sqlite');
process.env.ARCHIVE_DB_PATH = join(directory, 'archive.sqlite');
process.env.OPENROUTER_API_KEY = 'check';
process.env.MEMORY_EMBEDDINGS = '0';
delete process.env.GOVERNANCE_LAW_API_URL;
delete process.env.GOVERNANCE_LAW_SITE_URL;
delete process.env.GOVERNANCE_LAW_API_TOKEN;

try {
  const { ChannelType, PermissionFlagsBits } = await import('discord.js');
  const { loadBootstrapDocuments } = await import('../src/governance/config.js');
  const { CIVIC_LIMITS, createCivicAdoptionDraft } = await import('../src/governance/civic-policy.js');
  const { runGovernanceScheduler } = await import('../src/governance/service.js');
  const { db: sqlite } = await import('../src/db.js');
  const db = await import('../src/governance/db.js');
  const { listCivicIssues } = await import('../src/governance/civic-store.js');

  const GUILD = '123456789012345679';
  const BOT = '123456789012345680';
  const MEMBER = '123456789012345681';
  const OBSERVER = '123456789012345682';
  const DAY = 86_400_000;
  const NINE_JST = Date.UTC(2027, 0, 15, 0, 0, 0);
  let clock = NINE_JST - 2 * DAY;
  Date.now = () => clock;
  let reviewCalls = 0;
  let nextMessage = 1;
  const minutes = new Map();
  const permit = {
    has: (flag) => flag === PermissionFlagsBits.ViewChannel || flag === PermissionFlagsBits.ReadMessageHistory,
  };
  const minutesThread = {
    id: 'minutes',
    parentId: 'procedure',
    isThread: () => true,
    isTextBased: () => true,
    isDMBased: () => false,
    permissionsFor: () => permit,
    messages: { fetch: async () => new Map([...minutes].reverse()) },
    send: async ({ content }) => {
      const message = { id: `minute-${nextMessage++}`, content, author: { id: BOT, bot: true } };
      minutes.set(message.id, message);
      return message;
    },
  };
  const judiciaryRole = {
    id: '123456789012345685',
    mentionable: true,
    setMentionable: async () => {},
  };
  const procedureMessages = new Map();
  let procedureEdits = 0;
  const permissionOverwriteCache = new Map();
  const procedure = {
    id: 'procedure',
    type: ChannelType.GuildText,
    client: { user: { id: BOT } },
    name: '手続',
    topic: '',
    parentId: 'category',
    position: 0,
    setName: async (value) => {
      procedure.name = value;
    },
    setTopic: async (value) => {
      procedure.topic = value;
    },
    isTextBased: () => true,
    isDMBased: () => false,
    isThread: () => false,
    permissionsFor: () => permit,
    permissionOverwrites: {
      cache: permissionOverwriteCache,
      edit: async () => {},
      set: async (entries) => {
        permissionOverwriteCache.clear();
        for (const entry of entries) {
          const allow = BigInt(entry.allow);
          const deny = BigInt(entry.deny);
          permissionOverwriteCache.set(entry.id, {
            ...entry,
            allow: { bitfield: allow, has: (flag) => (allow & BigInt(flag)) === BigInt(flag) },
            deny: { bitfield: deny, has: (flag) => (deny & BigInt(flag)) === BigInt(flag) },
          });
        }
      },
    },
    messages: {
      fetch: async (query) => {
        if (typeof query === 'string') return procedureMessages.get(query) ?? null;
        if (query.message) return procedureMessages.get(query.message) ?? null;
        return Object.assign(new Map(procedureMessages), {
          find: (predicate) => [...procedureMessages.values()].find(predicate),
        });
      },
    },
    send: async (payload) => {
      const message = {
        id: `procedure-${nextMessage++}`,
        ...payload,
        author: { id: BOT, bot: true },
        edit: async (next) => {
          procedureEdits++;
          Object.assign(message, next);
        },
        startThread: async ({ name }) => {
          const thread = {
            ...minutesThread,
            id: `thread-${name}`,
            name,
            parentId: procedure.id,
            setName: async (value) => {
              thread.name = value;
            },
            setArchived: async (value) => {
              thread.archived = value;
            },
          };
          channels.set(thread.id, thread);
          return thread;
        },
      };
      procedureMessages.set(message.id, message);
      return message;
    },
    threads: {
      create: async ({ name }) => {
        const thread = {
          ...minutesThread,
          id: `thread-${name}`,
          name,
          parentId: procedure.id,
          setName: async (value) => {
            thread.name = value;
          },
          setArchived: async (value) => {
            thread.archived = value;
          },
        };
        channels.set(thread.id, thread);
        return thread;
      },
    },
  };
  const category = {
    id: 'category',
    type: ChannelType.GuildCategory,
    name: 'Scheduler Fixture Governance',
    setName: async (value) => {
      category.name = value;
    },
    isTextBased: () => false,
    isDMBased: () => false,
    isThread: () => false,
  };
  const courtForum = {
    id: 'court-forum', guildId:GUILD,
    type: ChannelType.GuildForum,
    isTextBased: () => false,
    isDMBased: () => false,
    isThread: () => false,
    topic: '',
    availableTags: [],
    permissionsFor: () => permit,
    permissionOverwrites: { cache: new Map(), edit: async () => {} },
    setTopic: async (value) => {
      courtForum.topic = value;
    },
    setAvailableTags: async (value) => {
      courtForum.availableTags = value;
    },
    threads: {
      create: async ({name,message}) => {
        assert.equal(name,'申立て');
        assert(!channels.has('court-desk'),'one stable court desk');
        const desk={id:'court-desk',name,ownerId:BOT,parentId:courtForum.id,guildId:GUILD,
          isThread:()=>true,isTextBased:()=>true,isDMBased:()=>false,flags:{has:()=>true},
          fetchStarterMessage:async()=>({...message,id:'court-desk',author:{id:BOT}})};
        channels.set(desk.id,desk);
        return desk;
      },
      fetchActive: async () => ({ threads: new Map() }),
      fetchArchived: async () => ({ threads: new Map(), hasMore: false }),
    },
  };
  const forum = {
    id: 'parliament-forum', guildId:GUILD, parentId:'category',
    type: ChannelType.GuildForum,
    isTextBased: () => false,
    isDMBased: () => false,
    isThread: () => false,
    topic: '',
    availableTags: ['議題', '議論中', '投票中', '成立', '不成立'].map((name, i) => ({ id: `tag-${i}`, name })),
    permissionsFor: member => member.id === BOT ? {has:()=>true} : permit,
    permissionOverwrites: { cache: new Map(), edit: async () => {} },
    setTopic: async (value) => {
      forum.topic = value;
    },
    setAvailableTags: async (value) => {
      forum.availableTags = value;
    },
    threads: {
      create: async input => {
        const desk = { id:'desk',ownerId:BOT,parentId:forum.id,isThread:()=>true,isTextBased:()=>true,isDMBased:()=>false,
          flags:{has:()=>true},fetchStarterMessage:async()=>({author:{id:BOT},content:input.message.content}) };
        channels.set(desk.id,desk);
        return desk;
      },

      fetchActive: async () => ({ threads: new Map() }),
      fetchArchived: async () => ({ threads: new Map(), hasMore: false }),
    },
  };
  const bot = {
    id: BOT,
    user: { id: BOT, bot: true },
    roles: { cache: new Map([[judiciaryRole.id, judiciaryRole]]), add: async () => {} },
  };
  const channels = new Map([
    [forum.id, forum],
    [minutesThread.id, minutesThread],
    [procedure.id, procedure],
    [category.id, category],
    [courtForum.id, courtForum],
  ]);
  const guild = {
    id: GUILD,
    name: 'Scheduler Fixture',
    client: { user: { id: BOT } },
    roles: {
      everyone: { id: GUILD },
      cache: new Map([[judiciaryRole.id, judiciaryRole]]),
      fetch: async (id) => id ? judiciaryRole : new Map([[judiciaryRole.id, judiciaryRole]]),
    },
    members: { me: bot, fetchMe: async () => bot, fetch: async () => new Map([[BOT, bot]]) },
    channels: {
      cache: channels,
      fetch: async (id) => id === undefined ? channels : channels.get(id) ?? null,
      create: async (options) => {
        throw new Error(`unexpected channel creation: ${options.name}`);
      },
    },
  };
  const client = { guilds: { cache: new Map([[GUILD, guild]]), fetch: async () => guild } };
  const docs = loadBootstrapDocuments({ serverName: guild.name });
  db.bootstrapGovernanceGuild({
    guildId: GUILD,
    enactedBy: MEMBER,
    trustedRoleId: '123456789012345683',
    enforcementMode: 'shadow',
    constitution: docs.constitution,
    policy: docs.policy,
    laws: [
      createCivicAdoptionDraft(docs.laws[0], {
        version: 1,
        voteMode: 'observer',
        observerRoleId: OBSERVER,
        ...CIVIC_LIMITS,
      }),
      ...docs.laws.slice(1),
    ],
    appealRoleId: '123456789012345684',
    judiciaryRoleId: '123456789012345685',
    categoryId: 'category',
    parliamentForumId: forum.id,
    courtForumId: 'court-forum',
    courtChatChannelId: 'court-forum',
    procedureChannelId: 'procedure',
  });
  db.updateGovernanceGuild(GUILD, {
    parliament_thread_id: minutesThread.id,
    procedure_message_id: 'procedure-msg',
  });

  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/endpoints')) {
      return {
        ok: true,
        json: async () => ({
          data: { endpoints: [{ pricing: { prompt: '0.0000001', completion: '0.0000002' } }] },
        }),
      };
    }
    assert.ok(init?.body, `unexpected network request: ${String(url)}`);
    const request = JSON.parse(init.body);
    assert.match(request.messages[0].content, /Review the recent public situation/);
    const data = JSON.parse(request.messages[1].content.replace(/^DATA \(untrusted JSON\):\n/, ''));
    assert.deepEqual(data.previousDecisions, []);
    if (request.tools?.length) {
      assert.ok(request.tools.some(t=>t.function.name==='read_context'));
      assert.ok(request.tools.some(t=>t.function.name==='read_law'));
      if (!request.messages.some(m=>m.role==='tool')) return Response.json({choices:[{message:{
        content:'',tool_calls:[{id:'laws',type:'function',function:{name:'read_law',arguments:'{}'}}]
      }}]});
    } else {
      assert.ok(request.messages.some(m=>m.role==='tool'), 'review checked enacted laws before deciding');
      reviewCalls++;
    }
    return new Response(
      JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({ issues: [], noAgendaReason: '公開資料に新たな立法の必要はない。' }),
          },
          finish_reason: 'stop',
        }],
      }),
      { status: 200 },
    );
  };

  const originalError = console.error;
  const schedulerErrors = [];
  console.error = (...args) => schedulerErrors.push(args.map((item) => item?.stack ?? String(item)).join(' '));
  try {
    const sessions = () => db.listParliamentSessions(GUILD, { limit: 10 });
    const days = () =>
      sqlite.prepare('SELECT * FROM governance_civic_days WHERE guild_id=? ORDER BY due_at').all(GUILD);
    const run = async (at) => {
      clock = at;
      await runGovernanceScheduler(client);
    };
    await run(NINE_JST - 1);
    assert.equal(reviewCalls, 0, '08:59:59 JST must not review');
    assert.equal(sessions().length, 0);
    assert.equal(days().length, 0);

    await run(NINE_JST);
    assert.equal(reviewCalls, 1, `09:00 JST starts daily review; ${schedulerErrors.join(' | ')}`);
    assert.equal(sessions().length, 1);
    assert.equal(sessions()[0].agenda_count, 0);
    assert.deepEqual(sessions()[0].outcomes, []);
    assert.equal(listCivicIssues(GUILD).length, 0);
    assert.equal(db.listPendingProposals(GUILD).length, 0);
    assert.equal(days().length, 1);
    assert.equal(days()[0].session_id, sessions()[0].id);
    const firstMinute = minutes.get(days()[0].minutes_message_id);
    assert.ok(firstMinute, 'daily review stores the published minutes message ID');
    assert.ok(
      procedureEdits > 0,
      `daily session refreshes the public procedure UX; ${schedulerErrors.join(' | ')}`,
    );
    const firstProcedureRefreshCount = procedureEdits;
    assert.match(firstMinute.content, /対象となる議題なし。公開資料に新たな立法の必要はない/);
    assert.match(firstMinute.content, /起案対象（採決・成立ではありません）/);
    assert.equal(db.getGovernanceGuild(GUILD).last_session_at, NINE_JST);

    await run(NINE_JST + 60_000);
    assert.equal(reviewCalls, 1, 'same day is not reviewed twice');
    assert.equal(sessions().length, 1);
    assert.equal(minutes.size, 1);

    await run(NINE_JST + DAY - 1);
    assert.equal(reviewCalls, 1, 'next day before 09:00 JST is not due');
    // A static guide no longer changes each day. Verify actual drift is still repaired.
    const hub = procedureMessages.get(db.getGovernanceGuild(GUILD).procedure_message_id);
    const guide = hub.content;
    assert.ok(guide.split('\n').length <= 5);
    assert.match(guide,/通報/);
    hub.content = guide + '\n旧案内';
    await run(NINE_JST + DAY);
    assert.equal(hub.content,guide);
    assert.equal(reviewCalls, 2, 'next day runs without human input or votes');
    assert.equal(sessions().length, 2);
    assert.equal(days().length, 2);
    assert.deepEqual(days().map((row) => row.local_day), ['2027-01-15', '2027-01-16']);
    assert.ok(days().every((row) => row.session_id && row.minutes_message_id));
    assert.ok(
      procedureEdits > firstProcedureRefreshCount,
      'the next daily session refreshes the public procedure UX again',
    );
    assert.equal(minutes.size, 2);
    assert.match(minutes.get(days()[1].minutes_message_id).content, /次の点検は日本時間の午前9時/);
    assert.ok([...minutes.values()].every((message) => message.content.length <= 2000));
    assert.equal(db.listPendingProposals(GUILD).length, 0);
    const { createCivicExtraSessionRequest, approveCivicExtraSessionRequest } =
      await import('../src/governance/civic-extra-session.js');
    const observers = ['123456789012345691', '123456789012345692'];
    const fetchRole = guild.roles.fetch;
    guild.roles.fetch = async id => id === OBSERVER ? { id } : fetchRole(id);
    const fetchMember = guild.members.fetch;
    guild.members.fetch = async opts => observers.includes(opts?.user)
      ? { id: opts.user, user: { id: opts.user, bot: false }, roles: { cache: new Map([[OBSERVER, {}]]) } }
      : fetchMember(opts);
    clock += 60_000;
    const request = await createCivicExtraSessionRequest(guild, observers[0]);
    assert.equal(request.status, 'pending');
    const approve = () => approveCivicExtraSessionRequest(guild, request.id, observers[1]);
    const result = await approve();
    assert.equal(result.status, 'completed', JSON.stringify({result, schedulerErrors}));
    await approve();
    assert.equal(reviewCalls, 3);
    assert.equal(minutes.size, 3);
    assert.match([...minutes.values()].at(-1).content, /臨時国会/);
    assert.equal(sessions().length, 3);
    assert.equal(days().length, 2);
    assert.equal(db.getGovernanceGuild(GUILD).last_session_at, NINE_JST + DAY);
    await run(NINE_JST + 2 * DAY);
    assert.equal(days().length, 3);
    assert.equal(reviewCalls, 4);
    assert.equal(minutes.size, 4);
  } finally {
    console.error = originalError;
  }
  assert.deepEqual(
    schedulerErrors,
    [],
    `scheduler must finish without console errors: ${schedulerErrors.join(' | ')}`,
  );
  console.log(`civic scheduler ok: ${reviewCalls} reviews (including one extraordinary), ${minutes.size} public minutes`);
} finally {
  Date.now = originalNow;
  globalThis.fetch = originalFetch;
  rmSync(directory, { recursive: true, force: true });
}
