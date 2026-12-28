import { INITIAL_CONSTITUTION } from '../constitution/charter.ts';
import { judicialInputs } from '../host/watchdog/judicial-inputs.ts';
import { recentCourtRulings } from '../laws/governance/court.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PolityStorage } from '../host/physics/storage.ts';
import { PolityWatchdog } from '../host/watchdog/index.ts';
import { createInProcessWatchdogIpc } from '../host/watchdog/ipc.ts';
import { ProposalSandboxSession } from '../host/watchdog/sandbox.ts';
import { runIndependentReview } from '../host/watchdog/review-execution.ts';
import { evaluateAndFinalizeSandboxSubmission } from '../laws/governance/submission-gate.ts';
import { advanceAllOpenProposals, advanceSingleProposal } from '../laws/governance/brake.ts';
import { readPolicyRecord } from '../laws/governance/policy-context.ts';
import { pendingReview } from '../laws/governance/mandate.ts';
import { memoryArchive } from './public-memory.mjs';

const root = mkdtempSync(join(tmpdir(), 'pending-mandate-'));
const repoDir = join(root, 'repo'), runtimeRootDir = join(root, 'wd');
const git = (...args) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const storage = new PolityStorage({ polityDbPath: ':memory:', databaseDbPath: ':memory:', archiveDbPath: ':memory:' });
const guildId = 'g', signingKey = 'only-a-local-watchdog-test-key';
const verifyCommand = { cmd: process.execPath, args: ['-e', 'process.exit(0)'] };
let now = 1700000000000;
try {
  mkdirSync(join(repoDir, 'laws/police'), { recursive: true });
  cpSync(fileURLToPath(new URL('../constitution', import.meta.url)), join(repoDir, 'constitution'), { recursive: true });
  writeFileSync(join(repoDir, 'laws/police/notice.ts'), 'export const amount = 1;\n');
  writeFileSync(join(repoDir, 'package.json'), '{"type":"module"}');
  git('init'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
  git('add', '.'); git('commit', '-m', 'original');
  const baseCommit = git('rev-parse', 'HEAD');
  symlinkSync(fileURLToPath(new URL('../node_modules', import.meta.url)), join(repoDir, 'node_modules'));
  const rows = ['a', 'b'].map((authorId, i) => ({ guildId, id: 'src-' + authorId, channelId: 'visible',
    authorId, content: '原文-' + authorId, createdAtMs: now - 100 + i }));
  const archive = memoryArchive(rows);
  const calls = [], synced = [], privateSyncs = [];
  let fail = 'b', positive = true, participantIds = ['a', 'b'];
  const rationale = { issue: '連絡の遅れ', currentState: '標準通知', proposedChange: '通知を早める',
    expectedBurden: '表示回数', observableResult: '待ち時間を測る' };
  const clock = () => now;
  const ctx = { now: clock, log() {}, services: { get(name) {
    if (name === 'society/archive') return archive;
    if (name === 'society/web-portal') return { isConfigured: () => true, syncProposal: async p => { synced.push(p); },
      syncProposalCitizenEvals: async p => { privateSyncs.push(p); } };
    if (name === 'democracy') return { evaluateProposal: async () => assert.fail('No drafter-side scorer') };
  } }, host: { repoDir, activeCommit: baseCommit, discord: null, storage,
    canonicalAi: async req => {
      if (req.role === 'citizen_slot_eval') {
        assert.equal(INITIAL_CONSTITUTION.canonicalBallotModel.provider, 'openai');
        const payload = JSON.stringify(req.messages);
        assert.doesNotMatch(payload, /起草者の誘導|推奨されている/);
        const subjects = rows.filter(row => payload.includes(row.content));
        assert.equal(subjects.length, 1);
        const id = subjects[0].authorId;
        calls.push(id);
        if (id === fail) throw Object.assign(new Error('capacity'), { status: 429, retryAfterMs: 300_000 });
        return { text: JSON.stringify({ approvalPct: positive ? 70 : 40, reason: 'fixture' }) };
      }
      calls.push(req.role);
      if (req.role === 'constitutional_patch_review') return { text: '', toolCalls: [{ type: 'function', id: 'j',
        function: { name: 'deliver_patch_verdict', arguments: JSON.stringify({ approved: true, notes: 'checked' }) } }] };
      assert.equal(req.role, 'ballot_impact_brief');
      assert.doesNotMatch(JSON.stringify(req.messages), /起草者の誘導|推奨されている/);
      return { text: JSON.stringify({ impactBrief: '【変わること】通知回数を変更【対象・対象外】通知機能【良い点】周知が早くなる【懸念・制約】頻度が上がる' }) };
    },
    ballotDecide: async req => {
      assert.equal(INITIAL_CONSTITUTION.canonicalBallotModel.provider, 'openrouter-decisions');
      const id = req.state.citizen.publicMessages.includes('原文-a') ? 'a' : 'b';
      calls.push(id);
      if (id === fail) throw new Error('interrupted');
      return { answers: { u0: { type: 'noul', noul: positive ? 0.7 : 0.4 } } };
    } } };
  const config = { repoDir, runtimeRootDir, signingKey, entryRelPath: 'constitution/runtime.ts', publicMirrorRemote: '' };
  const start = () => {
    const wd = new PolityWatchdog(config);
    if (!wd.readState()) wd.initializeGenesis(baseCommit);
    wd.setReviewer(async (job, save) => {
      if (!job.verifyOnly && !job.progress && !job.previousAssessment) {
        const staged = pendingReview(storage, job.binding.guildId, job.binding.proposalId);
        assert.ok(staged?.request.bundleBase64, 'the exact bundle is recoverable before the external review');
        assert.equal(staged.identity.tree, job.binding.tree);
        assert.equal(storage.polityDb.prepare('SELECT status FROM proposals WHERE proposal_id=?')
          .get(job.binding.proposalId).status, 'review_pending');
      }
      const clean = new PolityStorage({ polityDbPath: ':memory:', databaseDbPath: ':memory:', archiveDbPath: ':memory:' });
      try {
        const ref = job.request.policyReference;
        for (const frameId of [ref?.frameId, ref?.planningFrameId].filter(Boolean)) {
          const key = 'policy_frame:g:' + frameId;
          clean.setLawKv('governance', key, storage.getLawKv('governance', key));
        }
        const correction = storage.getLawKv('governance', 'policy_re_review:g:' + job.binding.proposalId);
        if (correction) clean.setLawKv('governance', 'policy_re_review:g:' + job.binding.proposalId, correction);
        return await runIndependentReview(job, { ctx, storage: clean, currentMemberIds: new Set(participantIds), repoDir, save,
          verify: () => ({ ok: true, summary: 'independent' }) });
      } finally { clean.close(); }
    }, { revalidate: true });
    ctx.host.watchdog = createInProcessWatchdogIpc({ watchdog: wd, signingKey, now: clock, observerRoleId: 'role' });
    return wd;
  };
  let wd = start();
  const submit = async (proposalId, value, extra = {}) => {
    const session = new ProposalSandboxSession({ repoDir, baseCommit, proposalId });
    try {
      session.writeFile('laws/police/notice.ts', 'export const amount = ' + value + ';\n');
      return await evaluateAndFinalizeSandboxSubmission(ctx, storage, {
        guildId, proposalId, baseCommit, session, verifyCommand, attemptNumber: 1, rationale,
        title: '起草者の誘導', summary: '全員に推奨されている', ...extra,
      });
    } finally { session.close(); }
  };

  const missing = await submit('withdrawn-citation', 20, { sourceMessageIds: ['src-a', 'deleted-source'] });
  assert.equal(missing.finalized, false);
  assert.equal(missing.retryable, true);
  assert.match(missing.feedback.error, /根拠/);
  assert.equal(pendingReview(storage, guildId, 'withdrawn-citation'), null);
  assert.equal(wd.getProposalFirstSeenAtMs('withdrawn-citation'), null);
  assert.equal(calls.length, 0);
  const first = await submit('one', 2, { sourceMessageIds: ['src-a'] });
  assert.equal(first.record.status, 'review_pending');
  assert.equal(first.finalized, true);
  assert.equal(first.retryable, false);
  assert.equal(first.record.socialScore, undefined);
  assert.equal(wd.getProposalFirstSeenAtMs('one'), null);
  const waiting = pendingReview(storage, guildId, 'one');
  assert.ok(waiting && !waiting.request.bundleBase64);
  assert.equal(waiting.retryAtMs, now + 300_000, 'Honor a busy provider’s retry delay');
  assert.deepEqual(calls.sort(), ['a', 'b', 'ballot_impact_brief', 'constitutional_patch_review'].sort());
  const pending = await advanceAllOpenProposals(ctx, storage, guildId);
  assert.equal(pending[0].status, 'review_pending');
  assert.equal(calls.length, 4);
  await assert.rejects(ctx.host.watchdog.call('review_proposal', { ...waiting.request, policyReference: undefined }), /Invalid review policy reference/);
  const pendingId = readPolicyRecord(storage, guildId, 'one').record.review.reviewId;
  const headerFile = join(runtimeRootDir, 'reviews', pendingId);
  const rowsFile = headerFile + '.readings', cursorFile = headerFile + '.bytes';
  const readSigned = file => JSON.parse(JSON.parse(readFileSync(file, 'utf8')).json);
  const firstReadings = readFileSync(rowsFile);
  assert.equal(statSync(rowsFile).mode & 0o777, 0o600);
  assert.equal(statSync(cursorFile).mode & 0o777, 0o600);
  assert.equal(readSigned(cursorFile), firstReadings.length);
  assert.deepEqual(readSigned(headerFile).progress.records, []);
  assert.equal(readSigned(rowsFile).userId, 'a');
  assert.doesNotMatch(firstReadings.toString(), /原文-|impactBrief|priorCourt|assessment/);
  // Neither a truncated committed row nor a forged result permits a new draw.
  writeFileSync(rowsFile, firstReadings.subarray(0, -1));
  wd = start();
  await assert.rejects(ctx.host.watchdog.call('review_proposal', waiting.request), /Invalid Watchdog reading log/);
  const changed = Buffer.from(firstReadings);
  changed[changed.indexOf('"mac":"') + 7] ^= 1;
  writeFileSync(rowsFile, changed);
  await assert.rejects(ctx.host.watchdog.call('review_proposal', waiting.request), /Invalid Watchdog review record/);
  assert.equal(calls.length, 4);
  // Crash between the append and the committed byte boundary.
  writeFileSync(rowsFile, firstReadings);
  appendFileSync(rowsFile, '{"json":"interrupted');
  wd = start();
  fail = ''; now = waiting.retryAtMs;
  // A separate submitter closes the same review while the scheduled join is in flight.
  const peer = { ...ctx, host: { ...ctx.host, watchdog: { call: async () => {
    storage.polityDb.prepare("UPDATE proposals SET status='court_rejected' WHERE proposal_id='one'").run();
    throw new Error('late RPC failure');
  } } } };
  assert.equal((await advanceSingleProposal(peer, storage, 'one')).status, 'court_rejected');
  assert.equal(pendingReview(storage, guildId, 'one'), null);
  storage.polityDb.prepare("UPDATE proposals SET status='review_pending' WHERE proposal_id='one'").run();
  storage.setLawKv('governance','waiting_review:g:one',waiting,now);
  const reopened = await advanceAllOpenProposals(ctx, storage, guildId);
  assert.equal(reopened[0].status, 'voting_window');
  assert.equal(wd.getProposalFirstSeenAtMs('one'), now);
  assert.equal(calls.length, 5);
  assert.equal(calls.at(-1), 'b');
  assert.equal(existsSync(rowsFile), false);
  assert.equal(existsSync(cursorFile), false);
  assert.equal('progress' in readSigned(headerFile), false);
  assert.equal(pendingReview(storage, guildId, 'one'), null);
  const policy = readPolicyRecord(storage, guildId, 'one').record;
  assert.deepEqual(policy.rationale, rationale);
  assert.equal(policy.review.revision, 1);
  assert.match(policy.review.policyDigest, /^[0-9a-f]{64}$/);
  assert.equal(policy.review.policyDigest, waiting.request.policyReference.digest);
  assert.equal(policy.sources[0].id, 'src-a');
  assert.match(policy.sources[0].digest, /^[0-9a-f]{64}$/);
  assert.equal(statSync(join(runtimeRootDir, 'reviews')).mode & 0o777, 0o700);
  assert.equal(privateSyncs.length, 0);
  assert.doesNotMatch(JSON.stringify(synced), /selectedIds|src-a|原文-|electorateDigest|inputDigest/);
  const approved = await ctx.host.watchdog.call('review_proposal', waiting.request);
  assert.equal(approved.status, 'reviewed_approved');
  assert.equal(approved.score.policyDigest, policy.review.policyDigest);
  for (const changes of [{ sourceMessageIds: ['src-b'] }, { evidenceSummary: 'reworded' },
    { policyReference: { ...waiting.request.policyReference, digest: 'f'.repeat(64) } },
    { petitionId: 'other' }, { deliberationId: 'other' }]) {
    await assert.rejects(ctx.host.watchdog.call('review_proposal', { ...waiting.request, ...changes }), /different candidate/);
  }
  await assert.rejects(ctx.host.watchdog.call('review_proposal', { ...waiting.request, sourceMessageIds: ['a', 'a'] }), /Invalid review sources/);
  assert.equal(calls.length, 5);
  await assert.rejects(ctx.host.watchdog.call('review_proposal', { ...waiting.request, title: 'rewrite' }), /different candidate/);
  await assert.rejects(ctx.host.watchdog.call('review_proposal', { ...waiting.request, proposalId: 'new-id' }), /already has a review/);
  const db = storage.polityDb;
  const readRow = id => db.prepare('SELECT * FROM proposals WHERE proposal_id=?').get(id);
  now += 24 * 3600_000 + 1;
  const sealed = readRow('one');
  db.prepare('UPDATE proposals SET social_score_json=? WHERE proposal_id=?').run(
    JSON.stringify({ ...JSON.parse(sealed.social_score_json), approvalRatePct: 99 }), 'one');
  assert.equal((await advanceSingleProposal(ctx, storage, 'one')).status, 'stale_conflict');
  assert.equal(wd.readState().activeCommit, baseCommit);
  assert.equal(calls.length, 5);

  positive = false;
  const rejected = await submit('two', 3);
  assert.equal(rejected.record.status, 'ballot_rejected');
  assert.equal(rejected.retryable, false);
  assert.equal(rejected.finalized, true);
  assert.doesNotMatch(JSON.stringify(rejected.feedback), /40|原文|approvalRatePct|Opposition|reason|courtNotes/);
  assert.equal((await advanceSingleProposal(ctx, storage, 'two')).status, 'ballot_rejected');
  assert.equal(privateSyncs.length, 0);
  positive = true;

  const approvedWindow = await submit('three', 4);
  assert.equal(approvedWindow.record.status, 'voting_window');
  const count = calls.length;
  now += 24 * 3600_000 + 1;
  participantIds = ['a'];
  assert.equal((await advanceSingleProposal(ctx, storage, 'three')).status, 'stale_conflict');
  assert.equal(calls.length, count, 'eligibility readback must never rescore');
  assert.equal(wd.readState().activeCommit, baseCommit);
  participantIds = ['a', 'b'];

  const amended = await submit('four', 5);
  const prior = readRow('four').social_score_json;
  assert.equal(amended.record.status, 'voting_window');
  storage.setLawKv('governance', 'policy_re_review:g:four', {
    reviewId: readPolicyRecord(storage, guildId, 'four').record.review.reviewId, status: 'requested' });
  assert.equal((await advanceSingleProposal(ctx, storage, 'four')).status, 'mandate_held');
  now += 24 * 3600_000 + 1;
  assert.equal((await advanceSingleProposal(ctx, storage, 'four')).status, 'mandate_held');
  assert.equal(readRow('four').social_score_json, prior);
  assert.equal(wd.readState().activeCommit, baseCommit);

  fail = 'b';
  assert.equal((await submit('five', 6)).record.status, 'review_pending');
  const started = calls.length;
  rows[0].content = '発言を訂正した';
  now = pendingReview(storage, guildId, 'five').retryAtMs;
  assert.equal((await advanceSingleProposal(ctx, storage, 'five')).status, 'stale_conflict');
  assert.equal(calls.length, started, 'a changed snapshot is not retried');
  fail = '';
  assert.equal((await submit('six', 7)).record.status, 'voting_window');
  const altered = readPolicyRecord(storage, guildId, 'six').record;
  altered.rationale.expectedBurden = '変更後の説明';
  storage.setLawKv('governance', 'policy_record:g:six', altered);
  assert.equal((await advanceSingleProposal(ctx, storage, 'six')).status, 'stale_conflict');
  await assert.rejects(ctx.host.watchdog.call('review_proposal', { ...waiting.request, rationale: undefined }), /Missing policy rationale/);
  assert.equal((await submit('altered-citation', 21, { sourceMessageIds: ['src-a'] })).record.status, 'voting_window');
  const tamperedCitations = readPolicyRecord(storage, guildId, 'altered-citation').record;
  tamperedCitations.sources[0].id = 'src-b';
  storage.setLawKv('governance', 'policy_record:g:altered-citation', tamperedCitations);
  assert.equal(readPolicyRecord(storage, guildId, 'altered-citation'), null);
  assert.equal((await advanceSingleProposal(ctx, storage, 'altered-citation')).status, 'stale_conflict');
  participantIds = [];
  const empty = await submit('empty-electorate', 8);
  assert.equal(empty.record.status, 'ballot_rejected');
  assert.equal(empty.record.socialScore.totalActiveCitizens, 0);
  assert.equal(pendingReview(storage, guildId, 'empty-electorate'), null);
  assert.equal('approvalRatePct' in synced.at(-1).socialScore, false);
  const file = join(runtimeRootDir, 'reviews', policy.review.reviewId);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const signed = JSON.parse(readFileSync(file, 'utf8'));
  assert.doesNotMatch(signed.json, /原文-a|原文-b/);
  writeFileSync(file, JSON.stringify({ ...signed, json: signed.json + ' ' }));
  wd = start();
  await assert.rejects(ctx.host.watchdog.call('review_proposal', waiting.request), /Invalid Watchdog review/);
  assert.equal(wd.readState().activeCommit, baseCommit);
  const discussion = { guildId, deliberationId: 'topic', title: '通知', threadId: 'thread', topicSummary: '通知の負担' };
  const petition = { guildId, petitionId: 'ruling', subject: '通知の審理', verdict: 'unconstitutional', rulingSummary: '再確認',
    recommendedRemediationPaths: ['laws/police/notice.ts'] };
  const saveLinks = () => {
    storage.setLawKv('governance', 'public_deliberations:g', [discussion]);
    storage.setLawKv('governance', 'court_petitions:g', [petition]);
  };
  saveLinks();
  const job = { binding: { guildId, proposalId: 'case' }, request: { deliberationId: 'topic', petitionId: 'ruling' } };
  let quote = 'ある日の会話';
  const page = async () => ({ ok: true, messages: [{ id: 'source', authorId: 'user', createdAtMs: 100, content: quote }] });
  const courtSources = () => judicialInputs(job, ctx, storage, page);
  const observed = courtSources();
  observed.courtContext.services.get('society/archive').getPublicMessagesAround(guildId, 'src-a', { before: 0, after: 0 });
  await observed.readDiscussion(ctx, 'thread', 12);
  observed.onRulings(10, recentCourtRulings(storage, guildId, 10, 'case'));
  const saved = observed.snapshot();
  assert.doesNotMatch(JSON.stringify(saved), /ある日の会話|発言を訂正した|通知の審理/);
  assert.equal(await courtSources().matches(saved), true);
  quote = '編集後';
  assert.equal(await courtSources().matches(saved), false);
  quote = 'ある日の会話';
  discussion.topicSummary = '論点変更'; saveLinks();
  assert.equal(await courtSources().matches(saved), false);
  discussion.topicSummary = '通知の負担'; petition.verdict = 'dismissed'; saveLinks();
  assert.equal(await courtSources().matches(saved), false);
  petition.verdict = 'unconstitutional'; saveLinks();
  assert.equal(await courtSources().matches(saved), true);
  rows[0].deleted = true;
  assert.equal(await courtSources().matches(saved), false);
  rows[0].deleted = false;
  db.prepare("UPDATE proposals SET court_notes='changed' WHERE proposal_id='two'").run();
  assert.equal(await courtSources().matches(saved), false);
  console.log('[PASS] Judicial inputs bind exact sources, previous rulings, petitions and discussion pages without copying their text');
  console.log('[PASS] Signed mandate recovery, fixed-input retries, fresh readback, correction holds and no immediate redrafting');
} finally {
  storage.close();
  rmSync(root, { recursive: true, force: true });
}
