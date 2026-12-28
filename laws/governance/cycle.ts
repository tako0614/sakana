import type { PreparedDraft } from './submission-gate.js';
import type { PolicyContext } from './policy-context.js';
import { randomUUID } from 'node:crypto';
import type { LawExecutionContext } from '../../constitution/types.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import type { SandboxVerifyCommand } from '../../host/watchdog/sandbox.js';
import type { DemocracyLawApi } from '../democracy/api.js';
import { safeJsonParse } from '../shared/polity-utils.js';
import type { WebPortalSyncApi } from '../society/web-portal/api.js';
import type { AmendmentPlan, GovernanceActionRecord, GovernanceCycleRecord, ProposalRecord } from './api.js';
import { advanceAllOpenProposals, reviewUsingBase, slotIsChanging } from './brake.js';
import { compileGovernanceChronicle } from './chronicle.js';
import { legislatePlanInSandbox } from './legislator.js';
import { proposalAction, runGovernancePlanner } from './planner.js';

// A cycle is one deliberation, even across an activation. The planner chooses
// how to use its tools. Only the Watchdog can actually switch the running law.
export const MAX_PENDING_PLANS = 15;
let cycleInProgress = false;
let drainInProgress = false;

export function isGovernanceLoopBusy(): boolean {
  return cycleInProgress || drainInProgress;
}

export function rowToCycleRun(r: Record<string, unknown>): GovernanceCycleRecord {
  const initiatedId = r.initiated_proposal_id ? String(r.initiated_proposal_id) : null;
  const actions = safeJsonParse<GovernanceActionRecord[]>(String(r.actions_json || '[]'), []);
  const ids = new Set<string>();
  if (initiatedId) ids.add(initiatedId);
  for (const act of actions) {
    if (act.tool === 'legislate_amendment' && typeof act.target === 'string' && act.target.trim()) {
      ids.add(act.target.trim());
    }
  }
  const rawStatus = String(r.status);
  const status: GovernanceCycleRecord['status'] =
    rawStatus === 'running' || rawStatus === 'failed' ? rawStatus : 'completed';
  return {
    runId: String(r.run_id),
    guildId: String(r.guild_id),
    triggerId: String(r.trigger_id),
    triggerReason: String(r.trigger_reason),
    status,
    summary: String(r.summary ?? ''),
    actions,
    initiatedProposalId: initiatedId,
    initiatedProposalIds: [...ids],
    startedAtMs: Number(r.started_at_ms),
    finishedAtMs: r.finished_at_ms ? Number(r.finished_at_ms) : null,
  };
}

export function persistCycleRun(
  ctx: LawExecutionContext, storage: PolityStorage, run: GovernanceCycleRecord, localOnly = false,
): void {
  storage.polityDb
    .prepare(
      `INSERT INTO executive_runs (
        run_id, guild_id, trigger_id, trigger_reason, status, summary,
        actions_json, initiated_proposal_id, veto_tally_json, started_at_ms, finished_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '{"approve":0,"reject":0}', ?, ?)
      ON CONFLICT(run_id) DO UPDATE SET
        status = excluded.status,
        summary = excluded.summary,
        actions_json = excluded.actions_json,
        initiated_proposal_id = excluded.initiated_proposal_id,
        finished_at_ms = excluded.finished_at_ms`,
    )
    .run(
      run.runId,
      run.guildId,
      run.triggerId,
      run.triggerReason,
      run.status,
      run.summary,
      JSON.stringify(run.actions),
      run.initiatedProposalId,
      run.startedAtMs,
      run.finishedAtMs,
    );

  if (localOnly) return;
  const portal = ctx.services.get<WebPortalSyncApi>('society/web-portal');
  if (portal?.isConfigured()) {
    void portal
      .syncExecutiveRun({
        guildId: run.guildId,
        runId: run.runId,
        triggerId: run.triggerId,
        triggerReason: run.triggerReason,
        status: run.status,
        summary: run.summary,
        actions: run.actions,
        initiatedProposalId: run.initiatedProposalId,
        vetoTally: { approve: 0, reject: 0 },
        startedAtMs: run.startedAtMs,
        finishedAtMs: run.finishedAtMs,
      })
      .catch(() => {});
  }
}

type PendingPlan = AmendmentPlan & {
  readonly prepared?: PreparedDraft;
  readonly proposalId?: string;
  readonly retryAtMs?: number;
  readonly failures?: number;
};

export function readPendingAmendmentPlans(storage: PolityStorage, guildId: string): PendingPlan[] {
  const parsed = storage.getLawKv<unknown>('governance', `pending_amendment_plans:${guildId}`);
  return Array.isArray(parsed) ? (parsed as PendingPlan[]) : [];
}

export function writePendingAmendmentPlans(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  guildId: string,
  plans: readonly PendingPlan[],
): void {
  if (plans.length > MAX_PENDING_PLANS) throw new Error('改正の待ち行列が満杯です。');
  storage.setLawKv('governance', `pending_amendment_plans:${guildId}`, plans, ctx.now());
}

export async function executeAmendmentPlan(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  guildId: string,
  plan: AmendmentPlan,
  options: { readonly verifyCommand?: SandboxVerifyCommand } = {},
): Promise<ProposalRecord | null> {
  return await legislatePlanInSandbox(ctx, storage, guildId, plan, { verifyCommand: options.verifyCommand });
}

function readCycleRun(storage: PolityStorage, guildId: string, runId: string) {
  const row = storage.polityDb.prepare('SELECT * FROM executive_runs WHERE guild_id = ? AND run_id = ?')
    .get(guildId, runId) as Record<string, unknown> | undefined;
  return row && rowToCycleRun(row);
}

function appendCycleAction(
  ctx: LawExecutionContext, storage: PolityStorage, guildId: string, runId: string, action: GovernanceActionRecord,
) {
  const run = readCycleRun(storage, guildId, runId);
  if (!run || run.actions.some(a => a.tool === action.tool && a.target === action.target)) return;
  const id = action.tool === 'legislate_amendment' ? action.target : null;
  persistCycleRun(ctx, storage, {
    ...run, actions: [...run.actions, action],
    initiatedProposalId: run.initiatedProposalId ?? id ?? null,
    initiatedProposalIds: id ? [...new Set([...run.initiatedProposalIds, id])] : run.initiatedProposalIds,
    finishedAtMs: run.status === 'running' ? null : ctx.now(),
  });
}

const processId = randomUUID();

interface PlannerCursor {
  processId: string;
  runId: string;
  baseCommit: string;
  turnsUsed: number;
  proposalId?: string;
}

const cursorKey = (guildId: string) => 'planner_cursor:' + guildId;

// Never persist model messages or replay a tool call. On a new slot, rebuild
// the view from the ledger, including a submission interrupted before its ACK.
export function readCycleContinuation(storage: PolityStorage, guildId: string, activeCommit: string) {
  const cursor = storage.getLawKv<PlannerCursor>('governance', cursorKey(guildId));
  if (!cursor?.runId || !cursor.processId || !cursor.baseCommit || !activeCommit ||
      (cursor.processId === processId && cursor.baseCommit === activeCommit) ||
      !Number.isSafeInteger(cursor.turnsUsed) || cursor.turnsUsed < 0) return null;
  const run = readCycleRun(storage, guildId, cursor.runId);
  if (run?.status !== 'running') return null;
  const actions = [...run.actions];
  if (cursor.proposalId && !run.initiatedProposalIds.includes(cursor.proposalId)) {
    const submitted = storage.polityDb.prepare(
      'SELECT title, status, created_at_ms FROM proposals WHERE guild_id=? AND proposal_id=? AND base_commit=?',
    ).get(guildId, cursor.proposalId, cursor.baseCommit) as { title: string; status: string; created_at_ms: number } | undefined;
    if (submitted) actions.push(proposalAction({ ...submitted, proposalId: cursor.proposalId }, submitted.created_at_ms));
  }
  return { run, actions, turnsUsed: cursor.turnsUsed };
}

// A previously saved proposal may still need its queue acknowledgement.
// Only the next binding review has to wait, not the rest of deliberation.
export function nextDraftIndex(
  storage: PolityStorage, guildId: string, baseCommit: string, nowMs: number, queue = readPendingAmendmentPlans(storage, guildId),
) {
  if (!queue.length) return -1;
  const reserved = reviewUsingBase(storage, guildId, baseCommit);
  return queue.findIndex(plan => (plan.retryAtMs ?? 0) <= nowMs &&
    (!reserved || plan.proposalId === reserved || !plan.draftChange));
}

interface DrainOptions {
  readonly frame?: PolicyContext;
  readonly verifyCommand?: SandboxVerifyCommand;
  readonly onProposal?: (prop: ProposalRecord) => void | Promise<void>;
}

/**
 * Each draft has its own sandbox. Independent plans can make progress while
 * the previous review is running. Only the gate reserves the current parent.
 */
export async function drainPendingAmendmentPlans(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  guildId: string,
  options: DrainOptions = {},
) {
  if (cycleInProgress) return { proposals: [] as ProposalRecord[], pausedForSlotSwitch: false };
  return drainQueue(ctx, storage, guildId, options);
}

async function drainQueue(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  guildId: string,
  options: DrainOptions,
): Promise<{ readonly proposals: ProposalRecord[]; readonly pausedForSlotSwitch: boolean }> {
  if (slotIsChanging(ctx)) return { proposals: [], pausedForSlotSwitch: true };
  if (drainInProgress) {
    return { proposals: [], pausedForSlotSwitch: false };
  }
  drainInProgress = true;
  const proposals: ProposalRecord[] = [];
  let pausedForSlotSwitch = false;
  let firstFailure: unknown;
  let progressed = false;
  const readyAtMs = ctx.now();
  const running = new Map<string, PendingPlan>();
  const visited = new Set<string>();
  const overlaps = (a: PendingPlan, b: PendingPlan) =>
    !!a.petitionId && a.petitionId === b.petitionId ||
    !!a.deliberationId && a.deliberationId === b.deliberationId ||
    !a.targetPaths.length || !b.targetPaths.length ||
    a.targetPaths.some(x => b.targetPaths.some(y => x === y ||
      (x + '/').startsWith(y.replace(/\/$/, '') + '/') || (y + '/').startsWith(x.replace(/\/$/, '') + '/')));

  function update(id: string, replacement?: PendingPlan) {
    const queue = readPendingAmendmentPlans(storage, guildId);
    const i = queue.findIndex(p => p.proposalId === id);
    if (i < 0) throw new Error('Draft claim no longer exists');
    if (replacement) queue[i] = replacement;
    else queue.splice(i, 1);
    writePendingAmendmentPlans(ctx, storage, guildId, queue);
  }

  // Claim synchronously before the first await. Never hold an array index
  // across a model call: another draft may finish or back off before us.
  function claim() {
    const queue = readPendingAmendmentPlans(storage, guildId);
    const candidates = queue.filter(plan => !(plan.proposalId && visited.has(plan.proposalId)) &&
      ![...running.values()].some(active => overlaps(active, plan)));
    const head = candidates[nextDraftIndex(storage, guildId, ctx.host.activeCommit, readyAtMs, candidates)];
    if (!head) return;
    const proposalId = head.proposalId ?? ('p-' + ctx.now() + '-' + randomUUID().slice(0, 6));
    if (!head.proposalId) {
      queue[queue.indexOf(head)] = { ...head, proposalId };
      writePendingAmendmentPlans(ctx, storage, guildId, queue);
    }
    visited.add(proposalId);
    running.set(proposalId, head);
    return { head, proposalId };
  }

  async function worker() {
    while (!pausedForSlotSwitch && !slotIsChanging(ctx)) {
      const task = claim();
      if (!task) return;
      const { head, proposalId } = task;
      let saved = false;
      try {
        const existing = storage.polityDb.prepare(
          'SELECT title, status FROM proposals WHERE guild_id = ? AND proposal_id = ?',
        ).get(guildId, proposalId) as { title: string; status: string } | undefined;
        const prop = existing ? null : await legislatePlanInSandbox(ctx, storage, guildId, head, {
          verifyCommand: options.verifyCommand, proposalId, prepared: head.prepared,
          frame: head.planningFrameId === options.frame?.id ? options.frame : undefined,
          defer(draft) {
            update(proposalId, { ...head, proposalId, prepared: draft, draftChange: draft.change,
              failures: undefined, retryAtMs: undefined });
            saved = true;
          },
        });
        progressed = true;
        if (saved) {
          // Once a competing review is resolved, pick up the saved work
          // in this pass without waiting for another minute tick.
          visited.delete(proposalId);
          continue;
        }
        const submitted = prop ?? (existing && { ...existing, proposalId });
        if (head.cycleRunId) appendCycleAction(ctx, storage, guildId, head.cycleRunId, submitted
          ? proposalAction(submitted, ctx.now())
          : { tool: 'abort_proposal', target: proposalId, ok: false, detail: head.title + '（起草中止）', atMs: ctx.now() });
        if (prop) {
          proposals.push(prop);
          if (prop.status === 'enacted_post_veto' || prop.status === 'finalized') pausedForSlotSwitch = true;
          await options.onProposal?.(prop);
        }
        update(proposalId);
      } catch (error) {
        if (saved || slotIsChanging(ctx)) continue;
        const failures = (head.failures ?? 0) + 1;
        const retryAtMs = Math.max(readyAtMs, ctx.now()) + Math.min(60, 2 ** Math.min(6, failures - 1)) * 60_000;
        update(proposalId, { ...head, proposalId, prepared: undefined, failures, retryAtMs });
        if (head.cycleRunId) appendCycleAction(ctx, storage, guildId, head.cycleRunId, {
          tool: 'defer_amendment', target: head.title, ok: false, detail: head.title + '（起草を再試行）', atMs: ctx.now(),
        });
        firstFailure ??= error;
        ctx.log('warn', 'Amendment draft deferred', { proposalId });
      } finally {
        running.delete(proposalId);
      }
    }
  }

  try {
    const results = await Promise.allSettled(Array.from({ length: 3 }, worker));
    for (const result of results) if (result.status === 'rejected') throw result.reason;
    pausedForSlotSwitch ||= slotIsChanging(ctx);
  } finally {
    drainInProgress = false;
  }
  if (firstFailure && !progressed) throw firstFailure;
  return { proposals, pausedForSlotSwitch };
}

export async function runPeriodicGovernanceCycle(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  guildId: string,
  options: {
    readonly reason?: string;
    readonly triggerId?: string;
    readonly verifyCommand?: SandboxVerifyCommand;
    readonly skipChronicle?: boolean;
  } = {},
): Promise<GovernanceCycleRecord> {
  const baseCommit = ctx.host.activeCommit;
  const resumed = readCycleContinuation(storage, guildId, baseCommit);
  const startedAtMs = resumed?.run.startedAtMs ?? ctx.now();
  const runId = resumed?.run.runId ?? 'cycle-' + startedAtMs + '-' + randomUUID().slice(0, 6);
  const triggerId = resumed?.run.triggerId ?? options.triggerId ?? 'periodic_governance_cycle';
  const triggerReason = resumed?.run.triggerReason ?? options.reason ?? '共同体全体のルールと機能の見直し';
  const previous = resumed?.actions ?? [];
  let actions: readonly GovernanceActionRecord[] = previous;

  function record(status: GovernanceCycleRecord['status'], summary: string): GovernanceCycleRecord {
    const ids = [...new Set(actions.flatMap(a => a.tool === 'legislate_amendment' && a.target ? [a.target] : []))];
    return {
      runId, guildId, triggerId, triggerReason, status, summary, actions,
      initiatedProposalId: ids[0] ?? null, initiatedProposalIds: ids,
      startedAtMs, finishedAtMs: status === 'running' ? null : ctx.now(),
    };
  }
  if (isGovernanceLoopBusy() || slotIsChanging(ctx)) {
    return record('completed', '別の審議または継続改正が実行中のためスキップしました。');
  }

  const checkpoint = (turnsUsed: number, recent: readonly GovernanceActionRecord[], proposalId?: string) => {
    actions = [...previous, ...recent];
    storage.polityDb.transaction(() => {
      persistCycleRun(ctx, storage, record('running', 'ルールと機能を見直しています。'), true);
      storage.setLawKv('governance', cursorKey(guildId), { processId, runId, baseCommit, turnsUsed, proposalId }, ctx.now());
    })();
  };
  const handoff = () => {
    const run = record('running', '法の切り替え後、同じ審議を続けます。');
    persistCycleRun(ctx, storage, run);
    return run;
  };
  const clearCursor = () => storage.polityDb.prepare("DELETE FROM law_kv WHERE domain='governance' AND key=?")
    .run(cursorKey(guildId));

  cycleInProgress = true;
  let completed: GovernanceCycleRecord;
  try {
    checkpoint(resumed?.turnsUsed ?? 0, []);
    await advanceAllOpenProposals(ctx, storage, guildId).catch(error =>
      ctx.log('warn', 'Could not advance all open proposals', { error: String(error) }));
    if (slotIsChanging(ctx)) return handoff();
    if (!resumed) {
      const democracy = ctx.services.get<DemocracyLawApi>('democracy');
      if (democracy) await democracy.syncWillTopicIndex(guildId).catch(() => null);
      if (!options.skipChronicle) await compileGovernanceChronicle(ctx, storage, guildId).catch(() => null);
    }

    const planned = await runGovernancePlanner(ctx, storage, guildId, triggerReason, {
      verifyCommand: options.verifyCommand, checkpoint,
      previousActions: resumed?.actions, turnsUsed: resumed?.turnsUsed,
      pending: readPendingAmendmentPlans(storage, guildId),
      enqueue(plan) {
        const pending = readPendingAmendmentPlans(storage, guildId);
        if (pending.some(p => (p.draftChange && p.draftChange === plan.draftChange) ||
          (p.title === plan.title && p.problemStatement === plan.problemStatement &&
            JSON.stringify([...p.targetPaths].sort()) === JSON.stringify([...plan.targetPaths].sort())))) {
          throw new Error('同じ改正計画が既に登録されています。');
        }
        writePendingAmendmentPlans(ctx, storage, guildId, [...pending, { ...plan, cycleRunId: runId }]);
      },
    });
    actions = [...previous, ...planned.actions];
    if (slotIsChanging(ctx)) return handoff();

    // The planner is done. Persist before a queued draft can activate a slot.
    // The queue links each result to its own run, including after a restart.
    completed = record('completed', planned.summary);
    persistCycleRun(ctx, storage, completed);
    clearCursor();
    await drainQueue(ctx, storage, guildId, { frame: planned.frame, verifyCommand: options.verifyCommand });
    completed = readCycleRun(storage, guildId, runId) ?? completed;
  } catch (error) {
    if (slotIsChanging(ctx) && readCycleRun(storage, guildId, runId)?.status === 'running') return handoff();
    const saved = readCycleRun(storage, guildId, runId);
    if (saved) actions = saved.actions;
    const summary = ('定期審議エラー: ' + (error instanceof Error ? error.message : String(error))).slice(0, 500);
    ctx.log('warn', summary);
    completed = record('failed', summary);
    persistCycleRun(ctx, storage, completed);
    clearCursor();
  } finally {
    cycleInProgress = false;
  }

  ctx.host.auditAppend?.({
    eventType: 'governance_cycle_completed',
    guildId,
    payload: { runId, triggerId, status: completed.status, actionCount: completed.actions.length,
      proposalCount: completed.initiatedProposalIds.length, summary: completed.summary.slice(0, 260) },
  });
  return completed;
}
