import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { compileConstitution } from '../src/governance/rules.js';
import {
  CIVIC_LIMITS,
  createCivicAdoptionDraft,
  getCivicPolicy,
  validateCivicPolicy,
} from '../src/governance/civic-policy.js';

const constitution = readFileSync(new URL('../governance/constitution.md', import.meta.url), 'utf8');
const founding = JSON.parse(
  readFileSync(new URL('../governance/founding-laws/organization.json', import.meta.url), 'utf8'),
);
const original = structuredClone(founding);
const legacy = compileConstitution({ content: constitution, laws: [founding] });
assert.equal(getCivicPolicy(legacy), null);
assert.equal(getCivicPolicy(null), null);
const observer = { version: 1, voteMode: 'observer', observerRoleId: '123456789012345678', ...CIVIC_LIMITS };
const all = { ...observer, voteMode: 'all', observerRoleId: null };
const template = JSON.parse(readFileSync(new URL('../governance/civic/procedure.json', import.meta.url), 'utf8'));
assert.equal(template.schema, 'sakana.civic-procedure-template/v1');
assert.deepEqual(CIVIC_LIMITS, template.defaults, 'new-law defaults come from the readable template');
assert.match(template.article.consultation, /返信機会が失われた場合はその回の審議を中断/);
const varied = {
  ...observer,
  recentDays: 5,
  discussionHours: 36,
  reviewHours: 72,
  proposalsPerDay: 2,
  ballotHours: 24,
  maxBallots: 3,
  hourJst: 18,
};
assert.deepEqual(validateCivicPolicy(varied), varied, 'valid statutes retain their own parameters');
const variedDraft = createCivicAdoptionDraft(founding, varied);
assert.match(variedDraft.text, /少なくとも24時間/);
assert.match(variedDraft.text, /日本時間18時に毎日開き、直近5日/);
assert.match(variedDraft.text, /一人24時間に2件/);
assert.match(variedDraft.text, /公示から36時間の意見/);
assert.match(variedDraft.text, /通常審議は72時間、同時採決は3案/);
assert.deepEqual(
  getCivicPolicy(compileConstitution({ content: constitution, laws: [variedDraft] })),
  varied,
  'compilation must retain enacted non-default values',
);
const switchedVaried = createCivicAdoptionDraft(variedDraft, { ...varied, voteMode: 'all', observerRoleId: null });
assert.deepEqual(getCivicPolicy(compileConstitution({ content: constitution, laws: [switchedVaried] })), {
  ...varied,
  voteMode: 'all',
  observerRoleId: null,
}, 'mode changes can preserve existing statutory parameters');
for (const civic of [observer, all]) {
  assert.deepEqual(validateCivicPolicy(civic), civic);
  const draft = createCivicAdoptionDraft(founding, civic);
  assert.deepEqual(founding, original, 'creating a proposal must not amend the enacted source');
  assert.match(
    draft.text,
    civic.voteMode === 'observer' ? /反対が賛成を上回る場合だけ拒否/ : /現行の選挙人資格と votes\.law の定足数/,
  );
  assert.match(draft.text, /改憲、制度修復、導入改正案、進行中の採決/);
  const compiled = compileConstitution({ content: constitution, laws: [draft] });
  assert.deepEqual(getCivicPolicy(compiled), civic);
  assert.equal(compiled.rules.parliament.sessionInterval, '24h');
  assert.equal(compiled.rules.votes.constitutionalAmendment.earlyClose, 'all_ballots_cast');
  assert.deepEqual(
    compiled.rules.votes.law,
    legacy.rules.votes.law,
    'selection never edits the all-member ballot law',
  );
  const updated = createCivicAdoptionDraft(draft, civic.voteMode === 'all' ? observer : all);
  assert.equal(updated.provisions.articles.filter((a) => a.code === 'A6').length, 1);
  assert.equal((updated.text.match(/A6 /g) ?? []).length, 1);
  const updatedCompiled = compileConstitution({ content: constitution, laws: [updated] });
  assert.equal(getCivicPolicy(updatedCompiled).voteMode, civic.voteMode === 'all' ? 'observer' : 'all');
  assert.deepEqual(
    updatedCompiled.rules.votes.law,
    legacy.rules.votes.law,
    'switching modes retains the old vote regulation',
  );
}
for (
  const bad of [
    { ...observer, observerRoleId: null },
    { ...observer, observerRoleId: 'abc' },
    { ...all, observerRoleId: observer.observerRoleId },
    { ...observer, ballotHours: 6 },
    { ...observer, ballotHours: 169 },
    { ...observer, hourJst: 24 },
    { ...observer, recentDays: 8 },
    { ...observer, proposalsPerDay: 0 },
    { ...observer, maxBallots: 6 },
    { ...observer, discussionHours: 23 },
    { ...observer, reviewHours: 24 },
    { ...observer, discussionHours: 72, reviewHours: 72 },
    { ...observer, discussionHours: 36.5 },
    { ...observer, version: 2 },
    { ...observer, extra: true },
  ]
) assert.throws(() => validateCivicPolicy(bad));
const renamed = structuredClone(founding);
renamed.code = 'LAW-123';
const renamedDraft = createCivicAdoptionDraft(renamed, observer);
assert.equal(renamedDraft.code, 'LAW-123', 'law-code changes must not block later reconfiguration');
assert.equal(
  getCivicPolicy(compileConstitution({ content: constitution, laws: [renamedDraft] })).voteMode,
  'observer',
);
const customised = structuredClone(founding);
const priorVote = customised.provisions.governance.find((x) => x.key === 'votes').value.law;
priorVote.minimumBallots = 4;
priorVote.quorumRatio = 0.4;
priorVote.trustedVeto.noRatio = 0.8;
for (const civic of [observer, all]) {
  const draft = createCivicAdoptionDraft(customised, civic);
  assert.deepEqual(draft.provisions.governance.find((x) => x.key === 'votes').value.law, priorVote);
  assert.deepEqual(compileConstitution({ content: constitution, laws: [draft] }).rules.votes.law, priorVote);
}
for (const civic of [observer, all]) {
  for (
    const change of [
      (states) => {
        delete states.vote;
        states.review.on.constitutional = 'enact';
      },
      (states) => {
        states.review.on.constitutional = 'enact';
      },
      (states) => {
        states.adoption.on.approved = 'vote';
      },
      (states) => {
        states.vote.on.rejected = 'enact';
      },
      (states) => {
        states.draft.on.exhausted = 'enact';
      },
    ]
  ) {
    const draft = createCivicAdoptionDraft(founding, civic);
    change(draft.provisions.governance.find((x) => x.key === 'lawProcedure').value.states);
    assert.throws(
      () => compileConstitution({ content: constitution, laws: [draft] }),
      'mandatory stages cannot be skipped',
    );
  }
}
const restricted = createCivicAdoptionDraft(founding, all);
Object.assign(restricted.provisions.governance.find((x) => x.key === 'votes').value, {
  allowedScopes: ['trusted'],
  defaultScope: 'trusted',
});
assert.throws(() => compileConstitution({ content: constitution, laws: [restricted] }), /allowedScopes/);
const badSession = createCivicAdoptionDraft(founding, observer);
badSession.provisions.governance.find((x) => x.key === 'parliament').value.sessionInterval = '72h';
assert.throws(() => compileConstitution({ content: constitution, laws: [badSession] }));
// A local SQLite fixture exercises the preview, binding, and lawful agenda handoff only.
const root = mkdtempSync(join(tmpdir(), 'sakana-civic-'));
process.env.DATABASE_PATH = join(root, 'main.sqlite');
process.env.ARCHIVE_DB_PATH = join(root, 'archive.sqlite');
process.env.MEMORY_EMBEDDINGS = '0';
try {
  const { loadBootstrapDocuments } = await import('../src/governance/config.js');
  const db = await import('../src/governance/db.js');
  const { governanceCommands, handleGovernanceComponent } = await import('../src/governance/commands.js');
  const docs = loadBootstrapDocuments({ serverName: 'Civic Test' });
  const guildId = '123456789012345679', ownerId = '123456789012345680', roleId = observer.observerRoleId;
  db.bootstrapGovernanceGuild({
    guildId,
    enactedBy: ownerId,
    trustedRoleId: '123456789012345681',
    enforcementMode: 'shadow',
    constitution: docs.constitution,
    policy: docs.policy,
    laws: docs.laws,
    appealRoleId: '123456789012345682',
    judiciaryRoleId: '123456789012345683',
    categoryId: 'category',
    parliamentForumId: 'forum',
    courtForumId: 'court',
    courtChatChannelId: 'court',
    procedureChannelId: 'procedure',
  });
  const guild = {
    id: guildId,
    ownerId,
    name: 'Civic Test',
    roles: { fetch: async (id) => id === roleId ? { id, managed: false } : null },
  };
  const member = { id: ownerId, guild };
  const civicCommand = governanceCommands.find((entry) => entry.data.name === 'governance-civic');
  assert.ok(civicCommand, 'selection command must be registered');
  const proposalsBeforePreview = db.listProposals(guildId, { limit: 20 }).length;
  let preview;
  await civicCommand.execute({
    commandName: 'governance-civic',
    guildId,
    guild,
    member,
    user: { id: ownerId, bot: false },
    options: { getString: () => 'observer', getRole: () => ({ id: roleId }) },
    reply: async (payload) => {
      preview = payload;
    },
  });
  assert.match(preview.content, /AI議会の議題に提出/);
  assert.equal(preview.files.length, 1);
  assert.equal(
    db.listProposals(guildId, { limit: 20 }).length,
    proposalsBeforePreview,
    'preview cannot make a proposal',
  );
  const customId = preview.components[0].components[0].data.custom_id;
  assert.ok(customId.length <= 100);
  let receipt;
  await handleGovernanceComponent({
    customId,
    guildId,
    guild,
    member,
    user: { id: ownerId, bot: false },
    isButton: () => true,
    update: async (payload) => {
      receipt = payload;
    },
    reply: async (payload) => {
      throw new Error(`confirmation failed: ${JSON.stringify(payload)}`);
    },
  });
  assert.match(receipt.content, /議会の議題/);
  const proposals = db.listProposals(guildId, { limit: 20 });
  const proposal = proposals.find((entry) => entry.source === 'operator_civic_request');
  assert.ok(proposal);
  assert.equal(proposal.status, 'agenda');
  assert.equal(proposal.relation_type, 'amend_law');
  assert.equal(proposal.target_type, 'law');
  assert.deepEqual(Object.keys(proposal.body).sort(), ['provisions', 'summary', 'text', 'title']);
  assert.equal(
    getCivicPolicy(db.getActiveConstitution(guildId)),
    null,
    'an agenda item cannot change the effective law',
  );
  let allPreview;
  await civicCommand.execute({
    commandName: 'governance-civic',
    guildId,
    guild,
    member,
    user: { id: ownerId, bot: false },
    options: { getString: () => 'all', getRole: () => null },
    reply: async (payload) => {
      allPreview = payload;
    },
  });
  assert.match(allPreview.content, /従来の全体投票/);
  assert.match(allPreview.components[0].components[0].data.custom_id, /^gov:civic-adopt:a:0:/);
  assert.equal(
    db.listProposals(guildId, { limit: 20 }).filter((entry) => entry.source === 'operator_civic_request').length,
    1,
  );
  assert.equal(getCivicPolicy(db.getActiveConstitution(guildId)), null);
} finally {
  rmSync(root, { recursive: true, force: true });
}
console.log('civic policy, draft, and isolated command handoff checks passed');
