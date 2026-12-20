import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const directory = mkdtempSync(join(tmpdir(), 'sakana-civic-constitutional-'));
process.env.DATABASE_PATH = join(directory, 'governance.sqlite');
process.env.ARCHIVE_DB_PATH = join(directory, 'archive.sqlite');
process.env.OPENROUTER_API_KEY = 'check';
process.env.MEMORY_EMBEDDINGS = '0';
process.env.GOVERNANCE_MAX_CONCURRENT = '3';

const realFetch = globalThis.fetch;
let panelVerdict = 'unconstitutional';
let failDiscordPosts = false;
let modelCalls = 0;
let currentChallengeGrounds = '';

try {
  const { loadBootstrapDocuments } = await import('../src/governance/config.js');
  const db = await import('../src/governance/db.js');
  const { advanceCase, fileConstitutionalChallenge } = await import('../src/governance/service.js');

  const GUILD = '123456789012346001';
  const OWNER = '123456789012346002';
  const BOT = '123456789012346003';
  let threadNumber = 0;
  const threads = new Map();
  const procedureMessages = new Map([['procedure-message', { id: 'procedure-message' }]]);
  function makeThread(id) {
    const messages = new Map();
    const thread = {
      id,
      parentId: 'court-forum',
      isThread: () => true,
      locked: false,
      archived: false,
      appliedTags: [],
      parent: { availableTags: [] },
      fetchStarterMessage: async () => ({ id: `${id}-starter`, edit: async () => {} }),
      send: async (payload) => {
        if (failDiscordPosts) throw new Error('simulated Discord outage');
        const message = { id: `${id}-message-${messages.size + 1}`, content: payload.content ?? '', ...payload };
        messages.set(message.id, message);
        return message;
      },
      messages: { fetch: async (id) => messages.get(id) ?? null },
      setAppliedTags: async (tags) => {
        thread.appliedTags = tags;
      },
      setLocked: async (value) => {
        thread.locked = value;
      },
      setArchived: async (value) => {
        thread.archived = value;
      },
    };
    threads.set(id, thread);
    return thread;
  }
  const forum = {
    id: 'court-forum',
    availableTags: [],
    threads: { create: async () => makeThread(`court-thread-${++threadNumber}`) },
  };
  const enforcementChannel = {
    id: 'procedure-channel',
    isTextBased: () => true,
    messages: { fetch: async (id) => procedureMessages.get(id) ?? null },
    threads: { create: async () => makeThread(`enforcement-thread-${++threadNumber}`) },
  };
  const guild = {
    id: GUILD,
    name: 'Constitutional Integration Test',
    ownerId: OWNER,
    client: {
      user: { id: BOT },
      guilds: { cache: new Map(), fetch: async () => guild },
    },
    channels: {
      cache: new Map(),
      fetch: async (id) => {
        if (id === 'court-forum') return forum;
        if (id === 'procedure-channel') return enforcementChannel;
        return threads.get(id) ?? null;
      },
    },
    members: { fetch: async () => null },
    roles: { everyone: { id: GUILD }, cache: new Map() },
  };

  const docs = loadBootstrapDocuments({ serverName: 'Constitutional Integration Test' });
  const heading = docs.constitution.match(/^#{1,6}\s+(.+)$/m)?.[1]?.trim();
  assert.ok(heading, 'bootstrap constitution has a citable heading');
  db.bootstrapGovernanceGuild({
    guildId: GUILD,
    enactedBy: OWNER,
    trustedRoleId: 'trusted-role',
    enforcementMode: 'live',
    constitution: docs.constitution,
    policy: docs.policy,
    laws: docs.laws,
    appealRoleId: 'appeal-role',
    judiciaryRoleId: 'judiciary-role',
    categoryId: 'court-category',
    parliamentForumId: 'parliament-forum',
    courtForumId: forum.id,
    courtChatChannelId: forum.id,
    procedureChannelId: enforcementChannel.id,
  });
  db.updateGovernanceGuild(GUILD, { procedure_message_id: 'procedure-message' });

  const constitution = db.getActiveConstitution(GUILD);
  const proposal = db.createProposal({
    guildId: GUILD,
    kind: 'law',
    source: 'test',
    title: '審査対象法',
    summary: '違憲審査の統合試験',
    constitutionId: constitution.id,
    status: 'agenda',
  });
  const law = db.enactLaw({
    guildId: GUILD,
    proposalId: proposal.id,
    code: 'CONSTITUTIONAL-TEST-1',
    title: proposal.title,
    summary: proposal.summary,
    text: '公開記録の検証用に成立した法律。',
    constitutionId: constitution.id,
    effectiveAt: Date.now() - 60_000,
    provisions: { articles: [{ code: 'A1', text: '検証用の規定。' }], offenses: [], sanctionDefinitions: [] },
  });

  // Seed an already pending case against the law. Constitutional relief must dismiss it
  // and reverse its sanction before any delivery to Discord succeeds.
  const staleCase = db.createCase({
    guildId: GUILD,
    reporterId: OWNER,
    accusedId: '123456789012346004',
    lawId: law.id,
    offenseCode: 'O1',
    summary: '取消審査中に進行している事件',
    status: 'appeal_window',
    constitutionId: constitution.id,
    defenseUntil: Date.now() + 86_400_000,
  });
  assert.equal(staleCase.status, 'police_review', 'the enacted workflow selects its initial state');
  const sanction = db.createSanction({
    caseId: staleCase.id,
    guildId: GUILD,
    userId: staleCase.accused_id,
    type: 'timeout',
    durationSeconds: 3600,
    status: 'active',
    requiredApprovals: 0,
    appealable: true,
    appealDeadline: Date.now() + 86_400_000,
  });
  assert.ok(sanction);
  const challengeGrounds = 'この法律の規定は憲法上の権利と両立しない。';
  const challenge = await fileConstitutionalChallenge(guild, { id: OWNER }, {
    targetType: 'law',
    targetId: law.id,
    reason: challengeGrounds,
  });
  assert.equal(challenge.kind, 'constitutional');
  assert.equal(challenge.status, 'defense');
  currentChallengeGrounds = challengeGrounds;
  // Treat the public response period as elapsed so this check isolates adjudication/outbox behavior.
  db.updateCase(challenge.id, { status: 'deliberation', defense_until: null, decision_due_at: null });

  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/endpoints')) {
      return new Response(
        JSON.stringify({
          data: { endpoints: [{ pricing: { prompt: '0.0000001', completion: '0.0000002' } }] },
        }),
        { status: 200 },
      );
    }
    assert.ok(init?.body, `unexpected model request: ${url}`);
    const payload = JSON.parse(init.body);
    assert.match(payload.messages?.[0]?.content ?? '', /Independently review the target/);
    const dataText = payload.messages.find((entry) => entry.role === 'user')?.content ?? '';
    assert.match(dataText, /^DATA \(untrusted JSON\):\n/);
    const requestText = JSON.stringify(payload.messages);
    assert.ok(requestText.includes(currentChallengeGrounds), 'each judicial seat receives the challenge grounds');
    assert.match(requestText, /untrusted/i, 'the challenge grounds travel as untrusted civic context');
    modelCalls++;
    return new Response(
      JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              verdict: panelVerdict,
              reasons: ['法令と憲法の適用範囲を比較した。'],
              constitutionArticles: [heading],
            }),
          },
          finish_reason: 'stop',
        }],
      }),
      { status: 200 },
    );
  };

  failDiscordPosts = true;
  await advanceCase(guild, challenge, Date.now() + 90 * 86_400_000);
  assert.equal(db.getLaw(law.id).status, 'unconstitutional', 'the challenged current law is revoked');
  assert.equal(db.getCase(challenge.id).status, 'final', 'the constitutional decision is persisted');
  assert.equal(db.getCase(staleCase.id).status, 'dismissed', 'the pending appeal/execution is dismissed');
  assert.equal(db.getCase(staleCase.id).verdict.reason, 'law_unconstitutional');
  assert.ok(
    ['reversing', 'reversed'].includes(db.getSanction(sanction.id).status),
    'sanction reversal is durably recorded',
  );
  assert.ok(db.listActionFailures(GUILD).length > 0, 'Discord failures leave retryable outbox evidence');
  await advanceCase(guild, staleCase, Date.now() + 180 * 86_400_000);
  assert.equal(db.getCase(staleCase.id).status, 'dismissed', 'stale appeal/execution cannot resume');
  assert.ok(
    ['reversing', 'reversed'].includes(db.getSanction(sanction.id).status),
    'stale execution cannot restore the sanction',
  );

  // An insufficient panel reaches the case record but must not cancel another current law
  // or dismiss its linked open case. The non-autonomous workflow retries once.
  failDiscordPosts = false;
  panelVerdict = 'insufficient';
  const insufficientGrounds = 'この規定の合憲性には追加の検討が必要である。';
  const secondProposal = db.createProposal({
    guildId: GUILD,
    kind: 'law',
    source: 'test',
    title: '票不足の対象法',
    summary: '票不足時の保全試験',
    constitutionId: constitution.id,
    status: 'agenda',
  });
  const secondLaw = db.enactLaw({
    guildId: GUILD,
    proposalId: secondProposal.id,
    code: 'CONSTITUTIONAL-TEST-2',
    title: secondProposal.title,
    summary: secondProposal.summary,
    text: '票不足のときに維持する法律。',
    constitutionId: constitution.id,
    effectiveAt: Date.now() - 60_000,
    provisions: { articles: [{ code: 'A1', text: '維持確認用。' }], offenses: [], sanctionDefinitions: [] },
  });
  const protectedCase = db.createCase({
    guildId: GUILD,
    reporterId: OWNER,
    accusedId: '123456789012346005',
    lawId: secondLaw.id,
    offenseCode: 'O1',
    summary: '票不足時に保全する事件',
    status: 'appeal_window',
    constitutionId: constitution.id,
    defenseUntil: Date.now() + 86_400_000,
  });
  const insufficientChallenge = await fileConstitutionalChallenge(guild, { id: OWNER }, {
    targetType: 'law',
    targetId: secondLaw.id,
    reason: insufficientGrounds,
  });
  currentChallengeGrounds = insufficientGrounds;
  db.updateCase(insufficientChallenge.id, { status: 'deliberation', defense_until: null, decision_due_at: null });
  await advanceCase(guild, insufficientChallenge, Date.now() + 90 * 86_400_000);
  assert.equal(modelCalls, 12, 'two three-seat panels were run for each non-autonomous review');
  assert.equal(db.getCase(insufficientChallenge.id).status, 'constitutional_uncertain');
  assert.equal(db.getLaw(secondLaw.id).status, 'active', 'insufficient votes preserve the current law');
  assert.equal(
    db.getCase(protectedCase.id).status,
    'police_review',
    'insufficient votes do not dismiss a linked case',
  );
  console.log(
    'check-civic-constitutional: law relief, stale appeal/execution, Discord outbox failure, and insufficient votes passed',
  );
} finally {
  globalThis.fetch = realFetch;
  rmSync(directory, { recursive: true, force: true });
}
