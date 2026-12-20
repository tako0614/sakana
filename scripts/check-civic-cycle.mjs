import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const directory = mkdtempSync(join(tmpdir(), 'sakana-civic-cycle-'));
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
  const { ChannelType, PermissionFlagsBits } = await import('discord.js');
  const { loadBootstrapDocuments } = await import('../src/governance/config.js');
  const { CIVIC_LIMITS, createCivicAdoptionDraft, getCivicPolicy, openDiscussionDraft, standingReviewDraft } = await import(
    '../src/governance/civic-policy.js'
  );
  const { collectCivicSources, recordCivicForumReply, observeCivicDiscussionAccess } = await import(
    '../src/governance/civic-sources.js'
  );
  const { canonicalJson, sha256 } = await import('../src/governance/policy.js');
  const { runParliamentSession } = await import('../src/governance/parliament.js');
  const { advanceProposal, castAndPublishVote } = await import('../src/governance/service.js');
  const store = await import('../src/governance/civic-store.js');
  const ballots = await import('../src/governance/civic-ballots.js');
  const db = await import('../src/governance/db.js');

  let GUILD = '123456789012345679';
  const OBSERVER = '123456789012345678';
  const BOT = '123456789012345680';
  const MEMBER = '123456789012345681';
  const VOTER = '123456789012345682';
  const NOW = Date.UTC(2027, 0, 15, 0, 0, 0); // 09:00 JST.
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;
  let clock = NOW - 2 * DAY;
  Date.now = () => clock;
  let nextMessage = 1;
  let nextThread = 1;
  let dailyRuns = 0;
  let scenario = 'first';
  let failIndependent = false;
  const cleanupGuild = '1255359848644608035';
  let expectCleanupTemplate = false;
  let necessityRuns = 0;
  let adoptionRuns = 0;
  let constitutionalRuns = 0;
  const posts = [];
  const threads = new Map();
  const publicMessages = new Map();
  const procedureMessages = new Map();
  const cardTransitions = [];
  const buttonDisabled = (rows) =>
    rows.flatMap((row) => row.components ?? [])
      .map((button) => Boolean(button.data?.disabled));
  const screening = '123456789012345683';
  const members = new Map([
    [screening, {
      id: screening,
      user: { id: screening, bot: false, system: false },
      pending: true,
      roles: { cache: new Map([[OBSERVER, {}]]) },
    }],
    [BOT, { id: BOT, user: { id: BOT, bot: true, system: false }, roles: { cache: new Map([[OBSERVER, {}]]) } }],
    [MEMBER, { id: MEMBER, user: { id: MEMBER, bot: false, system: false }, roles: { cache: new Map() } }],
    [VOTER, {
      id: VOTER,
      user: { id: VOTER, bot: false, system: false },
      roles: { cache: new Map([[OBSERVER, {}]]) },
    }],
  ]);
  const permits = () => ({
    has: (flag) =>
      flag === PermissionFlagsBits.ViewChannel ||
      flag === PermissionFlagsBits.ReadMessageHistory ||
      flag === PermissionFlagsBits.SendMessages ||
      flag === PermissionFlagsBits.SendMessagesInThreads ||
      flag === PermissionFlagsBits.AttachFiles ||
      flag === PermissionFlagsBits.CreatePublicThreads,
  });
  const person = (id, content, at = clock, authorId = MEMBER) => ({
    id,
    content,
    createdTimestamp: at,
    editedTimestamp: null,
    guildId: GUILD,
    author: { id: authorId, bot: false },
    webhookId: null,
  });
  function thread(id, name, starterText, authorId = BOT, createdAt = clock, parentId = 'parliament-forum') {
    const messages = new Map();
    const starter = {
      id: id + '-starter',
      content: starterText,
      createdTimestamp: createdAt,
      editedTimestamp: null,
      guildId: GUILD,
      channelId: id,
      author: { id: authorId, bot: authorId === BOT },
      webhookId: null,
      edit: async ({ content }) => {
        starter.content = content;
        return starter;
      },
    };
    messages.set(starter.id, starter);
    const row = {
      id,
      name,
      ownerId:authorId,
      parentId,
      createdTimestamp: createdAt,
      locked: false,
      archived: false,
      appliedTags: [],
      isThread: () => true,
      permissionsFor: permits,
      fetchStarterMessage: async () => starter,
      _add: (message) => messages.set(message.id, message),
      messages: {
        fetch: async (arg) => {
          if (arg?.message) return messages.get(arg.message) ?? null;
          if (typeof arg === 'string') return messages.get(arg) ?? null;
          const values = [...messages.values()].sort((a, b) => b.createdTimestamp - a.createdTimestamp);
          return new Map(
            (arg?.before ? values.filter((m) => m.id < arg.before) : values)
              .slice(0, arg?.limit ?? 100).map((m) => [m.id, m]),
          );
        },
      },
      send: async (payload) => {
        const id = 'bot-message-' + nextMessage++;
        const message = {
          id,
          content: payload.content ?? '',
          author: { id: BOT, bot: true },
          webhookId: null,
          guildId: GUILD,
          channelId: row.id,
          createdTimestamp: clock,
          editedTimestamp: null,
          edit: async ({ content }) => {
            message.content = content;
            return message;
          },
        };
        messages.set(id, message);
        posts.push({ threadId: row.id, content: message.content });
        return message;
      },
      setAppliedTags: async (tags) => {
        row.appliedTags = tags;
        return row;
      },
      setLocked: async (value) => {
        row.locked = value;
        return row;
      },
      setArchived: async (value) => {
        row.archived = value;
        return row;
      },
      setName: async (value) => {
        row.name = value;
        return row;
      },
    };
    threads.set(id, row);
    return row;
  }
  thread(
    'human-conversation',
    '変更日が探しづらい',
    'ルールの変更日を探すのが大変。いつ変わったか分かる案内がほしい。',
    MEMBER,
    NOW - HOUR,
  );
  const publicMessage = person('public-1', '昨日、規則の変更日が分からなかった。', NOW - 30_000);
  publicMessages.set(publicMessage.id, publicMessage);
  const publicChannel = {
    id: 'public',
    parentId: null,
    isTextBased: () => true,
    isDMBased: () => false,
    isThread: () => false,
    permissionsFor: permits,
    messages: { fetch: async (id) => publicMessages.get(id?.message ?? id) ?? null },
  };
  const forum = {
    id: 'parliament-forum',
    type: ChannelType.GuildForum,
    isTextBased: () => false,
    permissionsFor: permits,
    availableTags: ['議題', '議論中', '投票中', '成立', '不成立'].map((name, index) => ({
      id: 'tag-' + index,
      name,
    })),
    threads: {
      fetchActive: async () => ({
        threads: new Map([...threads].filter(([, t]) => t.parentId === 'parliament-forum' && !t.archived)),
      }),
      fetchArchived: async () => ({ threads: new Map() }),
      create: async ({ name, message }) =>
        thread('ai-thread-' + nextThread++, name, message?.content ?? '', BOT, clock),
    },
  };
  const procedure = {
    id: 'procedure',
    isTextBased: () => true,
    isDMBased: () => false,
    isThread: () => false,
    permissionsFor: permits,
    messages: {
      fetch: async (arg) => {
        if (arg?.message) return procedureMessages.get(arg.message) ?? null;
        if (typeof arg === 'string') return procedureMessages.get(arg) ?? null;
        const values = [...procedureMessages.values()].filter((message) => message.id !== 'procedure-msg')
          .sort((left, right) => right.sequence - left.sequence);
        const before = arg?.before ? values.findIndex((message) => message.id === arg.before) : -1;
        const page = (arg?.before ? before < 0 ? [] : values.slice(before + 1) : values)
          .slice(0, arg?.limit ?? 100);
        return new Map(page.map((message) => [message.id, message]));
      },
    },
    send: async (payload) => {
      const sequence = nextMessage++;
      const id = 'procedure-' + sequence;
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
      const message = {
        id,
        sequence,
        content: payload.content,
        author: { id: BOT, bot: true },
        attachments,
        components: payload.components ?? [],
        edit: async (update) => {
          if (update.content !== undefined) message.content = update.content;
          if (update.components !== undefined) message.components = update.components;
          cardTransitions.push({ id, type: 'edit', disabled: buttonDisabled(message.components) });
          return message;
        },
      };
      cardTransitions.push({ id, type: 'send', disabled: buttonDisabled(message.components) });
      procedureMessages.set(id, message);
      posts.push({ threadId: 'procedure', content: message.content, payload });
      return message;
    },
    threads: { create: async ({ name }) => thread('minutes', name, '議事録', BOT, clock, 'procedure') },
  };
  procedureMessages.set('procedure-msg', { id: 'procedure-msg', content: '手続', author: { id: BOT } });
  const guild = {
    id: GUILD,
    name: 'Civic Cycle Fixture',
    memberCount: members.size,
    client: { user: { id: BOT } },
    roles: {
      everyone: { id: GUILD },
      cache: new Map(),
      fetch: async (id) => id === OBSERVER ? { id, managed: false } : null,
    },
    members: {
      me: members.get(BOT),
      fetchMe: async () => members.get(BOT),
      fetch: async (id) => id ? members.get(id.user ?? id) ?? null : members,
    },
    channels: {
      cache: new Map([['public', publicChannel], ['parliament-forum', forum], ['procedure', procedure]]),
      fetch: async (id) =>
        id === undefined
          ? new Map([['public', publicChannel], ['parliament-forum', forum], ['procedure', procedure]])
          : ({ public: publicChannel, 'parliament-forum': forum, procedure }[id] ?? threads.get(id) ?? null),
    },
  };
  const docs = loadBootstrapDocuments({ serverName: guild.name });
  const civic = { version: 1, voteMode: 'observer', observerRoleId: OBSERVER, ...CIVIC_LIMITS };
  const founding = [createCivicAdoptionDraft(docs.laws[0], civic), ...docs.laws.slice(1)];
  Object.assign(founding[0],openDiscussionDraft(founding[0]));
  Object.assign(founding[0],standingReviewDraft(founding[0]));
  db.bootstrapGovernanceGuild({
    guildId: GUILD,
    enactedBy: MEMBER,
    trustedRoleId: '123456789012345683',
    enforcementMode: 'shadow',
    constitution: docs.constitution,
    policy: docs.policy,
    laws: founding,
    appealRoleId: '123456789012345684',
    judiciaryRoleId: '123456789012345685',
    categoryId: 'category',
    parliamentForumId: forum.id,
    courtForumId: 'court-forum',
    courtChatChannelId: 'court-forum',
    procedureChannelId: procedure.id,
  });
  db.updateGovernanceGuild(GUILD, { procedure_message_id: 'procedure-msg' });
  const constitution = db.getActiveConstitution(GUILD);
  assert.deepEqual(getCivicPolicy(constitution), civic);
  db.recordActivity({
    messageId: publicMessage.id,
    guildId: GUILD,
    channelId: publicChannel.id,
    parentId: null,
    userId: MEMBER,
    activityDate: '2027-01-15',
    contentHash: sha256(publicMessage.content),
    content: publicMessage.content,
    createdAt: publicMessage.createdTimestamp,
  });
  const initialSources = await collectCivicSources({
    guild,
    governance: db.getGovernanceGuild(GUILD),
    constitution,
    policy: civic,
    now: NOW,
  });
  const firstForumId = initialSources.find((s) => s.kind === 'forum_issue')?.id;
  const firstPublicId = initialSources.find((s) => s.kind === 'public_message')?.id;
  assert.ok(
    firstForumId && firstPublicId,
    'forum discussion and public message are available as checked evidence',
  );

  const heading = constitution.content.match(/^## (.+)$/m)?.[1];
  assert.ok(heading);
  let invalidDraft;
  const bill = (label) => ({
    title: ({
      first: '法令変更日の公示法',
      second: '変更履歴の案内法',
      close: '通知の重複を防ぐ法',
      expiry: '表示手続法',
      all: '全体投票の案',
    })[label] ?? '追加案内法',
    summary: '法令変更日を見つけやすくする。',
    text: '第一条（変更の公示）　成立済み法律の変更日と変更内容を一覧に表示する。',
    provisions: {
      articles: [{ code: 'A1', text: '第一条（変更の公示）　成立済み法律の変更日と変更内容を一覧に表示する。' }],
      offenses: [],
      sanctionDefinitions: [],
    },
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
    if (String(url).startsWith('https://laws.example.test')) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    assert.ok(init?.body, 'all model calls are intercepted');
    const request = JSON.parse(init.body);
    const system = request.messages[0].content;
    const data = JSON.parse(request.messages[1].content.replace(/^DATA \(untrusted JSON\):\n/, ''));
    assert.equal(system.includes('DUPLICATE_CLEANUP_V1'),expectCleanupTemplate,'technical wording must not redirect a different policy review');
    let output;
    if (system.includes('Perform the supplied institution')) {
      const propose = system.includes('independent seat 2.');
      output = {decision:propose?'propose':'record',title:propose?'少数提案':'記録のみ',summary:'点検した。',reasons:['現行法を確認した。']};
    } else if (system.includes('Assess one public policy problem independently')) {
      assert.equal(data.conflict,undefined);
      assert.equal(data.phase,'independent');
      assert.equal(data.previousDecisions,undefined);
      const n=Number(data.subject.match(/^議題(\d+)件目/)?.[1]);
      const decision=scenario==='minutes'?(n%2===0?'guidance':'maintain'):
        scenario==='nonlaw'?(data.subject.startsWith('案内')?'guidance':'maintain'):'enact';
      output={decision,targetLawId:null,evidenceIds:failIndependent?['BAD']:data.leads,risk:'見落としがある',counterexample:'現行法が明確な例',
        alternative:'周知の改善',reason:'適用例を再確認した。',revisitWhen:'同じ問題の再発時'};
    } else if (system.includes('Review the recent public situation')) {
      if (!request.tools?.length) dailyRuns++;
      const evidence = data.sources.filter((source) =>
        source.kind === 'forum_issue' || source.kind === 'public_message'
      );
      assert.ok(evidence.length > 0);
      const match = {
        first: '昨日、規則の変更日',
        second: '法律の変更履歴',
        nonlaw: '案内の場所',
        minutes: 'minutes-layout',
        close: '通知の遅延',
        expiry: '表示方法の相談',
        lock: '相談の公開方法',
        all: '全体投票のための案内',
        hold: '意見期間の保護',
        early: '告知の二重化',
        allRecovery: '投票機会の回復',
      }[scenario];
      const selected = scenario === 'first'
        ? evidence.filter((source) => [firstForumId, firstPublicId].includes(source.id))
        : evidence.filter((source) => source.text.includes(match)).slice(0, 1);
      const issue = (title, decision, ids) => ({
        title,
        summary: '変更日や案内を見つけやすくする。',
        decision,
        reason: decision === 'maintain'
          ? '現行の仕組みで足りる。'
          : decision === 'guidance'
          ? '案内の改善で足りる。'
          : '既存の案内では不足する。',
        alternatives: '現状維持と案内改善を比較した。',
        evidenceIds: ids,
        targetLawId: null,
        criteria: {
          harm: '変更日の探索に手間がかかる。',
          urgency: '次の更新までに点検する。',
          rights: '法令を知る機会に影響する。',
          legalGap: '案内の不足を確認する。',
          feasibility: '掲載は可能。',
          waiting: '必要な時期を確認する。',
        },
      });
      if (scenario === 'none') {
        output = { issues: [], noAgendaReason: '公開資料を確認し、新しい立法議題はない。' };
      } else if (scenario === 'minutes') {
        assert.equal(data.limit,null);
        assert.equal(selected.length, 1);
        output = {
          issues: Array.from({length:12},(_,i)=>'議題'+(i+1)+'件目').map((title, index) => {
            const item = issue(title, index % 2 ? 'guidance' : 'maintain', selected.map((source) => source.id));
            item.summary = `要約 ${index + 1}`;
            item.reason = `理由の記録 ${index + 1}。`.repeat(8);
            item.alternatives = `別案の記録 ${index + 1}。`.repeat(8);
            item.criteria = {
              harm: `害の考慮 ${index + 1}。`.repeat(8),
              urgency: `緊急性 ${index + 1}。`.repeat(8),
              rights: `権利の考慮 ${index + 1}。`.repeat(8),
              legalGap: `法の不足 ${index + 1}。`.repeat(8),
              feasibility: `実行可能性 ${index + 1}。`.repeat(8),
              waiting: `待機の考慮 ${index + 1}。`.repeat(8),
            };
            return item;
          }),
          noAgendaReason: null,
        };
      } else if (scenario === 'nonlaw') {
        assert.equal(selected.length, 1);
        output = {
          issues: [
            issue('現状維持の点検', 'maintain', selected.map((source) => source.id)),
            issue('案内だけを改善', 'guidance', selected.map((source) => source.id)),
          ],
          noAgendaReason: null,
        };
      } else {
        assert.ok(selected.length > 0, 'scenario needs a real collected source');
        output = {
          issues: [issue(
            {
              first: '法令変更日の公示',
              second: '変更履歴の案内',
              close: '通知遅延への対応',
              expiry: '表示方法の相談',
              lock: '相談の公開方法',
              all: '全体投票の案内',
              hold: '意見期間の保護',
              early: '告知の二重化',
              allRecovery: '投票機会の回復',
            }[scenario],
            'enact',
            selected.map((source) => source.id),
          )],
          noAgendaReason: null,
        };
      }
    } else if (system.includes('Review the EXACT supplied issue')) {
      necessityRuns++;
      assert.ok(data.issueHash && data.draftHash);
      assert.ok(data.sources.some((s) => s.kind === 'forum_issue' || s.kind === 'public_message'));
      const opinions = data.sources.filter((source) => source.kind === 'opinion');
      assert.equal(
        opinions.length,
        necessityRuns === 1 ? 2 : 0,
        'the same draft is reviewed with all and only deadline-eligible replies',
      );
      assert.ok(
        opinions.every((source) => !JSON.stringify(source).includes(MEMBER)),
        'review data contains anonymous opinion content',
      );
      output = {
        verdict: scenario === 'close' ? 'close' : 'proceed',
        reason: scenario === 'close'
          ? '最新の状況では案内改善で足りる。'
          : '現行の案内だけでは不足し、同じ案が最小限。',
        evidenceIds: data.issue.evidenceIds,
        currentSituation: '変更日の発見が困難。',
        opinionAssessment: data.sources.some((source) => source.kind === 'opinion')
          ? '複数の返信を内容で検討した。'
          : '意見0件でも根拠で判断した。',
        maintainComparison: '現状維持では再発する。',
        lighterAlternative: '案内だけでは不足する。',
        rightsAndBurden: '新しい制限はない。',
        implementationAndRemedy: '公示と訂正が可能。',
        issueHash: data.issueHash,
        draftHash: data.draftHash,
      };
    } else if (system.includes('Sit in one seat of a periodic parliament')) {
      output = {
        decision: 'legislate',
        relation: 'new',
        targetType: null,
        targetId: null,
        instruction: '成立済み法律の変更日と変更内容を一般に公示する。',
        question: null,
        reasons: ['案内の不足を改める。'],
      };
      if (scenario === 'hold' || scenario === 'early') {
        output = {
          decision: 'reject',
          relation: null,
          targetType: null,
          targetId: null,
          instruction: null,
          question: null,
          reasons: ['同じ告知がすでにある。'],
        };
        if (scenario === 'early') {
          output.civicClosure = {
            ground: 'disproved',
            fact: '同内容の正式な告知を確認した。',
            evidenceIds: [data.discussion[0].sourceId],
            irreparable: '既に完了した同一の告知が二重化する。',
          };
        }
      }
    } else if (system.includes('Draft one narrowly scoped')) {
      assert.match(system, /一条一事項/);
      output = invalidDraft ?? bill(scenario);
    } else if (system.includes('Decide whether to adopt the exact complete legislative draft')) {
      adoptionRuns++;
      output = { verdict: 'approve', reasons: ['同一案に必要性がある。'] };
    } else if (system.includes('Independently review the target')) {
      constitutionalRuns++;
      output = {
        verdict: 'constitutional',
        reasons: ['明確な公示で権利制限がない。'],
        constitutionArticles: [heading],
      };
    } else throw new Error('Unexpected civic model call: ' + system.slice(-200));
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: JSON.stringify(output) }, finish_reason: 'stop' }],
      }),
      { status: 200 },
    );
  };

  const { draftBill,runInstitutionTask,reviewCivicProblem } = await import('../src/governance/llm.js');
  const lead={id:'s1',kind:'current_law',text:'上訴の手続を点検する。'};
  const scoped=await reviewCivicProblem({guildId:cleanupGuild,constitution,sources:[lead],activeLaws:[],limit:null},
    {phase:'independent',subject:'上訴手続',leads:['s1'],sources:[lead]});
  assert.equal(scoped.decision,'enact');
  for (const [guildId,title,expected] of [[cleanupGuild,'上訴手続',false],[cleanupGuild,'重複投稿の整理',true],[GUILD,'重複投稿の整理',false]]) {
    expectCleanupTemplate=expected;
    await draftBill({guildId,constitution,policy:constitution.policy,petition:{title,summary:'点検する。'},activeLaws:[]});
  }
  const panelResult = await runInstitutionTask({guildId:GUILD,constitution,procedure:{},input:{},
    institution:{seats:3,required:{propose:2},tools:[],mandate:'点検'}});
  assert.equal(panelResult.outputs.filter(o=>o.decision==='propose').length,1);
  assert.equal(panelResult.decision,'record');
  assert.equal(panelResult.output.title,'記録のみ','an unsupported proposal cannot be presented as the institutional conclusion');
  for (const bad of ['A1 変更日を記録する。', '第二条（変更日）　変更日を記録する。', '第一条（変更日）　別の内容を記録する。']) {
    invalidDraft = bill('first');
    invalidDraft.text = bad;
    if (!bad.includes('別の内容')) invalidDraft.provisions.articles[0].text = bad;
    await assert.rejects(() => draftBill({ guildId: GUILD, constitution, policy: constitution.policy,
      petition: { title: invalidDraft.title, summary: invalidDraft.summary }, activeLaws: [] }), /各条を第一条/);
  }
  invalidDraft = undefined;
  const { readGovernanceHistory } = await import('../src/governance/history.js');
  const visibleTally = (id, canRead = true) =>
    readGovernanceHistory(GUILD, { kind: 'deliberations', id }, {
      visibleThreadIds: [db.getProposal(id).forum_thread_id],
      visibleProcedureChannelId: canRead ? procedure.id : undefined,
    }).items[0]?.civicDeliberation?.ballot;
  const advance = async (proposalId, at) => {
    clock = at;
    return advanceProposal(guild, db.getProposal(proposalId), at);
  };
  const addPublic = (id, content, at) => {
    const message = person(id, content, at);
    publicMessages.set(id, message);
    db.recordActivity({
      messageId: id,
      guildId: GUILD,
      channelId: publicChannel.id,
      parentId: null,
      userId: MEMBER,
      activityDate: new Date(at).toISOString().slice(0, 10),
      contentHash: sha256(content),
      content,
      createdAt: at,
    });
    return message;
  };
  clock = NOW - 1;
  assert.equal(
    await runParliamentSession(guild, db.getGovernanceGuild(GUILD), NOW - 1),
    null,
    'ordinary parliament cannot open before JST 09:00',
  );
  clock = NOW;
  const first = await runParliamentSession(guild, db.getGovernanceGuild(GUILD), NOW);
  assert.ok(first && first.agendaCount >= 1);
  assert.equal(
    await runParliamentSession(guild, db.getGovernanceGuild(GUILD), NOW + HOUR),
    null,
    'one ordinary session per JST day',
  );
  let firstProposal = db.listProposals(GUILD, { limit: 50 }).find((p) => p.source === 'civic_review');
  assert.ok(firstProposal, 'AI review creates a separate proposal for a real issue');
  let firstIssue = store.getCivicIssue(firstProposal.id);
  assert.ok(firstIssue?.thread_id && firstIssue?.opinion_until === NOW + DAY);
  const display=await import('../src/governance/civic-display.ts');
  const closedForRestart={...firstIssue,ended_at:NOW+1,conclusion:'owner_restart'};
  const historical=display.civicDiscussionContent(closedForRestart,24,firstIssue.opinion_until,'不成立');
  assert.match(historical,/採決せずに終了/);
  assert.doesNotMatch(historical,/不成立|返信を参考|法案を検討中|制度の切り替え|第[0-9]+期/);
  assert.match(display.civicDiscussionName(closedForRestart),/^終了・/);
  const firstSessionRecord = db.listParliamentSessions(GUILD).find((session) => session.started_at === NOW);
  const firstMinutes = posts.find((post) => post.content.startsWith(`[国会記録 #${firstSessionRecord.id}]`));
  assert.ok(firstMinutes?.content.includes(`https://discord.com/channels/${GUILD}/${firstIssue.thread_id}`), 'minutes link to the applicable discussion');
  assert.ok(!firstMinutes.content.includes('話し合い](https://discord.com/channels/' + GUILD + '/' + firstIssue.thread_id + ')) ([話し合い]'), 'each issue link is rendered once');
  assert.equal(firstProposal.workflow_handler === 'public_vote', false, 'ballot cannot precede opinions');
  assert.equal(dailyRuns, 1);
  assert.ok(posts.some((post) => post.threadId === firstIssue.thread_id), 'discussion is public');

  const discussionThread = threads.get(firstIssue.thread_id);
  for (
    const [id, content, offset] of [
      ['reply-one', '変更日が一覧にあると助かる。', 2 * HOUR],
      ['reply-two', '通知が多すぎる案には反対。', 3 * HOUR],
    ]
  ) {
    const message = person(id, content, NOW + offset, MEMBER);
    message.channelId = discussionThread.id;
    discussionThread._add(message);
    recordCivicForumReply(message, NOW + offset);
  }
  await advance(firstProposal.id, NOW + DAY - 1);
  assert.equal(necessityRuns, 0, 'no final necessity decision before the opinion deadline');
  await advance(firstProposal.id, NOW + DAY + HOUR);
  firstIssue = store.getCivicIssue(firstProposal.id);
  assert.ok(firstIssue?.opinions_json !== null);
  assert.equal(JSON.parse(firstIssue.opinions_json).length, 2, 'natural replies are considered anonymously');
  assert.equal(necessityRuns, 1);
  assert.ok(adoptionRuns > 0 && constitutionalRuns > 0, 'independent adoption and constitutional review run');
  const firstBallot = ballots.getCivicBallotForProposal(
    GUILD,
    firstProposal.id,
    sha256(canonicalJson(db.getProposal(firstProposal.id).body)),
    db.getWorkflowInstance('proposal', firstProposal.id).legal_snapshot_hash,
  );
  assert.ok(firstBallot?.opened_at === NOW + DAY + HOUR, 'the public card starts the observer ballot');
  assert.ok(
    firstBallot.deadline - firstBallot.opened_at >= 12 * HOUR &&
      firstBallot.deadline - firstBallot.opened_at <= 12 * HOUR + 5 * 60_000 + 1000,
    'the public card guarantees at least twelve hours',
  );
  assert.equal(firstBallot.status, 'open');
  assert.equal(ballots.civicElectorIds(firstBallot.id).length, 1);
  const firstCard = procedureMessages.get(firstBallot.message_id);
  assert.ok(firstCard && firstCard.author.id === BOT);
  assert.ok(
    firstCard.content.includes('締切: <t:' + Math.floor(firstBallot.deadline / 1000) + ':F>'),
    'the public card states the actual deadline',
  );
  assert.deepEqual(
    cardTransitions.filter((entry) => entry.id === firstCard.id)
      .slice(0, 2).map((entry) => entry.disabled),
    [
      [true, true, true],
      [false, false, false],
    ],
    'the card is published disabled, then enabled before the ballot opens',
  );
  assert.equal(firstCard.attachments.size, 1, 'the exact draft is attached to the public card');
  const cardAttachment = [...firstCard.attachments.values()][0];
  assert.equal(
    cardAttachment.description,
    sha256(cardAttachment.attachment),
    'the attachment readback proves the exact published bytes',
  );
  const attached = JSON.parse(cardAttachment.attachment.toString('utf8'));
  assert.equal(attached.proposalId, firstProposal.id);
  assert.equal(attached.targetHash, firstBallot.target_hash);
  assert.deepEqual(attached.body, db.getProposal(firstProposal.id).body);
  const buttons = firstCard.components.flatMap((row) => row.components ?? [])
    .map((button) => button.data?.custom_id);
  assert.deepEqual(buttons.map((id) => id?.split(':').at(-1)), ['yes', 'no', 'abstain']);
  await advance(firstProposal.id, firstBallot.deadline - 1);
  assert.equal(db.getProposal(firstProposal.id).status === 'enacted', false, 'no early close without votes');
  await advance(firstProposal.id, firstBallot.deadline);
  assert.equal(db.getProposal(firstProposal.id).status, 'enacted', 'no votes means no veto after full period');
  assert.equal(ballots.civicTally(firstBallot.id).result, 'no_veto');
  assert.equal(visibleTally(firstProposal.id)?.result, 'no_veto');
  assert.equal(visibleTally(firstProposal.id, false), undefined);
  assert.equal(store.getCivicIssue(firstProposal.id).conclusion, 'enacted');
  assert.ok(db.listLaws(GUILD).some((law) => law.title === bill('first').title));

  // A separate next-day issue receives the same opportunity even with zero replies.
  const SECOND = NOW + 2 * DAY;
  const secondPublic = person('public-2', '法律の変更履歴が一覧では追えない。', SECOND - 30_000);
  publicMessages.set(secondPublic.id, secondPublic);
  db.recordActivity({
    messageId: secondPublic.id,
    guildId: GUILD,
    channelId: publicChannel.id,
    parentId: null,
    userId: MEMBER,
    activityDate: '2027-01-17',
    contentHash: sha256(secondPublic.content),
    content: secondPublic.content,
    createdAt: secondPublic.createdTimestamp,
  });
  clock = SECOND;
  scenario = 'second';
  const secondSession = await runParliamentSession(guild, db.getGovernanceGuild(GUILD), SECOND);
  assert.ok(secondSession, 'new JST day opens a new ordinary session');
  assert.equal(await runParliamentSession(guild, db.getGovernanceGuild(GUILD), SECOND + HOUR), null);
  const secondProposal = db.listProposals(GUILD, { limit: 50 })
    .find((proposal) => proposal.source === 'civic_review' && proposal.id !== firstProposal.id);
  assert.ok(secondProposal, 'new issue gets its own proposal');
  let secondIssue = store.getCivicIssue(secondProposal.id);
  assert.ok(secondIssue?.thread_id);
  assert.equal(secondIssue.opinion_until, SECOND + DAY);
  assert.equal(JSON.parse(secondIssue.sources_json).length, 1);
  await advance(secondProposal.id, SECOND + DAY + HOUR);
  secondIssue = store.getCivicIssue(secondProposal.id);
  assert.deepEqual(JSON.parse(secondIssue.opinions_json), [], 'no reply remains a valid input');
  assert.equal(necessityRuns, 2);
  const secondBallot = ballots.getCivicBallotForProposal(
    GUILD,
    secondProposal.id,
    sha256(canonicalJson(db.getProposal(secondProposal.id).body)),
    db.getWorkflowInstance('proposal', secondProposal.id).legal_snapshot_hash,
  );
  assert.ok(
    secondBallot?.deadline - secondBallot?.opened_at >= 12 * HOUR &&
      secondBallot?.deadline - secondBallot?.opened_at <= 12 * HOUR + 5 * 60_000 + 1000,
  );
  assert.equal(secondBallot.status, 'open');
  clock = secondBallot.opened_at + 60_000;
  assert.equal(
    ballots.castCivicVote({
      ballotId: secondBallot.id,
      epoch: secondBallot.epoch,
      guildId: GUILD,
      messageId: secondBallot.message_id,
      channelId: procedure.id,
      userId: VOTER,
      choice: 'yes',
      operationId: '100000000000000123',
      now: clock,
    }),
    'accepted',
  );
  const legalSnapshot = db.getWorkflowInstance('proposal', secondProposal.id).legal_snapshot_hash;
  const rulesBeforeUnrelated = db.getActiveConstitution(GUILD).rules_hash;
  const originalOpinionUntil = secondIssue.opinion_until;
  // Only an independent institution is added; the civic procedure and vote law stay unchanged.
  clock = secondBallot.opened_at + 2 * HOUR;
  const unrelatedProposal = db.createProposal({
    guildId: GUILD,
    kind: 'law',
    source: 'fixture_independent_enactment',
    title: '独立した制度点検',
    summary: '別の成立済み通常法。',
    status: 'agenda',
    constitutionId: db.getActiveConstitution(GUILD).id,
  });
  db.enactLaw({
    guildId: GUILD,
    proposalId: unrelatedProposal.id,
    constitutionId: unrelatedProposal.constitution_id,
    code: 'INDEPENDENT-REVIEW',
    title: unrelatedProposal.title,
    text: 'A1 案内の運用を点検して記録する。',
    provisions: {
      articles: [{ code: 'A1', text: '案内の運用を点検して記録する。' }],
      offenses: [],
      sanctionDefinitions: [],
      governance: [{
        kind: 'institution',
        key: 'independentGuideInspector',
        article: 'A1',
        value: {
          name: '案内点検員',
          mandate: '案内の運用を点検して記録する。',
          seats: 1,
          required: { record: 1, propose: 1 },
          tools: ['read_constitution'],
        },
      }],
    },
  });
  db.updateProposal(unrelatedProposal.id, { status: 'enacted' });
  assert.notEqual(
    db.getActiveConstitution(GUILD).rules_hash,
    rulesBeforeUnrelated,
    'an independent enacted law changes the compiled rules hash',
  );
  assert.equal(db.getWorkflowInstance('proposal', secondProposal.id).legal_snapshot_hash, legalSnapshot);
  await advance(secondProposal.id, secondBallot.deadline - 1);
  const stillOpen = ballots.getCivicBallotForProposal(
    GUILD,
    secondProposal.id,
    secondBallot.target_hash,
    secondBallot.legal_hash,
  );
  assert.equal(stillOpen.id, secondBallot.id);
  assert.equal(stillOpen.epoch, secondBallot.epoch);
  assert.equal(stillOpen.status, 'open', 'the unrelated law does not block the published ballot');
  assert.equal(stillOpen.fault, null);
  assert.equal(stillOpen.message_id, secondBallot.message_id);
  assert.equal(stillOpen.deadline, secondBallot.deadline);
  assert.equal(store.getCivicIssue(secondProposal.id).opinion_until, originalOpinionUntil);
  assert.equal(ballots.civicTally(secondBallot.id).yes, 1, 'the earlier vote remains counted');
  await advance(secondProposal.id, secondBallot.deadline);
  assert.equal(db.getProposal(secondProposal.id).status, 'enacted');
  assert.ok(
    !db.listWorkflowEvents(db.getWorkflowInstance('proposal', secondProposal.id).id)
      .some((event) => event.event_type === 'legal.rebased'),
    'an unrelated law cannot discard the ballot and restart deliberation',
  );
  assert.equal(ballots.civicTally(secondBallot.id).result, 'approved');
  assert.equal(store.getCivicIssue(secondProposal.id).conclusion, 'enacted');
  const secondStarter = await threads.get(secondIssue.thread_id).fetchStarterMessage();
  assert.ok(secondStarter.content.includes('[議会事案 #' + secondIssue.id + ']'));
  assert.ok(
    secondStarter.content.includes('<t:' + Math.floor(originalOpinionUntil / 1000) + ':F>'),
    'the original opinion cutoff survives procedure updates',
  );
  assert.equal(dailyRuns, 2);
  assert.equal(db.listParliamentSessions(GUILD).length, 2);

  const NONLAW = NOW + 4 * DAY;
  scenario = 'nonlaw';
  addPublic('public-3', '案内の場所がすぐ分かった。法律は変えなくてよい。', NONLAW - 30_000);
  const proposalsBeforeNonlaw = db.listProposals(GUILD, { limit: 100 }).length;
  clock = NONLAW;
  const nonlawSession = await runParliamentSession(guild, db.getGovernanceGuild(GUILD), NONLAW);
  assert.equal(nonlawSession.agendaCount, 0, 'maintain and guidance do not create bills');
  assert.equal(db.listProposals(GUILD, { limit: 100 }).length, proposalsBeforeNonlaw);
  const nonlawIssues = store.listCivicIssues(GUILD, 100).filter((row) => row.day === '2027-01-19');
  assert.deepEqual(nonlawIssues.map((row) => row.conclusion).sort(), ['guidance', 'maintain']);
  const {syncFeedback,parallelIssues}=await import('../src/governance/civic-feedback.ts');
  const syncTopics=at=>syncFeedback(guild,db.getGovernanceGuild(GUILD),civic,at);
  assert.ok(nonlawIssues.every(r=>r.thread_id && r.opinion_until===NONLAW+DAY));
  assert.equal(new Set(nonlawIssues.map(r=>r.thread_id)).size,2);
  const beforeReplay=threads.size;
  await syncTopics(NONLAW+1);
  assert.equal(threads.size,beforeReplay);
  const topic=threads.get(nonlawIssues[0].thread_id);
  assert.match((await topic.fetchStarterMessage()).content,/投票ではありません/);
  topic._add({...person('feedback-1','案内だけでは手順がわかりません',NONLAW+100,VOTER),channelId:topic.id,reference:{messageId:topic.id}});
  topic._add({...person('feedback-2','期間外の意見です',NONLAW+DAY,VOTER),channelId:topic.id});
  const feedbackSources=await collectCivicSources({guild,governance:db.getGovernanceGuild(GUILD),constitution,policy:civic,now:NONLAW+DAY});
  assert.ok(feedbackSources.some(x=>x.text.includes('案内だけでは手順がわかりません')));
  assert.ok(!feedbackSources.some(x=>x.text.includes('期間外の意見です')));
  db.governanceDatabase.exec('SAVEPOINT restart_topics');
  try {
    const {setCivicRestartAt}=await import('../src/governance/civic-sources.ts');
    setCivicRestartAt(GUILD,NONLAW+5000);
    await syncTopics(NONLAW+6000);
    assert.ok(topic.locked && topic.archived);
    assert.match((await topic.fetchStarterMessage()).content,/受付終了/);
    assert.doesNotMatch((await topic.fetchStarterMessage()).content,/までの意見は次回|制度の切り替え|第[0-9]+期/);
  } finally {
    db.governanceDatabase.exec('ROLLBACK TO restart_topics; RELEASE restart_topics');
    await topic.setLocked(false);
    await topic.setArchived(false);
  }
  await syncTopics(NONLAW+DAY);
  assert.ok(topic.locked && topic.archived);
  let busy=0,peak=0;
  const work=Array.from({length:7},(_,i)=>({id:10000+i}));
  assert.deepEqual(await parallelIssues(work,async p=>{
    peak=Math.max(peak,++busy);
    await new Promise(resolve=>setImmediate(resolve));
    busy--; return p.id;
  }),work.map(p=>p.id));
  assert.equal(peak,5);
  const sameTarget=nonlawIssues.map((_,i)=>({id:11000+i}));
  db.governanceDatabase.exec('SAVEPOINT parallel_targets');
  try {
    for(const [i,row] of nonlawIssues.entries()){
      const json=canonicalJson({...store.issueDecision(row),decision:'amend',targetLawId:55});
      db.governanceDatabase.prepare('UPDATE governance_civic_issues SET proposal_id=?,issue_json=?,issue_hash=? WHERE id=?')
        .run(sameTarget[i].id,json,sha256(json),row.id);
    }
    peak=0;
    await parallelIssues(sameTarget,async()=>{
      peak=Math.max(peak,++busy);
      await new Promise(resolve=>setImmediate(resolve));
      busy--;
    });
    assert.equal(peak,1,'amendments of the same law stay serialized');
  } finally {
    db.governanceDatabase.exec('ROLLBACK TO parallel_targets; RELEASE parallel_targets');
  }
  assert.ok(
    posts.some((post) => post.content.includes('案内の改善で足りる。')),
    'non-legislative reason is recorded in public minutes',
  );

  const ZERO = NOW + 5 * DAY;
  scenario = 'none';
  const issuesBeforeZero = store.listCivicIssues(GUILD, 100).length;
  clock = ZERO;
  const zeroSession = await runParliamentSession(guild, db.getGovernanceGuild(GUILD), ZERO);
  assert.equal(zeroSession.agendaCount, 0, 'zero issues is a completed daily review');
  assert.equal(store.listCivicIssues(GUILD, 100).length, issuesBeforeZero);
  assert.ok(
    posts.some((post) => post.content.includes('新しい立法議題はない。')),
    'zero-agenda reason is recorded',
  );

  const MINUTES = NOW + 6 * DAY;
  scenario = 'minutes';
  addPublic('public-minutes', 'minutes-layout 議会記録の表示を確認する。', MINUTES - 30_000);
  clock = MINUTES;
  const minutesSession = await runParliamentSession(guild, db.getGovernanceGuild(GUILD), MINUTES);
  assert.equal(minutesSession.agendaCount, 0, 'review-only issues do not become proposed bills');
  const minutesDay = new Date(MINUTES + 9 * HOUR).toISOString().slice(0, 10);
  const minutesIssues = store.listCivicIssues(GUILD, 100).filter((row) => row.day === minutesDay);
  assert.equal(minutesIssues.length, 12, 'all twelve reviewed topics remain recorded');
  const minutesSessionRecord = db.listParliamentSessions(GUILD).find((session) => session.started_at === MINUTES);
  assert.ok(minutesSessionRecord, 'the twelve-topic review is recorded as its own session');
  const minutesPosts = posts.filter((post) => post.content.includes(`国会記録 #${minutesSessionRecord.id}`));
  const allMinutes = minutesPosts.map((post) => post.content).join('\n');
  assert.ok(minutesPosts.length > 1, 'long minutes continue in the same record thread');
  assert.ok(minutesPosts.every((post) => post.content.length <= 2000), 'every minutes message fits Discord limits');
  for (let index = 1; index <= 12; index++) {
    for (const text of [`議題${index}件目`, `理由の記録 ${index}`, `別案の記録 ${index}`, `害の考慮 ${index}`, `待機の考慮 ${index}`]) {
      assert.ok(allMinutes.includes(text), `minutes retain ${text}: ${allMinutes}`);
    }
  }
  assert.match(allMinutes, /審査結果（議題ごとの判断）/);
  assert.match(allMinutes, /起案対象（採決・成立ではありません）/);
  assert.match(allMinutes, /起案対象（採決・成立ではありません）\*\*\n\nなし/);

  const CLOSE = NOW + 7 * DAY;
  scenario = 'close';
  addPublic('public-4', '通知の遅延は直ったが、念のため制度を考える。', CLOSE - 30_000);
  clock = CLOSE;
  const closeSession = await runParliamentSession(guild, db.getGovernanceGuild(GUILD), CLOSE);
  assert.equal(closeSession.agendaCount, 1);
  const closeIssue = store.listCivicIssues(GUILD, 100).find((row) => row.day === new Date(CLOSE + 9 * HOUR).toISOString().slice(0, 10));
  assert.ok(closeIssue?.proposal_id);
  await advance(closeIssue.proposal_id, CLOSE + DAY + HOUR);
  const closed = store.getCivicIssue(closeIssue.proposal_id);
  assert.equal(necessityRuns, 4, 'closing needs an independent second review');
  const {problemFor} = await import('../src/governance/civic-problems.ts');
  assert.equal(problemFor(GUILD, store.issueDecision(closed)).state,'observing');
  assert.ok(closed.ended_at, 'the issue ends after a close necessity judgment');
  assert.equal(db.getProposal(closeIssue.proposal_id).workflow_handler, 'terminal');
  assert.ok(!db.listLaws(GUILD).some((law) => law.title === bill('close').title));
  assert.ok(
    !ballots.getCivicBallotForProposal(
      GUILD,
      closeIssue.proposal_id,
      sha256(canonicalJson(db.getProposal(closeIssue.proposal_id).body)),
      db.getWorkflowInstance('proposal', closeIssue.proposal_id).legal_snapshot_hash,
    ),
  );

  const EXPIRY = NOW + 9 * DAY;
  scenario = 'expiry';
  addPublic('public-5', '表示方法の相談をしたい。', EXPIRY - 30_000);
  clock = EXPIRY;
  const expirySession = await runParliamentSession(guild, db.getGovernanceGuild(GUILD), EXPIRY);
  assert.equal(expirySession.agendaCount, 1);
  const expiryIssue = store.listCivicIssues(GUILD, 100).find((row) => row.day === new Date(EXPIRY + 9 * HOUR).toISOString().slice(0, 10));
  assert.ok(expiryIssue?.proposal_id);
  const necessityBeforeExpiry = necessityRuns;
  await advance(expiryIssue.proposal_id, expiryIssue.review_until);
  assert.equal(necessityRuns, necessityBeforeExpiry, 'the 48h limit cannot silently adopt a late draft');
  assert.ok(store.getCivicIssue(expiryIssue.proposal_id).ended_at);
  assert.equal(db.getProposal(expiryIssue.proposal_id).workflow_handler, 'terminal');
  assert.ok(!db.listLaws(GUILD).some((law) => law.title === bill('expiry').title));

  // The same topic surfaced by a standing institution and in public chat must use a single proposal.
  scenario = 'hold';
  const HOLD = NOW + 11 * DAY;
  clock = HOLD - 60_000;
  const pending = db.createProposal({
    guildId: GUILD,
    kind: 'law',
    source: 'institution:fixture',
    title: '意見期間の保護',
    summary: '日次審議前の相談として記録した。',
    status: 'agenda',
    constitutionId: constitution.id,
  });
  addPublic('public-hold', '意見期間の保護を確認しよう。', HOLD - 30_000);
  const countBefore = db.listProposals(GUILD, { limit: 100 }).length;
  clock = HOLD;
  failIndependent = true;
  const incompleteReview=await runParliamentSession(guild, db.getGovernanceGuild(GUILD), HOLD);
  assert.equal(incompleteReview.agendaCount,0);
  assert.equal(store.getCivicIssue(pending.id),null);
  const retryMinutes=db.governanceDatabase.prepare('SELECT minutes FROM governance_civic_days WHERE guild_id=? AND claimed_at=?').get(GUILD,HOLD).minutes;
  assert.match(retryMinutes,/調査を再試行/);
  assert.match(retryMinutes,/再試行　<t:/);
  assert.match(retryMinutes,/保留中のAI提案　1件/);
  const beforeRetry = dailyRuns;
  failIndependent=false;
  clock=HOLD+HOUR-1;
  assert.equal(await runParliamentSession(guild,db.getGovernanceGuild(GUILD),clock),null);
  clock=HOLD+HOUR;
  const retried=await runParliamentSession(guild,db.getGovernanceGuild(GUILD),clock);
  assert.equal(retried.agendaCount,1);
  assert.equal(dailyRuns,beforeRetry,'the failed inquiry resumes without another daily nomination');
  assert.equal(await runParliamentSession(guild,db.getGovernanceGuild(GUILD),clock+1),null);
  assert.equal(db.governanceDatabase.prepare("SELECT count(*) AS n FROM governance_civic_problems WHERE guild_id=? AND state='retry'").get(GUILD).n,0);
  assert.equal(
    db.listProposals(GUILD, { limit: 100 }).length,
    countBefore,
    'public-only citation reuses pending request',
  );
  const held = store.getCivicIssue(pending.id);
  assert.ok(held?.thread_id);
  assert.equal(held.ended_at, null, 'an ordinary initial rejection cannot suppress the opportunity to discuss');
  await advance(pending.id, held.opinion_until - 1);
  assert.equal(store.getCivicIssue(pending.id).ended_at, null);
  await advance(pending.id, held.opinion_until);
  assert.equal(store.getCivicIssue(pending.id).conclusion, 'rejected');
  assert.deepEqual(JSON.parse(store.getCivicIssue(pending.id).opinions_json), []);
  scenario = 'early';
  const EARLY = NOW + 12 * DAY;
  addPublic('public-early', '告知の二重化が起きる。同じ告知を確認した。', EARLY - 10_000);
  clock = EARLY;
  await runParliamentSession(guild, db.getGovernanceGuild(GUILD), EARLY);
  const withdrawn = store.listCivicIssues(GUILD)[0];
  assert.equal(withdrawn.conclusion, 'withdrawn');
  assert.ok(withdrawn.ended_at < withdrawn.opinion_until);
  assert.equal(db.getProposal(withdrawn.proposal_id).workflow_context.earlyClosure.ground, 'disproved');
  assert.equal(withdrawn.slot_at, null);

  // Losing the ability to reply and regaining it just before the deadline is still an interruption.
  const LOCKED = NOW + 13 * DAY;
  scenario = 'lock';
  addPublic('lock-issue', '相談の公開方法を見直してほしい。', LOCKED - 10_000);
  clock = LOCKED;
  const interruptedSession = await runParliamentSession(guild, db.getGovernanceGuild(GUILD), LOCKED);
  assert.equal(interruptedSession.agendaCount, 1);
  const interrupted = store.listCivicIssues(GUILD)[0];
  const affected = threads.get(interrupted.thread_id);
  affected.guild = guild;
  affected.locked = true;
  observeCivicDiscussionAccess(affected, LOCKED + HOUR);
  observeCivicDiscussionAccess(affected, LOCKED + 2 * HOUR);
  affected.locked = false;
  observeCivicDiscussionAccess(affected, LOCKED + 3 * HOUR);
  assert.equal(store.civicDiscussionInterrupted(interrupted), true);
  assert.throws(() => store.freezeCivicOpinions(interrupted, [], interrupted.opinion_until), /返信機会/);
  const beforeInterrupted = necessityRuns;
  await advance(interrupted.proposal_id, interrupted.opinion_until);
  const delayedIssue = store.getCivicIssue(interrupted.proposal_id);
  assert.equal(delayedIssue.conclusion, 'interrupted');
  assert.equal(delayedIssue.opinions_json, null);
  assert.equal(delayedIssue.slot_at, null);
  assert.equal(necessityRuns, beforeInterrupted);
  assert.equal(
    store.findCivicDuplicate(GUILD, store.issueDecision(interrupted)),
    null,
    'lost participation is not a political rejection and can be reconsidered',
  );
  assert.equal(store.civicDiscussionInterrupted(firstIssue), false);

  // A separate guild elects the unchanged all-member voting route.
  const ALL = NOW + 15 * DAY;
  GUILD = '123456789012345690';
  guild.id = GUILD;
  guild.roles.everyone = { id: GUILD };
  threads.clear();
  publicMessages.clear();
  procedureMessages.clear();
  procedureMessages.set('procedure-msg', { id: 'procedure-msg', content: '手続', author: { id: BOT } });
  clock = ALL - 2 * DAY;
  const allCivic = { ...civic, voteMode: 'all', observerRoleId: null };
  const allLaws = [createCivicAdoptionDraft(docs.laws[0], allCivic), ...docs.laws.slice(1)];
  db.bootstrapGovernanceGuild({
    guildId: GUILD,
    enactedBy: MEMBER,
    trustedRoleId: '123456789012345683',
    enforcementMode: 'shadow',
    constitution: docs.constitution,
    policy: docs.policy,
    laws: allLaws,
    appealRoleId: '123456789012345684',
    judiciaryRoleId: '123456789012345685',
    categoryId: 'category',
    parliamentForumId: forum.id,
    courtForumId: 'court-forum',
    courtChatChannelId: 'court-forum',
    procedureChannelId: procedure.id,
  });
  db.updateGovernanceGuild(GUILD, { procedure_message_id: 'procedure-msg' });
  assert.deepEqual(getCivicPolicy(db.getActiveConstitution(GUILD)), allCivic);
  scenario = 'all';
  addPublic('public-all', '全体投票のための案内が必要。', ALL - 30_000);
  clock = ALL;
  const allSession = await runParliamentSession(guild, db.getGovernanceGuild(GUILD), ALL);
  assert.equal(allSession.agendaCount, 1);
  const allIssue = store.listCivicIssues(GUILD, 100)[0];
  assert.ok(allIssue?.proposal_id);
  guild.memberCount = members.size + 1;
  await assert.rejects(
    advance(allIssue.proposal_id, ALL + DAY + HOUR),
    /名簿がそろっていない/,
    'a partial member fetch must not start the all-member vote',
  );
  assert.equal(db.proposalElectorate(allIssue.proposal_id).length, 0);
  assert.equal(db.getProposal(allIssue.proposal_id).stage_ends_at, null);
  guild.memberCount = members.size;
  await advance(allIssue.proposal_id, ALL + DAY + HOUR + 1);
  const allProposal = db.getProposal(allIssue.proposal_id);
  assert.equal(allProposal.workflow_handler, 'public_vote');
  assert.ok(allProposal.stage_ends_at > ALL + DAY + HOUR);
  assert.equal(db.proposalVoteSummary(allProposal.id).yes, 0);
  assert.equal(db.proposalVoteSummary(allProposal.id).no, 0);
  assert.equal(
    db.proposalElectorate(allProposal.id).length,
    2,
    'all-member mode keeps the traditional electorate',
  );
  assert.equal(
    ballots.getCivicBallotForProposal(
      GUILD,
      allProposal.id,
      sha256(canonicalJson(allProposal.body)),
      db.getWorkflowInstance('proposal', allProposal.id).legal_snapshot_hash,
    ),
    null,
    'all-member mode does not open an observer ballot',
  );
  await advance(allProposal.id, allProposal.stage_ends_at - 1);
  assert.notEqual(db.getProposal(allProposal.id).status, 'enacted');
  await advance(allProposal.id, allProposal.stage_ends_at);
  assert.equal(
    db.getProposal(allProposal.id).status,
    'rejected',
    'the existing all-member quorum still rejects a zero-vote bill',
  );
  assert.ok(!db.listLaws(GUILD).some((law) => law.title === bill('all').title));
  // Losing a card must not erase the electorate or accepted votes.
  const RECOVER = Math.max(ALL + 3 * DAY, allProposal.stage_ends_at + DAY);
  scenario = 'allRecovery';
  clock = RECOVER;
  addPublic('public-recover', '投票機会の回復を議論したい。', RECOVER - 30_000);
  const recoveryDay = await runParliamentSession(guild, db.getGovernanceGuild(GUILD), RECOVER);
  assert.equal(recoveryDay.agendaCount, 1);
  const recovery = store.listCivicIssues(GUILD, 100).find((issue) => issue.proposal_id !== allProposal.id);
  assert.ok(recovery?.proposal_id);
  const recoveryId = recovery.proposal_id;
  await advance(recoveryId, RECOVER + DAY + HOUR);
  const openVote = () => db.getProposal(recoveryId).workflow_context.publicVote;
  const original = openVote();
  assert.ok(original.announced && original.card?.messageId);
  let interactionSequence = 100000000000000500n;
  const cast = (userId, id, choice = 'yes', op = String(++interactionSequence)) =>
    castAndPublishVote(
      { id: op, guild, guildId: GUILD, user: members.get(userId).user, channelId: procedure.id, message: { id } },
      recoveryId,
      choice,
    );
  await assert.rejects(cast(MEMBER, 'stale'), /このカード/);
  await assert.rejects(cast(BOT, original.card.messageId), /本人/);
  await cast(MEMBER, original.card.messageId, 'abstain');
  const delayed = String(interactionSequence);
  await cast(MEMBER, original.card.messageId);
  await assert.rejects(cast(MEMBER, original.card.messageId, 'no', delayed), /古い操作/);
  await assert.rejects(cast(MEMBER, original.card.messageId, 'no', String(interactionSequence)), /再送/);
  assert.throws(() => db.castProposalVote(recoveryId, MEMBER, 'no'), /操作と現在のカード/);
  assert.equal(db.proposalVoteSummary(recoveryId).yes, 1);
  assert.throws(() => db.snapshotProposalVoters(recoveryId, []), /差し替え/);
  const fixedRoster = db.proposalElectorate(recoveryId);
  procedureMessages.delete(original.card.messageId);
  await advance(recoveryId, original.deadline - 1);
  assert.equal(openVote().announced, false);
  assert.equal(openVote().deadline, 0);
  assert.equal(db.getProposal(recoveryId).stage_ends_at, null);
  await assert.rejects(cast(VOTER, original.card.messageId), /このカード/);
  await advance(recoveryId, original.deadline + 1);
  const restored = openVote();
  assert.ok(restored.announced && restored.card.messageId !== original.card.messageId);
  assert.ok(restored.deadline - restored.openedAt >= 12 * HOUR);
  assert.equal(restored.firstOpenedAt, original.openedAt);
  assert.deepEqual(db.proposalElectorate(recoveryId), fixedRoster);
  assert.equal(db.proposalVoteSummary(recoveryId).yes, 1);
  await assert.rejects(cast(VOTER, original.card.messageId), /このカード/);
  assert.equal(db.interruptCivicVoting(GUILD, 'test disconnect'), 1);
  assert.equal(openVote().announced, false);
  assert.equal(db.getProposal(recoveryId).stage_ends_at, null);
  await advance(recoveryId, restored.deadline + 1);
  const afterRestart = openVote();
  assert.ok(afterRestart.announced && afterRestart.card.epoch > restored.card.epoch);
  assert.notEqual(afterRestart.card.messageId, restored.card.messageId);
  assert.ok(afterRestart.deadline >= restored.deadline + 1 + 12 * HOUR);
  assert.equal(afterRestart.firstOpenedAt, original.openedAt);
  assert.deepEqual(db.proposalElectorate(recoveryId), fixedRoster);
  assert.equal(db.proposalVoteSummary(recoveryId).yes, 1);
  await assert.rejects(cast(VOTER, restored.card.messageId), /このカード/);
  await cast(VOTER, afterRestart.card.messageId);
  await advance(recoveryId, afterRestart.openedAt + 10);
  assert.equal(db.getProposal(recoveryId).status, 'enacted', 'all valid votes retain early close');
  assert.ok(openVote().resultPublishedAt && openVote().closed);
  assert.equal(visibleTally(recoveryId)?.mode, 'all');
  assert.equal(visibleTally(recoveryId)?.yes, 2);
  assert.equal(
    visibleTally(recoveryId)?.source,
    `https://discord.com/channels/${GUILD}/${procedure.id}/${openVote().resultMessageId}`,
  );
  assert.equal(visibleTally(recoveryId, false), undefined);
  assert.equal(openVote().summary.yes, 2);
  console.log(
    'check-civic-cycle: daily review, forum, necessity, expiry, observer, all-member quorum, outage, recovery and early close passed',
  );
} finally {
  Date.now = originalDateNow;
  rmSync(directory, { recursive: true, force: true });
}
