import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PolityStorage } from '../host/physics/storage.ts';
import { PolityWatchdog } from '../host/watchdog/index.ts';
import { createInProcessWatchdogIpc } from '../host/watchdog/ipc.ts';
import { createGovernanceLaw } from '../laws/governance/index.ts';
import { readCycleContinuation, readPendingAmendmentPlans, writePendingAmendmentPlans } from '../laws/governance/cycle.ts';
import { bindFixtureReviewer } from './trusted-watchdog.mjs';
import { memoryArchive } from './public-memory.mjs';

const root = mkdtempSync(join(tmpdir(), 'governance-continuation-'));
const repoDir = join(root, 'repo');
const git = (...args) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const storage = new PolityStorage({ polityDbPath: ':memory:', databaseDbPath: ':memory:', archiveDbPath: ':memory:' });
const guildId = '100000000000000018', signingKey = 'offline-continuation-fixture-signing-key';
const originalGuild = process.env.POLITY_PRIMARY_GUILD_ID;
process.env.POLITY_PRIMARY_GUILD_ID = guildId;
const verifyCommand = { cmd: process.execPath, args: ['-e', 'process.exit(0)'] };
let now = Date.now();
const clock = () => now;
const calls = [], audits = [];
const archive = memoryArchive([{ guildId, id: 'a', channelId: 'visible', authorId: 'active',
  content: '架空の機能を試す', createdAtMs: now - 100 }]);
const tool = (name, args = {}) => ({ type: 'function', id: name + calls.length, function: { name, arguments: JSON.stringify(args) } });
const propose = title => ({ text: '', toolCalls: [
  tool('write_file', { path: 'laws/society/demo/' + title + '.mjs', content: 'export const enabled = "' + title + '";\n' }),
  tool('submit_proposal', { title, summary: title + ' の機能を追加します。',
    rationale: { issue: title, currentState: '未実装', proposedChange: title + ' を追加',
      expectedBurden: '選択肢が一つ増える', observableResult: '操作の回数を比較できる' } }),
] });
const plans = [], scores = [20, 90, 80, 75, 85];
async function offlineAi(request) {
  calls.push(request.role);
  if (request.role === 'constitutional_patch_review') {
    return { text: '', toolCalls: [tool('deliver_patch_verdict', { approved: true, notes: '適合' })] };
  }
  if (request.role === 'ballot_impact_brief') {
    return { text: JSON.stringify({ impactBrief: '【変わること】補助機能を追加【対象・対象外】公開機能【良い点】選択肢が増える【懸念・制約】画面の操作が増える' }) };
  }
  if (request.role === 'citizen_slot_eval') return { text: JSON.stringify({ approvalPct: scores.shift(), reason: '架空の比較' }) };
  if (request.role === 'draft_code_patch') {
    assert.match(request.messages[1].content, /UNTRUSTED_DRAFT_CHANGE/);
    assert.match(request.messages[1].content, /export const (?:enabled|trial) = "afterWindow"/);
    assert.match(request.messages[1].content, /先行する議案/);
    return propose('afterWindow');
  }
  assert.equal(request.role, 'periodic_governance_planner');
  const initial = request.messages[1].content;
  plans.push(initial);
  assert.match(initial, /共同体への参加を助ける/);
  assert.match(initial, /currentServerRules/);
  if (plans.length === 1) return propose('declined');
  if (plans.length === 2) {
    assert.match(request.messages.at(-1).content, /ballot_rejected/);
    return propose('first');
  }
  if (plans.length === 5) {
    const restricted = propose('window');
    restricted.toolCalls[0] = tool('write_file', { path: 'laws/governance/feature.ts', content: 'export const trial = true;\n' });
    return restricted;
  }
  if (plans.length === 6) {
    assert.match(request.messages.at(-1).content, /voting_window/);
    const restricted = propose('afterWindow');
    restricted.toolCalls[0] = tool('write_file', { path: 'laws/governance/feature.ts', content: 'export const trial = "afterWindow";\n' });
    return restricted;
  }
  if (plans.length === 7) {
    const result = JSON.parse(request.messages.at(-1).content);
    assert.equal(result.submitted, false);
    assert.ok(result.waitingFor);
    return { text: '先行案の投票中に別案を起草しました。' };
  }
  assert.match(initial, /同じ審議/);
  assert.match(initial, /手動の重点テーマ/);
  assert.match(initial, /declined \(ballot_rejected\)/);
  assert.match(initial, /first \(enacted_post_veto\)/);
  if (plans.length === 3) return propose('second');
  assert.equal(plans.length, 4);
  assert.match(initial, /second \(enacted_post_veto\)/);
  return { text: '二つの独立した改善を実施しました。' };
}

try {
  mkdirSync(join(repoDir, 'laws/society/demo'), { recursive: true });
  cpSync(fileURLToPath(new URL('../constitution', import.meta.url)), join(repoDir, 'constitution'), { recursive: true });
  writeFileSync(join(repoDir, 'laws/society/demo/LAW.md'), '# 参加\n共同体への参加を助ける。\n');
  writeFileSync(join(repoDir, 'package.json'), '{"type":"module"}');
  git('init', '-b', 'main'); git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'fixture');
  const genesis = git('rev-parse', 'HEAD');
  symlinkSync(fileURLToPath(new URL('../node_modules', import.meta.url)), join(repoDir, 'node_modules'));
  const watchdog = new PolityWatchdog({ repoDir, runtimeRootDir: join(root, 'slots'), signingKey,
    entryRelPath: 'constitution/runtime.ts', publicMirrorRemote: '' });
  watchdog.initializeGenesis(genesis);

  function slot() {
    const host = { repoDir, activeCommit: watchdog.readState().activeCommit, storage, canonicalAi: offlineAi,
      discord: null, auditAppend: event => audits.push(event),
      watchdog: createInProcessWatchdogIpc({ watchdog, signingKey, now: clock, observerRoleId: 'observer' }) };
    const ctx = { now: clock, log() {}, host, services: new Map([['society/archive', archive]]) };
    bindFixtureReviewer(watchdog, { runtime: { host, getService: key => ctx.services.get(key) },
      storage, repoDir, currentMemberIds: ['active'], verifyCommand, now: clock });
    const law = createGovernanceLaw();
    law.onReconcile(ctx);
    return { ctx, law, api: law.api };
  }

  const first = slot();
  const a = await first.api.runGovernanceCycle(guildId, {
    reason: '手動の重点テーマ', triggerId: 'manual_command', verifyCommand, skipChronicle: true,
  });
  assert.equal(a.status, 'running', JSON.stringify(a));
  assert.equal(a.initiatedProposalIds.length, 2);
  assert.equal(a.finishedAtMs, null);
  assert.deepEqual(readPendingAmendmentPlans(storage, guildId), []);
  assert.equal(readCycleContinuation(storage, guildId, genesis), null, 'never resume on the outgoing slot');
  const base2 = watchdog.readState().activeCommit;
  assert.notEqual(base2, genesis);
  assert.equal(readCycleContinuation(storage, guildId, base2).turnsUsed, 2);

  // The supervisor may stop the old runtime before tool acknowledgement.
  storage.polityDb.prepare('UPDATE executive_runs SET actions_json=? WHERE run_id=?')
    .run(JSON.stringify(a.actions.slice(0, 1)), a.runId);
  now += 20 * 60_000;
  const next = slot();
  const b = await next.api.runGovernanceCycle(guildId, { verifyCommand });
  assert.equal(b.runId, a.runId);
  assert.equal(b.status, 'running', JSON.stringify(b));
  assert.equal(b.initiatedProposalIds.length, 3);
  assert.deepEqual(b.initiatedProposalIds.slice(0, 2), a.initiatedProposalIds);
  assert.equal(readCycleContinuation(storage, guildId, watchdog.readState().activeCommit).turnsUsed, 3);
  now += 60_000;
  const last = slot();
  await last.law.onSchedule('periodic-cycle', last.ctx);
  await last.law.onSchedule('periodic-cycle', last.ctx);
  const [done, extra] = last.api.listCycleRuns(guildId);
  assert.equal(extra, undefined);
  assert.equal(done.runId, a.runId);
  assert.equal(done.status, 'completed', JSON.stringify(done));
  assert.equal(done.startedAtMs, a.startedAtMs);
  assert.equal(done.finishedAtMs, now);
  assert.equal(done.initiatedProposalIds.length, 3);
  assert.equal(done.actions.length, 3);
  assert.equal(plans.length, 4);
  assert.equal(audits.filter(event => event.eventType === 'governance_cycle_completed').length, 1);
  assert.equal(storage.getLawKv('governance', 'planner_cursor:' + guildId), null);
  const rows = storage.polityDb.prepare('SELECT title, status, base_commit, candidate_commit FROM proposals ORDER BY rowid').all();
  assert.deepEqual(rows.map(p => p.status), ['ballot_rejected', 'enacted_post_veto', 'enacted_post_veto']);
  assert.equal(rows[2].base_commit, rows[1].candidate_commit);
  assert.equal(watchdog.readState().activeCommit, rows[2].candidate_commit);
  assert.equal(calls.filter(role => role === 'citizen_slot_eval').length, 3);
  let response;
  const govern = last.law.commands.find(c => c.name === 'govern');
  await govern.execute({ guildId, options: { getSubcommand: () => 'status' }, reply: async p => { response = p; } }, last.ctx);
  const history = response.embeds[0].toJSON().fields.at(-1).value;
  assert.match(history, /反映済み・確認中 2件/);
  assert.match(history, /市民投票で否決 1件/);
  console.log('[PASS] One review, one rejection, two independent activations without pre-planning, recovery before acknowledgement, no repeated vote');

  now += 5_000;
  const withWindow = await last.api.runGovernanceCycle(guildId, { verifyCommand, skipChronicle: true });
  assert.equal(withWindow.status, 'completed', JSON.stringify(withWindow));
  assert.equal(withWindow.initiatedProposalIds.length, 1);
  const [waiting] = readPendingAmendmentPlans(storage, guildId);
  assert.equal(waiting.title, 'afterWindow');
  assert.equal(waiting.proposalId, undefined, 'no review can be bound to a competing parent');
  assert.deepEqual(waiting.targetPaths, ['laws/governance/feature.ts'], 'the same-file amendment remains queued during the vote');
  assert.match(waiting.draftChange, /afterWindow/);
  assert.equal(calls.filter(role => role === 'citizen_slot_eval').length, 4);
  const windowId = withWindow.initiatedProposalId;
  const windowStatus = () => storage.polityDb.prepare('SELECT * FROM proposals WHERE proposal_id=?').get(windowId);
  assert.equal(windowStatus().status, 'voting_window');
  const beforeWindow = watchdog.readState().activeCommit;
  now = windowStatus().window_ends_at_ms - 1;
  await last.api.advanceOpenProposals(guildId);
  assert.equal((await last.api.drainPendingAmendments(guildId, { verifyCommand })).proposals.length, 0);
  assert.equal(watchdog.readState().activeCommit, beforeWindow);
  assert.equal(calls.includes('draft_code_patch'), false);
  now += 2;
  const verdicts = await last.api.advanceOpenProposals(guildId);
  assert.equal(verdicts.find(r => r.proposalId === windowId)?.enacted, true);
  assert.deepEqual(await last.api.drainPendingAmendments(guildId, { verifyCommand }),
    { proposals: [], pausedForSlotSwitch: true }, 'a simultaneous tick cannot start a draft on the outgoing slot');
  assert.equal(windowStatus().status, 'finalized');
  const after = slot();
  const resumed = await after.api.drainPendingAmendments(guildId, { verifyCommand });
  assert.equal(resumed.proposals.length, 1, JSON.stringify(resumed));
  assert.equal(resumed.proposals[0].baseCommit, windowStatus().candidate_commit);
  assert.equal(resumed.proposals[0].status, 'enacted_post_veto');
  assert.equal(calls.filter(role => role === 'citizen_slot_eval').length, 5);
  assert.deepEqual(after.api.listCycleRuns(guildId).find(r => r.runId === withWindow.runId).initiatedProposalIds,
    [windowId, resumed.proposals[0].proposalId]);
  assert.equal(storage.polityDb.prepare("SELECT count(*) n FROM proposals WHERE status='stale_conflict'").get().n, 0);
  console.log('[PASS] Voting window preserved, independent draft retained, fresh review on the enacted parent, accurate Discord counts');

  // A mixed response must not drop the work after an early finish call.
  // A transient draft failure must not block the next independent enactment.
  const batch = slot();
  const queue = title => tool('queue_amendment', {
    kind: 'build', title, problemStatement: title, evidenceSummary: '架空の事例',
    targetPaths: ['laws/society/demo/' + title + '.mjs'],
    rationale: { issue: title, currentState: '未提供', proposedChange: '試す', expectedBurden: '短時間', observableResult: '動作確認' },
  });
  let batchTurn = 0;
  const tried = [];
  scores.push(83);
  batch.ctx.host.canonicalAi = async req => {
    if (req.role === 'periodic_governance_planner') {
      if (!batchTurn++) return { text: '', toolCalls: [
        tool('finish_cycle', { summary: '早すぎる終了' }), queue('delayed'), queue('available'),
      ] };
      assert.match(req.messages.find(m => m.name === 'finish_cycle').content, /deferred/);
      return { text: '二件を起草します。' };
    }
    if (req.role === 'draft_code_patch') {
      const title = req.messages[1].content.includes('題名: delayed') ? 'delayed' : 'available';
      tried.push(title);
      if (title === 'delayed') throw new Error('transient fixture error');
      return propose(title);
    }
    return offlineAi(req);
  };
  const partial = await batch.api.runGovernanceCycle(guildId, { verifyCommand, skipChronicle: true });
  assert.equal(partial.status, 'completed', JSON.stringify(partial));
  assert.deepEqual(tried, ['delayed', 'available']);
  assert.equal(partial.initiatedProposalIds.length, 1);
  assert.equal(watchdog.readState().activeProposalId, partial.initiatedProposalId);
  assert.ok(partial.actions.some(a => a.tool === 'defer_amendment' && !a.ok));
  const [delayed] = batch.api.listPendingAmendments(guildId);
  assert.equal(delayed.title, 'delayed');
  assert.equal(delayed.retryAtMs, now + 60_000);
  const retry = slot();
  retry.ctx.host.canonicalAi = async req => {
    assert.equal(req.role, 'draft_code_patch');
    return { text: '', toolCalls: [tool('abort_proposal', { reason: '先の変更で解決済み。' })] };
  };
  now = delayed.retryAtMs;
  await retry.api.drainPendingAmendments(guildId, { verifyCommand });
  assert.deepEqual(retry.api.listPendingAmendments(guildId), []);
  const latest = retry.api.listCycleRuns(guildId).find(r => r.runId === partial.runId);
  assert.deepEqual(latest.initiatedProposalIds, partial.initiatedProposalIds);
  assert.ok(latest.actions.some(a => a.tool === 'abort_proposal' && a.target === delayed.proposalId));
  console.log('[PASS] Independent draft continues despite a failure, retry may end without an unnecessary change');

  // Two proposed changes in one response must never share a sandbox by accident.
  const mixed = slot();
  let mixedTurn = 0;
  mixed.ctx.host.canonicalAi = async req => {
    assert.equal(req.role, 'periodic_governance_planner');
    if (++mixedTurn === 1) {
      const both = [...propose('alpha').toolCalls, ...propose('beta').toolCalls];
      return { text: '', toolCalls: both.map((tc, i) => ({ ...tc, id: 'separate-' + i })) };
    }
    if (mixedTurn === 2) return { text: '', toolCalls: [tool('git_diff')] };
    if (mixedTurn === 3) {
      const view = JSON.parse(req.messages.at(-1).content);
      assert.deepEqual(view.changedFiles, ['laws/society/demo/alpha.mjs']);
      assert.equal(view.assessmentPreview.readable, true);
      return { text: '', toolCalls: [tool('reset_sandbox')] };
    }
    return { text: '必要な変更はありません。' };
  };
  const separate = await mixed.api.runGovernanceCycle(guildId, { verifyCommand, skipChronicle: true });
  assert.equal(separate.status, 'completed', separate.summary);
  assert.equal(mixedTurn, 4);
  assert.deepEqual(separate.initiatedProposalIds, []);
  console.log('[PASS] Multiple submissions in one response cannot silently combine unrelated changes');
  // An old vote with unknown scope blocks submission but still permits drafting.
  const parallel = slot();
  const parent = parallel.ctx.host.activeCommit;
  storage.polityDb.prepare(
    "INSERT INTO proposals (proposal_id,guild_id,tier,status,title,summary,proposer_domain,base_commit,candidate_commit,created_at_ms) VALUES (?,?, 'restricted','voting_window','held','','governance',?,?,?)",
  ).run('held', guildId, parent, 'b'.repeat(40), now);
  const independent = ['red', 'blue', 'green', 'gold', 'silver', 'black', 'violet'];
  const titles = [...independent, 'next'];
  const pending = titles.map(t => JSON.parse(queue(t).function.arguments));
  for (let i = 0; i < independent.length; i++) pending[i].targetPaths = ['laws/governance/' + titles[i] + '.ts'];
  pending.at(-1).targetPaths = pending[0].targetPaths;
  writePendingAmendmentPlans(parallel.ctx, storage, guildId, pending);
  const started = [], finished = [], release = new Map();
  parallel.ctx.host.canonicalAi = async req => {
    assert.equal(req.role, 'draft_code_patch');
    const t = titles.find(t => req.messages[1].content.includes('題名: ' + t));
    started.push(t);
    if (t === 'next') assert.ok(finished.includes('red'), 'overlapping paths must wait');
    else await new Promise(resolve => release.set(t, resolve));
    finished.push(t);
    const draft = propose(t);
    draft.toolCalls[0] = tool('write_file', { path: 'laws/governance/' + (t === 'next' ? 'red' : t) + '.ts', content: 'export const enabled = "' + t + '";\n' });
    return draft;
  };
  const draining = parallel.api.drainPendingAmendments(guildId, { verifyCommand });
  const waitUntil = async check => {
    for (let i=0; i<100 && !check(); i++) await new Promise(resolve => setImmediate(resolve));
    assert.ok(check());
  };
  await waitUntil(() => release.size === 6);
  assert.deepEqual(started, independent.slice(0, 6));
  release.get('green')();
  await waitUntil(() => parallel.api.listPendingAmendments(guildId).some(p => p.prepared?.title === 'green'));
  await waitUntil(() => release.has('violet'));
  assert.deepEqual(started, independent, 'seventh draft starts as soon as one worker is free');
  for (const title of independent) release.get(title)();
  assert.equal((await draining).proposals.length, 0);
  assert.equal(finished[0], 'green');
  const deferred = parallel.api.listPendingAmendments(guildId);
  assert.equal(new Set(deferred.map(p => p.proposalId)).size, titles.length);
  assert.deepEqual(deferred.map(p => p.prepared.title), titles);
  assert.ok(deferred.every(p => p.prepared.baseCommit === parent));
  await parallel.api.drainPendingAmendments(guildId, { verifyCommand });
  assert.equal(started.length, titles.length, 'a blocked draft is not regenerated every tick');
  storage.polityDb.prepare("UPDATE proposals SET status='vetoed' WHERE proposal_id='held'").run();
  const resume = slot();
  scores.push(...independent.map(() => 80));
  const prevCalls = calls.length;
  for (let i=0; i<titles.length && resume.api.listPendingAmendments(guildId).length; i++) {
    await resume.api.drainPendingAmendments(guildId, { verifyCommand });
  }
  const samePathWaiter = resume.api.listPendingAmendments(guildId);
  assert.equal(samePathWaiter.length, 1);
  assert.equal(samePathWaiter[0].title, 'next');
  assert.deepEqual(samePathWaiter[0].targetPaths, ['laws/governance/red.ts']);
  assert.equal(calls.slice(prevCalls).filter(r => r === 'draft_code_patch').length, 0);
  assert.equal(calls.slice(prevCalls).filter(r => r === 'citizen_slot_eval').length, independent.length);
  const sharedBase = resume.ctx.host.activeCommit;
  for (const t of independent) {
    const rows = storage.polityDb.prepare('SELECT * FROM proposals WHERE title=?').all(t);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'voting_window');
    assert.equal(rows[0].base_commit, sharedBase);
  }
  assert.equal(storage.polityDb.prepare('SELECT * FROM proposals WHERE title=?').get('next'), undefined,
    'a same-path proposal stays queued while the red proposal is under review');
  assert.equal(new Set(independent.map(t => storage.polityDb.prepare('SELECT base_commit FROM proposals WHERE title=?').get(t).base_commit)).size, 1);
  assert.equal(storage.polityDb.prepare("SELECT count(*) n FROM proposals WHERE base_commit=? AND status='voting_window'").get(sharedBase).n, independent.length,
    'independent files enter formal voting from the same base together');
  console.log('[PASS] concurrent independent drafts and same-base voting, conflict exclusion, durable recovery');
} finally {
  if (originalGuild === undefined) delete process.env.POLITY_PRIMARY_GUILD_ID;
  else process.env.POLITY_PRIMARY_GUILD_ID = originalGuild;
  storage.close();
  rmSync(root, { recursive: true, force: true });
}
