import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const directory = mkdtempSync(join(tmpdir(), 'sakana-civic-adoption-'));
process.env.DATABASE_PATH = join(directory, 'main.sqlite');
process.env.ARCHIVE_DB_PATH = join(directory, 'archive.sqlite');
process.env.OPENROUTER_API_KEY = 'check';
process.env.GOVERNANCE_MAX_CONCURRENT = '3';
process.env.GOVERNANCE_LAW_API_URL = 'https://laws.example.test';
process.env.GOVERNANCE_LAW_SITE_URL = 'https://laws.example.test';
process.env.GOVERNANCE_LAW_API_TOKEN = 'fixture';
process.env.MEMORY_EMBEDDINGS = '0';
const originalNow = Date.now;
const originalFetch = globalThis.fetch;
const NOW = Date.UTC(2027, 1, 1, 0, 0, 0);
let clock = NOW;
Date.now = () => clock;
try {
  const { ChannelType, PermissionFlagsBits } = await import('discord.js');
  const { loadBootstrapDocuments } = await import('../src/governance/config.js');
  const { governanceCommands, handleGovernanceComponent } = await import('../src/governance/commands.js');
  const { getCivicPolicy } = await import('../src/governance/civic-policy.js');
  const { canonicalJson, sha256 } = await import('../src/governance/policy.js');
  const { runParliamentSession } = await import('../src/governance/parliament.js');
  const { advanceProposal } = await import('../src/governance/service.js');
  const db = await import('../src/governance/db.js');
  const GUILD = '123456789012345679', OWNER = '123456789012345680';
  const OBSERVER = '123456789012345681', OTHER = '123456789012345682';
  const TRUSTED = '123456789012345683', BOT = '123456789012345684';
  const docs = loadBootstrapDocuments({ serverName: 'Adoption Test' });
  const permits = () => ({
    has: (flag) =>
      [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.SendMessagesInThreads,
        PermissionFlagsBits.CreatePublicThreads,
        PermissionFlagsBits.AttachFiles,
      ].includes(flag),
  });
  const members = new Map([
    [BOT, { id: BOT, user: { id: BOT, bot: true, system: false }, roles: { cache: new Map() } }],
    [OWNER, {
      id: OWNER,
      user: { id: OWNER, bot: false, system: false },
      roles: { cache: new Map([[TRUSTED, {}]]) },
    }],
    [OTHER, {
      id: OTHER,
      user: { id: OTHER, bot: false, system: false },
      roles: { cache: new Map([[OBSERVER, {}]]) },
    }],
  ]);
  const threads = new Map();
  let nextThread = 1, nextMessage = 1;
  function makeThread(id, name, start) {
    const starter = {
      id: `${id}-starter`,
      content: start,
      createdTimestamp: clock,
      author: { id: BOT, bot: true },
      edit: async ({ content }) => {
        starter.content = content;
        return starter;
      },
    };
    const messages = new Map([[starter.id, starter]]);
    const row = {
      id,
      name,
      parentId: 'parliament-forum',
      locked: false,
      archived: false,
      appliedTags: [],
      isThread: () => true,
      permissionsFor: permits,
      fetchStarterMessage: async () => starter,
      messages: {
        fetch: async (arg) =>
          arg?.message || typeof arg === 'string'
            ? messages.get(arg?.message ?? arg) ?? null
            : new Map([...messages].slice(0, arg?.limit ?? 100)),
      },
      send: async (payload) => {
        const message = {
          id: `post-${nextMessage++}`,
          content: payload.content ?? '',
          author: { id: BOT, bot: true },
          createdTimestamp: clock,
          edit: async ({ content }) => {
            message.content = content;
            return message;
          },
        };
        messages.set(message.id, message);
        return message;
      },
      setAppliedTags: async (tags) => {
        row.appliedTags = tags;
      },
      setLocked: async (v) => {
        row.locked = v;
      },
      setArchived: async (v) => {
        row.archived = v;
      },
      setName: async (v) => {
        row.name = v;
      },
    };
    threads.set(id, row);
    return row;
  }
  const forum = {
    id: 'parliament-forum',
    type: ChannelType.GuildForum,
    permissionsFor: permits,
    isTextBased: () => false,
    isDMBased: () => false,
    isThread: () => false,
    availableTags: ['議題', '議論中', '投票中', '成立', '不成立'].map((name, i) => ({ id: `tag-${i}`, name })),
    threads: {
      fetchActive: async () => ({ threads: new Map([...threads].filter(([, t]) => !t.archived)) }),
      fetchArchived: async () => ({ threads: new Map(), hasMore: false }),
      create: async ({ name, message }) => makeThread(`topic-${nextThread++}`, name, message?.content ?? ''),
    },
  };
  const minutes = makeThread('minutes', '議会記録', '議会記録');
  minutes.parentId = 'procedure';
  const procedureMessages = new Map([['procedure-msg', { id: 'procedure-msg', content: '手続' }]]);
  const procedure = {
    id: 'procedure',
    isTextBased: () => true,
    isDMBased: () => false,
    isThread: () => false,
    permissionsFor: permits,
    messages: {
      fetch: async (arg) =>
        arg?.message || typeof arg === 'string'
          ? procedureMessages.get(arg?.message ?? arg) ?? null
          : new Map([...procedureMessages].slice(-(arg?.limit ?? 100))),
    },
    send: async (payload) => {
      const id = `procedure-${nextMessage++}`;
      const attachments = new Map((payload.files ?? []).map((file, i) => [`attachment-${i}`, {
        id: `attachment-${i}`,
        name: file.name,
        size: file.attachment.length,
        description: file.description,
        attachment: file.attachment,
      }]));
      const message = {
        id,
        content: payload.content,
        author: { id: BOT, bot: true },
        components: payload.components ?? [],
        attachments,
        edit: async (update) => {
          if (update.content !== undefined) message.content = update.content;
          if (update.components !== undefined) message.components = update.components;
          return message;
        },
      };
      procedureMessages.set(id, message);
      return message;
    },
    threads: { create: async () => minutes },
  };
  const guild = {
    id: GUILD,
    name: 'Adoption Test',
    ownerId: OWNER,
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
      cache: new Map([['parliament-forum', forum], ['procedure', procedure]]),
      fetch: async (id) =>
        id === undefined
          ? new Map([['parliament-forum', forum], ['procedure', procedure]])
          : ({ 'parliament-forum': forum, procedure }[id] ?? threads.get(id) ?? null),
    },
  };
  db.bootstrapGovernanceGuild({
    guildId: GUILD,
    enactedBy: OWNER,
    trustedRoleId: TRUSTED,
    enforcementMode: 'shadow',
    constitution: docs.constitution,
    policy: docs.policy,
    laws: docs.laws,
    appealRoleId: '123456789012345685',
    judiciaryRoleId: '123456789012345686',
    categoryId: 'category',
    parliamentForumId: forum.id,
    courtForumId: 'court',
    courtChatChannelId: 'court',
    procedureChannelId: procedure.id,
  });
  db.updateGovernanceGuild(GUILD, { procedure_message_id: 'procedure-msg' });
  const org = db.listLaws(GUILD).find((law) => law.code === 'GOVERNANCE-ORGANIZATION');
  assert.ok(org);
  const originalVoteRule = structuredClone(db.getActiveConstitution(GUILD).rules.votes.law);
  assert.equal(getCivicPolicy(db.getActiveConstitution(GUILD)), null);
  let operatorProposalId = null;
  const bill = {
    title: '旧手続の案内法',
    summary: '旧制度での投票を確認する。',
    text: 'A1 案内を掲載する。',
    provisions: { articles: [{ code: 'A1', text: '案内を掲載する。' }], offenses: [], sanctionDefinitions: [] },
  };
  const heading = docs.constitution.match(/^## (.+)$/m)?.[1];
  assert.ok(heading);
  const modelCalls = [];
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
    assert.ok(init?.body, 'unexpected network call');
    const request = JSON.parse(init.body);
    const system = request.messages[0].content;
    const data = JSON.parse(request.messages[1].content.replace(/^DATA \(untrusted JSON\):\n/, ''));
    modelCalls.push({ system, data });
    let output;
    if (system.includes('Review the recent public situation')) {
      const selected = data.sources.find((source) =>
        source.kind === 'forum_issue' && source.text.includes('投票方式')
      );
      assert.ok(selected, 'daily AI sees the already submitted all-member choice');
      output = {
        issues: [{
          title: '全体投票への変更',
          summary: '通常法を従来の全体投票へ戻す。',
          decision: 'amend',
          reason: 'サーバーが選んだ方式変更を検討する。',
          alternatives: '現状維持と比較する。',
          evidenceIds: [selected.id],
          targetLawId: Number(allRequest.target_id),
          criteria: {
            harm: '方式の選択を反映する。',
            urgency: '次の議案までに決める。',
            rights: '投票資格を確認する。',
            legalGap: '現行法はobserver方式を定める。',
            feasibility: '法の改正が可能。',
            waiting: '通常の意見期間を守る。',
          },
        }],
        noAgendaReason: null,
      };
    } else if (system.includes('Review the EXACT supplied issue')) {
      output = {
        verdict: 'proceed',
        reason: '現在の選択に従う。',
        evidenceIds: data.issue.evidenceIds,
        currentSituation: 'observer方式が施行中。',
        opinionAssessment: '意見期限まで確認した。',
        maintainComparison: '現状維持も比較した。',
        lighterAlternative: '案内では投票方式を変更できない。',
        rightsAndBurden: '全体投票の資格を確認した。',
        implementationAndRemedy: '旧票を保持し救済も維持する。',
        issueHash: data.issueHash,
        draftHash: data.draftHash,
      };
    } else if (system.includes('Sit in one seat of a periodic parliament')) {
      const selected = data.agenda?.origin === 'operator_civic_request' ||
        data.agenda?.summary?.includes('改正対象の法律ID');
      output = {
        decision: 'legislate',
        relation: selected ? 'amend_law' : 'new',
        targetType: selected ? 'law' : null,
        targetId: selected ? String(data.agenda?.summary?.match(/改正対象の法律ID (\d+)/)?.[1] ?? org.id) : null,
        instruction: selected ? '選ばれた投票方式の法定改正案を審議する。' : '案内を追加する。',
        question: null,
        reasons: ['必要性を確認した。'],
      };
    } else if (system.includes('Draft one narrowly scoped')) output = structuredClone(bill);
    else if (system.includes('Decide whether to adopt the exact complete legislative draft')) {
      output = { verdict: 'approve', reasons: ['対象案を採択する。'] };
    } else if (system.includes('Independently review the target')) {
      output = { verdict: 'constitutional', reasons: ['憲法の手続に適合する。'], constitutionArticles: [heading] };
    } else if (system.includes('Perform the supplied institution')) {
      output = { decision: 'record', title: '記録', summary: '点検', reasons: ['確認した。'] };
    } else throw new Error(`unmocked model call: ${system.slice(-180)}`);
    return new Response(
      JSON.stringify({ choices: [{ message: { content: JSON.stringify(output) }, finish_reason: 'stop' }] }),
      { status: 200 },
    );
  };
  const old = db.createProposal({
    guildId: GUILD,
    constitutionId: db.getActiveConstitution(GUILD).id,
    source: 'fixture_old',
    title: bill.title,
    summary: bill.summary,
    kind: 'law',
    status: 'agenda',
    voteScope: 'all',
  });
  const first = await runParliamentSession(guild, db.getGovernanceGuild(GUILD), clock, { manual: true });
  assert.equal(first.outcomes.find((entry) => entry.proposalId === old.id)?.decision, 'pending');
  assert.equal(db.getProposal(old.id).workflow_handler, 'public_vote');
  const oldSnapshot = db.getWorkflowInstance('proposal', old.id).legal_snapshot_hash;
  assert.ok(oldSnapshot);
  assert.equal(getCivicPolicy(db.constitutionForSubject('proposal', db.getProposal(old.id))), null);
  db.castProposalVote(old.id, OWNER, 'yes');
  assert.equal(db.listProposalVotes(old.id).length, 1, 'one old ballot exists before the legal change');
  const civicCommand = governanceCommands.find((entry) => entry.data.name === 'governance-civic');
  assert.ok(civicCommand);
  const actor = { id: OWNER, guild };
  const { validObserverRole } = await import('../src/governance/civic-observer.js');
  for (
    const role of [{ id: OBSERVER, managed: true }, {
      id: OBSERVER,
      managed: false,
      permissions: { has: () => true },
    }, { id: 'different' }]
  ) {
    assert.equal(
      await validObserverRole({
        ...guild,
        roles: {
          fetch: async (id, options) => {
            assert.equal(id, OBSERVER);
            assert.equal(options?.force, true);
            return role;
          },
        },
      }, OBSERVER),
      false,
    );
  }
  let preview;
  await civicCommand.execute({
    commandName: 'governance-civic',
    guildId: GUILD,
    guild,
    member: actor,
    user: { id: OWNER, bot: false, system: false },
    options: { getString: () => 'observer', getRole: () => ({ id: OBSERVER }) },
    reply: async (payload) => {
      preview = payload;
    },
  });
  assert.ok(preview?.files?.length === 1);
  assert.match(preview.content, /改正案 SHA-256/);
  assert.equal(getCivicPolicy(db.getActiveConstitution(GUILD)), null);
  const confirmation = preview.components[0].components[0].data.custom_id;
  let receipt;
  await handleGovernanceComponent({
    customId: confirmation,
    guildId: GUILD,
    guild,
    member: actor,
    user: { id: OWNER, bot: false, system: false },
    isButton: () => true,
    update: async (payload) => {
      receipt = payload;
    },
    reply: async (payload) => {
      throw new Error(JSON.stringify(payload));
    },
  });
  assert.match(receipt?.content ?? '', /議会の議題/);
  const adoption = db.listProposals(GUILD, { limit: 50 }).find((p) => p.source === 'operator_civic_request');
  assert.ok(adoption);
  operatorProposalId = adoption.id;
  assert.equal(adoption.target_id, String(org.id));
  assert.equal(adoption.target_hash, org.content_hash);
  const second = await runParliamentSession(guild, db.getGovernanceGuild(GUILD), clock, { manual: true });
  assert.equal(second.outcomes.find((entry) => entry.proposalId === adoption.id)?.decision, 'pending');
  const voting = db.getProposal(adoption.id);
  assert.equal(voting.workflow_handler, 'public_vote');
  assert.deepEqual(voting.body, JSON.parse(preview.files[0].attachment.toString('utf8')));
  assert.equal(
    getCivicPolicy(db.getActiveConstitution(GUILD)),
    null,
    'preview and AI review cannot pre-enact the rule',
  );
  assert.equal(db.proposalElectorate(adoption.id).length, 2);
  assert.deepEqual(db.getActiveConstitution(GUILD).rules.votes.law, originalVoteRule);
  db.updateGovernanceGuild(GUILD, { enforcement_mode: 'live' });
  db.castProposalVote(adoption.id, OWNER, 'yes');
  db.castProposalVote(adoption.id, OTHER, 'yes');
  await advanceProposal(guild, db.getProposal(adoption.id), clock);
  assert.equal(db.getProposal(adoption.id).status, 'enacted');
  assert.equal(
    db.getGovernanceGuild(GUILD).enforcement_mode,
    'shadow',
    'legacy live authority never carries over',
  );
  const enacted = db.getActiveConstitution(GUILD);
  assert.equal(getCivicPolicy(enacted)?.voteMode, 'observer');
  const ux = await import('../src/governance/ux.js');
  const civicGuild = db.getGovernanceGuild(GUILD);
  const hub = await ux.renderGovernanceProcedureHub(guild, civicGuild);
  const panel = await ux.renderGovernanceOperationsPanel(guild, civicGuild);
  for (const surface of [hub, panel]) {
    assert.ok(surface.content.includes(`<@&${OBSERVER}>`));
    assert.deepEqual(surface.allowedMentions.parse, []);
  }
  assert.doesNotMatch(panel.content, /ModerateMembers|MoveMembers/);
  const operator = { member: actor, user: { id: OWNER }, guild, guildId: GUILD };
  await assert.rejects(
    ux.handleGovernanceUxInteraction({
      ...operator,
      customId: 'gov:admin_modal:live',
      isModalSubmit: () => true,
      fields: { getTextInputValue: () => guild.name },
    }),
    /正式公示済みの処分法/,
  );
  await assert.rejects(
    ux.handleGovernanceUxInteraction({
      ...operator,
      customId: 'gov:admin_role:set',
      isModalSubmit: () => false,
      isRoleSelectMenu: () => true,
      roles: { first: () => ({ id: OBSERVER, managed: false }) },
    }),
    /observer専用/,
  );
  assert.equal(db.getGovernanceGuild(GUILD).enforcement_mode, 'shadow');
  assert.equal(db.getGovernanceGuild(GUILD).trusted_role_id, TRUSTED);
  assert.deepEqual(enacted.rules.votes.law, originalVoteRule, 'old all-member rules survive the selection');
  assert.equal(db.getProposal(old.id).workflow_handler, 'public_vote');
  assert.equal(db.getWorkflowInstance('proposal', old.id).legal_snapshot_hash, oldSnapshot);
  assert.equal(getCivicPolicy(db.constitutionForSubject('proposal', db.getProposal(old.id))), null);
  assert.equal(db.listProposalVotes(old.id).length, 1, 'the prior ballot survives the legal change');
  db.castProposalVote(old.id, OTHER, 'yes');
  assert.equal(db.listProposalVotes(old.id).length, 2);
  await advanceProposal(guild, db.getProposal(old.id), clock);
  assert.equal(
    db.getProposal(old.id).status,
    'enacted',
    'an unrelated bill already announced under the old procedure keeps its valid votes',
  );
  assert.equal(db.listProposalVotes(old.id).length, 2);
  assert.equal(db.getWorkflowInstance('proposal', old.id).legal_snapshot_hash, oldSnapshot);
  const future = db.createProposal({
    guildId: GUILD,
    constitutionId: enacted.id,
    source: 'fixture_future',
    title: '次の案',
    summary: '次の通常法',
    kind: 'law',
    status: 'agenda',
    voteScope: 'all',
  });
  assert.equal(db.civicProposalPolicy(future)?.voteMode, 'observer', 'later law is pinned to the selected mode');
  assert.ok(modelCalls.some((call) => call.system.includes('Independently review the target')));
  const errorLog = console.error;
  async function rejectedButton(customId) {
    let rejected;
    console.error = () => {};
    try {
      await handleGovernanceComponent({
        customId,
        guildId: GUILD,
        guild,
        member: actor,
        user: { id: OWNER, bot: false, system: false },
        isButton: () => true,
        reply: async (payload) => {
          rejected = payload.content;
        },
      });
    } finally {
      console.error = errorLog;
    }
    assert.match(rejected ?? '', /^実行できません:/);
    return rejected;
  }
  assert.match(
    await rejectedButton(confirmation),
    /議会手続法が更新されました/,
    'the old confirmation cannot amend a superseded law',
  );
  let allPreview;
  await civicCommand.execute({
    commandName: 'governance-civic',
    guildId: GUILD,
    guild,
    member: actor,
    user: { id: OWNER, bot: false, system: false },
    options: { getString: () => 'all', getRole: () => null },
    reply: async (payload) => {
      allPreview = payload;
    },
  });
  assert.match(allPreview.content, /従来の全体投票/);
  assert.match(allPreview.content, /LAW-/, 'a later choice resolves the amended law despite its new code');
  const allBody = JSON.parse(allPreview.files[0].attachment.toString('utf8'));
  assert.equal(
    allBody.provisions.governance.find((entry) => entry.kind === 'regulation' && entry.key === 'parliament').value
      .civic.voteMode,
    'all',
  );
  assert.deepEqual(
    allBody.provisions.governance.find((entry) => entry.key === 'votes').value.law,
    originalVoteRule,
  );
  const allButton = allPreview.components[0].components[0].data.custom_id;
  const tampered = allButton.split(':');
  tampered[4] = '99999';
  assert.match(
    await rejectedButton(tampered.join(':')),
    /議会手続法が更新されました/,
    'a button for another target law cannot create an agenda item',
  );
  const countBeforeExpiry = db.listProposals(GUILD, { limit: 100 }).length;
  clock += 16 * 60_000;
  assert.match(await rejectedButton(allButton), /確認期限が切れました/);
  assert.equal(db.listProposals(GUILD, { limit: 100 }).length, countBeforeExpiry);
  clock = NOW;
  let refreshed;
  await civicCommand.execute({
    commandName: 'governance-civic',
    guildId: GUILD,
    guild,
    member: actor,
    user: { id: OWNER, bot: false, system: false },
    options: { getString: () => 'all', getRole: () => null },
    reply: async (payload) => {
      refreshed = payload;
    },
  });
  let allReceipt;
  await handleGovernanceComponent({
    customId: refreshed.components[0].components[0].data.custom_id,
    guildId: GUILD,
    guild,
    member: actor,
    user: { id: OWNER, bot: false, system: false },
    isButton: () => true,
    update: async (payload) => {
      allReceipt = payload;
    },
    reply: async (payload) => {
      throw new Error(JSON.stringify(payload));
    },
  });
  assert.match(allReceipt?.content ?? '', /議会の議題/);
  const allRequest = db.listProposals(GUILD, { limit: 100 }).find((entry) =>
    entry.source === 'operator_civic_request' && entry.id !== operatorProposalId
  );
  assert.ok(
    allRequest && allRequest.target_id === String(
          db.listLaws(GUILD).find((law) =>
            law.id !== org.id &&
            law.provisions.governance?.some((entry) => entry.kind === 'regulation' && entry.key === 'parliament')
          ).id,
        ),
  );
  assert.equal(
    allRequest.body.provisions.governance.find((entry) =>
      entry.kind === 'regulation' && entry.key === 'parliament'
    ).value.civic.voteMode,
    'all',
  );
  assert.equal(
    getCivicPolicy(db.getActiveConstitution(GUILD))?.voteMode,
    'observer',
    'a return to all-member voting is only a proposal until its legal vote succeeds',
  );
  clock += 24 * 3_600_000;
  const daily = await runParliamentSession(guild, db.getGovernanceGuild(GUILD), clock, { manual: true });
  assert.ok(daily?.agendaCount >= 1);
  const civicStore = await import('../src/governance/civic-store.js');
  const allIssue = civicStore.getCivicIssue(allRequest.id);
  assert.ok(allIssue?.opinion_until && allIssue.thread_id, 'a later choice enters the daily civic review');
  assert.equal(db.getProposal(allRequest.id).status === 'enacted', false, 'discussion has not closed');
  clock = allIssue.opinion_until + 3_600_000;
  await advanceProposal(guild, db.getProposal(allRequest.id), clock);
  const allVoting = db.getProposal(allRequest.id);
  assert.equal(allVoting.workflow_handler, 'public_vote');
  if (!db.proposalElectorate(allRequest.id).length) await advanceProposal(guild, allVoting, clock);
  const ballots = await import('../src/governance/civic-ballots.js');
  const currentBallot = ballots.getCivicBallotForProposal(
    GUILD,
    allRequest.id,
    sha256(canonicalJson(db.getProposal(allRequest.id).body)),
    db.getWorkflowInstance('proposal', allRequest.id).legal_snapshot_hash,
  );
  assert.ok(
    currentBallot?.deadline >= clock + 12 * 3_600_000 &&
      currentBallot.deadline <= clock + 12 * 3_600_000 + 6 * 60_000,
    'the return amendment uses the old observer procedure for the full twelve hours',
  );
  assert.deepEqual(ballots.civicElectorIds(currentBallot.id), [OTHER]);
  assert.equal(
    db.proposalElectorate(allRequest.id).length,
    0,
    'the traditional all-member electorate must not be used before the mode change',
  );
  assert.equal(getCivicPolicy(db.getActiveConstitution(GUILD))?.voteMode, 'observer');
  clock = currentBallot.deadline - 1;
  await advanceProposal(guild, db.getProposal(allRequest.id), clock);
  assert.notEqual(db.getProposal(allRequest.id).status, 'enacted');
  // Pause across the deadline: no votes is a decision only after a real voting window.
  db.updateGovernanceGuild(GUILD, { status: 'paused' });
  assert.equal(ballots.getCivicBallot(currentBallot.id).status, 'blocked');
  assert.equal(db.getProposal(allRequest.id).stage_ends_at, null);
  clock = currentBallot.deadline + 1;
  db.updateGovernanceGuild(GUILD, { status: 'active' });
  await advanceProposal(guild, db.getProposal(allRequest.id), clock);
  const resumed = ballots.getCivicBallot(currentBallot.id);
  assert.equal(resumed.status, 'open');
  assert.ok(resumed.epoch > currentBallot.epoch);
  assert.notEqual(resumed.message_id, currentBallot.message_id);
  assert.ok(resumed.deadline >= clock + 12 * 3_600_000);
  assert.deepEqual(ballots.civicElectorIds(resumed.id), [OTHER]);
  assert.notEqual(db.getProposal(allRequest.id).status, 'enacted');
  clock = resumed.deadline;
  await advanceProposal(guild, db.getProposal(allRequest.id), clock);
  assert.equal(db.getProposal(allRequest.id).status, 'enacted');
  assert.equal(getCivicPolicy(db.getActiveConstitution(GUILD))?.voteMode, 'all');
  assert.deepEqual(db.getActiveConstitution(GUILD).rules.votes.law, originalVoteRule);
  const current = db.getActiveConstitution(GUILD);
  const stale = db.createProposal({
    guildId: GUILD,
    source: 'operator_civic_request',
    kind: 'law',
    title: '旧版への変更依頼',
    summary: '既に失効した手続を対象にした相談',
    status: current.rules.workflows.law.initial,
    constitutionId: current.id,
    proposerId: OWNER,
    voteScope: 'all',
    relationType: 'amend_law',
    targetType: 'law',
    targetId: org.id,
    targetHash: org.content_hash,
    body: adoption.body,
  });
  const beforeStale = modelCalls.length;
  const result = await advanceProposal(guild, db.getProposal(stale.id), clock);
  assert.equal(result.decision, 'reject');
  assert.equal(db.getProposal(stale.id).workflow_handler, 'terminal');
  assert.equal(modelCalls.length, beforeStale, 'an expired selection cannot be silently retargeted by a model');
  assert.equal(getCivicPolicy(db.getActiveConstitution(GUILD))?.voteMode, 'all');
  console.log(
    'check-civic-adoption: old-law adoption, frozen vote, future mode, stale and expired confirmation, lawful all-member return passed',
  );
} finally {
  Date.now = originalNow;
  globalThis.fetch = originalFetch;
  rmSync(directory, { recursive: true, force: true });
}
