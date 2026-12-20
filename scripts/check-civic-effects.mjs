import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { tmpdir } from 'node:os';
const directory = mkdtempSync(join(tmpdir(), 'sakana-civic-effects-'));
process.env.DATABASE_PATH = join(directory, 'governance.sqlite');
process.env.ARCHIVE_DB_PATH = join(directory, 'archive.sqlite');
process.env.MEMORY_DB_PATH = join(directory, 'memory.sqlite');
process.env.MEMORY_EMBEDDINGS = '0';
process.env.OPENROUTER_API_KEY = 'check';
const realNow = Date.now;
const realFetch = globalThis.fetch;
globalThis.fetch = async () => {
  throw new Error('fixture forbids network access');
};
let now = Date.UTC(2027, 0, 1);
Date.now = () => now;
try {
  const { ChannelType, PermissionFlagsBits: P } = await import('discord.js');
  const { loadBootstrapDocuments } = await import('../src/governance/config.js');
  const { createCivicAdoptionDraft, CIVIC_LIMITS } = await import('../src/governance/civic-policy.js');
  const { civicArticle } = await import('../src/governance/civic-sentencing.js');
  const { hashCivicRoleAccessProfile } = await import('../src/governance/civic-role-access.js');
  const { civicManagedUsers } = await import('../src/governance/civic-role-adapter.js');
  const { verifyCivicIntake, pinCivicActs } = await import('../src/governance/civic-verdict.js');
  const db = await import('../src/governance/db.js');
  const justice = await import('../src/governance/civic-justice.js');
  const hearing = await import('../src/governance/civic-hearing.js');
  const { acquireCivicSeatEvidence, recordCivicSeatDecision } = await import(
    '../src/governance/civic-seat-evidence.js'
  );
  const ids = {
    guild: '11111111111111111',
    owner: '22222222222222222',
    admin: '23232323232323232',
    mod: '24242424242424242',
    bot: '25252525252525252',
    trusted: '26262626262626262',
    observer: '27272727272727272',
    appeal: '28282828282828282',
    legislature: '29292929292929292',
    judiciary: '30303030303030303',
    feature: '31313131313131313',
    procedure: '32323232323232323',
    parliament: '33333333333333333',
    court: '34343434343434343',
    statute: '35353535353535353',
    chat: '36363636363636363',
    public: '37373737373737373',
    reporter: '38383838383838383',
  };
  const guaranteedAccess = [
    [ids.procedure, 'GuildText', ['ViewChannel', 'ReadMessageHistory']],
    [ids.parliament, 'GuildForum', ['ViewChannel', 'ReadMessageHistory', 'SendMessagesInThreads']],
    [ids.court, 'GuildForum', ['ViewChannel', 'ReadMessageHistory', 'SendMessagesInThreads']],
    [ids.statute, 'GuildForum', ['ViewChannel', 'ReadMessageHistory']],
    [ids.chat, 'GuildText', ['ViewChannel', 'ReadMessageHistory', 'SendMessages']],
  ].map(([channelId, channelType, abilities]) => ({ channelId, channelType, abilities }));
  const profile = {
    version: 1,
    roleId: ids.feature,
    channels: [{ channelId: ids.public, channelType: 'GuildText', deniedAbilities: ['AttachFiles'] }],
    guaranteedAccess,
  };
  const profileHash = hashCivicRoleAccessProfile(profile);
  process.env.GOVERNANCE_CIVIC_ROLE_MANIFEST = join(directory, 'roles.json');
  writeFileSync(
    process.env.GOVERNANCE_CIVIC_ROLE_MANIFEST,
    JSON.stringify({ version: 1, guilds: { [ids.guild]: [{ kind: 'attachments', profile }] } }),
  );
  const bit = (bitfield) => ({ bitfield });
  const role = (id, position, bits = 0n) => ({
    id,
    guild: { id: ids.guild },
    managed: false,
    position,
    permissions: { bitfield: bits, has: (flag) => (bits & flag) === flag },
    comparePositionTo(other) {
      return position - other.position;
    },
  });
  const everyone = role(
    ids.guild,
    0,
    P.ViewChannel | P.ReadMessageHistory | P.SendMessages | P.SendMessagesInThreads | P.AttachFiles,
  );
  const roles = new Map([
    [ids.guild, everyone],
    [ids.feature, role(ids.feature, 1)],
    ...[ids.trusted, ids.observer, ids.appeal, ids.legislature, ids.judiciary].map((id) => [id, role(id, 3)]),
  ]);
  const channels = new Map(guaranteedAccess.map(({ channelId, channelType }) => [channelId, {
    id: channelId,
    type: channelType === 'GuildForum' ? ChannelType.GuildForum : ChannelType.GuildText,
    permissionOverwrites: { cache: new Map() },
  }]));
  channels.set(ids.public, {
    id: ids.public,
    guildId: ids.guild,
    type: ChannelType.GuildText,
    isTextBased: () => true,
    permissionsFor: () => ({ has: (flag) => flag === P.ViewChannel || flag === P.ReadMessageHistory }),
    permissionOverwrites: {
      cache: new Map([[ids.feature, { id: ids.feature, allow: bit(0n), deny: bit(P.AttachFiles) }]]),
    },
  });
  const held = new Map([
    [ids.owner, new Set([ids.trusted, ids.observer])],
    [ids.admin, new Set([ids.trusted, ids.observer])],
    [ids.mod, new Set([ids.trusted, ids.observer])],
    [ids.reporter, new Set()],
  ]);
  let failRemoval = false;
  const { listCivicPersonalRecords, civicPersonalStatus, civicRoleWarnings } = await import(
    '../src/governance/civic-personal.js'
  );
  const personalStatus = (id, who) =>
    civicPersonalStatus(listCivicPersonalRecords(ids.guild, who).find((row) => row.case_id === id));
  const mutations = [];
  const guild = {
    id: ids.guild,
    ownerId: ids.owner,
    client: { user: { id: ids.bot } },
    roles: {
      cache: roles,
      everyone,
      async fetch() {
        return roles;
      },
    },
    channels: {
      cache: channels,
      async fetch(id) {
        return id ? channels.get(id) ?? null : channels;
      },
    },
    members: {
      async fetch(request) {
        const id = typeof request === 'string' ? request : request.user;
        if (id === ids.bot) {
          return {
            id,
            user: { id, bot: true },
            guild,
            permissions: { has: (flag) => flag === P.ManageRoles },
            roles: { highest: role('bot', 20) },
          };
        }
        const set = held.get(id);
        if (!set) throw new Error(`unknown fixture member ${id}`);
        return {
          id,
          user: { id, bot: false, system: false },
          guild,
          permissions: { has: (flag) => id === ids.admin && flag === P.Administrator },
          roles: {
            cache: new Map([...set].map((roleId) => [roleId, roles.get(roleId)])),
            highest: role('target', 3),
            async add(roleId) {
              mutations.push(['add', id, roleId]);
              set.add(roleId);
            },
            async remove(roleId) {
              if (failRemoval) throw new Error('Discord release unavailable');
              mutations.push(['remove', id, roleId]);
              set.delete(roleId);
            },
          },
        };
      },
    },
  };
  const docs = loadBootstrapDocuments({ serverName: 'Civic Effects Test' });
  const civic = { version: 1, voteMode: 'observer', observerRoleId: ids.observer, ...CIVIC_LIMITS };
  const founding = createCivicAdoptionDraft(docs.laws[0], civic);
  const updatedFounding = structuredClone(founding);
  const oldA3 =
    '処分は行為時の法律、証拠、AI判断、答弁および救済の手続に基づいて行う。重大処分は独立した裁判所が判断し、処分、期間、異議・上訴、拘留の上限は実行定義に従う。適用法が重大処分の人間承認数を正数で定める場合、その公開承認を従来どおり要する。市民手続の処罰法が有期刑または終身刑の承認数を0と明記した場合は、人間の承認、拒否または拒否権を設けず、一審、上訴審、最終審の独立した三段階すべてで、各裁判所の全席が有責と同じ重大処分の必要性を全員一致で認めた場合に限り執行できる。本人には各段階の審理前に理由と根拠を提出する機会を設け、開示資料を踏まえた答弁を各段階で受け付ける。上訴・追加上訴がなければその受付期間の満了後に最終審を自動で開始し、本人への通知と答弁機会を保障する。全席一致がなければ重大処分を執行しない。通常の市民事件では一審後の上訴に加えて第二・第三の上訴を申し立てられる。各上訴の期限、審査範囲、最終審の終了は実行定義に従う。別の法律で終身刑を明記した場合に限り、指定の投稿機能について一回30日以内の期間を定め、各期の終わりに裁判所の全席が改めて必要性を確認した場合に次の一期を許可できる。確認のない継続と再開を認めない。';
  const articleA3 = founding.provisions.articles.find((a) => a.code === 'A3');
  founding.text = founding.text.replace(articleA3.text, oldA3);
  articleA3.text = oldA3;
  db.bootstrapGovernanceGuild({
    guildId: ids.guild,
    enactedBy: ids.owner,
    enforcementMode: 'live',
    constitution: docs.constitution,
    policy: docs.policy,
    laws: [founding],
    trustedRoleId: ids.trusted,
    appealRoleId: ids.appeal,
    legislatureRoleId: ids.legislature,
    judiciaryRoleId: ids.judiciary,
    parliamentForumId: ids.parliament,
    courtForumId: ids.court,
    courtChatChannelId: ids.chat,
    statuteForumId: ids.statute,
    procedureChannelId: ids.procedure,
  });
  let offense = {
    code: 'HARM',
    title: '公開投稿による迷惑行為',
    elements: ['本人が公開の会話へ投稿した', 'その投稿が他者へ具体的な迷惑を与えた'],
    sanctions: [],
    civic: {
      version: 1,
      article: 'A1',
      scope: 'public_messages',
      scopeChannelIds: [ids.public],
      guidance: '相手の同意を確認してから簡潔に投稿する。',
      options: [{ kind: 'reprimand' }, {
        kind: 'suspended',
        effect: 'attachments',
        durationSeconds: 120,
        probationSeconds: 604800,
        profileHash,
      }, { kind: 'attachments', durationSeconds: 120, profileHash }],
    },
  };
  const article = civicArticle(offense), constitution = db.getActiveConstitution(ids.guild);
  const proposal = db.createProposal({
    guildId: ids.guild,
    kind: 'law',
    source: 'test',
    title: '公開会話法',
    summary: '公開投稿の審理',
    constitutionId: constitution.id,
    status: 'agenda',
  });
  let law = db.enactLaw({
    guildId: ids.guild,
    proposalId: proposal.id,
    code: 'CIVIC_EFFECTS',
    title: '公開会話法',
    summary: '公開投稿の審理',
    text: article.text,
    constitutionId: constitution.id,
    effectiveAt: now,
    provisions: { articles: [article], offenses: [offense], sanctionDefinitions: [] },
  });
  db.recordLawPromulgation({
    guildId: ids.guild,
    lawId: law.id,
    contentHash: law.content_hash,
    forumThreadId: '39393939393939393',
    forumMessageId: '40404040404040404',
    publishedAt: now,
  });
  let nextMessage = 41000000000000000n;
  async function newCase(userId, label, allegedAt = now) {
    const messageId = String(nextMessage++), content = `公開会話の妨害 ${label}`;
    const row = { messageId, channelId: ids.public, authorId: userId, content, occurredAt: allegedAt };
    const acts = await verifyCivicIntake(guild, userId, law, offense, [row], false);
    const c = db.createCase({
      guildId: ids.guild,
      reporterId: ids.reporter,
      accusedId: userId,
      lawId: law.id,
      offenseCode: offense.code,
      summary: label,
      allegedAt,
      constitutionId: constitution.id,
    });
    pinCivicActs(c, acts);
    const evidenceId = db.addCaseEvidence({
      caseId: c.id,
      submittedBy: ids.reporter,
      messageId,
      channelId: ids.public,
      authorId: userId,
      content,
      occurredAt: allegedAt,
    });
    return { id: c.id, evidenceId };
  }
  function vote(caseId, phase, panelId, evidenceId, sentenceKind) {
    const stage = db.getWorkflowInstance('case', caseId).current_state;
    const instruction = constitution.rules.workflows.criminalCase.states[stage];
    const institution = constitution.rules.institutions[instruction.config.institution];
    for (let seat = 1; seat <= institution.seats; seat++) {
      const sanction = { type: 'civic', definitionCode: sentenceKind }, evidenceIds = [evidenceId];
      const reasons = ['公開投稿と具体的な妨害を確認した。'];
      const output = {
        verdict: 'responsible',
        lawId: law.id,
        offenseCode: offense.code,
        evidenceIds,
        elementFindings: offense.elements.map((element) => ({
          element,
          proved: true,
          evidenceIds,
          reason: '本人の公開投稿を確認した。',
        })),
        reasons,
        sanction,
      };
      const file = acquireCivicSeatEvidence(caseId, phase, law);
      recordCivicSeatDecision(file, {
        caseId,
        panelId,
        phase,
        seat,
        model: 'fixture',
        verdict: 'responsible',
        lawId: law.id,
        offenseCode: offense.code,
        sanction,
        evidenceIds,
        reasons,
        inputHash: `${caseId}-${phase}-${seat}`,
        output,
      });
    }
    assert.equal(db.getCase(caseId).panel_id, panelId);
  }
  async function proveAndExecute(userId, label, sentenceKind, allegedAt = now) {
    const { id, evidenceId } = await newCase(userId, label, allegedAt);
    const police = `police-${id}`;
    db.updateCase(id, { panel_id: police });
    vote(id, 'police', police, evidenceId, sentenceKind);
    justice.referCivicCase(id, police);
    db.updateCase(id, { status: 'defense', public_thread_id: `thread-${id}` });
    db.markEvidenceDisclosed(evidenceId);
    const exhibit = db.listCaseEvidence(id)[0];
    db.governanceDatabase.prepare('INSERT INTO civic_evidence_notices VALUES(?,?,?,?,?)')
      .run(id, evidenceId, `thread-${id}`, `exhibit-${id}`, exhibit.content_hash);
    const service = hearing.confirmCivicHearing(db.getCase(id), 'defense', `hearing-${id}`);
    assert.throws(() => hearing.closeCivicHearing(service), /答弁期間/);
    now = service.defense_until + 1;
    hearing.closeCivicHearing(service);
    const trial = `trial-${id}`;
    db.updateCase(id, { panel_id: trial });
    vote(id, 'trial', trial, evidenceId, sentenceKind);
    justice.decideCivicCase(id, 'trial', trial);
    assert.equal(justice.civicJudgment(id).appeal_until, null);
    assert.throws(() => justice.endCivicAppealWindow(id), /上訴期間/);
    justice.confirmJudgmentNotice(id, trial, `thread-${id}`, `notice-${id}`);
    assert.equal(justice.civicJudgment(id).state, 'pending');
    assert(!held.get(userId).has(ids.feature), `${label}: appeal window cannot alter roles`);
    now = justice.civicJudgment(id).appeal_until + 1;
    justice.endCivicAppealWindow(id);
    await justice.executeCivicJudgment(guild, id);
    assert.equal(db.getCaseSanction(id), null);
    assert.equal(db.getCaseDetention(id), null);
    return id;
  }
  function unchangedControlRoles(userId, label) {
    for (const id of [ids.trusted, ids.observer]) {
      assert(held.get(userId).has(id), `${label}: control role retained`);
    }
    assert(
      !mutations.some(([op, target, id]) => target === userId && op === 'remove' && id !== ids.feature),
      `${label}: no protected role removed`,
    );
  }
  now += 1000;
  const direct = await proveAndExecute(ids.mod, 'direct', 'attachments');
  assert.equal(justice.civicJudgment(direct).state, 'active', justice.civicJudgment(direct).reason);
  assert(held.get(ids.mod).has(ids.feature));
  unchangedControlRoles(ids.mod, 'direct');
  async function leaveAndRejoin(caseId, roleId) {
    const end = justice.civicJudgment(caseId).ends_at;
    const fetchMember = guild.members.fetch;
    const oldRoles = held.get(ids.mod);
    held.set(ids.mod, new Set());
    guild.members.fetch = async request => {
      if ((request.user ?? request) === ids.mod) throw { status: 404, code: 10007 };
      return fetchMember(request);
    };
    try {
      await justice.maintainCivicJudgments(guild);
      assert.equal(justice.civicJudgment(caseId).state, 'active');
    } finally { guild.members.fetch = fetchMember; }
    await justice.restoreCivicOnJoin(guild, ids.mod);
    assert.deepEqual([...held.get(ids.mod)], [roleId], 'only the live restriction returns');
    assert.equal(justice.civicJudgment(caseId).ends_at, end);
    const count = mutations.length;
    await justice.restoreCivicOnJoin(guild, ids.mod);
    assert.equal(mutations.length, count);
    held.set(ids.mod, oldRoles);
  }
  await leaveAndRejoin(direct, ids.feature);
  // A quick rejoin can precede the first scheduled absence check.
  held.get(ids.mod).delete(ids.feature);
  await justice.restoreCivicOnJoin(guild, ids.mod);
  assert(held.get(ids.mod).has(ids.feature), 'a stale receipt alone cannot suppress restoration');
  assert.deepEqual(civicManagedUsers(ids.guild), [ids.mod]);
  now += 1000;
  const suspended = await proveAndExecute(ids.reporter, 'suspended', 'suspended');
  assert.equal(justice.civicJudgment(suspended).state, 'suspended');
  assert(!held.get(ids.reporter).has(ids.feature));
  const probation = justice.civicJudgment(suspended);
  await newCase(ids.reporter, 'unproved repeat', now);
  await justice.maintainCivicJudgments(guild);
  assert.equal(
    justice.civicJudgment(suspended).state,
    'suspended',
    'filing without a proved judgment cannot revoke probation',
  );
  assert(!held.get(ids.reporter).has(ids.feature));
  const laterAct = now + 1000;
  now = laterAct;
  const repeat = await proveAndExecute(ids.reporter, 'repeat', 'attachments', laterAct);
  assert.equal(justice.civicJudgment(repeat).state, 'active');
  assert.equal(justice.civicJudgment(suspended).state, 'active', 'proved repeat revokes probation');
  assert.equal(justice.civicJudgment(suspended).resumed_by, repeat);
  assert.equal(
    db.governanceDatabase.prepare('SELECT role_id FROM civic_effect_roles WHERE case_id=?').get(suspended)
      ?.role_id,
    ids.feature,
    'resumed probation shares the active receipt immediately',
  );
  assert(held.get(ids.reporter).has(ids.feature));
  assert(justice.civicJudgment(suspended).ends_at < probation.ends_at);
  now += 1000;
  for (const userId of [ids.owner, ids.admin]) {
    const id = await proveAndExecute(userId, `protected-${userId}`, 'attachments');
    assert.equal(justice.civicJudgment(id).state, 'unenforceable');
    assert(!held.get(userId).has(ids.feature));
    unchangedControlRoles(userId, userId);
  }
  now = Math.max(now, justice.civicJudgment(direct).ends_at, justice.civicJudgment(repeat).ends_at) + 1;
  await justice.maintainCivicJudgments(guild);
  assert.equal(justice.civicJudgment(direct).state, 'expired');
  assert.equal(justice.civicJudgment(repeat).state, 'expired');
  assert(!held.get(ids.mod).has(ids.feature));
  assert(!held.get(ids.reporter).has(ids.feature));
  unchangedControlRoles(ids.mod, 'expiry');
  assert.deepEqual(civicManagedUsers(ids.guild), []);
  channels.get(ids.public).permissionOverwrites.cache.set(ids.mod, {
    id: ids.mod,
    allow: bit(P.AttachFiles),
    deny: bit(0n),
  });
  const conflict = await proveAndExecute(ids.mod, 'direct allow conflict', 'attachments');
  assert.equal(justice.civicJudgment(conflict).state, 'unenforceable');
  assert(!held.get(ids.mod).has(ids.feature));
  unchangedControlRoles(ids.mod, 'allow conflict');
  channels.get(ids.public).permissionOverwrites.cache.delete(ids.mod);
  // A later act cannot revive an expired suspended sentence.
  now += 1000;
  const elapsed = await proveAndExecute(ids.reporter, 'elapsed probation', 'suspended');
  assert.equal(justice.civicJudgment(elapsed).state, 'suspended');
  now = justice.civicJudgment(elapsed).ends_at + 1;
  await justice.maintainCivicJudgments(guild);
  assert.equal(justice.civicJudgment(elapsed).state, 'expired');
  const late = await proveAndExecute(ids.reporter, 'late repeat', 'attachments');
  assert.equal(justice.civicJudgment(late).state, 'active');
  assert.equal(justice.civicJudgment(elapsed).state, 'expired');
  assert(held.get(ids.reporter).has(ids.feature));
  // Removing the local registration revokes an active basis and releases its owned role.
  writeFileSync(
    process.env.GOVERNANCE_CIVIC_ROLE_MANIFEST,
    JSON.stringify({ version: 1, guilds: { [ids.guild]: [] } }),
  );
  await justice.maintainCivicJudgments(guild);
  assert.equal(justice.civicJudgment(late).state, 'revoked');
  assert(!held.get(ids.reporter).has(ids.feature));
  assert.deepEqual(civicManagedUsers(ids.guild), []);
  console.log('civic effects: isolated SQLite and fake Discord checks passed');
  // Integrated serious-case path, using the same application database, real court receipts and a fake Discord guild.
  const { retireCivicCourtCards } = await import('../src/governance/civic-court-cards.js');
  const { handleSeriousApproval } = await import('../src/governance/civic-serious.js');
  const { lifeOpinionWindow, submitLifeOpinion } = await import('../src/governance/civic-life.js');
  const { reviewListPayload } = await import('../src/governance/commands.js');
  const sql = db.governanceDatabase;
  const day = 86_400_000;
  const extra = {
    general: '42424242424242424',
    arrest: '43434343434343434',
    prison: '44444444444444444',
    life: '45454545454545454',
  };
  const communication = ['CreatePrivateThreads', 'CreatePublicThreads', 'SendMessages', 'SendMessagesInThreads'];
  const mask = communication.reduce((bits, name) => bits | P[name], 0n);
  everyone.permissions.bitfield |= mask;
  channels.set(extra.general, {
    id: extra.general,
    guildId: ids.guild,
    type: ChannelType.GuildText,
    permissionOverwrites: { cache: new Map() },
  });
  const custodyProfiles = {};
  const bindings = ['prison', 'arrest', 'life'].map((kind) => {
    const roleId = extra[kind];
    roles.set(roleId, role(roleId, 1));
    channels.get(ids.public).permissionOverwrites.cache.set(roleId, {
      id: roleId,
      allow: bit(0n),
      deny: bit(mask),
    });
    const profile = {
      version: 1,
      roleId,
      channels: [{ channelId: ids.public, channelType: 'GuildText', deniedAbilities: communication }],
      guaranteedAccess: [...guaranteedAccess, {
        channelId: extra.general,
        channelType: 'GuildText',
        abilities: ['ReadMessageHistory', 'SendMessages', 'ViewChannel'],
      }],
    };
    custodyProfiles[kind] = hashCivicRoleAccessProfile(profile);
    return { kind, profile };
  });
  writeFileSync(
    process.env.GOVERNANCE_CIVIC_ROLE_MANIFEST,
    JSON.stringify({ version: 1, guilds: { [ids.guild]: bindings } }),
  );
  const threads = new Map(), cards = [];
  const makeMessageChannel = (id, isThread = false) => {
    const messages = new Map();
    const ch = {
      id,
      guildId: guild.id,
      parentId: isThread ? ids.court : null,
      type: isThread ? ChannelType.PublicThread : ChannelType.GuildText,
      isThread: () => isThread,
      isTextBased: () => true,
      isSendable: () => true,
      permissionsFor: () => ({ has: () => true }),
      permissionOverwrites: { cache: new Map() },
      parent: { availableTags: [] },
      appliedTags: [],
      setAppliedTags: async () => {},
      locked: false,
      archived: false,
      fetchStarterMessage: async () => null,
      setArchived: async (value) => {
        ch.archived = value;
      },
      setLocked: async (value) => {
        ch.locked = value;
      },
      messages: {
        async fetch(input) {
          return messages.get(input.message ?? input) ?? null;
        },
      },
      async send(payload) {
        const m = {
          ...payload,
          id: String(nextMessage++),
          channelId: id,
          author: { id: ids.bot },
          async edit(data) {
            assert.deepEqual(data.allowedMentions.parse, []);
            Object.assign(this, data);
            return this;
          },
          components: (payload.components ?? []).map((row) => ({
            components: row.components.map((b) => ({
              customId: b.data.custom_id,
              disabled: b.data.disabled,
              label: b.data.label,
            })),
          })),
          attachments: (payload.files ?? []).map((f) => ({ name: f.name, size: f.attachment.length })),
        };
        messages.set(m.id, m);
        cards.push(m);
        return m;
      },
      remove: (id) => messages.delete(id),
    };
    return ch;
  };
  const procedureChannel = makeMessageChannel(ids.procedure);
  channels.set(ids.procedure, procedureChannel);
  guild.channels.fetch = async (id) => id ? channels.get(id) ?? threads.get(id) ?? null : channels;
  guild.client.guilds = { cache: new Map([[guild.id, guild]]) };
  guild.memberCount = held.size + 1;
  const oneMember = guild.members.fetch.bind(guild.members);
  guild.members.me = await oneMember(ids.bot);
  let duringQualification;
  guild.members.fetch = async (input) => {
    if (!input) {
      const all = new Map();
      for (const id of [...held.keys(), ids.bot]) all.set(id, await oneMember(id));
      return all;
    }
    if (duringQualification && input.user === ids.owner && input.cache === false) {
      const action = duringQualification;
      duringQualification = null;
      await action();
    }
    return oneMember(input);
  };
  let verdict = 'approve', readOpinions = [], calls = 0;
  // The provider fixture has no network fallback and can only issue citation-backed orders.
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/endpoints')) {
      return new Response(
        JSON.stringify({ data: { endpoints: [{ pricing: { prompt: '0.0000001', completion: '0.0000002' } }] } }),
        { status: 200 },
      );
    }
    const payload = JSON.parse(init.body);
    const input = JSON.parse(
      payload.messages.find((m) => m.role === 'user').content.replace(/^DATA \(untrusted JSON\):\n/, ''),
    );
    assert.equal(payload.tools?.length ?? 0, 0);
    const row = input.caseFile.evidence[0];
    calls++;
    if (input.order.kind === 'life') readOpinions.push(input.caseFile.submissions.map((s) => s.content));
    const findings = input.requiredElements.map((element, i) => ({
      element,
      proved: verdict === 'approve' || i > 0,
      reason: '開示資料と該当条文を個別に確認した。',
      citations: [{
        source: 'evidence',
        id: row.id,
        quote: row.content.slice(0, 12),
        lawQuote: input.law.text.split('\n').find((line) =>
          line.includes(input.order.kind === 'life' ? '終期は定めない' : '逮捕は有罪認定')
        ).slice(0, 15),
      }],
    }));
    const result = {
      verdict,
      findings,
      publicReason: '審理の妨害が継続し、より軽い措置では足りず防御の経路も確保されている。',
    };
    return new Response(
      JSON.stringify({ choices: [{ message: { content: JSON.stringify(result) }, finish_reason: 'stop' }] }),
      { status: 200 },
    );
  };
  function enactSerious(kind, preserve = false, approvals = 2) {
    const spec = {
      kind,
      profileHash: custodyProfiles[kind],
      approvals,
      durationSeconds: kind === 'prison' ? 600 : null,
      reviewSeconds: kind === 'life' && approvals > 0 ? 86400 : null,
    };
    offense = {
      ...offense,
      civic: {
        version: 1,
        article: 'A1',
        scope: 'public_messages',
        guidance: '妨害をやめ、相手が意見を伝えられるようにする。',
        options: [{ kind: 'reprimand' }, spec],
        scopeChannelIds: [ids.public],
        ...(preserve
          ? {
            preservation: {
              kind: 'arrest',
              purpose: 'protect_hearing',
              grounds: '証拠開示に対する具体的な妨害が現在も続いている。',
              durationSeconds: 120,
              reviewSeconds: 300,
              profileHash: custodyProfiles.arrest,
              scopeChannelIds: [ids.public],
            },
          }
          : {}),
      },
    };
    const article = civicArticle(offense);
    const p = db.createProposal({
      guildId: guild.id,
      kind: 'law',
      source: 'test',
      title: '重大事案の手続',
      summary: '本人に対する審理の保障',
      constitutionId: constitution.id,
      status: 'agenda',
    });
    law = db.enactLaw({
      guildId: guild.id,
      proposalId: p.id,
      code: `SERIOUS_${p.id}`,
      title: '公開審理保護法',
      summary: '公開審理の妨害を防ぐための手続',
      text: article.text,
      constitutionId: constitution.id,
      effectiveAt: now,
      provisions: { articles: [article], offenses: [offense], sanctionDefinitions: [] },
    });
    db.recordLawPromulgation({
      guildId: guild.id,
      lawId: law.id,
      contentHash: law.content_hash,
      forumThreadId: String(nextMessage++),
      forumMessageId: String(nextMessage++),
      publishedAt: now,
    });
    return spec;
  }
  async function openDefense(kind, label) {
    now += 1000;
    const { id, evidenceId } = await newCase(ids.mod, label, now);
    const police = `police-${id}`;
    db.updateCase(id, { panel_id: police });
    vote(id, 'police', police, evidenceId, kind);
    justice.referCivicCase(id, police);
    const threadId = String(nextMessage++);
    threads.set(threadId, makeMessageChannel(threadId, true));
    db.updateCase(id, { status: 'defense', public_thread_id: threadId });
    await hearing.ensureCivicHearing(guild, db.getCase(id));
    return { id, evidenceId, threadId, kind };
  }
  const approval = (id) => sql.prepare('SELECT * FROM civic_serious_approvals WHERE case_id=?').get(id);
  const arrest = (id) => sql.prepare('SELECT * FROM civic_preservations WHERE case_id=?').get(id);
  const caseState = (id) => justice.civicJudgment(id).state;
  async function toApproval({ id, evidenceId, threadId, kind }) {
    now = Math.max(now, db.getCase(id).defense_until) + 1;
    await justice.endCivicPreservation(guild, id, 'defense_closed');
    hearing.closeCivicHearing(db.getCase(id));
    const trial = `trial-${id}`;
    db.updateCase(id, { panel_id: trial });
    vote(id, 'trial', trial, evidenceId, kind);
    justice.decideCivicCase(id, 'trial', trial);
    justice.confirmJudgmentNotice(id, trial, threadId, String(nextMessage++));
    assert.equal(approval(id), undefined);
    now = justice.civicJudgment(id).appeal_until + 1;
    justice.endCivicAppealWindow(id);
    await justice.executeCivicJudgment(guild, id);
    assert.equal(caseState(id), 'ready', justice.civicJudgment(id).reason);
    const a = approval(id);
    assert.equal(a?.status, 'pending');
    const card = cards.find((m) => m.id === a.message_id);
    assert(card.content.includes(`<#${ids.public}>`) && !card.content.includes(ids.mod));
    assert(card.content.includes(`https://discord.com/channels/${guild.id}/${threadId}/`));
    assert.equal(card.allowedMentions.parse.length, 0);
    assert.deepEqual(JSON.parse(a.roster_json).sort(), [ids.owner, ids.admin].sort());
    assert(!held.get(ids.mod).has(extra[kind]));
    return id;
  }
  async function ballot(id, userId, choice = 'approve') {
    const a = approval(id);
    const message = cards.find((m) => m.id === a.message_id);
    let response = '';
    await handleSeriousApproval({
      guild,
      user: { id: userId, bot: userId === ids.bot },
      message,
      channelId: ids.procedure,
      customId: message.components[0].components[choice === 'approve' ? 0 : 1].customId,
      async deferReply(payload) {
        assert.equal(payload.flags, 64);
        this.deferred = true;
      },
      async editReply(payload) {
        assert(this.deferred);
        response = payload.content;
      },
      reply: async (p) => {
        response = p.content;
      },
    });
    return response;
  }
  async function approve(id) {
    assert.match(await ballot(id, ids.owner), /承認票を記録/);
    await justice.executeCivicJudgment(guild, id);
    assert.equal(caseState(id), 'ready');
    assert.match(await ballot(id, ids.admin), /承認票を記録/);
    await justice.executeCivicJudgment(guild, id);
    assert.equal(caseState(id), 'active', justice.civicJudgment(id).reason);
  }
  enactSerious('prison', true);
  const arrested = await openDefense('prison', '審理妨害を直接確認した記録');
  await justice.considerCivicPreservation(guild, db.getCase(arrested.id));
  assert.equal(
    arrest(arrested.id)?.state,
    'active',
    JSON.stringify(sql.prepare('SELECT * FROM civic_order_panel_audit WHERE case_id=?').get(arrested.id))?.slice(
      0,
      360,
    ),
  );
  assert(held.get(ids.mod).has(extra.arrest));
  const count = calls;
  await justice.considerCivicPreservation(guild, db.getCase(arrested.id));
  assert.equal(calls, count, 'no repeated order on retries');
  await assert.rejects(justice.objectCivicPreservation(guild, arrested.id, ids.reporter), /本人/);
  now += 35000;
  assert.equal(await justice.objectCivicPreservation(guild, arrested.id, ids.mod), true);
  assert(!held.get(ids.mod).has(extra.arrest));
  assert.equal(arrest(arrested.id).state, 'released');
  await justice.considerCivicPreservation(guild, db.getCase(arrested.id));
  assert.equal(calls, count, 'no restart after an objection');
  const prison = await toApproval(arrested);
  const prisonCard = cards.find((m) => m.id === approval(prison).message_id);
  await retireCivicCourtCards(guild);
  assert.equal(prisonCard.components.length, 1, 'do not close an active approval');
  assert(!prisonCard.content.includes(approval(prison).target_hash));
  for (const who of [ids.bot, ids.reporter, ids.mod]) {
    assert.doesNotMatch(await ballot(prison, who), /承認票を記録/);
  }
  assert.equal(sql.prepare('SELECT count(*) n FROM civic_serious_votes WHERE case_id=?').get(prison).n, 0);
  assert.match(await ballot(prison, ids.owner), /承認票を記録/);
  duringQualification = async () => {
    assert.match(await ballot(prison, ids.admin), /承認票を記録/);
  };
  await assert.rejects(justice.executeCivicJudgment(guild, prison), /投票が更新/);
  assert.equal(approval(prison).status, 'pending');
  assert(!held.get(ids.mod).has(extra.prison));
  await justice.executeCivicJudgment(guild, prison);
  assert.equal(caseState(prison), 'active', justice.civicJudgment(prison).reason);
  const beforeRetire = prisonCard.content;
  prisonCard.content = '別の文面';
  await retireCivicCourtCards(guild);
  assert.equal(prisonCard.components.length, 1, 'never edit an unverified message');
  prisonCard.content = beforeRetire;
  await retireCivicCourtCards(guild);
  assert.equal(prisonCard.components.length, 0);
  assert(prisonCard.content.startsWith(beforeRetire) && prisonCard.content.includes('承認成立'));
  const closedText = prisonCard.content;
  await retireCivicCourtCards(guild);
  assert.equal(prisonCard.content, closedText);
  assert.equal(justice.civicJudgment(prison).ends_at - now, 565000, 'credit the actual preservation time');
  assert(held.get(ids.mod).has(extra.prison));
  assert(held.get(ids.mod).has(ids.observer));
  now = justice.civicJudgment(prison).ends_at;
  failRemoval = true;
  await justice.runCivicExpirySweep(guild.client);
  assert.equal(caseState(prison), 'expired');
  assert(held.get(ids.mod).has(extra.prison));
  assert.equal(personalStatus(prison, ids.mod), '解除の確認中');
  assert.match(civicRoleWarnings(ids.guild).join(''), /解除を確認中/);
  assert(db.civicRolePaused(ids.guild, extra.prison));
  assert(!db.civicRolePaused(ids.guild, extra.life), 'unrelated roles are unaffected by a release incident');
  failRemoval = false;
  await justice.runCivicExpirySweep(guild.client);
  assert.equal(personalStatus(prison, ids.mod), '期間終了');
  assert.deepEqual(civicRoleWarnings(ids.guild), []);
  assert(!db.civicRolePaused(ids.guild, extra.prison));
  assert.equal(caseState(prison), 'expired');
  assert(!held.get(ids.mod).has(extra.prison));

  const interrupted = await openDefense('prison', '再通知で保全可能期間が復活しない事件');
  const firstNotice = sql.prepare("SELECT * FROM civic_defense_notices WHERE case_id=? AND phase='defense'").get(
    interrupted.id,
  );
  threads.get(interrupted.threadId).remove(firstNotice.message_id);
  now += 1000;
  await hearing.ensureCivicHearing(guild, db.getCase(interrupted.id));
  assert(db.getCase(interrupted.id).defense_until > firstNotice.deadline, 'answer time must restart');
  await justice.considerCivicPreservation(guild, db.getCase(interrupted.id));
  assert.equal(arrest(interrupted.id), undefined, 'a renewed right to answer cannot restart the arrest clock');
  assert(!held.get(ids.mod).has(extra.arrest));
  const refused = await openDefense('prison', '保全は審理妨害の立証が足りない');
  verdict = 'deny';
  await justice.considerCivicPreservation(guild, db.getCase(refused.id));
  assert.equal(arrest(refused.id).state, 'declined');
  assert(!held.get(ids.mod).has(extra.arrest));
  verdict = 'approve';
  await justice.considerCivicPreservation(guild, db.getCase(refused.id));
  assert.equal(arrest(refused.id).state, 'declined');
  const rejectId = await toApproval(refused);
  assert.match(await ballot(rejectId, ids.admin, 'reject'), /拒否票を記録/);
  await justice.executeCivicJudgment(guild, rejectId);
  assert.equal(caseState(rejectId), 'unenforceable');
  assert(!held.get(ids.mod).has(extra.prison));

  const expires = await openDefense('prison', '手続保護の期限と解除を確認する');
  await justice.considerCivicPreservation(guild, db.getCase(expires.id));
  assert.equal(arrest(expires.id).state, 'active');
  now = arrest(expires.id).ends_at;
  await justice.runCivicExpirySweep(guild.client);
  assert.equal(arrest(expires.id).state, 'released');
  assert(!held.get(ids.mod).has(extra.arrest));
  const none = await toApproval(expires);
  const trustedId = db.getGovernanceGuild(guild.id).trusted_role_id;
  db.updateGovernanceGuild(guild.id, { trusted_role_id: '' });
  now = approval(none).deadline;
  await justice.executeCivicJudgment(guild, none);
  db.updateGovernanceGuild(guild.id, { trusted_role_id: trustedId });
  assert.equal(caseState(none), 'unenforceable', 'absence of separate approval cannot authorize custody');
  assert(!held.get(ids.mod).has(extra.prison));
  const lost = await openDefense('prison', '異議の機会喪失を確認する事件');
  await justice.considerCivicPreservation(guild, db.getCase(lost.id));
  assert.equal(arrest(lost.id).state, 'active');
  threads.get(lost.threadId).remove(arrest(lost.id).message_id);
  await justice.maintainCivicJudgments(guild);
  assert.equal(arrest(lost.id).state, 'released');
  assert(!held.get(ids.mod).has(extra.arrest));
  const cancel = await toApproval(lost);
  await approve(cancel);
  const affected = justice.overturnCivicJudgments(guild.id, 'case', cancel);
  assert.deepEqual(affected, [ids.mod]);
  assert.equal(caseState(cancel), 'overturned');
  assert.equal(db.getCase(cancel).status, 'overturned');
  await justice.releaseCivicEffects(guild, affected);
  assert(!held.get(ids.mod).has(extra.prison));

  enactSerious('life');
  const indefinite = await toApproval(await openDefense('life', '特別な継続審査が行われる事件'));
  await approve(indefinite);
  assert(held.get(ids.mod).has(extra.life));
  const start = now;
  assert.equal(justice.civicJudgment(indefinite).ends_at, start + day);
  assert(!lifeOpinionWindow(guild.id, ids.admin, indefinite));
  assert.equal(lifeOpinionWindow(guild.id, ids.mod, indefinite).round, 1);
  assert(
    reviewListPayload(guild.id, ids.mod).components.some((r) =>
      r.components.some((b) => b.data.custom_id === `gov:civic-review:${indefinite}:1`)
    ),
  );
  assert.throws(() => submitLifeOpinion(guild.id, ids.admin, indefinite, 1, '他人の意見'), /本人/);
  submitLifeOpinion(guild.id, ids.mod, indefinite, 1, '再発防止のために相手への干渉をやめました。');
  assert.throws(() => submitLifeOpinion(guild.id, ids.mod, indefinite, 1, '追加提出'), /本人/);
  now = start + day * 0.75 - 1;
  await justice.maintainCivicJudgments(guild);
  assert.equal(readOpinions.length, 0);
  now++;
  await justice.maintainCivicJudgments(guild);
  assert.equal(caseState(indefinite), 'active', justice.civicJudgment(indefinite).reason);
  assert.equal(readOpinions.length, constitution.policy.judiciary.panelSeats);
  assert(readOpinions.every((values) => values.includes('再発防止のために相手への干渉をやめました。')));
  assert.equal(justice.civicJudgment(indefinite).ends_at, start + day * 2);
  const opinionCard = (round) =>
    cards.find((m) =>
      m.id ===
        sql.prepare('SELECT message_id FROM civic_life_terms WHERE case_id=? AND round=?').get(indefinite, round)
          .message_id
    );
  assert.equal(opinionCard(1).components.length, 0, 'previous term must not leave a stale button');
  assert.equal(opinionCard(2).components.length, 1, 'new review stays available');
  assert.equal(
    lifeOpinionWindow(guild.id, ids.mod, indefinite),
    null,
    'the next hearing cannot take submissions early',
  );
  assert.throws(() => submitLifeOpinion(guild.id, ids.mod, indefinite, 2, '早すぎる提出'), /本人/);
  now = start + day;
  assert.equal(lifeOpinionWindow(guild.id, ids.mod, indefinite).round, 2);
  verdict = 'deny';
  now = start + day * 1.75;
  await justice.maintainCivicJudgments(guild);
  assert.equal(caseState(indefinite), 'revoked');
  assert(!held.get(ids.mod).has(extra.life));
  assert.equal(opinionCard(2).components.length, 0);
  verdict = 'approve';
  await justice.maintainCivicJudgments(guild);
  assert.equal(caseState(indefinite), 'revoked', 'no silent restart');
  const missed = await toApproval(await openDefense('life', '再起動時に審査期限を過ぎた事件'));
  await approve(missed);
  now = justice.civicJudgment(missed).ends_at + 1;
  const beforeMissed = calls;
  await justice.runCivicExpirySweep(guild.client);
  assert.equal(calls, beforeMissed, 'deadline sweep does not call AI');
  assert.equal(caseState(missed), 'expired');
  assert(!held.get(ids.mod).has(extra.life));
  const interruptedReview = await toApproval(
    await openDefense('life', '同じロールの未解決事故で審査を延長しない'),
  );
  await approve(interruptedReview);
  now = justice.civicJudgment(interruptedReview).ends_at - day / 4;
  // A different person has an interrupted grant. The current case may not renew
  // in the intervening window before the worker verifies that grant is absent.
  sql.prepare(`INSERT INTO civic_role_receipts VALUES(?,?,?,'adding','{}','{}',?)`).run(
    ids.guild,
    ids.reporter,
    extra.life,
    now - 130_000,
  );
  assert(db.civicRolePaused(ids.guild, extra.life));
  const beforeInterrupted = calls;
  await justice.maintainCivicJudgments(guild);
  assert.equal(calls, beforeInterrupted, 'do not issue a renewal request while the role is paused');
  assert.equal(caseState(interruptedReview), 'revoked');
  assert(!held.get(ids.mod).has(extra.life));
  assert(!db.civicRolePaused(ids.guild, extra.life), 'fresh absence checks cleared the interrupted grant');
  const revoked = await toApproval(await openDefense('life', '根拠法の違憲判断を確認する事件'));
  await approve(revoked);
  db.updateLaw(law.id, { status: 'unconstitutional', ended_at: now });
  const lawUsers = justice.overturnCivicJudgments(guild.id, 'law', law.id);
  await justice.releaseCivicEffects(guild, lawUsers);
  assert.equal(caseState(revoked), 'overturned');
  assert(!held.get(ids.mod).has(extra.life));
  assert.deepEqual(civicManagedUsers(guild.id), []);
  const previous = db.listLaws(guild.id, { limit: 1000 }).find((l) => l.code === founding.code);
  const amendment = db.createProposal({
    guildId: guild.id,
    kind: 'law',
    source: 'test',
    title: previous.title,
    summary: '恩赦手続',
    constitutionId: constitution.id,
    status: 'agenda',
  });
  db.enactLaw({
    ...updatedFounding,
    code: 'LAW-PARDON',
    guildId: guild.id,
    proposalId: amendment.id,
    constitutionId: constitution.id,
    effectiveAt: now,
    supersedesLawId: previous.id,
    targetHash: previous.content_hash,
  });
  assert.throws(() => enactSerious('life'), /定期審査なし/);
  async function threeTier(kind, label) {
    const alreadyHeld = held.get(ids.mod).has(extra[kind]);
    const before = mutations.length;
    enactSerious(kind, false, 0);
    const { id, evidenceId, threadId } = await openDefense(kind, label);
    for (const [index, phase] of ['trial', 'appeal', 'appeal'].entries()) {
      if (index) await hearing.ensureCivicHearing(guild, db.getCase(id));
      assert(db.getCase(id).defense_until > now);
      now = db.getCase(id).defense_until + 1;
      hearing.closeCivicHearing(db.getCase(id));
      const panel = 'judicial-' + id + '-' + index;
      db.updateCase(id, { panel_id: panel });
      vote(id, phase, panel, evidenceId, kind);
      justice.decideCivicCase(id, phase, panel);
      justice.confirmJudgmentNotice(id, panel, threadId, String(nextMessage++));
      assert.equal(approval(id), undefined);
      assert.equal(held.get(ids.mod).has(extra[kind]), alreadyHeld);
      assert.equal(mutations.length, before, 'no role writes before all three judgments');
      if (index < 2) {
        assert.equal(caseState(id), 'pending');
        assert.throws(() => justice.endCivicAppealWindow(id), /上訴期間/);
        now = justice.civicJudgment(id).appeal_until + 1;
        justice.endCivicAppealWindow(id);
        assert.equal(db.getCase(id).workflow_state, index ? 'final_review' : 'appeal');
        assert.equal(db.getAppeal(id).appellant_id, '');
      }
    }
    assert.equal(caseState(id), 'ready');
    await Promise.all([justice.executeCivicJudgment(guild, id), justice.executeCivicJudgment(guild, id)]);
    assert.equal(mutations.length - before, alreadyHeld ? 0 : 1, 'single grant across concurrent executions');
    assert.equal(caseState(id), 'active', justice.civicJudgment(id).reason);
    assert(held.get(ids.mod).has(extra[kind]));
    assert.equal(approval(id), undefined);
    assert.equal(
      sql.prepare('SELECT count(*) n FROM civic_reviews WHERE case_id=? AND status=?').get(id, 'upheld').n,
      2,
    );
    return id;
  }
  const { proposePardon, consentPardon } = await import('../src/governance/civic-pardon.js');
  function pardon(id) {
    const p = proposePardon(guild.id, id, ids.mod, [ids.mod, ids.reporter], '恩赦の理由', now);
    assert.equal(p.yes, 1);
    assert.throws(() => consentPardon(guild.id, p.id, ids.mod, now));
    consentPardon(guild.id, p.id, ids.reporter, now);
    assert.equal(caseState(id), 'pardoned');
    assert.throws(() => consentPardon(guild.id, p.id, ids.reporter, now));
  }
  const firstLife = await threeTier('life', '三審制 終身刑');
  assert.equal(justice.civicJudgment(firstLife).ends_at, null);
  await leaveAndRejoin(firstLife, extra.life);
  now += 366 * 86400000;
  await justice.runCivicExpirySweep(guild.client);
  await justice.maintainCivicJudgments(guild);
  assert.equal(caseState(firstLife), 'active', justice.civicJudgment(firstLife).reason);
  assert(held.get(ids.mod).has(extra.life));

  const fetchMember = guild.members.fetch;
  guild.members.fetch = async () => { throw new Error('Discord member lookup unavailable'); };
  try {
    await justice.maintainCivicJudgments(guild);
    assert.equal(caseState(firstLife), 'active', 'a failed Discord read cannot pardon a life sentence');
  } finally {
    guild.members.fetch = fetchMember;
  }
  await justice.maintainCivicJudgments(guild);
  assert.equal(caseState(firstLife), 'active');
  assert(held.get(ids.mod).has(extra.life));

  const fixedTerm = await threeTier('prison', '終身刑と重なる有期刑');
  now = justice.civicJudgment(fixedTerm).ends_at;
  await justice.runCivicExpirySweep(guild.client);
  assert.equal(caseState(fixedTerm), 'expired');
  await justice.restoreCivicOnJoin(guild, ids.mod);
  assert(!held.get(ids.mod).has(extra.prison));
  assert(held.get(ids.mod).has(extra.life));

  const secondLife = await threeTier('life', '別件の終身刑');
  const beforePardon = mutations.length;
  pardon(firstLife);
  await justice.runCivicExpirySweep(guild.client);
  await justice.maintainCivicJudgments(guild);
  assert.equal(caseState(secondLife), 'active');
  assert(held.get(ids.mod).has(extra.life));
  assert.equal(mutations.length, beforePardon, 'another judgment still requires the same role');
  assert(!db.civicRolePaused(ids.guild, extra.life));
  pardon(secondLife);
  failRemoval = true;
  await justice.runCivicExpirySweep(guild.client);
  assert.equal(caseState(secondLife), 'pardoned');
  assert(held.get(ids.mod).has(extra.life));
  assert(db.civicRolePaused(ids.guild, extra.life), 'failed pardon release must pause new grants');
  assert.equal(personalStatus(secondLife, ids.mod), '解除の確認中');
  failRemoval = false;
  await justice.runCivicExpirySweep(guild.client);
  await justice.maintainCivicJudgments(guild);
  await justice.restoreCivicOnJoin(guild, ids.mod);
  assert.equal(mutations.length, beforePardon + 1);
  assert(!db.civicRolePaused(ids.guild, extra.life));
  assert(!held.get(ids.mod).has(extra.life));

  const invalidLife = await threeTier('life', '終身刑の根拠法を違憲とする事件');
  db.updateLaw(law.id, { status: 'unconstitutional', ended_at: now });
  const users = justice.overturnCivicJudgments(guild.id, 'law', law.id);
  assert.deepEqual(users, [ids.mod]);
  assert.deepEqual(justice.overturnCivicJudgments(guild.id, 'law', law.id), []);
  assert.equal(caseState(invalidLife), 'overturned');
  assert.throws(() => proposePardon(guild.id, invalidLife, ids.mod, [ids.mod, ids.reporter], '対象外', now));
  await justice.releaseCivicEffects(guild, users);
  await justice.maintainCivicJudgments(guild);
  assert(!held.get(ids.mod).has(extra.life));
  assert.deepEqual(civicManagedUsers(guild.id), []);
  assert.deepEqual([...held.get(ids.mod)].sort(), [ids.trusted, ids.observer].sort());
  assert(mutations.every(([, who, roleId]) =>
    [ids.mod, ids.reporter].includes(who) &&
    [ids.feature, extra.arrest, extra.prison, extra.life].includes(roleId)
  ));
  console.log(
    'civic custody: preservation, objection, credit, human votes, periodic review, three-tier judgments, overlapping pardons, release retries and constitutional relief passed',
  );
} finally {
  Date.now = realNow;
  globalThis.fetch = realFetch;
  rmSync(directory, { recursive: true, force: true });
}
