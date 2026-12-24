import { randomUUID } from 'node:crypto';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { POLITY_CONFIG } from '../../config.js';
import { classifyAmendmentTier } from '../../constitution/amendment.js';
import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';
import type { LawExecutionContext } from '../../constitution/types.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import {
  createAndVerifyProposalPatch,
  type SandboxFileEdit,
  type SandboxPatchResult,
  type SandboxVerifyCommand,
} from '../../host/watchdog/sandbox.js';
import type { DemocracyLawApi } from '../democracy/api.js';
import type { WebPortalSyncApi } from '../society/web-portal/api.js';
import type { AmendmentPlan, GovernanceActionRecord, GovernanceCycleRecord, ProposalRecord } from './api.js';
import { advanceAllOpenProposals, advanceSingleProposal, persistProposalRecord, postGovernanceChannelNotice } from './brake.js';
import { compileGovernanceChronicle } from './chronicle.js';
import { reviewPatchConstitutionality } from './court.js';
import { draftPatchInSandbox } from './legislator.js';
import { runGovernancePlanner } from './planner.js';
import { persistCycleRun, rowToCycleRun } from './veto.js';

/**
 * ★ THE SINGLE LINEAR PERIODIC GOVERNANCE PIPELINE (`laws/governance/cycle.ts`) ★
 *
 * Step 1. Prepare   — Advance open windows, auto-generate/refresh active citizen C(u) slots,
 *                     sync Layer 2 will index, compile ALL remaining historical epochs + whitepaper.
 * Step 2. Plan/Act  — Survey whole guild, chronicle & {C(u)} in one holistic pass, execute ALL
 *                     reversible Discord admin actions, and persist ALL needed code amendment
 *                     packages (with shared Blueprint) into the crash-safe queue.
 * Step 3. Legislate — Drain ALL queued amendment packages sequentially against the latest `activeCommit`:
 *                     [3a] Sandbox code draft + verify -> [3b] Judicial Constitutional Review (違憲審査)
 *                     -> [3c] Final-Approval Full Ballot (Score > 0) -> [3d] H_old Gate + Watchdog A/B Enact.
 *                     When a Tier 1 patch enacts & triggers a slot restart, remaining plans stay persisted
 *                     (linked to the same `cycleRunId`) and resume immediately on the new slot's `ready`
 *                     event on top of the updated `HEAD` (ZERO Git conflicts, ZERO lost work).
 * Step 4. Report    — Persist cycle summary & sync Web (Discord gets crisp proposal/enacted notices only).
 */

export const MAX_PENDING_PLANS = 15;
let cycleInProgress = false;
let drainInProgress = false;

export function isGovernanceLoopBusy(): boolean {
  return cycleInProgress || drainInProgress;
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
  let courtNotes = sandbox.error ?? '';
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
      // [3c] Final-Approval-Only Full Citizen Ballot (1x only, Score(Δ) > 0)
      const democracy = ctx.services.get<DemocracyLawApi>('democracy');
      if (!democracy) {
        status = 'ballot_rejected';
        courtNotes = `${courtNotes} ／ 民主主義モジュール未接続のため安全側否決`;
      } else {
        socialScore = await democracy.evaluateProposal(input.guildId, {
          proposalId: input.proposalId,
          title: input.title,
          summary: input.summary,
          diffText: sandbox.diffText,
        });
        if (!socialScore.recommended) {
          status = 'ballot_rejected';
          courtNotes =
            socialScore.consistencyChecksPassed === false
              ? `${courtNotes} ／ 開票ブレ検知により安全側否決`
              : `${courtNotes} ／ 市民最終開票で否決 (賛成率 ${socialScore.approvalRatePct}% <= 50%)`;
        } else {
          status = 'reviewed_approved';
        }
      }
    }
  }

  // [3d-pre] Register bundle with Watchdog BEFORE persisting `created_at_ms` so Watchdog's authoritative
  // `firstSeenAtMs` (T1) and `proposals.created_at_ms` are aligned (eliminates T0/T1 24h window skew!).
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

  // [3d] Advance through isolated H_old Constitutional Gate
  if (status === 'reviewed_approved') {
    const outcome = await advanceSingleProposal(ctx, storage, input.proposalId);
    return { ...record, status: outcome.status };
  }
  return record;
}

export async function proposeEditsDirectly(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  input: { readonly guildId: string; readonly title: string; readonly summary: string; readonly edits: readonly SandboxFileEdit[]; readonly verifyCommand?: SandboxVerifyCommand },
): Promise<ProposalRecord> {
  const proposalId = `p-${ctx.now()}-${randomUUID().slice(0, 6)}`;
  const baseCommit = ctx.host.activeCommit;
  const sandbox = createAndVerifyProposalPatch({
    repoDir: ctx.host.repoDir,
    baseCommit,
    proposalId,
    commitMessage: `law(${proposalId}): ${input.title}`,
    edits: input.edits,
    verifyCommand: input.verifyCommand,
  });
  return finalizeVerifiedPatch(ctx, storage, { proposalId, guildId: input.guildId, title: input.title, summary: input.summary, baseCommit, sandbox });
}

export async function executeAmendmentPlan(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  guildId: string,
  plan: AmendmentPlan,
  options: { readonly verifyCommand?: SandboxVerifyCommand } = {},
): Promise<ProposalRecord | null> {
  const drafted = await draftPatchInSandbox(ctx, guildId, plan, { verifyCommand: options.verifyCommand });
  if (!drafted) return null;
  return finalizeVerifiedPatch(ctx, storage, {
    proposalId: drafted.proposalId,
    guildId,
    title: drafted.title,
    summary: drafted.summary,
    baseCommit: drafted.baseCommit,
    sandbox: drafted.sandbox,
  });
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
 * immediately on `ready` on top of the updated `HEAD` with zero Git conflicts!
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
      // Persist dequeued tail BEFORE running Watchdog enactment so a slot restart NEVER re-runs `head`.
      writePendingAmendmentPlans(ctx, storage, guildId, rest);

      const prop = await executeAmendmentPlan(ctx, storage, guildId, head!, options);
      if (prop) {
        proposals.push(prop);
        // Immediately record proposal link in executive_runs BEFORE Watchdog SIGTERM can interrupt Step 4!
        if (options.onProposal) {
          await options.onProposal(prop);
        } else if (head?.cycleRunId) {
          appendResumedProposalToCycleRun(ctx, storage, guildId, head.cycleRunId, prop);
        }
        const enactedNow = prop.status === 'enacted_post_veto' || prop.status === 'finalized';
        // Re-read SQLite queue AFTER async enactment so concurrently appended plans are never lost on dying slot!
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
    readonly skipAutoDraft?: boolean;
    readonly skipChronicle?: boolean;
  } = {},
): Promise<GovernanceCycleRecord> {
  const startedAtMs = ctx.now();
  const runId = `cycle-${startedAtMs}-${randomUUID().slice(0, 6)}`;
  const triggerId = options.triggerId ?? 'periodic_governance_cycle';
  const triggerReason = options.reason ?? '定期統治サイクル：サーバー全体調査・運営・必要法改正を一括実行';

  if (cycleInProgress || drainInProgress) {
    return {
      runId,
      guildId,
      triggerId,
      triggerReason,
      status: 'completed',
      summary: '別の定期統治サイクルまたは継続改正が実行中のためスキップしました。',
      actions: [],
      initiatedProposalId: null,
      initiatedProposalIds: [],
      vetoTally: { approve: 0, reject: 0 },
      startedAtMs,
      finishedAtMs: ctx.now(),
    };
  }

  cycleInProgress = true;
  const actions: GovernanceActionRecord[] = [];
  const initiatedProposalIds: string[] = [];
  let summary = '定期統治サイクルを完了しました。';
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
      vetoTally: { approve: 0, reject: 0 },
      startedAtMs,
      finishedAtMs,
    };
    persistCycleRun(ctx, storage, rec);
    return rec;
  };
  saveCycle('running', null);

  try {
    // Step 1: Prepare (open windows, auto-generate/refresh ALL active citizen C(u) slots, Layer 2 will index, ALL remaining epochs + whitepaper)
    await advanceAllOpenProposals(ctx, storage, guildId).catch(() => {});
    const democracy = ctx.services.get<DemocracyLawApi>('democracy');
    if (democracy) {
      if (!options.skipAutoDraft) await democracy.runAutoDraftBatch(guildId, 120).catch(() => 0);
      await democracy.syncWillTopicIndex(guildId).catch(() => null);
    }
    if (!options.skipChronicle) await compileGovernanceChronicle(ctx, storage, guildId).catch(() => null);

    // Step 2: Comprehensive Investigation, Admin Execution & Complete Amendment Blueprint Queueing
    const planned = await runGovernancePlanner(ctx, storage, guildId, triggerReason);
    summary = planned.summary;
    actions.push(...planned.actions);

    if (planned.amendmentPlans.length > 0) {
      const existing = readPendingAmendmentPlans(storage, guildId);
      const taggedNew = planned.amendmentPlans.map((p) => ({ ...p, cycleRunId: runId }));
      writePendingAmendmentPlans(ctx, storage, guildId, [...existing, ...taggedNew]);
    }
    // Persist Step 2 summary & admin actions BEFORE Step 3 slot switch can restart the process!
    saveCycle('completed', ctx.now());

    // Step 3: Drain persisted amendment plans cleanly (stops after 1 immediate slot enactment; new slot resumes rest)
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
        // Persist immediately so Watchdog SIGTERM right after Tier 1 enactment NEVER drops `/records` links.
        saveCycle('completed', ctx.now());
      },
    });
  } catch (error) {
    status = 'failed';
    summary = `定期統治サイクルエラー: ${error instanceof Error ? error.message : String(error)}`.slice(0, 500);
    ctx.log('warn', summary);
  } finally {
    cycleInProgress = false;
  }

  // Step 4: Final persist & Web sync — post to the single governance notice channel ONLY when reversible admin actions ran.
  const completed = saveCycle(status, ctx.now());
  const reversibleCount = actions.filter((a) => a.ok && Boolean(a.undo)).length;
  if (status === 'completed' && reversibleCount > 0) {
    const portal = ctx.services.get<WebPortalSyncApi>('society/web-portal');
    const baseUrl = (portal?.rulesUrl(guildId) ?? `${POLITY_CONFIG.web.publicUrl.replace(/\/+$/, '')}/${encodeURIComponent(guildId)}`).replace(/\/+$/, '');
    const recordsUrl = `${baseUrl}/records`;
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Web で実施内容を確認・取消').setURL(recordsUrl),
    );
    await postGovernanceChannelNotice(ctx, {
      content: [
        `**[統治サイクル実施] 運営措置 ${reversibleCount}件を実行しました**`,
        summary.replace(/\s+/g, ' ').trim().slice(0, 220),
        `確認・拒否（自動取消）は Web から: ${recordsUrl}`,
      ].join('\n'),
      components: [row],
    }).catch(() => false);
  }
  ctx.host.auditAppend?.({
    eventType: 'governance_cycle_completed',
    guildId,
    payload: { runId, triggerId, status, actionCount: actions.length, proposalCount: initiatedProposalIds.length, summary: summary.slice(0, 260) },
  });
  return completed;
}
