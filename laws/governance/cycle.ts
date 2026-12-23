import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Client, Guild } from 'discord.js';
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
import type {
  AmendmentPlan,
  GovernanceActionRecord,
  GovernanceCycleRecord,
  GovernanceUndoPayload,
  GovernanceVetoTally,
  ProposalRecord,
} from './api.js';
import {
  advanceAllOpenProposals,
  advanceSingleProposal,
  noticeChannelIdFor,
  observerRoleIdFor,
  persistProposalRecord,
} from './brake.js';
import { compileGovernanceChronicle } from './chronicle.js';
import { reviewPatchConstitutionality } from './court.js';
import { DEFAULT_FULL_VERIFY_COMMAND, draftPatchInSandbox } from './legislator.js';
import { runGovernancePlanner } from './planner.js';

/**
 * ★ THE SINGLE LINEAR PERIODIC GOVERNANCE PIPELINE (`laws/governance/cycle.ts`) ★
 *
 * Open this one file to understand the ENTIRE governance loop top-to-bottom:
 *   Step 1. Prepare   — Advance open proposal windows, sync Layer 2 will index (+ optional auto-draft), refresh chronicle.
 *   Step 2. Plan/Act  — Governance Agent investigates whole guild & {C(u)}, executes ALL reversible server admin tasks,
 *                       and emits ALL needed code amendment plans.
 *   Step 3. Legislate — Each planned amendment goes through ONE strict serial gate:
 *                       [3a] Sandbox code draft + tsc/test verification (legislator.ts)
 *                       [3b] Independent Judicial Constitutional Review (court.ts — 違憲審査)
 *                       [3c] Final-Approval-Only Full Citizen Ballot (democracy/ballot.ts — Score(Δ) > 0)
 *                       [3d] Isolated H_old Constitutional Gate + Watchdog A/B Enactment (brake.ts)
 *   Step 4. Report    — Persist cycle summary, sync to Web (`/changes`), post concise 2-line notice if Discord changed.
 */

const MAX_AMENDMENTS_PER_CYCLE = 3;

export function rowToCycleRun(r: Record<string, unknown>): GovernanceCycleRecord {
  const initiatedId = r.initiated_proposal_id ? String(r.initiated_proposal_id) : null;
  return {
    runId: String(r.run_id),
    guildId: String(r.guild_id),
    triggerId: String(r.trigger_id),
    triggerReason: String(r.trigger_reason),
    status: String(r.status) as GovernanceCycleRecord['status'],
    summary: String(r.summary ?? ''),
    actions: JSON.parse(String(r.actions_json || '[]')) as GovernanceActionRecord[],
    initiatedProposalId: initiatedId,
    initiatedProposalIds: initiatedId ? [initiatedId] : [],
    vetoTally: JSON.parse(String(r.veto_tally_json || '{"approve":0,"reject":0}')) as GovernanceVetoTally,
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
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id) DO UPDATE SET
        status = excluded.status,
        summary = excluded.summary,
        actions_json = excluded.actions_json,
        initiated_proposal_id = excluded.initiated_proposal_id,
        veto_tally_json = excluded.veto_tally_json,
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
      JSON.stringify(run.vetoTally),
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
        vetoTally: run.vetoTally,
        startedAtMs: run.startedAtMs,
        finishedAtMs: run.finishedAtMs,
      })
      .catch(() => {});
  }
}

/**
 * Step 3b -> 3c -> 3d: Serial Gate for one verified sandbox patch:
 *   [3b] Judicial Constitutional Review (違憲審査)
 *   [3c] Final-Approval-Only Full Citizen Ballot (Score(Δ) > 0)
 *   [3d] Isolated H_old Constitutional Gate & Watchdog A/B Enactment
 */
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
      // [3c] Final-Approval-Only Full Citizen Ballot (1x only — zero duplicate ballots!)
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
    payload: {
      proposalId: input.proposalId,
      tier,
      status,
      changedFiles: sandbox.changedFiles,
      testPassed: sandbox.testPassed,
      courtApproved,
      netScore: socialScore?.netScore ?? null,
    },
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
  input: {
    readonly guildId: string;
    readonly title: string;
    readonly summary: string;
    readonly edits: readonly SandboxFileEdit[];
    readonly verifyCommand?: SandboxVerifyCommand;
  },
): Promise<ProposalRecord> {
  const now = ctx.now();
  const proposalId = `p-${now}-${randomUUID().slice(0, 6)}`;
  const baseCommit = ctx.host.activeCommit;
  const sandbox = createAndVerifyProposalPatch({
    repoDir: ctx.host.repoDir,
    baseCommit,
    proposalId,
    commitMessage: `law(${proposalId}): ${input.title}`,
    edits: input.edits,
    verifyCommand: input.verifyCommand,
  });
  return finalizeVerifiedPatch(ctx, storage, {
    proposalId,
    guildId: input.guildId,
    title: input.title,
    summary: input.summary,
    baseCommit,
    sandbox,
  });
}

export async function executeAmendmentPlan(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  guildId: string,
  plan: AmendmentPlan,
  options: { readonly verifyCommand?: SandboxVerifyCommand } = {},
): Promise<ProposalRecord | null> {
  const defaultVerify = existsSync(join(ctx.host.repoDir, 'tsconfig.json')) ? DEFAULT_FULL_VERIFY_COMMAND : undefined;
  // [3a] Draft & verify in isolated Git worktree sandbox
  const drafted = await draftPatchInSandbox(ctx, guildId, plan, {
    verifyCommand: options.verifyCommand ?? defaultVerify,
  });
  if (!drafted) return null;
  // [3b -> 3c -> 3d] Court -> Final Ballot -> H_old Gate & Watchdog Enactment
  return finalizeVerifiedPatch(ctx, storage, {
    proposalId: drafted.proposalId,
    guildId,
    title: drafted.title,
    summary: drafted.summary,
    baseCommit: drafted.baseCommit,
    sandbox: drafted.sandbox,
  });
}

let cycleInProgress = false;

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

  persistCycleRun(ctx, storage, {
    runId,
    guildId,
    triggerId,
    triggerReason,
    status: 'running',
    summary: '定期統治サイクル実行中…',
    actions: [],
    initiatedProposalId: null,
    initiatedProposalIds: [],
    vetoTally: { approve: 0, reject: 0 },
    startedAtMs,
    finishedAtMs: null,
  });

  try {
    // ------------------------------------------------------------------
    // Step 1: Prepare (advance windows, sync Layer 2 will index, optional auto-draft, chronicle)
    // ------------------------------------------------------------------
    await advanceAllOpenProposals(ctx, storage, guildId).catch(() => {});

    const democracy = ctx.services.get<DemocracyLawApi>('democracy');
    if (democracy) {
      if (!options.skipAutoDraft) {
        await democracy.runAutoDraftBatch(guildId, 25).catch(() => 0);
      }
      await democracy.syncWillTopicIndex(guildId).catch(() => null);
    }
    if (!options.skipChronicle) {
      await compileGovernanceChronicle(ctx, storage, guildId).catch(() => null);
    }

    // ------------------------------------------------------------------
    // Step 2: Comprehensive Investigation, Admin Execution & Amendment Planning
    // ------------------------------------------------------------------
    const planned = await runGovernancePlanner(ctx, storage, guildId, triggerReason);
    summary = planned.summary;
    actions.push(...planned.actions);

    // ------------------------------------------------------------------
    // Step 3: Execute ALL planned code amendments through the serial gate
    // ------------------------------------------------------------------
    for (const plan of planned.amendmentPlans.slice(0, MAX_AMENDMENTS_PER_CYCLE)) {
      const prop = await executeAmendmentPlan(ctx, storage, guildId, plan, {
        verifyCommand: options.verifyCommand,
      });
      if (prop) {
        initiatedProposalIds.push(prop.proposalId);
        actions.push({
          tool: 'legislate_amendment',
          target: prop.proposalId,
          ok: prop.status === 'enacted_post_veto' || prop.status === 'finalized' || prop.status === 'voting_window' || prop.status === 'awaiting_watchdog',
          detail: `${prop.title} (${prop.status})`,
          atMs: ctx.now(),
        });
      }
    }
  } catch (error) {
    status = 'failed';
    summary = `定期統治サイクルエラー: ${error instanceof Error ? error.message : String(error)}`.slice(0, 500);
    ctx.log('warn', summary);
  } finally {
    cycleInProgress = false;
  }

  // ------------------------------------------------------------------
  // Step 4: Persist cycle record, sync Web, & concise Discord notice if server changed
  // ------------------------------------------------------------------
  const completed: GovernanceCycleRecord = {
    runId,
    guildId,
    triggerId,
    triggerReason,
    status,
    summary,
    actions,
    initiatedProposalId: initiatedProposalIds[0] ?? null,
    initiatedProposalIds,
    vetoTally: { approve: 0, reject: 0 },
    startedAtMs,
    finishedAtMs: ctx.now(),
  };
  persistCycleRun(ctx, storage, completed);

  const client = (ctx.host.discord as { client?: Client } | null)?.client;
  const noticeChannelId = noticeChannelIdFor();
  const realAdminActions = actions.filter((a) => a.ok && a.tool !== 'queue_amendment' && a.tool !== 'legislate_amendment');
  if (client?.isReady() && noticeChannelId && realAdminActions.length > 0) {
    const ch = await client.channels.fetch(noticeChannelId).catch(() => null);
    if (ch && ch.isTextBased() && 'send' in ch) {
      const portal = ctx.services.get<WebPortalSyncApi>('society/web-portal');
      const webUrl = portal?.proposalUrl(guildId, '')?.replace(/\/changes\/$/, '/changes') ?? '';
      await ch
        .send({
          content: [`**[定期統治反映]** ${summary.slice(0, 180)}`, webUrl ? `詳細・拒否権: ${webUrl}` : ''].filter(Boolean).join('\n'),
        })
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

async function executeUndo(guild: Guild | null, undo: GovernanceUndoPayload): Promise<boolean> {
  if (!guild) return true;
  try {
    if (undo.kind === 'delete_message') {
      const ch = await guild.channels.fetch(undo.channelId).catch(() => null);
      if (ch && ch.isTextBased() && 'messages' in ch) {
        const msg = await ch.messages.fetch(undo.messageId).catch(() => null);
        if (msg) await msg.delete().catch(() => {});
      }
      return true;
    }
    if (undo.kind === 'restore_topic') {
      const ch = await guild.channels.fetch(undo.channelId).catch(() => null);
      if (ch && 'edit' in ch) await ch.edit({ topic: undo.previousTopic, reason: 'Observer veto revert' } as never);
      return true;
    }
    if (undo.kind === 'restore_name') {
      const ch = await guild.channels.fetch(undo.channelId).catch(() => null);
      if (ch && 'edit' in ch) await ch.edit({ name: undo.previousName, reason: 'Observer veto revert' } as never);
      return true;
    }
    if (undo.kind === 'revert_role') {
      const member = await guild.members.fetch(undo.userId).catch(() => null);
      if (member) {
        if (undo.undoAction === 'remove') await member.roles.remove(undo.roleId, 'Observer veto revert');
        else await member.roles.add(undo.roleId, 'Observer veto revert');
      }
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

export async function recordCycleObserverVetoVote(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  input: {
    readonly guildId: string;
    readonly runId: string;
    readonly actorUserId: string;
    readonly actorRoleIds: readonly string[];
    readonly choice: 'approve' | 'veto';
    readonly source: 'discord' | 'web_oauth';
  },
): Promise<{ readonly ok: boolean; readonly reverted: boolean; readonly tally: GovernanceVetoTally; readonly message: string }> {
  const obsRole = observerRoleIdFor();
  if (obsRole && !input.actorRoleIds.includes(obsRole)) {
    return { ok: false, reverted: false, tally: { approve: 0, reject: 0 }, message: 'Observer ロール保持者のみ拒否権を行使できます。' };
  }
  const row = storage.polityDb
    .prepare(`SELECT * FROM executive_runs WHERE guild_id = ? AND run_id = ?`)
    .get(input.guildId, input.runId) as Record<string, unknown> | undefined;
  if (!row) return { ok: false, reverted: false, tally: { approve: 0, reject: 0 }, message: '該当の統治記録が見つかりません。' };

  const run = rowToCycleRun(row);
  const votesKey = `cycle_veto_votes:${input.runId}`;
  const existingRow = storage.polityDb
    .prepare(`SELECT value_json FROM law_kv WHERE domain = 'governance' AND key = ?`)
    .get(votesKey) as { value_json?: string } | undefined;
  const votesMap: Record<string, 'approve' | 'veto'> = existingRow?.value_json ? (JSON.parse(existingRow.value_json) as Record<string, 'approve' | 'veto'>) : {};
  votesMap[input.actorUserId] = input.choice;

  storage.polityDb
    .prepare(
      `INSERT INTO law_kv (domain, key, value_json, updated_at_ms) VALUES ('governance', ?, ?, ?)
       ON CONFLICT(domain, key) DO UPDATE SET value_json = excluded.value_json, updated_at_ms = excluded.updated_at_ms`,
    )
    .run(votesKey, JSON.stringify(votesMap), ctx.now());

  let approve = 0;
  let reject = 0;
  for (const v of Object.values(votesMap)) {
    if (v === 'approve') approve += 1;
    else reject += 1;
  }
  const tally: GovernanceVetoTally = { approve, reject };

  let reverted = run.status === 'vetoed_reverted';
  let nextStatus = run.status;
  let nextActions = [...run.actions];

  if (!reverted && reject > approve) {
    const client = (ctx.host.discord as { client?: Client } | null)?.client;
    const guild = client?.isReady() ? await client.guilds.fetch(input.guildId).catch(() => null) : null;
    nextActions = [];
    for (const act of run.actions) {
      if (act.undo && !act.reverted) {
        const undone = await executeUndo(guild, act.undo);
        nextActions.push({ ...act, reverted: undone });
      } else {
        nextActions.push(act);
      }
    }
    reverted = true;
    nextStatus = 'vetoed_reverted';
    ctx.host.auditAppend?.({
      eventType: 'governance_cycle_vetoed_reverted',
      guildId: input.guildId,
      payload: { runId: run.runId, tally, revertedActions: nextActions.filter((a) => a.reverted).length },
    });
  }

  persistCycleRun(ctx, storage, { ...run, status: nextStatus, actions: nextActions, vetoTally: tally });

  return {
    ok: true,
    reverted,
    tally,
    message: reverted
      ? `Observer 拒否権が成立（維持 ${approve} / 拒否 ${reject}）し、対象措置を自動取消しました。`
      : `投票を記録しました（維持 ${approve} / 拒否 ${reject}）。`,
  };
}
