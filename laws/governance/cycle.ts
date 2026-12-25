import { randomUUID } from 'node:crypto';
import { classifyAmendmentTier } from '../../constitution/amendment.js';
import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';
import type { LawExecutionContext } from '../../constitution/types.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import type { SandboxPatchResult, SandboxVerifyCommand } from '../../host/watchdog/sandbox.js';
import type { DemocracyLawApi } from '../democracy/api.js';
import { safeJsonParse } from '../shared/polity-utils.js';
import type { WebPortalSyncApi } from '../society/web-portal/api.js';
import type { AmendmentPlan, GovernanceActionRecord, GovernanceCycleRecord, ProposalRecord } from './api.js';
import { advanceAllOpenProposals, advanceSingleProposal, persistProposalRecord } from './brake.js';
import { bindDeliberationThreadToProposal, syncProposalPublicChannels } from './channels.js';
import { compileGovernanceChronicle } from './chronicle.js';
import { reviewPatchConstitutionality } from './court.js';
import { legislatePlanInSandbox } from './legislator.js';
import { runGovernancePlanner } from './planner.js';

/**
 * ★ THE SINGLE LINEAR PERIODIC GOVERNANCE PIPELINE (`laws/governance/cycle.ts`) ★
 *
 * Step 1. Prepare   — Advance open windows, sync Layer 2 will index, compile remaining historical epochs + whitepaper.
 * Step 2. Plan      — Survey guild, chronicle, {C(u)}, `#議会` deliberations, and `#裁判所` rulings;
 *                     queue all needed code amendment packages into the crash-safe queue.
 * Step 3. Legislate — Drain queued amendment packages sequentially against `activeCommit`:
 *                     [3a] Sandbox code draft + verify -> [3b] Judicial Constitutional Review (違憲審査)
 *                     -> [3c] Final-Approval Full Ballot (approvalRatePct > 50%) -> [3d] H_old Gate + Watchdog A/B Enact.
 * Step 4. Report    — Persist cycle summary & sync Web.
 */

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

export function persistCycleRun(ctx: LawExecutionContext, storage: PolityStorage, run: GovernanceCycleRecord): void {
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

export function readPendingAmendmentPlans(storage: PolityStorage, guildId: string): AmendmentPlan[] {
  const parsed = storage.getLawKv<unknown>('governance', `pending_amendment_plans:${guildId}`);
  return Array.isArray(parsed) ? (parsed as AmendmentPlan[]) : [];
}

export function writePendingAmendmentPlans(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  guildId: string,
  plans: readonly AmendmentPlan[],
): void {
  storage.setLawKv('governance', `pending_amendment_plans:${guildId}`, plans.slice(0, MAX_PENDING_PLANS), ctx.now());
}

/** Step 3b -> 3c -> 3d: Serial Gate for one verified sandbox patch. */
export async function finalizeVerifiedPatch(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  input: {
    readonly proposalId: string;
    readonly guildId: string;
    readonly title: string;
    readonly summary: string;
    readonly baseCommit: string;
    readonly sandbox: SandboxPatchResult;
  },
): Promise<ProposalRecord> {
  const now = ctx.now();
  const { sandbox } = input;
  const tier = classifyAmendmentTier(sandbox.changedFiles, INITIAL_CONSTITUTION, sandbox.diffText);
  let status = !sandbox.ok || !sandbox.candidateCommit ? 'sandbox_failed' : tier === 'forbidden' ? 'forbidden' : 'pending_review';
  let courtApproved = false;
  let courtNotes = '';
  let ballotRejectionNote = '';
  let socialScore: ProposalRecord['socialScore'];

  if (status === 'pending_review' && sandbox.candidateCommit) {
    // [3b] Independent Judicial Constitutional Review (違憲審査)
    const courtVerdict = await reviewPatchConstitutionality(ctx, {
      proposalId: input.proposalId,
      guildId: input.guildId,
      tier,
      title: input.title,
      summary: input.summary,
      changedFiles: sandbox.changedFiles,
      diffText: sandbox.diffText,
      testPassed: sandbox.testPassed,
      testSummary: sandbox.testSummary,
    });
    courtApproved = courtVerdict.approved;
    courtNotes = courtVerdict.notes;

    if (!courtApproved) {
      status = 'court_rejected';
    } else {
      // [3c] Final-Approval-Only Full Citizen Ballot (1x only, approvalRatePct > 50%)
      // Keep `courtNotes` strictly pure as the Court's constitutional opinion (never append ballot failure onto it).
      const democracy = ctx.services.get<DemocracyLawApi>('democracy');
      if (!democracy) {
        status = 'ballot_rejected';
        ballotRejectionNote = '民主主義モジュール未接続のため安全側で不成立としました。';
      } else {
        socialScore = await democracy.evaluateProposal(input.guildId, {
          proposalId: input.proposalId,
          title: input.title,
          summary: input.summary,
          diffText: sandbox.diffText,
          independentEvaluation: courtNotes,
        });
        if (!socialScore.recommended) {
          status = 'ballot_rejected';
          ballotRejectionNote =
            socialScore.consistencyChecksPassed === false
              ? '開票の整合性検証でブレを検知したため安全側で不成立としました。'
              : `市民最終開票で過半数に届きませんでした（賛成率 ${socialScore.approvalRatePct.toFixed(1)}%）。`;
        } else {
          status = 'reviewed_approved';
        }
      }
    }
  }

  let effectiveCreatedAtMs = now;
  if (status === 'reviewed_approved') {
    const wd = ctx.host.watchdog as {
      call?: (op: string, payload: Record<string, unknown>) => Promise<{ firstSeenAtMs?: number }>;
    } | null | undefined;
    if (sandbox.bundleBase64 && sandbox.candidateCommit && typeof wd?.call === 'function') {
      const imported = await wd.call('import_proposal_bundle', {
        proposalId: input.proposalId,
        baseCommit: input.baseCommit,
        candidateCommit: sandbox.candidateCommit,
        bundleBase64: sandbox.bundleBase64,
      });
      if (typeof imported?.firstSeenAtMs === 'number' && Number.isFinite(imported.firstSeenAtMs)) {
        effectiveCreatedAtMs = Math.max(now, imported.firstSeenAtMs);
      }
    }
  }

  const record: ProposalRecord = {
    proposalId: input.proposalId,
    guildId: input.guildId,
    tier,
    status,
    title: input.title,
    summary: input.summary,
    baseCommit: input.baseCommit,
    candidateCommit: sandbox.candidateCommit,
    branchName: sandbox.branchName,
    diffText: sandbox.diffText,
    changedFiles: sandbox.changedFiles,
    testPassed: sandbox.testPassed,
    testSummary: sandbox.testSummary,
    courtApproved,
    courtNotes,
    socialScore,
    createdAtMs: effectiveCreatedAtMs,
  };
  persistProposalRecord(ctx, storage, record);

  ctx.host.auditAppend?.({
    eventType: 'proposal_created',
    guildId: input.guildId,
    oldCommit: input.baseCommit,
    newCommit: sandbox.candidateCommit,
    payload: {
      proposalId: input.proposalId,
      tier,
      status,
      changedFiles: sandbox.changedFiles,
      testPassed: sandbox.testPassed,
      courtApproved,
      approvalRatePct: socialScore?.approvalRatePct ?? null,
    },
  });

  if (status === 'reviewed_approved') {
    const outcome = await advanceSingleProposal(ctx, storage, input.proposalId);
    return { ...record, status: outcome.status };
  }
  const freshRow = storage.polityDb.prepare(`SELECT * FROM proposals WHERE proposal_id = ?`).get(input.proposalId) as Record<string, unknown> | undefined;
  if (freshRow) {
    await syncProposalPublicChannels(ctx, storage, freshRow, {
      eventNote: status === 'court_rejected' ? courtNotes : status === 'ballot_rejected' ? ballotRejectionNote : sandbox.error,
    });
  }
  return record;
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

function appendResumedProposalToCycleRun(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  guildId: string,
  cycleRunId: string,
  prop: ProposalRecord,
): void {
  const row = storage.polityDb
    .prepare(`SELECT * FROM executive_runs WHERE guild_id = ? AND run_id = ?`)
    .get(guildId, cycleRunId) as Record<string, unknown> | undefined;
  if (!row) return;
  const existing = rowToCycleRun(row);
  const alreadyLinked = existing.actions.some((a) => a.tool === 'legislate_amendment' && a.target === prop.proposalId);
  if (alreadyLinked) return;
  const nextActions: GovernanceActionRecord[] = [
    ...existing.actions,
    {
      tool: 'legislate_amendment',
      target: prop.proposalId,
      ok: prop.status === 'enacted_post_veto' || prop.status === 'finalized' || prop.status === 'voting_window' || prop.status === 'awaiting_watchdog',
      detail: `${prop.title} (${prop.status})`,
      atMs: ctx.now(),
    },
  ];
  const nextIds = [...new Set([...existing.initiatedProposalIds, prop.proposalId])];
  persistCycleRun(ctx, storage, {
    ...existing,
    actions: nextActions,
    initiatedProposalId: existing.initiatedProposalId ?? nextIds[0] ?? null,
    initiatedProposalIds: nextIds,
    finishedAtMs: ctx.now(),
  });
}

/**
 * Drains persisted amendment plans one-by-one against the CURRENT `activeCommit`.
 * Stops cleanly right after an immediate enactment (`enacted_post_veto` / `finalized`)
 * so the Watchdog restarts onto the new commit and the next slot resumes remaining plans
 * immediately on `ready` on top of the updated `HEAD` with zero Git conflicts.
 */
export async function drainPendingAmendmentPlans(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  guildId: string,
  options: {
    readonly verifyCommand?: SandboxVerifyCommand;
    readonly onProposal?: (prop: ProposalRecord) => void | Promise<void>;
  } = {},
): Promise<{ readonly proposals: ProposalRecord[]; readonly pausedForSlotSwitch: boolean }> {
  if (drainInProgress) {
    return { proposals: [], pausedForSlotSwitch: false };
  }
  drainInProgress = true;
  const proposals: ProposalRecord[] = [];
  let pausedForSlotSwitch = false;

  try {
    while (true) {
      const queue = readPendingAmendmentPlans(storage, guildId);
      if (queue.length === 0) break;

      const [head, ...rest] = queue;
      writePendingAmendmentPlans(ctx, storage, guildId, rest);

      const prop = await executeAmendmentPlan(ctx, storage, guildId, head!, options);
      if (prop) {
        proposals.push(prop);
        if (options.onProposal) {
          await options.onProposal(prop);
        } else if (head?.cycleRunId) {
          appendResumedProposalToCycleRun(ctx, storage, guildId, head.cycleRunId, prop);
        }
        const enactedNow = prop.status === 'enacted_post_veto' || prop.status === 'finalized';
        const liveRemaining = readPendingAmendmentPlans(storage, guildId);
        if (enactedNow && liveRemaining.length > 0) {
          pausedForSlotSwitch = true;
          break;
        }
      }
    }
  } finally {
    drainInProgress = false;
  }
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
  const startedAtMs = ctx.now();
  const runId = `cycle-${startedAtMs}-${randomUUID().slice(0, 6)}`;
  const triggerId = options.triggerId ?? 'periodic_governance_cycle';
  const triggerReason = options.reason ?? '定期審議：サーバー全体の状況・民意・現行コードを確認して必要な法改正を検討';

  if (cycleInProgress || drainInProgress) {
    return {
      runId,
      guildId,
      triggerId,
      triggerReason,
      status: 'completed',
      summary: '別の定期審議または継続改正が実行中のためスキップしました。',
      actions: [],
      initiatedProposalId: null,
      initiatedProposalIds: [],
      startedAtMs,
      finishedAtMs: ctx.now(),
    };
  }

  cycleInProgress = true;
  const actions: GovernanceActionRecord[] = [];
  const initiatedProposalIds: string[] = [];
  let summary = '定期審議を完了しました。';
  let status: GovernanceCycleRecord['status'] = 'completed';

  const saveCycle = (s: GovernanceCycleRecord['status'], finishedAtMs: number | null): GovernanceCycleRecord => {
    const rec: GovernanceCycleRecord = {
      runId,
      guildId,
      triggerId,
      triggerReason,
      status: s,
      summary,
      actions,
      initiatedProposalId: initiatedProposalIds[0] ?? null,
      initiatedProposalIds,
      startedAtMs,
      finishedAtMs,
    };
    persistCycleRun(ctx, storage, rec);
    return rec;
  };
  saveCycle('running', null);

  try {
    await advanceAllOpenProposals(ctx, storage, guildId).catch(() => {});
    const democracy = ctx.services.get<DemocracyLawApi>('democracy');
    if (democracy) {
      await democracy.syncWillTopicIndex(guildId).catch(() => null);
    }
    if (!options.skipChronicle) await compileGovernanceChronicle(ctx, storage, guildId).catch(() => null);

    const planned = await runGovernancePlanner(ctx, storage, guildId, triggerReason, {
      verifyCommand: options.verifyCommand,
    });
    summary = planned.summary;
    actions.push(...planned.actions);
    for (const p of planned.proposals) {
      if (!initiatedProposalIds.includes(p.proposalId)) initiatedProposalIds.push(p.proposalId);
    }

    const enactedDirectlyNow = planned.proposals.some(
      (p) => p.status === 'enacted_post_veto' || p.status === 'finalized',
    );
    if (planned.amendmentPlans.length > 0) {
      const existing = readPendingAmendmentPlans(storage, guildId);
      const taggedNew = planned.amendmentPlans.map((p) => ({ ...p, cycleRunId: runId }));
      writePendingAmendmentPlans(ctx, storage, guildId, [...existing, ...taggedNew]);
    }
    saveCycle('completed', ctx.now());

    // If a Tier 1 patch already enacted directly in the unified Parliament Agent session,
    // leave any queued follow-up plans for the freshly booted slot so they build on the new HEAD!
    if (!enactedDirectlyNow) {
      await drainPendingAmendmentPlans(ctx, storage, guildId, {
        verifyCommand: options.verifyCommand,
        onProposal: (prop) => {
          initiatedProposalIds.push(prop.proposalId);
          actions.push({
            tool: 'legislate_amendment',
            target: prop.proposalId,
            ok: prop.status === 'enacted_post_veto' || prop.status === 'finalized' || prop.status === 'voting_window' || prop.status === 'awaiting_watchdog',
            detail: `${prop.title} (${prop.status})`,
            atMs: ctx.now(),
          });
          saveCycle('completed', ctx.now());
        },
      });
    }
  } catch (error) {
    status = 'failed';
    summary = `定期審議エラー: ${error instanceof Error ? error.message : String(error)}`.slice(0, 500);
    ctx.log('warn', summary);
  } finally {
    cycleInProgress = false;
  }

  const completed = saveCycle(status, ctx.now());
  ctx.host.auditAppend?.({
    eventType: 'governance_cycle_completed',
    guildId,
    payload: { runId, triggerId, status, actionCount: actions.length, proposalCount: initiatedProposalIds.length, summary: summary.slice(0, 260) },
  });
  return completed;
}
