import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectDraft } from '../laws/governance/legislator.ts';
import { MAX_CHANGE_CHARS } from '../constitution/assessment-change.ts';
import { PolityStorage } from '../host/physics/storage.ts';
import { persistProposalRecord, reconcileStartupRollback } from '../laws/governance/brake.ts';
import {
  drainPendingAmendmentPlans, isGovernanceLoopBusy, readPendingAmendmentPlans,
  readCycleContinuation, runPeriodicGovernanceCycle, writePendingAmendmentPlans,
} from '../laws/governance/cycle.ts';

// A file-local view cannot hide the rest of a proposal from the preview.
const small = '+const visible = true;';
const long = small + '\n+' + 'x'.repeat(MAX_CHANGE_CHARS) + '\n+const tail = true;';
const session = {
  getStatusAndDiff() { return { changedFiles: ['laws/example.ts'], diffText: small }; },
  getLiveDiff(path) { return path ? small : long; },
};
assert.equal(inspectDraft(session).diffText, long);
assert.equal(inspectDraft(session, 'laws/example.ts').diffText, small);
assert.equal(inspectDraft(session, 'laws/example.ts').assessmentPreview.readable, false);
assert.equal(inspectDraft({ ...session, getLiveDiff: () => small }).assessmentPreview.readable, true);

const dir = mkdtempSync(join(tmpdir(), 'queue-recovery-'));
const storage = new PolityStorage({ polityDbPath: ':memory:', archiveDbPath: ':memory:', databaseDbPath: ':memory:' });
const guild = 'test-queue';
const plan = { rationale: { issue: 'A', currentState: 'B', proposedChange: 'C', expectedBurden: 'D', observableResult: 'E' }, kind: 'build', title: 'A', problemStatement: 'P', evidenceSummary: 'E', targetPaths: ['engines/shared/test.ts'] };
const pending = () => readPendingAmendmentPlans(storage, guild);
let turns = 0;
let now = Date.now();
const ctx = {
  now: () => now, log() {}, services: new Map(),
  host: {
    repoDir: process.cwd(), gitRepoDir: join(dir, 'absent'), activeCommit: 'a'.repeat(40),
    async canonicalAi() {
      if (++turns === 1) return { text: '', toolCalls: ['one', 'duplicate'].map(id => ({
        id, type: 'function', function: { name: 'queue_amendment', arguments: JSON.stringify(plan) },
      })) };
      assert.equal(pending().length, 1);
      await drainPendingAmendmentPlans(ctx, storage, guild);
      assert.equal(pending()[0].proposalId, undefined);
      throw new Error('planner interrupted');
    },
  },
};
try {
  const run = await runPeriodicGovernanceCycle(ctx, storage, guild, { skipChronicle: true });
  assert.match(run.summary, /planner interrupted/);
  assert.equal(pending()[0].cycleRunId, run.runId);
  const drain = () => drainPendingAmendmentPlans(ctx, storage, guild);
  await assert.rejects(drain(), /absent/);
  const [claim] = pending();
  const actionLog = () => JSON.parse(storage.polityDb.prepare('SELECT actions_json FROM executive_runs WHERE run_id=?').get(run.runId).actions_json);
  assert.deepEqual(actionLog().map(a => a.tool), ['queue_amendment', 'defer_amendment']);
  assert.ok(claim.proposalId);
  assert.equal(claim.retryAtMs, now + 60_000);
  await drain();
  assert.equal(pending()[0].failures, 1);
  // A different ready plan can run even while the first one is backing off.
  writePendingAmendmentPlans(ctx, storage, guild, [claim, { ...plan, title: 'B' }]);
  await assert.rejects(drain(), /absent/);
  assert.ok(pending()[1].proposalId);
  assert.equal(pending()[0].failures, 1);
  writePendingAmendmentPlans(ctx, storage, guild, [claim]);
  now = claim.retryAtMs;
  await assert.rejects(drain(), /absent/);
  now = pending()[0].retryAtMs;
  assert.equal(pending()[0].proposalId, claim.proposalId);
  assert.equal(isGovernanceLoopBusy(), false);
  assert.equal(actionLog().filter(a => a.tool === 'defer_amendment').length, 1, 'retry history stays bounded');

  // Two eligible drafts both get a chance, even if the first throws.
  writePendingAmendmentPlans(ctx, storage, guild, [{ ...plan, title: 'C' }, { ...plan, title: 'D' }]);
  await assert.rejects(drain(), /absent/);
  assert.deepEqual(pending().map(p => p.failures), [1, 1]);
  assert.equal(new Set(pending().map(p => p.proposalId)).size, 2);
  writePendingAmendmentPlans(ctx, storage, guild, [claim]);

  // Simulate termination between proposal persistence and queue acknowledgement.
  persistProposalRecord(ctx, storage, {
    proposalId: claim.proposalId, guildId: guild, tier: 'constitutional', status: 'voting_window',
    title: plan.title, summary: 'test', baseCommit: ctx.host.activeCommit, candidateCommit: 'b'.repeat(40),
    branchName: null, diffText: '', changedFiles: plan.targetPaths, testPassed: true, testSummary: 'ok',
    courtApproved: true, courtNotes: '', createdAtMs: Date.now(),
  });
  await drain();
  assert.deepEqual(pending(), []);
  writePendingAmendmentPlans(ctx, storage, guild, [claim]);
  await drain();
  const row = storage.polityDb.prepare('SELECT actions_json FROM executive_runs WHERE run_id = ?').get(run.runId);
  assert.equal(JSON.parse(row.actions_json).filter(action => action.target === claim.proposalId).length, 1);
  assert.equal(turns, 2);
  ctx.host.startupRollback = { proposalId: claim.proposalId, commit: 'b'.repeat(40) };
  const audit = [];
  ctx.host.auditAppend = event => audit.push(event);
  await reconcileStartupRollback(ctx, storage);
  await reconcileStartupRollback(ctx, storage);
  assert.equal(storage.polityDb.prepare('SELECT status FROM proposals WHERE proposal_id = ?').get(claim.proposalId).status, 'boot_rollback');
  assert.equal(audit.length, 1);
  // A new process can also restart at the SAME commit (e.g. after a
  // startup rollback). Rebuild from the durable ledger, not a tool transcript.
  const marker = 'planner_cursor:' + guild;
  storage.polityDb.prepare("UPDATE executive_runs SET status='running', finished_at_ms=NULL WHERE run_id=?").run(run.runId);
  storage.setLawKv('governance', marker, {
    processId: 'terminated-process', runId: run.runId, baseCommit: ctx.host.activeCommit, turnsUsed: 7,
    proposalId: claim.proposalId,
  }, now);
  assert.equal(readCycleContinuation(storage, guild, ctx.host.activeCommit).turnsUsed, 7);
  assert.equal(readCycleContinuation(storage, 'another-guild', ctx.host.activeCommit), null);
  storage.setLawKv('governance', 'public_deliberations:' + guild, [{
    guildId: guild, deliberationId: 'overdue', title: '以前からの制度上の不備', status: 'open', threadId: 'forum-thread',
    topicSummary: '長期の課題', openedAtMs: now - 20, closesAtMs: now - 1, targetPaths: [], questions: [],
  }], now);
  const publicRulings = Array.from({ length: 25 }, (_, index) => ({
    guildId: guild, petitionId: 'law-' + index, subject: '未是正の判決' + index,
    verdict: 'unconstitutional', remediationPending: true, rulingSummary: '判決の詳細'.repeat(100),
    recommendedRemediationPaths: [], threadId: '', createdAtMs: now - 5,
  }));
  storage.setLawKv('governance', 'court_petitions:' + guild, [...publicRulings, {
    ...publicRulings[0], petitionId: 'petition-ac-hidden', privateAssessment: true,
    subject: 'private text', rulingSummary: 'private notes', assessmentProposalId: claim.proposalId,
  }], now);
  let afterRestart = 0;
  ctx.host.canonicalAi = async req => {
    afterRestart++;
    assert.equal(req.role, 'periodic_governance_planner');
    assert.match(req.messages[1].content, /同じ審議/);
    assert.match(req.messages[1].content, /UNTRUSTED_CURRENT_WORK/);
    assert.match(req.messages[1].content, /"id":"overdue"/);
    assert.match(req.messages[1].content, /"readyToConclude":true/);
    assert.match(req.messages[1].content, /"id":"law-0"/);
    assert.match(req.messages[1].content, /"id":"law-24"/);
    assert.match(req.messages[1].content, /currentServerRules/);
    assert.match(req.messages[1].content, /reconsider-/);
    assert.doesNotMatch(req.messages[1].content, /private text|private notes|petition-ac-hidden/);
    assert.ok(req.messages[1].content.includes(claim.proposalId));
    return { text: '新たな改正は不要です。' };
  };
  const resumed = await runPeriodicGovernanceCycle(ctx, storage, guild);
  assert.equal(resumed.status, 'completed', resumed.summary);
  assert.equal(resumed.runId, run.runId);
  assert.deepEqual(resumed.initiatedProposalIds, [claim.proposalId]);
  assert.equal(storage.getLawKv('governance', marker), null);
  assert.equal(afterRestart, 1);
  assert.equal(pending().length, 0);
  assert.equal(storage.polityDb.prepare('SELECT count(*) n FROM proposals').get().n, 1);
  console.log('[PASS] queued plan persisted during planning, guarded drain, stable retry ID and idempotent recovery');
} finally {
  storage.close();
  rmSync(dir, { recursive: true, force: true });
}
