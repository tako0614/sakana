import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { planCivicRoles, reconcileCivicRoles } from '../src/governance/civic-roles.js';

const now = 1_800_000_000_000;
const guildId = '11111111111111111';
const userId = '22222222222222222';
const roleIds = ['33333333333333333', '44444444444444444', '55555555555555555'];
const hash = 'a'.repeat(64);
const registry = ['arrest', 'prison', 'life'].map((kind, i) => ({
  kind,
  roleId: roleIds[i],
  profileHash: hash,
  registrationLawId: 10,
  provisionCode: `A${i + 1}`,
}));
const ground = (id, patch = {}) => ({
  id,
  caseId: id,
  guildId,
  userId,
  kind: 'arrest',
  status: 'active',
  lawId: 20,
  provisionCode: 'S1',
  decisionId: id + 100,
  decisionVersion: 1,
  profileHash: hash,
  startedAt: now - 1_000,
  endsAt: now + 10_000,
  durationKind: 'finite',
  ...patch,
});
const state = (grounds = [], presentRoleIds = [], ownedRoleIds = [], extra = {}) => ({
  guildId,
  userId,
  registry,
  grounds,
  presentRoleIds,
  ownedRoleIds,
  ...extra,
});
const fails = (fn, pattern) => assert.throws(fn, pattern);

fails(() => planCivicRoles(state([ground(1)], [], [], { registry: [] }), now), /登録済み/);
fails(() => planCivicRoles(state([ground(1, { userId: 'other' })]), now), /対象/);
fails(() => planCivicRoles(state([ground(1, { endsAt: null })]), now), /終了時刻/);
fails(
  () =>
    planCivicRoles(
      state([ground(1, { kind: 'life', durationKind: 'indefinite', endsAt: null, profileHash: 'b'.repeat(64) })]),
      now,
    ),
  /profile/,
);
fails(() => planCivicRoles(state([ground(1), ground(1)]), now), /重複/);
fails(() => planCivicRoles(state([ground(1), ground(2, { caseId: 1 })]), now), /重複/);
fails(() => planCivicRoles(state([ground(1)], [roleIds[0]]), now), /手動/);
assert.deepEqual(planCivicRoles(state([ground(1), ground(2)]), now).add, [roleIds[0]]);
assert.deepEqual(
  planCivicRoles(state([ground(1, { endsAt: now }), ground(2)], [roleIds[0]], [roleIds[0]]), now).remove,
  [],
);
assert.deepEqual(
  planCivicRoles(
    state([ground(1, { endsAt: now }), ground(2, { status: 'revoked' })], [roleIds[0]], [roleIds[0]]),
    now,
  ).remove,
  [roleIds[0]],
);
assert.deepEqual(
  planCivicRoles(state([ground(3, { kind: 'life', durationKind: 'indefinite', endsAt: null })]), now).add,
  [roleIds[2]],
);

let current = state([ground(1), ground(2)]);
const audit = [];
let authorityOk = true;
let accessOk = true;
const port = {
  async withMemberLock(_guild, _user, task) {
    return task();
  },
  async readState() {
    return structuredClone(current);
  },
  async verifyAuthority() {
    if (!authorityOk) throw new Error('law or judgment missing');
  },
  async verifyAccess() {
    if (!accessOk) throw new Error('effective permission mismatch');
  },
  async addRole(_guild, _user, roleId) {
    current.presentRoleIds.push(roleId);
    current.ownedRoleIds.push(roleId);
  },
  async removeRole(_guild, _user, roleId) {
    current.presentRoleIds = current.presentRoleIds.filter((id) => id !== roleId);
    current.ownedRoleIds = current.ownedRoleIds.filter((id) => id !== roleId);
  },
  async audit(event, detail) {
    audit.push({ event, detail });
  },
};
authorityOk = false;
await assert.rejects(reconcileCivicRoles(port, guildId, userId, () => now), /law or judgment missing/);
assert.deepEqual(current.presentRoleIds, []);
authorityOk = true;
accessOk = false;
await assert.rejects(reconcileCivicRoles(port, guildId, userId, () => now), /effective permission mismatch/);
assert.deepEqual(current.presentRoleIds, []);
accessOk = true;
await reconcileCivicRoles(port, guildId, userId, () => now);
assert.deepEqual(current.presentRoleIds, [roleIds[0]]);
current.grounds = [ground(1, { endsAt: now }), ground(2)];
await reconcileCivicRoles(port, guildId, userId, () => now);
assert.deepEqual(current.presentRoleIds, [roleIds[0]], 'one expired case cannot release the other');
current.grounds = [ground(1, { endsAt: now }), ground(2, { status: 'revoked' })];
await reconcileCivicRoles(port, guildId, userId, () => now);
assert.deepEqual(current.presentRoleIds, [], 'the last legal ground releases its role');
assert(audit.some((entry) => entry.event === 'civic.role.removed'));
assert(audit.some((entry) => entry.event === 'civic.roles.failed'));

// A permission drift detected after add must roll back only this worker's role.
current = state([ground(4)]);
let accessChecks = 0;
const driftPort = {
  ...port,
  async verifyAccess() {
    accessChecks++;
    if (accessChecks >= 3) throw new Error('permission drift');
  },
};
await assert.rejects(reconcileCivicRoles(driftPort, guildId, userId, () => now), /permission drift/);
assert.deepEqual(current.presentRoleIds, []);
assert(audit.some((entry) => entry.event === 'civic.role.rollback'));

// The deadline can pass after queue planning and before the Discord add call.
current = state([ground(5, { endsAt: now + 1 })]);
let clockCalls = 0;
await reconcileCivicRoles(port, guildId, userId, () => (++clockCalls === 1 ? now : now + 2));
assert.deepEqual(current.presentRoleIds, []);

// A second case appearing while an expiry is queued keeps the shared role.
current = state([ground(6, { endsAt: now })], [roleIds[0]], [roleIds[0]]);
let reads = 0;
const changedPort = {
  ...port,
  async readState() {
    reads++;
    if (reads === 2) current.grounds.push(ground(7));
    return structuredClone(current);
  },
};
await reconcileCivicRoles(changedPort, guildId, userId, () => now);
assert.deepEqual(current.presentRoleIds, [roleIds[0]]);

// Synthetic pinned snapshots verify the opt-in boundary without enacting a real law.
const directory = mkdtempSync(join(tmpdir(), 'sakana-civic-roles-'));
process.env.DATABASE_PATH = join(directory, 'main.sqlite');
process.env.ARCHIVE_DB_PATH = join(directory, 'archive.sqlite');
process.env.MEMORY_EMBEDDINGS = '0';
try {
  const db = await import('../src/governance/db.js');
  const { loadBootstrapDocuments } = await import('../src/governance/config.js');
  const { CIVIC_LIMITS } = await import('../src/governance/civic-policy.js');
  const { isCivicCase, legacyExecutionBlocked, assertLegacyCaseExecution, assertSanctionExecution } = await import(
    '../src/governance/execution-authority.js'
  );
  const { requestManualExecution } = await import('../src/governance/manual-execution.js');
  db.bootstrapGovernanceGuild({
    guildId,
    enactedBy: userId,
    trustedRoleId: roleIds[0],
    enforcementMode: 'live',
    ...loadBootstrapDocuments({ serverName: 'Civic Role Fixture' }),
    appealRoleId: roleIds[1],
    categoryId: 'category',
    parliamentForumId: 'parliament',
    courtForumId: 'court',
    courtChatChannelId: 'court',
    procedureChannelId: 'procedure',
  });
  const constitution = db.getActiveConstitution(guildId);
  const { createCivicAdoptionDraft, getCivicPolicy } = await import('../src/governance/civic-policy.js');
  const { reportManualExecution, manualExecutionDetail } = await import('../src/governance/manual-execution.js');
  const { isDetained, enforceMessageRestrictions, enforceVoiceRestrictions } = await import(
    '../src/governance/restrictions.js'
  );
  const old = db.createCase({
    guildId,
    reporterId: userId,
    accusedId: userId,
    summary: 'old',
    constitutionId: constitution.id,
  });
  assert.equal(isCivicCase(old), false);
  assert.doesNotThrow(() => assertLegacyCaseExecution(old));
  db.updateCase(old.id, { status: 'execution' });
  const sanction = db.createSanction({
    caseId: old.id,
    guildId,
    userId,
    type: 'ban',
    status: 'queued',
    requiredApprovals: 0,
  });
  const pending = requestManualExecution(sanction.id);
  assert.equal(pending.status, 'pending_manual_execution');
  const requestKey = manualExecutionDetail(pending).manualRequest.key;
  const priorExecutedCase = db.createCase({
    guildId,
    reporterId: userId,
    accusedId: userId,
    summary: 'prior executed',
    constitutionId: constitution.id,
  });
  const priorExecuted = db.createSanction({
    caseId: priorExecutedCase.id,
    guildId,
    userId,
    type: 'ban',
    status: 'executed',
    requiredApprovals: 0,
  });
  db.updateSanction(priorExecuted.id, { executed_at: Date.now() - 10_000 });
  const restrictedCase = db.createCase({
    guildId,
    reporterId: userId,
    accusedId: userId,
    summary: 'old restriction',
    constitutionId: constitution.id,
  });
  const restricted = db.createSanction({
    caseId: restrictedCase.id,
    guildId,
    userId,
    type: 'restriction',
    status: 'executed',
    requiredApprovals: 0,
  });
  db.activateRestriction({
    sanctionId: restricted.id,
    guildId,
    userId,
    definitionId: 1,
    profile: {
      code: 'TEST',
      rules: [{ primitive: 'block_links', enabled: true }, { primitive: 'block_voice', enabled: true }],
    },
    startedAt: Date.now() - 1_000,
    endsAt: Date.now() + 60_000,
  });
  db.createDetention({
    caseId: restrictedCase.id,
    guildId,
    userId,
    reason: 'fixture',
    durationSeconds: 60,
    startedAt: Date.now() - 1_000,
    endsAt: Date.now() + 60_000,
    status: 'active',
  });
  assert.equal(isDetained(guildId, userId), true);
  const queuedCase = db.createCase({
    guildId,
    reporterId: userId,
    accusedId: userId,
    summary: 'cutover',
    constitutionId: constitution.id,
  });
  db.updateCase(queuedCase.id, { status: 'execution' });
  const queued = db.createSanction({
    caseId: queuedCase.id,
    guildId,
    userId,
    type: 'timeout',
    status: 'queued',
    requiredApprovals: 0,
    durationSeconds: 60,
  });
  const work = db.enqueueAction({
    guildId,
    actionType: 'sanction_execute',
    targetId: queued.id,
    payload: { sanctionId: queued.id },
    idempotencyKey: 'test-queued-cutover',
  });
  const procedureLaw = db.listLaws(guildId).find((law) =>
    law.provisions.governance?.some((entry) => entry.key === 'parliament')
  );
  assert.ok(procedureLaw);
  const civicDraft = createCivicAdoptionDraft(procedureLaw, {
    version: 1,
    voteMode: 'all',
    observerRoleId: null,
    ...CIVIC_LIMITS,
  });
  const enacted = db.enactLaw({
    guildId,
    proposalId: procedureLaw.proposal_id,
    code: procedureLaw.code,
    title: procedureLaw.title,
    text: civicDraft.text,
    provisions: civicDraft.provisions,
    constitutionId: constitution.id,
    supersedesLawId: procedureLaw.id,
    targetHash: procedureLaw.content_hash,
  });
  db.recordLawPromulgation({
    guildId,
    lawId: enacted.id,
    contentHash: enacted.content_hash,
    forumThreadId: 'fixture-publication-thread',
    forumMessageId: 'fixture-publication-message',
    publishedAt: Date.now(),
  });
  assert.ok(
    getCivicPolicy(db.getActiveConstitution(guildId)),
    'enacted fixture law activates the current civic boundary',
  );
  assert.equal(isCivicCase(db.getCase(old.id)), false, 'old case keeps its pinned legal snapshot');
  assert.equal(legacyExecutionBlocked(db.getCase(old.id)), true, 'current policy blocks a new old effect');
  assert.throws(() => assertLegacyCaseExecution(db.getCase(old.id)), { code: 'CIVIC_ROLE_REGISTRATION_MISSING' });
  assert.throws(() => assertSanctionExecution(sanction.id), { code: 'CIVIC_ROLE_REGISTRATION_MISSING' });
  assert.throws(() => requestManualExecution(sanction.id), { code: 'CIVIC_ROLE_REGISTRATION_MISSING' });
  assert.equal(isDetained(guildId, userId), false, 'old detention can no longer add a soft restriction');
  let deletes = 0;
  const message = {
    guildId,
    guild: { name: 'fixture' },
    author: { id: userId, bot: false },
    channel: { isThread: () => false },
    content: 'https://example.com',
    delete: async () => {
      deletes++;
    },
  };
  assert.equal(await enforceMessageRestrictions(message), false);
  assert.equal(deletes, 0);
  let disconnects = 0;
  assert.equal(
    await enforceVoiceRestrictions(null, {
      guild: { id: guildId },
      member: { id: userId },
      channelId: 'voice',
      disconnect: async () => {
        disconnects++;
      },
    }),
    false,
  );
  assert.equal(disconnects, 0);
  const { processGovernanceOutbox } = await import('../src/governance/service.js');
  const { renderGovernanceActionCards } = await import('../src/governance/ux.js');
  const fakeGuild = {
    id: guildId,
    members: {
      fetch: async () => {
        throw new Error('no attempt to change a member is allowed');
      },
    },
  };
  const client = { guilds: { cache: new Map([[guildId, fakeGuild]]) } };
  await processGovernanceOutbox(client);
  assert.equal(db.getCase(queuedCase.id).status, 'unenforceable');
  assert.equal(db.getSanction(queued.id).status, 'unavailable');
  assert.equal(db.getSanction(queued.id).executed_at, null);
  assert.equal(
    db.governanceDatabase.prepare('SELECT status FROM governance_outbox WHERE id=?').get(work.id).status,
    'completed',
  );
  assert.ok(
    db.pendingActions(100).some((a) =>
      a.action_type === 'institution_notice' && a.payload.text.includes('C-' + queuedCase.id)
    ),
  );
  assert.equal(db.pendingActions(100).some((a) => a.action_type === 'sanction_execute'), false);
  assert.equal(
    db.getSanction(sanction.id).status,
    'pending_manual_execution',
    'an existing request can still report nonexecution',
  );
  const stopped = renderGovernanceActionCards(fakeGuild).find((card) => card.key === 'manual:' + sanction.id);
  assert.ok(stopped && stopped.content.includes('旧方式の執行停止'));
  assert.deepEqual(stopped.components[0].components.map((button) => button.data.label), ['未執行のまま取消']);
  assert.throws(
    () =>
      db.createSanction({ caseId: old.id, guildId, userId, type: 'kick', status: 'queued', requiredApprovals: 0 }),
    { code: 'CIVIC_ROLE_REGISTRATION_MISSING' },
  );
  assert.throws(
    () =>
      db.createDetention({
        caseId: old.id,
        guildId,
        userId,
        reason: 'invalid',
        durationSeconds: 10,
        startedAt: Date.now(),
        endsAt: Date.now() + 10_000,
        status: 'active',
      }),
    { code: 'CIVIC_ROLE_REGISTRATION_MISSING' },
  );
  const administrator = {
    id: guildId,
    ownerId: 'admin',
    members: { fetch: async () => ({ id: 'admin', user: { bot: false } }) },
  };
  await assert.rejects(
    reportManualExecution(administrator, 'admin', { sanctionId: sanction.id, requestKey, result: 'done' }),
    { code: 'CIVIC_ROLE_REGISTRATION_MISSING' },
  );
  await reportManualExecution(administrator, 'admin', {
    sanctionId: sanction.id,
    requestKey,
    result: 'not_executed',
  });
  assert.equal(
    db.getSanction(sanction.id).status,
    'unavailable',
    'unexecuted report records noncompletion without execution',
  );
  assert.equal(db.getSanction(sanction.id).executed_at, null);
  assert.equal(db.getSanction(sanction.id).reversed_at, null);
  const reversal = requestManualExecution(priorExecuted.id, 'reverse');
  assert.equal(reversal.status, 'pending_manual_reversal');
  await reportManualExecution(administrator, 'admin', {
    sanctionId: reversal.id,
    requestKey: manualExecutionDetail(reversal).manualRequest.key,
    result: 'done',
  });
  assert.equal(db.getSanction(reversal.id).status, 'reversed', 'pre-adoption effect remains reversible');
  const civicCase = db.createCase({
    guildId,
    kind: 'constitutional',
    reporterId: userId,
    accusedId: userId,
    summary: 'new civic review',
    constitutionId: constitution.id,
  });
  assert.equal(isCivicCase(civicCase), true);
  assert.throws(
    () =>
      db.createSanction({
        caseId: civicCase.id,
        guildId,
        userId,
        type: 'ban',
        status: 'queued',
        requiredApprovals: 0,
      }),
    { code: 'CIVIC_ROLE_REGISTRATION_MISSING' },
  );
  assert.throws(
    () =>
      db.enactLaw({
        guildId,
        proposalId: procedureLaw.proposal_id,
        code: 'INVALID',
        title: '不正な新設',
        text: 'A1 新しい刑罰を設ける。',
        provisions: {
          articles: [{ code: 'A1', text: '新しい刑罰を設ける。' }],
          offenses: [],
          sanctionDefinitions: [],
        },
        constitutionId: constitution.id,
      }),
    /処罰根拠条文/,
  );
  assert.ok(!db.listLaws(guildId).some((law) => law.code === 'INVALID'));
  assert.equal(legacyExecutionBlocked(civicCase), true);
} finally {
  rmSync(directory, { recursive: true, force: true });
}
console.log(
  'civic role boundary: registry, target, duration, duplicate, overlap, expiry, authority, access, audit and pinned case opt-in OK',
);
