import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// This fixture owns its database and clock. Run with TMPDIR=/root/dev/tmp.
const directory = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'sakana-civic-trial-'));
process.env.DATABASE_PATH = join(directory, 'governance.sqlite');
process.env.ARCHIVE_DB_PATH = join(directory, 'archive.sqlite');
process.env.OPENROUTER_API_KEY = 'check';
process.env.MEMORY_EMBEDDINGS = '0';
process.env.GOVERNANCE_MAX_CONCURRENT = '3';

const realNow = Date.now;
const realFetch = globalThis.fetch;
const ORIGIN = Date.UTC(2027, 0, 1, 12, 0, 0);
let now = ORIGIN;
Date.now = () => now;

try {
  const { PermissionFlagsBits } = await import('discord.js');
  const { loadBootstrapDocuments } = await import('../src/governance/config.js');
  const { createCivicAdoptionDraft, CIVIC_LIMITS } = await import('../src/governance/civic-policy.js');
  const { civicArticle } = await import('../src/governance/civic-sentencing.js');
  const db = await import('../src/governance/db.js');
  const { fileCriminalCase, advanceCase, appealCase, completeCaseResponse, submitCaseAnswer, addEvidenceToCase } =
    await import('../src/governance/service.js');

  const GUILD = '123456789012345679';
  const OWNER = '123456789012345680';
  const ADMIN = '123456789012345681';
  const MODERATOR = '123456789012345682';
  const REPORTER = '123456789012345683';
  const BOT = '123456789012345684';
  const TRUSTED = '123456789012345685';
  const evidenceMessages = new Map();
  const posts = [];
  const threads = new Map();
  const memberRoleMutations = [];
  let threadNumber = 1;
  let failNotice = '';
  const DAY = 86400000;
  let scenario = { mode: 'responsible', phase: null };

  const makeMember = (id, roleIds = []) => ({
    id,
    user: { id, bot: id === BOT, system: false },
    roles: {
      cache: new Map(roleIds.map((roleId) => [roleId, {}])),
      add: async (roleId) => memberRoleMutations.push(['add', id, roleId]),
      remove: async (roleId) => memberRoleMutations.push(['remove', id, roleId]),
    },
    permissions: { has: (permission) => id === ADMIN && permission === PermissionFlagsBits.Administrator },
    send: async () => {},
    timeout: async () => {},
    moderatable: true,
    kickable: true,
    bannable: true,
  });
  const members = new Map([
    [BOT, makeMember(BOT)],
    [OWNER, makeMember(OWNER, [TRUSTED])],
    [ADMIN, makeMember(ADMIN, [TRUSTED])],
    [MODERATOR, makeMember(MODERATOR, [TRUSTED])],
    [REPORTER, makeMember(REPORTER)],
  ]);
  const publicChannel = {
    id: '123456789012345690',
    name: 'public',
    type: 0,
    isTextBased: () => true,
    isThread: () => false,
    permissionsFor: () => ({
      has: (permission) =>
        permission === PermissionFlagsBits.ViewChannel ||
        permission === PermissionFlagsBits.ReadMessageHistory ||
        permission === PermissionFlagsBits.SendMessagesInThreads,
    }),
    messages: { fetch: async (id) => evidenceMessages.get(String(id)) ?? null },
  };
  function makeThread(id) {
    const messages = new Map();
    const thread = {
      id,
      name: `case-${id}`,
      guildId: GUILD,
      parentId: courtForum.id,
      drop: (messageId) => messages.delete(messageId),
      type: 11,
      locked: false,
      archived: false,
      appliedTags: [],
      parent: { availableTags: [] },
      isThread: () => true,
      // The deployed court is read-only. Formal submissions use the buttons.
      permissionsFor: () => ({
        has: (p) => [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory].includes(p),
      }),
      fetchStarterMessage: async () => ({ id: `${id}-starter`, edit: async () => {} }),
      send: async (payload) => {
        if (failNotice && payload.content?.includes(failNotice)) throw new Error('notification outage');
        const message = {
          id: `${id}-m${posts.length + 1}`,
          author: { id: BOT },
          ...payload,
          edit: async () => {},
        };
        message.attachments = Array.from(
          payload.files ?? [],
          (file) => ({ name: file.name, size: file.attachment.length }),
        );
        message.components = (payload.components ?? []).map((r) => ({
          components: r.components.map((b) => ({ customId: b.data.custom_id, disabled: b.data.disabled })),
        }));
        messages.set(message.id, message);
        posts.push({ channelId: id, ...payload });
        return message;
      },
      messages: {
        fetch: async (arg) =>
          typeof arg === 'string'
            ? messages.get(arg) ?? null
            : arg.message
            ? messages.get(arg.message) ?? null
            : new Map(messages),
      },
      setAppliedTags: async (tags) => {
        thread.appliedTags = tags;
      },
      setLocked: async (locked) => {
        thread.locked = locked;
      },
      setArchived: async (archived) => {
        thread.archived = archived;
      },
      setName: async (name) => {
        thread.name = name;
      },
    };
    threads.set(id, thread);
    return thread;
  }
  const procedureMessage = { id: '123456789012345691', content: '手続' };
  const procedureChannel = {
    id: '123456789012345692',
    isTextBased: () => true,
    isThread: () => false,
    permissionsFor: publicChannel.permissionsFor,
    messages: { fetch: async () => procedureMessage },
    threads: { create: async () => makeThread(`procedure-${threadNumber++}`) },
    send: async (payload) => {
      posts.push({ channelId: 'procedure', ...payload });
      return { id: 'proc-post' };
    },
  };
  const courtForum = {
    id: '123456789012345693',
    availableTags: [],
    permissionsFor: publicChannel.permissionsFor,
    threads: { create: async () => makeThread(`court-${threadNumber++}`) },
  };
  const guild = {
    id: GUILD,
    name: 'Civic Trial Test',
    ownerId: OWNER,
    memberCount: members.size,
    client: {
      user: { id: BOT },
      guilds: { cache: new Map(), fetch: async () => guild },
    },
    roles: { everyone: { id: GUILD }, cache: new Map(), fetch: async () => null },
    members: {
      me: members.get(BOT),
      fetchMe: async () => members.get(BOT),
      fetch: async (id) =>
        typeof id === 'string' ? members.get(id) ?? null : id?.user ? members.get(id.user) : members,
    },
    channels: {
      cache: new Map(),
      fetch: async (id) => {
        if (id === publicChannel.id) return publicChannel;
        if (id === procedureChannel.id) return procedureChannel;
        if (id === courtForum.id) return courtForum;
        if (id === '123456789012345694') return procedureChannel;
        return threads.get(id) ?? null;
      },
    },
  };

  const docs = loadBootstrapDocuments({ serverName: 'Civic Trial Test' });
  const civicPolicy = { version: 1, voteMode: 'all', observerRoleId: null, ...CIVIC_LIMITS };
  const foundingLaw = createCivicAdoptionDraft(docs.laws[0], civicPolicy);
  db.bootstrapGovernanceGuild({
    guildId: GUILD,
    enactedBy: OWNER,
    trustedRoleId: TRUSTED,
    enforcementMode: 'live',
    constitution: docs.constitution,
    policy: docs.policy,
    laws: [foundingLaw, ...docs.laws.slice(1)],
    appealRoleId: '123456789012345695',
    judiciaryRoleId: '123456789012345696',
    categoryId: '123456789012345697',
    parliamentForumId: '123456789012345698',
    courtForumId: courtForum.id,
    courtChatChannelId: courtForum.id,
    procedureChannelId: procedureChannel.id,
  });
  db.updateGovernanceGuild(GUILD, { procedure_message_id: procedureMessage.id });

  const offense = {
    code: 'O1',
    title: '公開の会話を妨げる投稿',
    elements: ['本人が公開の会話に妨げとなる投稿をしたこと'],
    sanctions: [],
    civic: {
      version: 1,
      article: 'A1',
      scope: 'public_messages',
      guidance: '投稿前に内容を確認し、会話の目的に沿って書く。',
      options: [{ kind: 'reprimand' }],
    },
  };
  const article = civicArticle(offense);
  const activeConstitution = db.getActiveConstitution(GUILD);
  const proposal = db.createProposal({
    guildId: GUILD,
    kind: 'law',
    source: 'test',
    title: '公開会話の手続試験法',
    summary: '戒告の手続試験',
    constitutionId: activeConstitution.id,
    status: 'agenda',
  });
  const law = db.enactLaw({
    guildId: GUILD,
    proposalId: proposal.id,
    code: 'CIVIC-TRIAL-1',
    title: '公開会話の手続試験法',
    summary: '投稿の審理手続を検証する。',
    text: article.text,
    constitutionId: activeConstitution.id,
    effectiveAt: now,
    provisions: {
      articles: [article],
      offenses: [offense],
      sanctionDefinitions: [],
    },
  });
  db.recordLawPromulgation({
    guildId: GUILD,
    lawId: law.id,
    contentHash: law.content_hash,
    forumThreadId: '123456789012345699',
    forumMessageId: '123456789012345700',
    publishedAt: now,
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
    assert.ok(init?.body, `unexpected fake LLM request to ${url}`);
    const payload = JSON.parse(init.body);
    const instruction = payload.messages?.[0]?.content ?? '';
    if (!instruction.includes('Decide only the charged offense')) {
      throw new Error(`unexpected fake LLM purpose: ${instruction.slice(0, 100)}`);
    }
    const dataMessage = payload.messages.find((entry) => entry.role === 'user')?.content ?? '';
    const data = JSON.parse(dataMessage.replace(/^DATA \(untrusted JSON\):\n/, ''));
    const evidenceIds = data.evidence.map((entry) => entry.id);
    const isAppeal = Boolean(data.case.appealGrounds);
    const verdict = scenario.mode === 'insufficient'
      ? 'insufficient'
      : scenario.mode === 'not_responsible' && isAppeal
      ? 'not_responsible'
      : 'responsible';
    const result = {
      verdict,
      lawId: data.law.id,
      offenseCode: data.chargedOffense.code,
      evidenceIds,
      elementFindings: data.chargedOffense.elements.map((element) => ({
        element,
        proved: verdict === 'responsible',
        evidenceIds,
        reason: '本人の公開投稿を確認した。',
      })),
      reasons: ['公開記録と本人の行為を確認した。'],
      sanction: verdict === 'responsible' ? { type: 'civic', definitionCode: 'reprimand' } : null,
      newRecordIds: [],
    };
    return new Response(
      JSON.stringify({ choices: [{ message: { content: JSON.stringify(result) }, finish_reason: 'stop' }] }),
      { status: 200 },
    );
  };

  async function driveUntil(caseId, wanted, max = 30) {
    for (let attempt = 0; attempt < max; attempt++) {
      const current = db.getCase(caseId);
      if (wanted.includes(current.status)) return current;
      now += 48 * 60 * 60 * 1000;
      await advanceCase(guild, { id: caseId }, now);
    }
    assert.fail(`case ${caseId} did not reach ${wanted.join('|')}; current=${db.getCase(caseId)?.status}`);
  }
  async function fileFor(accusedId, label, auto = false) {
    const id = String(123456789012346000n + BigInt(evidenceMessages.size));
    const timestamp = now;
    const message = {
      id,
      guildId: GUILD,
      channelId: publicChannel.id,
      author: members.get(accusedId).user,
      member: members.get(accusedId),
      content: `${label}: 会話を妨げる投稿`,
      createdTimestamp: timestamp,
      url: `https://discord.com/channels/${GUILD}/${publicChannel.id}/${id}`,
      attachments: new Map(),
    };
    evidenceMessages.set(id, message);
    return fileCriminalCase(guild, { id: REPORTER }, {
      accused: { id: accusedId },
      lawId: law.id,
      offenseCode: offense.code,
      summary: `${label}の公開投稿について確認する`,
      policeEventKey: auto ? 'auto:' + id : 'ai-screen:' + id.padStart(64,'0'),
      official: true, eventId: id,
      evidences: [{
        messageId: id,
        channelId: publicChannel.id,
        authorId: accusedId,
        content: message.content,
        occurredAt: timestamp,
      }],
      attemptReserved: true,
    });
  }
  function assertNoLegacyPenaltyRows() {
    const sanctions = db.governanceDatabase.prepare('SELECT COUNT(*) AS n FROM governance_sanctions').get().n;
    const detentions = db.governanceDatabase.prepare('SELECT COUNT(*) AS n FROM governance_detentions').get().n;
    assert.equal(sanctions, 0, 'civic reprimand must not create a legacy sanction row');
    assert.equal(detentions, 0, 'civic reprimand must not create detention rows');
    assert.deepEqual(memberRoleMutations, [], 'civic procedure must never add or remove roles');
  }
  await assert.rejects(() => fileFor([...members.keys()].find(id=>!members.get(id).user.bot), 'triggerless', true), /自動審査条件/);
  async function finishAppeal(accusedId, label, appealMode = 'responsible') {
    scenario = { mode: 'responsible', phase: null };
    const initial = await fileFor(accusedId, label);
    let current = db.getCase(initial.id);
    if (current.status !== 'defense') current = await driveUntil(current.id, ['defense']);
    assert.equal(current.status, 'defense', `${label}: police refers the case for a public defense`);
    assert.equal(current.accused_id, accusedId);
    assert.ok(current.public_thread_id, `${label}: public court record exists`);
    const policeDecisions = db.listCaseDecisions(current.id, 'police');
    assert.ok(policeDecisions.length > 0, `${label}: police review is recorded`);
    assert.ok(
      policeDecisions.every((decision) => decision.verdict === 'responsible'),
      `${label}: every police seat uses the fake responsible finding`,
    );
    assert.equal(db.getCaseSanction(current.id), null, `${label}: police does not create an old sanction`);
    assert.equal(db.getCaseDetention(current.id), null, `${label}: police does not detain the accused`);
    assert.ok(
      posts.some((post) => post.channelId === current.public_thread_id),
      `${label}: public process record was posted`,
    );

    current = await driveUntil(current.id, ['appeal_window']);
    assert.equal(current.status, 'appeal_window', `${label}: independent trial and response window complete`);
    const trialDecisions = db.listCaseDecisions(current.id, 'trial');
    assert.equal(
      trialDecisions.length,
      db.getActiveConstitution(GUILD).policy.judiciary.panelSeats,
      `${label}: every court seat participates`,
    );
    assert.ok(
      trialDecisions.every((decision) => decision.verdict === 'responsible'),
      `${label}: every trial seat finds responsibility`,
    );
    const judgment = await import('../src/governance/civic-justice.js');
    const trialJudgment = judgment.civicJudgment(current.id);
    assert.ok(trialJudgment, `${label}: civic judgment is persisted`);
    assert.equal(
      trialJudgment.state,
      'pending',
      `${label}: trial decision remains non-executing through the appeal window`,
    );
    assert.equal(db.getCaseSanction(current.id), null);
    assert.equal(db.getCaseDetention(current.id), null);

    scenario = { mode: appealMode, phase: appealMode === 'responsible' ? null : 'appeal' };
    current = await appealCase(
      guild,
      { id: accusedId },
      current.id,
      `${label}: evidence and finding should be reviewed`,
    );
    assert.equal(current.status, 'appeal', `${label}: the accused can lodge an appeal before the cutoff`);
    if (label === 'moderator') {
      current = await driveUntil(current.id, ['appeal_window']);
      assert.equal(current.workflow_state, 'final_window');
      await appealCase(guild, { id: accusedId }, current.id, '上告理由を精査してください');
      scenario = { mode: 'not_responsible', phase: 'appeal' };
      assert.equal(db.getCase(current.id).workflow_state, 'final_review');
    }
    current = await driveUntil(current.id, ['final', 'reprimanded', 'overturned', 'acquitted']);
    const appealDecisions = db.listCaseDecisions(current.id, 'appeal');
    assert.equal(
      appealDecisions.length,
      db.getActiveConstitution(GUILD).policy.judiciary.panelSeats * (label === 'moderator' ? 2 : 1),
      `${label}: every appeal seat participates`,
    );
    assert.equal(db.getCaseSanction(current.id), null);
    assert.equal(db.getCaseDetention(current.id), null);
    assertNoLegacyPenaltyRows();
    return { caseId: current.id, state: judgment.civicJudgment(current.id)?.state, status: current.status };
  }

  for (const [accusedId, label] of [[OWNER, 'owner'], [ADMIN, 'administrator'], [MODERATOR, 'moderator']]) {
    const result = await finishAppeal(accusedId, label);
    assert.equal(
      result.state,
      label === 'moderator' ? 'overturned' : 'reprimanded',
      `${label}: appeal leaves only the non-role reprimand`,
    );
  }

  const reversed = await finishAppeal(OWNER, 'appeal reversal', 'not_responsible');
  assert.ok(
    ['overturned', 'not_responsible'].includes(reversed.state),
    'an appeal that rejects responsibility reverses the reprimand',
  );

  // A trial finding without enough proved elements ends without a reprimand.
  scenario = { mode: 'responsible', phase: null };
  const insufficient = await fileFor(MODERATOR, 'insufficient proof');
  await driveUntil(insufficient.id, ['defense']);
  scenario = { mode: 'insufficient', phase: null };
  const insufficientCase = await driveUntil(insufficient.id, ['final', 'acquitted', 'overturned']);
  const civicJustice = await import('../src/governance/civic-justice.js');
  assert.ok(['acquitted', 'overturned', 'final'].includes(insufficientCase.status));
  assert.equal(civicJustice.civicJudgment(insufficient.id)?.state, 'overturned');
  assert.equal(db.getCaseSanction(insufficient.id), null);
  assert.equal(db.getCaseDetention(insufficient.id), null);
  assertNoLegacyPenaltyRows();

  // No loss of rights if Discord is unreachable, a card vanishes, or the thread is locked.
  scenario = { mode: 'responsible', phase: null };
  const delayed = await fileFor(MODERATOR, 'interrupted defense');
  let hearing = db.getCase(delayed.id);
  const recordThread = threads.get(hearing.public_thread_id);
  const defenseCopy = () =>
    db.governanceDatabase.prepare('SELECT * FROM civic_defense_notices WHERE case_id=? AND phase=?').get(
      hearing.id,
      'defense',
    );
  const originalEvidence = db.governanceDatabase.prepare('SELECT * FROM civic_evidence_notices WHERE case_id=?')
    .get(hearing.id);
  assert.ok(originalEvidence?.message_id && defenseCopy());
  recordThread.drop(originalEvidence.message_id);
  now = hearing.defense_until + 1;
  failNotice = '## 証拠';
  await assert.rejects(advanceCase(guild, hearing, now), /notification outage/);
  assert.equal(db.getCase(hearing.id).defense_until, null);
  assert.equal(defenseCopy(), undefined);
  await assert.rejects(completeCaseResponse(guild, { id: MODERATOR }, hearing.id), /答弁受付中/);
  failNotice = '証拠を開示しました';
  await assert.rejects(advanceCase(guild, hearing, now), /notification outage/);
  assert.equal(defenseCopy(), undefined);
  now += 3 * DAY;
  failNotice = '';
  await advanceCase(guild, hearing, now);
  hearing = db.getCase(hearing.id);
  assert.equal(hearing.status, 'defense');
  assert.equal(hearing.defense_until, now + DAY, 'full legal period starts with delivery');
  const firstCard = defenseCopy().message_id;
  recordThread.drop(firstCard);
  now += DAY;
  await advanceCase(guild, hearing, now);
  assert.notEqual(defenseCopy().message_id, firstCard);
  assert.equal(defenseCopy().deadline, now + DAY);
  await assert.rejects(completeCaseResponse(guild, { id: REPORTER }, hearing.id), /本人/);
  await submitCaseAnswer(guild, { id: MODERATOR }, hearing.id, '前後の記録を確認してください。');
  await addEvidenceToCase(guild, { id: MODERATOR }, hearing.id, { content: '長い証拠'.repeat(800) });
  assert.ok(
    posts.some((p) =>
      p.channelId === recordThread.id &&
      p.files?.some((f) => /^evidence-/.test(f.name) && f.attachment.toString('utf8') === '長い証拠'.repeat(800))
    ),
  );
  assert.equal(defenseCopy().deadline, now + DAY, 'a new defense exhibit cannot stall the case');
  await completeCaseResponse(guild, { id: MODERATOR }, hearing.id);
  assert.equal(db.getCase(hearing.id).status, 'deliberation');
  assert.equal(defenseCopy().completed_at, now);
  failNotice = '改善の指針';
  await assert.rejects(advanceCase(guild, hearing, now), /notification outage/);
  assert.equal(civicJustice.civicJudgment(hearing.id).state, 'pending');
  assert.equal(civicJustice.civicJudgment(hearing.id).appeal_until, null);
  const trialSeats = db.listCaseDecisions(hearing.id, 'trial').length;
  now += 2 * DAY;
  await assert.rejects(advanceCase(guild, hearing, now), /notification outage/);
  assert.equal(
    db.listCaseDecisions(hearing.id, 'trial').length,
    trialSeats,
    'delivery retry cannot redraw the panel',
  );
  assert.throws(() => civicJustice.endCivicAppealWindow(hearing.id), /上訴期間/);
  failNotice = '';
  await advanceCase(guild, hearing, now);
  hearing = db.getCase(hearing.id);
  const firstRuling = civicJustice.judgmentNotice(hearing);
  assert.equal(firstRuling.deadline, now + DAY);
  assert.deepEqual((await recordThread.messages.fetch(firstRuling.message_id)).allowedMentions, {
    parse: [],
    users: [MODERATOR],
  });
  now += DAY;
  recordThread.drop(firstRuling.message_id);
  await advanceCase(guild, hearing, now);
  assert.equal(civicJustice.judgmentNotice(hearing).deadline, now + DAY);
  recordThread.locked = true;
  now += DAY;
  await assert.rejects(advanceCase(guild, hearing, now), /当事者/);
  assert.equal(civicJustice.civicJudgment(hearing.id).appeal_until, null);
  recordThread.locked = false;
  await advanceCase(guild, hearing, now);
  assert.equal(civicJustice.judgmentNotice(hearing).deadline, now + DAY);
  await assert.rejects(appealCase(guild, { id: REPORTER }, hearing.id, '第三者による申立て'), /本人/);
  failNotice = '上訴を受理';
  await assert.rejects(appealCase(guild, { id: MODERATOR }, hearing.id, '根拠の見落とし'), /上訴を受理/);
  assert.equal(db.getAppeal(hearing.id).status, 'pending');
  assert.equal(db.getCase(hearing.id).defense_until, null);
  failNotice = '';
  now += 2 * DAY;
  await advanceCase(guild, hearing, now);
  assert.equal(db.getCase(hearing.id).status, 'appeal');
  assert.ok(db.getCase(hearing.id).defense_until > now);
  scenario = { mode: 'not_responsible', phase: 'appeal' };
  await driveUntil(hearing.id, ['overturned']);
  assert.equal(civicJustice.civicJudgment(hearing.id).state, 'overturned');
  assertNoLegacyPenaltyRows();

  // Let the final appeal window expire without filing an appeal.
  scenario = { mode: 'responsible', phase: null };
  const unappealed = await fileFor(ADMIN, 'appeal cutoff');
  let cutoffCase = await driveUntil(unappealed.id, ['appeal_window']);
  const appealUntil = civicJustice.civicJudgment(cutoffCase.id)?.appeal_until;
  assert.ok(appealUntil, 'civic judgment records its appeal cutoff independently of legacy sanctions');
  now = Number(appealUntil) + 1;
  await advanceCase(guild, { id: cutoffCase.id }, now);
  await assert.rejects(appealCase(guild, { id: ADMIN }, cutoffCase.id, 'after deadline'), /上訴受付中/);
  cutoffCase = await driveUntil(cutoffCase.id, ['final', 'reprimanded', 'completed']);
  assert.equal(civicJustice.civicJudgment(cutoffCase.id)?.state, 'reprimanded');
  assert.equal(db.getCaseSanction(cutoffCase.id), null);
  assert.equal(db.getCaseDetention(cutoffCase.id), null);
  assertNoLegacyPenaltyRows();

  console.log('civic reprimand trial and appeal fixture passed');
} finally {
  Date.now = realNow;
  globalThis.fetch = realFetch;
  rmSync(directory, { recursive: true, force: true });
}
