import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Client } from 'discord.js';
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
import { advanceAllOpenProposals, advanceSingleProposal, noticeChannelIdFor, persistProposalRecord } from './brake.js';
import { compileGovernanceChronicle } from './chronicle.js';
import { reviewPatchConstitutionality } from './court.js';
import { DEFAULT_FULL_VERIFY_COMMAND, draftPatchInSandbox } from './legislator.js';
import { runGovernancePlanner } from './planner.js';
import { persistCycleRun } from './veto.js';

/**
 * ★ THE SINGLE LINEAR PERIODIC GOVERNANCE PIPELINE (`laws/governance/cycle.ts`) ★
 *
 * Step 1. Prepare   — Advance open windows, sync Layer 2 will index (+ optional auto-draft), refresh chronicle.
 * Step 2. Plan/Act  — Investigate whole guild & {C(u)}, execute ALL reversible Discord admin actions,
 *                     and persist ALL needed code amendments into the crash-safe queue.
 * Step 3. Legislate — Drain queued amendments sequentially against the latest `activeCommit`:
 *                     [3a] Sandbox code draft + verify -> [3b] Judicial Constitutional Review (違憲審査)
 *                     -> [3c] Final-Approval Full Ballot (Score > 0) -> [3d] H_old Gate + Watchdog A/B Enact.
 *                     When a Tier 1 patch enacts & triggers a slot restart, remaining plans stay persisted
 *                     and automatically resume on top of the new commit (ZERO Git conflicts, ZERO lost work).
 * Step 4. Report    — Persist cycle summary, sync Web, post concise 2-line notice if Discord changed.
 */

const MAX_PENDING_PLANS = 5;
let cycleInProgress = false;

export function readPendingAmendmentPlans(storage: PolityStorage, guildId: string): AmendmentPlan[] {
  const row = storage.polityDb
    .prepare(`SELECT value_json FROM law_kv WHERE domain = 'governance' AND key = ?`)
    .get(`pending_amendment_plans:${guildId}`) as { value_json?: string } | undefined;
  if (!row?.value_json) return [];
  try {
    const parsed = JSON.parse(row.value_json);
    return Array.isArray(parsed) ? (parsed as AmendmentPlan[]) : [];
  } catch {
    return [];
  }
}

export function writePendingAmendmentPlans(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  guildId: string,
  plans: readonly AmendmentPlan[],
): void {
  storage.polityDb
    .prepare(
      `INSERT INTO law_kv (domain, key, value_json, updated_at_ms) VALUES ('governance', ?, ?, ?)
       ON CONFLICT(domain, key) DO UPDATE SET value_json = excluded.value_json, updated_at_ms = excluded.updated_at_ms`,
    )
    .run(`pending_amendment_plans:${guildId}`, JSON.stringify(plans.slice(0, MAX_PENDING_PLANS)), ctx.now());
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
      if (democracy) {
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
              : `${courtNotes} ／ 市民最終開票で否決 (Score=${socialScore.netScore} <= 0)`;
        } else {
          status = 'reviewed_approved';
        }
      } else {
        status = 'reviewed_approved';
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
    createdAtMs: now,
  };
  persistProposalRecord(ctx, storage, record);

  ctx.host.auditAppend?.({
    eventType: 'proposal_created',
    guildId: input.guildId,
    oldCommit: input.baseCommit,
    newCommit: sandbox.candidateCommit,
    payload: { proposalId: input.proposalId, tier, status, changedFiles: sandbox.changedFiles, testPassed: sandbox.testPassed, courtApproved, netScore: socialScore?.netScore ?? null },
  });

  // [3d] Ship bundle to privileged Watchdog IPC & advance through isolated H_old Constitutional Gate
  if (status === 'reviewed_approved') {
    const wd = ctx.host.watchdog as { call?: (op: string, payload: Record<string, unknown>) => Promise<unknown> } | null | undefined;
    if (sandbox.bundleBase64 && sandbox.candidateCommit && typeof wd?.call === 'function') {
      await wd.call('import_proposal_bundle', {
        proposalId: input.proposalId,
        baseCommit: input.baseCommit,
        candidateCommit: sandbox.candidateCommit,
        bundleBase64: sandbox.bundleBase64,
      });
    }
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
  const defaultVerify = existsSync(join(ctx.host.repoDir, 'tsconfig.json')) ? DEFAULT_FULL_VERIFY_COMMAND : undefined;
  const drafted = await draftPatchInSandbox(ctx, guildId, plan, { verifyCommand: options.verifyCommand ?? defaultVerify });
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

/**
 * Drains persisted amendment plans one-by-one against the CURRENT `activeCommit`.
 * Stops cleanly right after an immediate enactment (`enacted_post_veto` / `finalized`)
 * so the Watchdog restarts onto the new commit and the next slot resumes remaining plans
 * on top of the updated `HEAD` with zero Git conflicts!
 */
export async function drainPendingAmendmentPlans(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  guildId: string,
  options: { readonly verifyCommand?: SandboxVerifyCommand } = {},
): Promise<{ readonly proposals: ProposalRecord[]; readonly pausedForSlotSwitch: boolean }> {
  const proposals: ProposalRecord[] = [];
  let pausedForSlotSwitch = false;

  while (true) {
    const queue = readPendingAmendmentPlans(storage, guildId);
    if (queue.length === 0) break;

    const [head, ...rest] = queue;
    // Persist dequeued tail BEFORE running Watchdog enactment so a slot restart NEVER re-runs `head`.
    writePendingAmendmentPlans(ctx, storage, guildId, rest);

    const prop = await executeAmendmentPlan(ctx, storage, guildId, head!, options);
    if (prop) {
      proposals.push(prop);
      const enactedNow = prop.status === 'enacted_post_veto' || prop.status === 'finalized';
      if (enactedNow && rest.length > 0) {
        pausedForSlotSwitch = true;
        break;
      }
    }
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

  if (cycleInProgress) {
    return {
      runId,
      guildId,
      triggerId,
      triggerReason,
      status: 'completed',
      summary: '別の定期統治サイクルが実行中のためスキップしました。',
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
    // Step 1: Prepare (open windows, Layer 2 will index + optional auto-draft, chronicle)
    await advanceAllOpenProposals(ctx, storage, guildId).catch(() => {});
    const democracy = ctx.services.get<DemocracyLawApi>('democracy');
    if (democracy) {
      if (!options.skipAutoDraft) await democracy.runAutoDraftBatch(guildId, 25).catch(() => 0);
      await democracy.syncWillTopicIndex(guildId).catch(() => null);
    }
    if (!options.skipChronicle) await compileGovernanceChronicle(ctx, storage, guildId).catch(() => null);

    // Step 2: Comprehensive Investigation, Admin Execution & Amendment Queueing
    const planned = await runGovernancePlanner(ctx, storage, guildId, triggerReason);
    summary = planned.summary;
    actions.push(...planned.actions);

    if (planned.amendmentPlans.length > 0) {
      const existing = readPendingAmendmentPlans(storage, guildId);
      writePendingAmendmentPlans(ctx, storage, guildId, [...existing, ...planned.amendmentPlans]);
    }
    // Persist Step 2 summary & admin actions BEFORE Step 3 slot switch can restart the process!
    saveCycle('completed', ctx.now());

    // Step 3: Drain persisted amendment plans cleanly (stops after 1 immediate slot enactment; new slot resumes rest)
    const drained = await drainPendingAmendmentPlans(ctx, storage, guildId, { verifyCommand: options.verifyCommand });
    for (const prop of drained.proposals) {
      initiatedProposalIds.push(prop.proposalId);
      actions.push({
        tool: 'legislate_amendment',
        target: prop.proposalId,
        ok: prop.status === 'enacted_post_veto' || prop.status === 'finalized' || prop.status === 'voting_window' || prop.status === 'awaiting_watchdog',
        detail: `${prop.title} (${prop.status})`,
        atMs: ctx.now(),
      });
    }
  } catch (error) {
    status = 'failed';
    summary = `定期統治サイクルエラー: ${error instanceof Error ? error.message : String(error)}`.slice(0, 500);
    ctx.log('warn', summary);
  } finally {
    cycleInProgress = false;
  }

  // Step 4: Final persist, Web sync, & concise Discord reflection notice if real server admin changed
  const completed = saveCycle(status, ctx.now());
  const client = (ctx.host.discord as { client?: Client } | null)?.client;
  const noticeChannelId = noticeChannelIdFor();
  const realAdminActions = actions.filter((a) => a.ok && a.tool !== 'queue_amendment' && a.tool !== 'legislate_amendment');
  if (client?.isReady() && noticeChannelId && realAdminActions.length > 0) {
    const ch = await client.channels.fetch(noticeChannelId).catch(() => null);
    if (ch && ch.isTextBased() && 'send' in ch) {
      const portal = ctx.services.get<WebPortalSyncApi>('society/web-portal');
      const webUrl = portal?.proposalUrl(guildId, '')?.replace(/\/changes\/$/, '/changes') ?? '';
      await ch
        .send({ content: [`**[定期統治反映]** ${summary.slice(0, 180)}`, webUrl ? `詳細・拒否権: ${webUrl}` : ''].filter(Boolean).join('\n') })
        .catch(() => null);
    }
  }

  ctx.host.auditAppend?.({
    eventType: 'governance_cycle_completed',
    guildId,
    payload: { runId, triggerId, status, actionCount: actions.length, proposalCount: initiatedProposalIds.length, summary: summary.slice(0, 260) },
  });
  return completed;
}
