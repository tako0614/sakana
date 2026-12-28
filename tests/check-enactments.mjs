import { evaluateGateRequest } from '../constitution/amendment.ts';
import { INITIAL_CONSTITUTION } from '../constitution/charter.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendEnactment, readEnactmentHistory } from '../host/watchdog/enactments.ts';
import { PolityWatchdog } from '../host/watchdog/index.ts';
import { materializeSlotCommit, atomicSymlink } from '../host/watchdog/git-ops.ts';
import { createAndVerifyProposalPatch } from '../host/watchdog/sandbox.ts';
import { authorizeFixture } from './trusted-watchdog.mjs';
import { signHumanAction } from '../host/physics/signing.ts';

const root = mkdtempSync(join(tmpdir(), 'enactments-'));
try {
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init');
  git('config', 'user.name', 'Enactment Fixture');
  git('config', 'user.email', 'enactments@example.invalid');
  mkdirSync(join(repo, 'worker'));
  writeFileSync(join(repo, 'worker', 'entry.ts'), 'export {};');
  writeFileSync(join(repo, 'health.ts'), 'console.log("healthy");\n');
  git('add', '.'); git('commit', '-m', 'genesis fixture');
  const a = git('rev-parse', 'HEAD');
  writeFileSync(join(repo, 'law.txt'), 'one\n');
  git('add', '.'); git('commit', '-m', 'ordinary Git commit');
  const b = git('rev-parse', 'HEAD');
  writeFileSync(join(repo, 'law.txt'), 'two\n');
  git('add', '.'); git('commit', '-m', 'unrelated ordinary Git commit');
  const c = git('rev-parse', 'HEAD');
  symlinkSync(fileURLToPath(new URL('../node_modules', import.meta.url)), join(repo, 'node_modules'), 'dir');

  mkdirSync(join(repo, 'worker/node_modules'));
  const genesisAtMs = 50;
  const genesis = appendEnactment(null, { kind: 'genesis', effectiveAtMs: genesisAtMs,
    commit: a, previousCommit: null, version: 'v1.0.0', reasonType: 'genesis', reason: 'fixture' }, 100);
  const firstState = { activeSlot: 'slot-a', activeCommit: a, activeVersion: 'v1.0.0',
    previousCommit: null, enactedAtMs: genesisAtMs, activeProposalId: null, postVetoDeadlineMs: null,
    lastRollbackReason: null, enactmentHistory: genesis };
  const enact = appendEnactment(firstState, { kind: 'enact', effectiveAtMs: 60,
    commit: b, previousCommit: a, version: 'v1.0.1', reasonType: 'ordinary', reason: 'passed',
    proposalId: 'p-1', reviewId: 'r-1', reviewRevision: 2, reviewScoreDigest: 'digest' }, 100);
  assert.deepEqual(enact.map(e => e.sequence), [1, 2]);
  assert.deepEqual(enact.map(e => e.atMs), [100, 101]);
  assert.throws(() => appendEnactment({ ...firstState, activeCommit: b, enactmentHistory: enact },
    { kind: 'enact', effectiveAtMs: 70, commit: b, previousCommit: b,
      version: 'v1.0.2', reasonType: 'ordinary', reason: 'duplicate' }, 102), /Duplicate enactment/);

  let ledgerState = { ...firstState, activeCommit: b, previousCommit: a, enactmentHistory: enact };
  for (let i = 0; i < 55; i++) {
    const next = ledgerState.activeCommit === a ? b : a;
    ledgerState = { ...ledgerState, activeCommit: next,
      enactmentHistory: appendEnactment(ledgerState, { kind: 'manual_rollback', effectiveAtMs: 70 + i,
        commit: next, previousCommit: ledgerState.activeCommit, version: null,
        reasonType: 'manual', reason: `rollback ${i}`, targetCommit: ledgerState.activeCommit }, 101) };
  }
  assert.equal(readEnactmentHistory(ledgerState).length, 57);
  assert.equal(new Set(readEnactmentHistory(ledgerState).map(e => e.sequence)).size, 57);
  assert.ok(readEnactmentHistory(ledgerState).every((e, i, all) => i === 0 || e.atMs > all[i - 1].atMs));
  assert.equal(readEnactmentHistory(ledgerState)[1].reviewId, 'r-1');
  assert.equal(readEnactmentHistory(ledgerState)[1].commit, b);
  assert.equal(readEnactmentHistory(ledgerState).some(e => e.commit === c), false);
  const partial = appendEnactment(ledgerState, { kind: 'partial_revert', effectiveAtMs: 130,
    commit: c, previousCommit: ledgerState.activeCommit, version: 'v1.0.9',
    reasonType: 'post_veto', reason: 'partial rejection', proposalId: 'p-1',
    reviewId: 'r-1', targetCommit: b }, 102);
  assert.equal(partial.at(-1).kind, 'partial_revert');
  assert.equal(partial.at(-1).targetCommit, b);
  assert.equal(partial.length, 58);

  const runtime = join(root, 'runtime');
  const watchdog = new PolityWatchdog({ repoDir: repo, runtimeRootDir: runtime,
    signingKey: 'fixture-key', entryRelPath: 'health.ts', publicMirrorRemote: '',
    publicMirrorToken: null, autoDeployWorker: false });
  const initial = watchdog.initializeGenesis(a);
  assert.equal(watchdog.readEnactmentHistory()[0].kind, 'genesis');
  assert.throws(() => watchdog.initializeGenesis(a), /already initialized/);
  assert.equal(initial.activeCommit, a);
  assert.equal(realpathSync(join(watchdog.slotDir(initial.activeSlot), 'worker/node_modules')),
    realpathSync(join(repo, 'worker/node_modules')));
  materializeSlotCommit(repo, runtime, 'slot-b', watchdog.slotDir('slot-b'), b);
  atomicSymlink(watchdog.slotDir('slot-b'), watchdog.activeLinkPath);
  const enactedState = { ...initial, activeSlot: 'slot-b', activeCommit: b, previousCommit: a,
    commitHistory: [a], activeProposalId: 'p-1', enactedAtMs: 100,
    enactmentHistory: appendEnactment(initial, { kind: 'enact', effectiveAtMs: 100,
      commit: b, previousCommit: a, version: 'v1.0.1', reasonType: 'ordinary', reason: 'passed',
      proposalId: 'p-1', reviewId: 'r-1' }) };
  watchdog.writeState(enactedState);
  assert.equal(git('rev-parse', `${watchdog.enactmentRefPrefix}/000000000002`), b);
  assert.equal(git('rev-parse', 'HEAD'), c);
  watchdog.finishActiveTransition = () => { throw new Error('interrupted after durable state'); };
  assert.throws(() => watchdog.forceRollback('fixture crash', { proposalId: 'p-1', commit: b },
    { kind: 'crash_rollback', effectiveAtMs: 110, proposalId: 'p-1' }), /interrupted/);
  assert.equal(watchdog.readState().activeCommit, a);
  assert.equal(realpathSync(watchdog.activeLinkPath), watchdog.slotDir('slot-b'));
  const reopened = new PolityWatchdog({ repoDir: repo, runtimeRootDir: runtime,
    signingKey: 'fixture-key', entryRelPath: 'health.ts', publicMirrorRemote: '',
    publicMirrorToken: null, autoDeployWorker: false });
  assert.equal(realpathSync(reopened.activeLinkPath), reopened.slotDir('slot-a'));
  assert.equal(reopened.readEnactmentHistory().length, 3);
  assert.deepEqual(reopened.readEnactmentHistory().map(e => e.kind), ['genesis', 'enact', 'crash_rollback']);
  assert.equal(reopened.readEnactmentHistory()[2].targetCommit, b);
  assert.equal(reopened.readEnactmentHistory()[2].reviewId, 'r-1');
  assert.equal(git('rev-parse', `${watchdog.enactmentRefPrefix}/000000000003`), a);
  assert.equal(git('rev-parse', 'HEAD'), c);

  const legacyRoot = join(root, 'legacy');
  const legacy = new PolityWatchdog({ repoDir: repo, runtimeRootDir: legacyRoot,
    signingKey: 'fixture-key', entryRelPath: 'health.ts', publicMirrorRemote: '',
    publicMirrorToken: null, autoDeployWorker: false });
  const oldState = { activeSlot: 'slot-b', activeCommit: b, activeVersion: 'v1.2.3',
    previousCommit: a, commitHistory: [a], enactedAtMs: 42, activeProposalId: 'old-p',
    postVetoDeadlineMs: null, lastRollbackReason: null };
  writeFileSync(legacy.statePath, JSON.stringify(oldState));
  assert.deepEqual(legacy.readState(), oldState);
  const snapshot = readEnactmentHistory(legacy.readState());
  assert.equal(snapshot.length, 1);
  assert.equal(snapshot[0].kind, 'legacy_snapshot');
  assert.equal(snapshot[0].atMs, null);
  assert.deepEqual(snapshot[0].knownPriorCommits, [a]);
  const baseline = legacy.ensureEnactmentBaseline(500);
  assert.equal(baseline.enactmentHistory[0].atMs, 500);
  assert.equal(baseline.enactmentHistory[0].effectiveAtMs, 500);
  assert.equal(legacy.ensureEnactmentBaseline(900).enactmentHistory[0].atMs, 500);
  assert.equal(JSON.parse(readFileSync(legacy.statePath)).enactmentHistory[0].kind, 'legacy_snapshot');
  assert.throws(() => legacy.writeState({ ...baseline, enactmentHistory: [{ ...baseline.enactmentHistory[0], atMs: 700 }] }),
    /cannot be rewritten/);
  assert.equal(git('rev-parse', `${legacy.enactmentRefPrefix}/000000000001-legacy-0`), a);
  assert.equal(existsSync(legacy.statePath), true);
  const legalRepo = join(root, 'legal-repo');
  mkdirSync(legalRepo);
  const legalGit = (...args) => execFileSync('git', args, { cwd: legalRepo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  legalGit('init');
  legalGit('config', 'user.name', 'Enactment Fixture');
  legalGit('config', 'user.email', 'enactments@example.invalid');
  cpSync(fileURLToPath(new URL('../constitution', import.meta.url)), join(legalRepo, 'constitution'), { recursive: true });
  mkdirSync(join(legalRepo, 'laws/society/demo'), { recursive: true });
  writeFileSync(join(legalRepo, 'laws/society/demo/one.ts'), 'export const one = 1;\n');
  writeFileSync(join(legalRepo, 'health.ts'), 'console.log("healthy");\n');
  writeFileSync(join(legalRepo, 'package.json'), '{"type":"module"}\n');
  legalGit('add', '.'); legalGit('commit', '-m', 'legal genesis fixture');
  const legalGenesis = legalGit('rev-parse', 'HEAD');
  symlinkSync(fileURLToPath(new URL('../node_modules', import.meta.url)), join(legalRepo, 'node_modules'), 'dir');
  const legalKey = 'fixture-only-enactment-key';
  const legal = new PolityWatchdog({ repoDir: legalRepo, runtimeRootDir: join(root, 'legal-runtime'),
    signingKey: legalKey, entryRelPath: 'health.ts', publicMirrorRemote: '',
    publicMirrorToken: null, autoDeployWorker: false });
  legal.initializeGenesis(legalGenesis);
  const voteRole = 'observer-role';
  const guildId = 'fixture-guild';
  const enactLegal = async (proposalId, baseCommit, path, content) => {
    const patch = createAndVerifyProposalPatch({ repoDir: legalRepo, baseCommit, proposalId,
      commitMessage: proposalId, edits: [{ path, op: 'write', content }] });
    assert.ok(patch.candidateCommit, String(patch.error));
    const now = Date.now();
    const evidence = await authorizeFixture(legal, patch.candidateCommit, {
      proposalId, guildId, proposerDomain: 'fixture', title: proposalId, summary: proposalId,
      proposedAtMs: now, evaluatedAtMs: now, testsPassed: true, testSummary: 'ok',
      courtApproved: true, courtNotes: 'ok', observerRoleId: voteRole,
      signedActions: [], mode: 'enact',
    });
    const result = legal.activateProposal(patch.candidateCommit, evidence);
    assert.equal(result.ok, true, result.error);
    const beforeReplay = legal.readEnactmentHistory().length;
    assert.equal(legal.activateProposal(patch.candidateCommit, evidence).ok, true);
    assert.equal(legal.readEnactmentHistory().length, beforeReplay);
    return patch.candidateCommit;
  };
  for (const tier of ['restricted', 'constitutional']) {
    const proposalId = 'early-' + tier, start = Date.now(), day = 86_400_000;
    const config = { repoDir: legalRepo, runtimeRootDir: join(root, proposalId), signingKey: legalKey,
      entryRelPath: 'health.ts', publicMirrorRemote: '', publicMirrorToken: null, autoDeployWorker: false };
    const wd = new PolityWatchdog(config);
    wd.initializeGenesis(legalGenesis);
    const path = tier === 'restricted' ? 'laws/police/safety.ts' : 'constitution/early.ts';
    const { candidateCommit: candidate } = createAndVerifyProposalPatch({ repoDir: legalRepo,
      baseCommit: legalGenesis, proposalId, commitMessage: proposalId, edits: [{ path, op:'write', content:'export const rule = true;\n' }] });
    assert.ok(candidate);
    const evidence = await authorizeFixture(wd, candidate, {
      proposalId, guildId, proposerDomain: 'fixture', title: proposalId, summary: proposalId, proposedAtMs: start,
      evaluatedAtMs: start + 100, testsPassed:true, testSummary:'ok', courtApproved:true, courtNotes:'ok',
      observerRoleId:voteRole, signedActions:[], mode:'enact',
    });
    const vote = (actorUserId, offset, kind='observer_vote_approve', roles=[voteRole]) => signHumanAction({
      actionId: actorUserId+offset, kind, guildId, actorUserId, actorRoleIds:roles, targetId:proposalId,
      source:'discord', timestampMs:start+offset, data:{},
    },legalKey);
    const a = vote('a',1), b = vote('b',2), reject = 'observer_vote_reject';
    for (const votes of [[a,a,vote('a',3)], [a,vote('b',2,undefined,[])], [a,{...b,signature:'bad'}],
        [a,vote('b',-1)], [a,vote('b',101)], [a,b,vote('b',3,reject)], [a,b,vote('c',4,reject),vote('d',5,reject)]]) {
      const denied=wd.activateProposal(candidate, {...evidence,signedActions:votes});
      assert.equal(denied.ok,false);
      assert.equal(wd.readState().activeCommit,legalGenesis);
    }
    const gate = { repoDir:legalRepo, oldCommit:legalGenesis, newCommit:candidate,
      evidence:{ ...evidence, signedActions:[a,b] }, earlyApplicationBase:legalGenesis };
    assert.equal(evaluateGateRequest(gate,legalKey).approved,true);
    assert.equal(evaluateGateRequest(gate,legalKey,{...INITIAL_CONSTITUTION,earlyApprovals:undefined}).approved,false);
    assert.equal(evaluateGateRequest({...gate,earlyApplicationBase:candidate},legalKey).approved,false);
    const applied=wd.activateProposal(candidate,{...evidence,signedActions:[a,b]});
    assert.equal(applied.ok,true,applied.error);
    assert.equal(applied.verdict.tier,tier);
    assert.equal(applied.state.postVetoDeadlineMs,start+day);
    const reopened=new PolityWatchdog(config);
    const check=(elapsed, ballots)=>reopened.evaluatePostVetoAndMaybeRollback({
      ...evidence, mode:'post_veto_check',targetCommit:candidate,evaluatedAtMs:start+elapsed,
      signedActions:ballots,postVetoDeadlineMs:start+1,earlyTier:'restricted',
    });
    const tied=[a,b,vote('b',200,reject)];
    const journal = join(config.runtimeRootDir,'reviews',evidence.reviewId);
    const intact = readFileSync(journal);
    rmSync(journal);
    try { assert.throws(() => check(day,tied), /review|post-veto|ENOENT/i); }
    finally { writeFileSync(journal,intact,{mode:0o600}); }
    const interim=check(300,tied);
    assert.equal(interim.rolledBack,false);
    assert.equal(interim.verdict.tally.approve,1);
    assert.equal(interim.verdict.tally.reject,1);
    const final=check(day+20,[...tied,vote('b',day+1)]);
    assert.equal(final.rolledBack,tier==='constitutional');
    if (tier==='restricted') {
      assert.equal(check(day+30,[...tied,vote('a',day-1,'observer_rollback')]).rolledBack,true);
    }
    assert.equal(reopened.readState().activeCommit,legalGenesis);
  }
  console.log('[PASS] Two verified Observers can apply early, preserving original votes, deadline, tie rules and rollback');
  const firstLaw = await enactLegal('law-one', legalGenesis,
    'laws/society/demo/one.ts', 'export const one = 2;\n');
  const secondLaw = await enactLegal('law-two', firstLaw,
    'laws/society/demo/two.ts', 'export const two = 1;\n');
  assert.equal(legal.readEnactmentHistory().length, 3);
  const voteAt = Date.now();
  const rollbackVote = signHumanAction({ actionId: 'rollback-law-one', kind: 'observer_rollback',
    guildId, actorUserId: 'observer-1', actorRoleIds: [voteRole], targetId: 'law-one',
    source: 'discord', timestampMs: voteAt, data: {} }, legalKey);
  const partialResult = legal.evaluatePostVetoAndMaybeRollback({
    proposalId: 'law-one', guildId, proposerDomain: 'fixture', title: 'law-one', summary: 'law-one',
    proposedAtMs: voteAt, evaluatedAtMs: voteAt, testsPassed: true, testSummary: 'ok',
    courtApproved: true, courtNotes: 'ok', observerRoleId: voteRole,
    signedActions: [rollbackVote], mode: 'post_veto_check', targetCommit: firstLaw,
  });
  assert.equal(partialResult.rolledBack, true, partialResult.verdict.reason);
  assert.notEqual(partialResult.state.activeCommit, secondLaw);
  assert.notEqual(partialResult.state.activeCommit, firstLaw);
  assert.equal(legal.readEnactmentHistory().at(-1).kind, 'partial_revert');
  assert.equal(legal.readEnactmentHistory().at(-1).targetCommit, firstLaw);
  assert.equal(legal.readEnactmentHistory().at(-1).reviewId, legal.readEnactmentHistory()[1].reviewId);
  assert.equal(legal.readEnactmentHistory().at(-1).previousCommit, secondLaw);
  const latest = new PolityWatchdog({ repoDir: legalRepo, runtimeRootDir: join(root, 'latest-runtime'),
    signingKey: legalKey, entryRelPath: 'health.ts', publicMirrorRemote: '',
    publicMirrorToken: null, autoDeployWorker: false });
  latest.initializeGenesis(legalGenesis);
  const latestAt = Date.now();
  const latestEvidence = await authorizeFixture(latest, firstLaw, {
    proposalId: 'latest-law', guildId, proposerDomain: 'fixture', title: 'latest-law', summary: 'latest-law',
    proposedAtMs: latestAt, evaluatedAtMs: latestAt, testsPassed: true, testSummary: 'ok',
    courtApproved: true, courtNotes: 'ok', observerRoleId: voteRole,
    signedActions: [], mode: 'enact',
  });
  assert.equal(latest.activateProposal(firstLaw, latestEvidence).ok, true);
  const latestVoteAt = Date.now();
  const latestVote = signHumanAction({ actionId: 'rollback-latest-law', kind: 'observer_rollback',
    guildId, actorUserId: 'observer-2', actorRoleIds: [voteRole], targetId: 'latest-law',
    source: 'discord', timestampMs: latestVoteAt, data: {} }, legalKey);
  const latestRollback = latest.evaluatePostVetoAndMaybeRollback({
    proposalId: 'latest-law', guildId, proposerDomain: 'fixture', title: 'latest-law', summary: 'latest-law',
    proposedAtMs: latestVoteAt, evaluatedAtMs: latestVoteAt, testsPassed: true, testSummary: 'ok',
    courtApproved: true, courtNotes: 'ok', observerRoleId: voteRole,
    signedActions: [latestVote], mode: 'post_veto_check', targetCommit: firstLaw,
  });
  assert.equal(latestRollback.rolledBack, true, latestRollback.verdict.reason);
  assert.equal(latestRollback.state.activeCommit, legalGenesis);
  assert.deepEqual(latest.readEnactmentHistory().map(e => e.kind), ['genesis', 'enact', 'post_veto_rollback']);
  assert.equal(latest.readEnactmentHistory()[2].reviewId, latest.readEnactmentHistory()[1].reviewId);
  console.log('[PASS] Ordered enactment ledger, legacy migration, Git retention, latest/partial veto and crash recovery');
} finally {
  rmSync(root, { recursive: true, force: true });
}
