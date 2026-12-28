import './native-storage.mjs';
import { buildPolicyContext, savePolicyFrame } from '../laws/governance/policy-context.ts';
import { policySourceDigest } from '../laws/governance/policy-store.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, chownSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PolityStorage } from '../host/physics/storage.ts';
import { setPhysicsAiRequesterForTests, setPhysicsDecisionRequesterForTests } from '../host/physics/ai.ts';
import { createIndependentReviewer } from '../host/watchdog/reviewer.ts';
import { candidateDiff, candidateIdentity } from '../host/watchdog/candidate.ts';
import { checkMandateScope } from '../constitution/mandate-scope.ts';
import { WatchdogIpcClient, WatchdogIpcServer } from '../host/watchdog/ipc.ts';
import { PolityWatchdog } from '../host/watchdog/index.ts';
import { policyDigest, scoreDigest } from '../host/watchdog/review-contract.ts';
import { ReviewBook } from '../host/watchdog/reviews.ts';
import { setParticipation } from '../laws/democracy/store.ts';

const originalDirectory = process.cwd();
const project = fileURLToPath(new URL('..', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'review-worker-fixture-'));
const repoDir = join(root, 'repo'), data = join(root, 'data');
const git = (...args) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const polityDbPath = join(data, 'polity.sqlite'), archiveDbPath = join(data, 'archive.sqlite');
let server;
const storage = new PolityStorage({ polityDbPath, archiveDbPath, databaseDbPath: ':memory:' });
try {
  mkdirSync(repoDir);
  chmodSync(root, 0o755);
  for (const path of ['config.ts', 'tsconfig.json', 'package.json', 'constitution', 'host', 'laws', 'engines', 'scripts']) {
    cpSync(join(project, path), join(repoDir, path), { recursive: true, filter: (file, dest) => {
      if (dest === join(repoDir, path)) return true;
      if (path === 'scripts') return /\.ts$/.test(file);
      return !/\/(?:node_modules|dist|__pycache__|\.[^/]+)(?:\/|$)/.test(file.slice(project.length - 1)) &&
        (!/\.[^/]+$/.test(file) || /\.(?:ts|tsx|mjs|js|json|md)$/.test(file));
    } });
  }
  git('init');
  git('config', 'user.name', 'Review Worker');
  git('config', 'user.email', 'review@example.invalid');
  const path = 'laws/society/demo.ts';
  writeFileSync(join(repoDir, path), 'export const delay = 8;\n');
  git('add', '-A'); git('commit', '-m', 'approved source');
  const baseCommit = git('rev-parse', 'HEAD');
  writeFileSync(join(repoDir, path), 'export const delay = 6;\n');
  git('add', path); git('commit', '-m', 'candidate');
  const candidateCommit = git('rev-parse', 'HEAD');
  symlinkSync(join(project, 'node_modules'), join(repoDir, 'node_modules'));
  // Neither the working tree nor an untracked host override can choose who scores.
  writeFileSync(join(repoDir, 'host/watchdog/review-worker.ts'), "throw new Error('not the active reviewer');\n");
  const scope = checkMandateScope(repoDir, baseCommit, candidateCommit, [path]);
  assert.equal(scope.invalid, undefined, scope.invalid);
  assert.equal(scope.protected, false);
  assert.equal(checkMandateScope(repoDir, baseCommit, candidateCommit, ['laws/governance/proposal-panel.ts']).protected, false);
  const guildId = '1234', proposalId = 'real-worker', asOfMs = 1700000000000;
  const archive = storage.getArchiveDb(false);
  archive.exec(`
    CREATE TABLE channels(guild_id TEXT, channel_id TEXT, parent_id TEXT, is_thread INTEGER, is_private INTEGER);
    CREATE TABLE messages(message_id TEXT, guild_id TEXT, channel_id TEXT, author_id TEXT, content TEXT,
      is_bot INTEGER, deleted INTEGER, created_at INTEGER, reply_to TEXT, edited_at INTEGER);
    INSERT INTO channels VALUES ('1234','77',NULL,0,0),('1234','88',NULL,0,0);`);
  const add = archive.prepare("INSERT INTO messages VALUES (?, '1234', ?, ?, ?, 0, 0, ?, NULL, NULL)");
  add.run('court-only', '77', 'former', '司法審査だけの公開資料', asOfMs - 5_000);
  add.run('first', '77', 'a', '通知の待ち時間は短い方がいい', asOfMs - 100);
  add.run('second', '77', 'b', '通知で困ったことはないです', asOfMs - 80);
  add.run('stopped', '77', 'c', 'do not send stopped', asOfMs - 50);
  add.run('secret', '88', 'a', 'do not send private', asOfMs - 50);
  add.run('edited', '77', 'a', 'do not send edited', asOfMs - 1000);
  archive.prepare("UPDATE messages SET edited_at=? WHERE message_id='edited'").run(asOfMs + 1);
  add.run('future', '77', 'a', 'do not send future', asOfMs + 1);
  setParticipation(storage, guildId, 'c', false, asOfMs);
  const frame = buildPolicyContext({ now: () => asOfMs, host: { activeCommit: baseCommit }, services: new Map() }, storage, guildId);
  savePolicyFrame(storage, frame);
  const digest = policySourceDigest({ guildId, id: 'court-only', authorId: 'former', channelId: '77',
    content: '司法審査だけの公開資料', createdAtMs: asOfMs - 5_000 });
  const policyReference = { frameId: frame.id, digest: policyDigest(frame.evidence.visionDigest, {
    frameId: frame.id, sources: [{ id: 'court-only', available: true, digest }],
  }) };
  storage.close();
  if (process.getuid() === 0) {
    chownSync(data, 65534, 65534);
    for (const f of readdirSync(data)) chownSync(join(data, f), 65534, 65534);
  }
  const job = {
    request: { proposalId, guildId, baseCommit, candidateCommit, policyReference, sourceMessageIds: ['court-only'], title: 'Drafter claim', summary: 'Drafter story',
      rationale: { issue: 'Drafter issue', currentState: 'old', proposedChange: 'new', expectedBurden: 'none', observableResult: 'ok' } },
    binding: { ...candidateIdentity(repoDir, baseCommit, candidateCommit), candidateCommit, asOfMs, guildId,
      proposalId, reviewId: '1'.repeat(64), revision: 1 },
    diff: candidateDiff(repoDir, baseCommit, candidateCommit), changedFiles: [path], tier: 'ordinary',
  };
  const calls = [], votes = [], usage = { estimatedUsd: 0.00001, promptTokens: 20, completionTokens: 1, cachedTokens: 0 };
  const impactBrief = '【変わること】待ち時間を8から6へ【対象・対象外】通知機能【良い点】短縮【懸念・制約】通知頻度が上がる';
  setPhysicsAiRequesterForTests(async req => {
    if (req.role === 'citizen_slot_eval' || req.role === 'citizen_slot_eval_b') {
      const input = JSON.stringify(req.messages);
      assert.doesNotMatch(input, /Drafter|do not send|judicial only|司法審査だけの公開資料/);
      assert.equal(req.spec.provider, 'openai');
      assert.equal(req.spec.model, 'gpt-6-luna');
      assert.equal(req.spec.reasoningEffort, 'low');
      assert.equal(req.spec.serviceTier, 'flex');
      assert.ok(req.tools.some(t => t.function.name === 'read_personal_history'));
      votes.push(input);
      const low = req.role.endsWith('_b') && input.includes('困った');
      return { provider: req.spec.provider, model: req.spec.model, text: '', usage, toolCalls: [
        { id: 'assessment', type: 'function', function: { name: 'submit_assessment',
          arguments: JSON.stringify({ approvalPct: low ? 50 : 70, reason: '本人の希望との比較' }) } },
      ] };
    }
    calls.push(req.role);
    const court = req.role === 'constitutional_patch_review';
    if (court && JSON.stringify(req.messages).includes('Drafter claim')) assert.match(JSON.stringify(req.messages), /司法審査だけの公開資料/);
    if (!court) assert.doesNotMatch(JSON.stringify(req.messages), /Drafter|do not send/);
    return { provider: req.spec.provider, model: req.spec.model, text: court ? '' : JSON.stringify({ impactBrief }),
      toolCalls: court ? [{ id: 'c1', type: 'function', function: { name: 'deliver_patch_verdict',
        arguments: JSON.stringify({ approved: true, notes: 'judicial only' }) } }] : [], usage };
  });
  setPhysicsDecisionRequesterForTests(async () => assert.fail('No Jev in the binding ballot'));
  let members = ['a', 'b', 'c'];
  const reviewer = createIndependentReviewer({
    repoDir, polityDbPath, archiveDbPath, guildIds: [guildId], discordToken: 'unused-fixture', uid: 65534, gid: 65534,
    electorate: async () => ({ publicChannelIds: ['77'], memberIds: members }),
  });
  const checkpoints = [];
  const signingKey = 'offline review and IPC test';
  const watchdog = new PolityWatchdog({ repoDir, runtimeRootDir: join(root, 'wd'), signingKey,
    publicMirrorRemote: '', autoDeployWorker: false, entryRelPath: 'host/boot.ts', childUid: 65534, childGid: 65534 });
  watchdog.initializeGenesis(baseCommit);
  watchdog.setReviewer((work, save) => reviewer(work, checkpoint => {
    checkpoints.push(checkpoint);
    return save(checkpoint);
  }), { revalidate: true });
  // The scratch path inside an independent review can exceed the Unix socket limit.
  process.chdir(root);
  const socketPath = 'authority.sock';
  server = new WatchdogIpcServer({ watchdog, socketPath, signingKey, now: () => asOfMs, observerRoleId: 'fixture' });
  const ipc = new WatchdogIpcClient(socketPath);
  const result = await ipc.call('review_proposal', {
    ...job.request, currentMemberIds: ['c'], courtApproved: true, spec: { provider: 'wrong' }, testPassed: true,
    title: 'Drafter claim', score: { recommended: true, approvalRatePct: 100 },
  }, 240_000);
  assert.equal(result.testPassed, true, result.testSummary);
  assert.equal(result.courtApproved, true, result.courtNotes);
  assert.equal(result.score?.decision, 'pass');
  assert.equal(result.score.totalActiveCitizens, 2);
  assert.equal(result.score.approvalRatePct, 70);
  assert.deepEqual(checkpoints.map(e => e.kind), ['begin', 'reading', 'reading']);
  assert.ok(checkpoints[0].court.approved);
  assert.deepEqual(checkpoints.slice(1).map(e => e.record.userId).sort(), ['a', 'b']);
  for (const event of checkpoints.slice(1)) assert.deepEqual(Object.keys(event).sort(), ['kind', 'record']);
  assert.deepEqual(calls, ['constitutional_patch_review', 'ballot_impact_brief']);
  assert.equal(votes.length, 2);
  assert.ok(votes.every(text => text.includes('通知で困ったことはないです') !== text.includes('通知の待ち時間は短い方がいい')));
  const evidence = {
    proposalId, guildId, mode: 'enact', title: job.request.title, summary: job.request.summary,
    targetCommit: candidateCommit, testsPassed: result.testPassed, testSummary: result.testSummary,
    courtApproved: result.courtApproved, courtNotes: result.courtNotes, socialBallot: result.summary,
    reviewId: result.binding.reviewId, reviewRevision: result.binding.revision,
    reviewDiffDigest: result.binding.diffDigest, reviewScoreDigest: scoreDigest(result.score),
  };
  const enacted = await ipc.call('activate_proposal', { newCommit: candidateCommit, evidence }, 240_000);
  assert.equal(enacted.ok, true, enacted.error);
  assert.equal(watchdog.readState().activeCommit, candidateCommit);
  assert.equal((await ipc.call('activate_proposal', { newCommit: candidateCommit, evidence })).version, enacted.version);
  await server.close(); server = undefined;
  const refresh = () => reviewer({ ...job, priorCourt: checkpoints[0].court, verifyOnly: { assessment: result.score.assessment, impactBrief } }, () => assert.fail());
  assert.equal((await refresh()).inputState, 'matches');
  members = ['a', 'c'];
  assert.equal((await refresh()).inputState, 'changed');
  assert.equal(votes.length, 2);
  assert.equal(calls.length, 2);
  const after = new PolityStorage({ polityDbPath, archiveDbPath, databaseDbPath: ':memory:' });
  assert.equal(after.polityDb.prepare('SELECT COUNT(*) n FROM ai_spend_ledger').get().n, 4);
  assert.equal(after.polityDb.prepare('SELECT COUNT(*) n FROM citizen_eval_cache').get().n, 0);
  members = ['a', 'b', 'c'];
  after.setLawKv('governance', 'policy_frame:' + guildId + ':' + frame.id, { ...frame.evidence, visionDigest: 'altered' }, asOfMs);
  assert.equal((await refresh()).inputState, 'changed', 'the reviewer re-reads the original policy frame');
  assert.equal(votes.length, 2, 'a changed purpose cannot trigger new votes under the same review');
  savePolicyFrame(after, frame);
  assert.equal((await refresh()).inputState, 'matches');
  after.close();
  // A second, disposable H_old has an adopted paired_single rule. The live
  // checkout above is still unusable and must not supply the policy.
  members = ['a', 'b', 'c'];
  git('checkout', '--detach', baseCommit);
  const charter = join(repoDir, 'constitution/charter.ts');
  writeFileSync(charter, readFileSync(charter, 'utf8').replace("stabilityMode: 'off'", "stabilityMode: 'paired_single'"));
  git('commit', '-m', 'fixture of already adopted stability rule', '--', 'constitution/charter.ts');
  const adopted = git('rev-parse', 'HEAD');
  writeFileSync(join(repoDir, path), 'export const delay = 6;\n');
  git('commit', '-m', 'new proposal under already adopted rule', '--', path);
  const next = git('rev-parse', 'HEAD');
  const book = new ReviewBook(repoDir, join(root, 'signed'), 'test-fixture-only');
  const current = new PolityStorage({ polityDbPath, archiveDbPath, databaseDbPath: ':memory:' });
  const newFrame = buildPolicyContext({ now: () => asOfMs, host: { activeCommit: adopted }, services: new Map() }, current, guildId);
  savePolicyFrame(current, newFrame);
  current.close();
  const request = { ...job.request, baseCommit: adopted, candidateCommit: next, proposalId: 'paired',
    policyReference: { frameId: newFrame.id, digest: policyDigest(newFrame.evidence.visionDigest, {
      frameId: newFrame.id, sources: [{ id: 'court-only', available: true, digest }],
    }) } };
  const held = await book.assess(request, reviewer, () => adopted, () => asOfMs);
  assert.equal(held.status, 'mandate_held', held.testSummary + ' ' + held.reason);
  assert.equal(held.score.assessment.stabilityMode, 'paired_single');
  assert.deepEqual(held.score.stability, { count: 2, aTenths: 1400, lowerTenths: 1200, neutralizedTenths: 1000 });
  assert.equal(votes.length, 6);
  assert.equal((await book.assess(request, reviewer, () => adopted, () => asOfMs + 100)).status, 'mandate_held');
  assert.equal(votes.length, 6);
  const changed = new PolityStorage({ polityDbPath, archiveDbPath, databaseDbPath: ':memory:' });
  changed.getArchiveDb(false).prepare("UPDATE messages SET deleted=1 WHERE message_id='court-only'").run();
  changed.close();
  assert.equal((await refresh()).inputState, 'changed', 'Loss of a court-only reference invalidates approval');
  assert.equal(votes.length, 6);
  assert.throws(() => book.requireApproval(next, { proposalId: 'paired' }, asOfMs + 100), /completed Watchdog review/);
  console.log('[PASS] Adopted double reading under H_old holds a single-person outcome without polling again');
  console.log('[PASS] Real H_old test and review processes, scoped public data, budget ledger and readback without inference');
} finally {
  if (server) await server.close();
  process.chdir(originalDirectory);
  if (storage.polityDb.open) storage.close();
  setPhysicsAiRequesterForTests(null); setPhysicsDecisionRequesterForTests(null);
  rmSync(root, { recursive: true, force: true });
}
