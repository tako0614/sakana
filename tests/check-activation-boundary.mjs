import { PolityStorage } from '../host/physics/storage.ts';
import { advanceSingleProposal, persistProposalRecord } from '../laws/governance/brake.ts';
import { authorizeFixture } from './trusted-watchdog.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PolityWatchdog } from '../host/watchdog/index.ts';
import { createInProcessWatchdogIpc } from '../host/watchdog/ipc.ts';

const root = mkdtempSync(join(tmpdir(), 'activation-boundary-'));
try {
  const repoDir = join(root, 'repo');
  mkdirSync(repoDir);
  const git = (...args) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init');
  git('config', 'user.name', 'Watchdog Test');
  git('config', 'user.email', 'watchdog@example.invalid');
  cpSync(fileURLToPath(new URL('../constitution', import.meta.url)), join(repoDir, 'constitution'), { recursive: true });
  git('add', 'constitution');
  git('commit', '-m', 'fixture constitution');
  const baseCommit = git('rev-parse', 'HEAD');
  mkdirSync(join(repoDir, 'host'));
  writeFileSync(join(repoDir, 'host', 'fixture.ts'), 'export const version = 1;\n');
  git('add', 'host');
  git('commit', '-m', 'fixture host amendment');
  const newCommit = git('rev-parse', 'HEAD');
  const bundle = join(root, 'candidate.bundle');
  git('bundle', 'create', bundle, 'HEAD', '^' + baseCommit);
  symlinkSync(fileURLToPath(new URL('../node_modules', import.meta.url)), join(repoDir, 'node_modules'), 'dir');

  const signingKey = 'fixture-only-activation-boundary-key';
  const watchdog = new PolityWatchdog({
    repoDir, runtimeRootDir: join(root, 'runtime'), signingKey,
    publicMirrorRemote: '', publicMirrorToken: null, autoDeployWorker: false,
  });
  const state = { activeSlot: 'slot-a', activeCommit: baseCommit };
  writeFileSync(watchdog.statePath, JSON.stringify(state));
  let now = 1000;
  const ipc = createInProcessWatchdogIpc({ watchdog, signingKey, now: () => now, observerRoleId: 'fixture-role' });
  const proposalId = 'fixture-proposal';
  const evidence = {
    proposalId, guildId: 'fixture-guild', mode: 'enact', proposedAtMs: 1, evaluatedAtMs: 999999999,
    testsPassed: true, testSummary: 'ok', courtApproved: true, courtNotes: 'ok', signedActions: [],
  };
  const activate = (changes = {}, commit = newCommit) =>
    ipc.call('activate_proposal', { newCommit: commit, evidence: { ...evidence, ...changes } });
  await assert.rejects(activate(), /matching registered proposal candidate/);
  assert.equal(watchdog.getProposalFirstSeenAtMs(proposalId), null);
  const registration = { proposalId, baseCommit, candidateCommit: newCommit, bundleBase64: readFileSync(bundle).toString('base64') };
  await ipc.call('import_proposal_bundle', registration);
  now += 10;
  await ipc.call('import_proposal_bundle', registration);
  assert.equal(watchdog.getProposalFirstSeenAtMs(proposalId), 1000);
  for (const mode of ['post_veto_check', undefined, 'unknown']) {
    await assert.rejects(activate({ mode }), /requires enact evidence/);
    assert.throws(() => watchdog.activateProposal(newCommit, { ...evidence, mode }), /requires enact evidence/);
  }
  await assert.rejects(activate({}, baseCommit), /matching registered proposal candidate/);
  assert.throws(() => watchdog.activateProposal(baseCommit, evidence), /registered proposal candidate/);
  await assert.rejects(activate({ targetCommit: baseCommit }), /target does not match/);
  await assert.rejects(ipc.call('import_proposal_bundle', { ...registration, candidateCommit: baseCommit }), /different candidate/);
  assert.equal(watchdog.getProposalFirstSeenAtMs(proposalId, newCommit), 1000);

  await assert.rejects(activate(), /completed Watchdog review/);
  Object.assign(evidence, { proposedAtMs: now, title: 'Fixture', summary: 'Fixed' });
  await authorizeFixture(watchdog, newCommit, evidence);
  const { socialBallot } = evidence;
  await assert.rejects(activate({ reviewId: 'forged' }), /identity mismatch/);
  await assert.rejects(activate({ reviewRevision: 2 }), /identity mismatch/);
  await assert.rejects(activate({ guildId: 'other' }), /identity mismatch/);
  await assert.rejects(activate({ courtNotes: 'forged' }), /Stored results/);
  await assert.rejects(activate({ socialBallot: { ...socialBallot, totalActiveCitizens: 3 } }), /Stored results/);
  const early = await activate({ socialBallot });
  assert.equal(early.ok, false);
  assert.equal(early.verdict.tier, 'constitutional');
  assert.match(early.verdict.reason, /window has not elapsed/);
  now += 24 * 3600_000;
  const expired = await activate({ socialBallot });
  assert.equal(expired.ok, false);
  assert.match(expired.verdict.reason, /explicit Observer majority/);
  now += 7 * 24 * 3600_000;
  await assert.rejects(activate(), /Expired Watchdog review/);
  assert.deepEqual(watchdog.readState(), state);
  // Fail once before and once after the atomic state-file commit. Until
  // state.json advances the original receipt remains available for a retry.
  git('checkout', '--detach', baseCommit);
  mkdirSync(join(repoDir, 'laws/society'), { recursive: true });
  writeFileSync(join(repoDir, 'laws/society/policy.ts'), 'export const opt = true;\n');
  git('add', 'laws'); git('commit', '-m', 'ordinary policy');
  const candidate = git('rev-parse', 'HEAD');
  const recoveryConfig = { repoDir, signingKey, runtimeRootDir: join(root, 'recovery'),
    entryRelPath: 'constitution/runtime.ts', publicMirrorRemote: '', autoDeployWorker: false };
  let actor = new PolityWatchdog(recoveryConfig);
  actor.initializeGenesis(baseCommit);
  const input = await authorizeFixture(actor, candidate, { ...evidence, proposalId: 'recovery', proposedAtMs: 2000, evaluatedAtMs: 3000 });
  actor.writeState = () => { throw new Error('break before state'); };
  assert.throws(() => actor.activateProposal(candidate, input), /break before state/);
  actor = new PolityWatchdog(recoveryConfig);
  assert.equal(actor.readState().activeCommit, baseCommit);
  assert.equal(realpathSync(actor.activeLinkPath), actor.slotDir('slot-a'));
  actor.reviews.completeActivation = () => { throw new Error('break after state'); };
  assert.throws(() => actor.activateProposal(candidate, input), /break after state/);
  assert.equal(actor.readState().activeCommit, candidate);
  actor = new PolityWatchdog(recoveryConfig);
  assert.equal(realpathSync(actor.activeLinkPath), actor.slotDir('slot-b'));
  const replay = actor.activateProposal(candidate, input);
  assert.equal(replay.ok, true);
  assert.equal(replay.version, 'v1.0.1');
  assert.deepEqual(replay.state.commitHistory, [baseCommit]);
  assert.deepEqual(actor.activateProposal(candidate, input), replay);
  assert.throws(() => actor.activateProposal(candidate, { ...input, guildId: 'wrong' }), /identity mismatch/);
  assert.throws(() => actor.activateProposal(candidate, { ...input, reviewScoreDigest: 'wrong' }), /identity mismatch/);
  const projections = new PolityStorage({ polityDbPath: ':memory:', databaseDbPath: ':memory:', archiveDbPath: ':memory:' });
  try {
    const resumed = { now: () => 123456789, services: new Map(), host: {
      activeCommit: candidate, discord: null, watchdog: createInProcessWatchdogIpc({ watchdog: actor, signingKey }),
    } };
    persistProposalRecord(resumed, projections, { ...input, status: 'reviewed_approved', changedFiles: [], createdAtMs: 2000,
      tier: 'ordinary', baseCommit, candidateCommit: candidate, branchName: null, diffText: 'change', testPassed: true });
    assert.equal((await advanceSingleProposal(resumed, projections, 'recovery')).status, 'enacted_post_veto');
    const record = projections.polityDb.prepare('SELECT enacted_at_ms, post_veto_ends_at_ms FROM proposals').get();
    assert.equal(record.enacted_at_ms, replay.state.enactedAtMs);
    assert.equal(record.post_veto_ends_at_ms, replay.state.postVetoDeadlineMs);
  } finally { projections.close(); }
  // A Worker publication that was enabled but interrupted has its own
  // durable state. No network command is run in this fixture.
  git('checkout', '--detach', baseCommit);
  mkdirSync(join(repoDir, 'worker/src'), { recursive: true });
  writeFileSync(join(repoDir, 'worker/src/fixture.ts'), 'export const display = true;\n');
  git('add', 'worker'); git('commit', '-m', 'web presentation');
  const webCommit = git('rev-parse', 'HEAD');
  const webConfig = { ...recoveryConfig, runtimeRootDir: join(root, 'web'), autoDeployWorker: true };
  const beforePublish = new PolityWatchdog(webConfig);
  beforePublish.initializeGenesis(baseCommit);
  const webEvidence = await authorizeFixture(beforePublish, webCommit, { ...input,
    proposalId: 'worker-update', proposedAtMs: 5000, evaluatedAtMs: 5000 + 25 * 3600_000 });
  beforePublish.deployWorkerIfNeeded = () => { throw new Error('interrupted publication'); };
  assert.throws(() => beforePublish.activateProposal(webCommit, webEvidence), /interrupted publication/);
  assert.deepEqual(beforePublish.readState().workerDeployment, { commit: webCommit, status: 'pending' });
  const manual = new PolityWatchdog({ ...webConfig, autoDeployWorker: false });
  manual.deployWorkerIfNeeded = () => assert.fail('Publication must still be authorized');
  assert.equal(manual.resumeWorkerDeployment(), undefined);
  const resumedWeb = new PolityWatchdog(webConfig);
  let published = 0;
  resumedWeb.deployWorkerIfNeeded = (_dir, changed) => {
    assert.deepEqual(changed, ['worker/src/fixture.ts']);
    published++;
    return { deployed: true };
  };
  assert.deepEqual(resumedWeb.resumeWorkerDeployment(), { deployed: true });
  assert.equal(resumedWeb.resumeWorkerDeployment(), undefined);
  assert.equal(resumedWeb.activateProposal(webCommit, webEvidence).workerDeployed, true);
  assert.equal(published, 1);
  assert.deepEqual(resumedWeb.readState().workerDeployment, { commit: webCommit, status: 'deployed' });
  console.log('[PASS] Interrupted Web publication retains the active commit and resumes only when enabled');
  console.log('[PASS] Crash recovery on both sides of the activation commit and authenticated idempotent replay');
  console.log('[PASS] Activation mode, registered candidate, host clock and Tier 3 Observer gate');
} finally {
  rmSync(root, { recursive: true, force: true });
}
