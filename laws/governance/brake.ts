import { AMENDMENT_CONCURRENCY, recoverParallelDraft } from './draft-queue.js';
import { canonicalJson } from '../../constitution/audit.js';
import { diffDigest, scoreDigest } from '../../host/watchdog/review-contract.js';
import { clearPendingReview, pendingReview, requestMandateReview, reviewInFlight } from './mandate.js';
import { readPolicyRecord } from './policy-context.js';
import { publicBallot } from './approval-display.js';
import { resolveObserverRoleId, resolveVoteChannelId } from '../../config.js';
import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';
import { OPEN_PROPOSAL_STATUSES } from '../../constitution/proposal-state.js';
import type { LawExecutionContext } from '../../constitution/types.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import type { GateEvidence, GateVerdict, WatchdogSlotState } from '../../host/physics/types.js';
import type { SlotActivationResult } from '../../host/watchdog/index.js';
import type { WatchdogIpcTransport } from '../../host/watchdog/ipc.js';
import { safeJsonParse } from '../shared/polity-utils.js';
import type { WebPortalSyncApi } from '../society/web-portal/api.js';
import type { BrakeOutcome, ProposalRecord } from './api.js';
import { markCourtPetitionRemediated } from './court-intake.js';
import { postGovernanceChannelNotice, syncProposalPublicChannels } from './channels.js';

export { postGovernanceChannelNotice };

/**
 * Constitutional Gate Bridge, Watchdog A/B Enactment & Public Channel Synchronization (`laws/governance/brake.ts`).
 *
 * - Single privileged Watchdog path: ALWAYS invokes `ctx.host.watchdog.call(...)` (Watchdog IPC).
 * - Syncs proposals to public `#話し合い` (Forum with live voting buttons), `#投票` (Voting card),
 *   `#裁判所` (Constitutional Review Forum), and `#記録` (Archival outcome log).
 */

export function observerRoleIdFor(): string | null {
  return resolveObserverRoleId();
}

// The supervisor polls asynchronously. Until it stops this runtime even an
// independent schedule tick must not start work on the outgoing parent.
const outgoing = new WeakMap<LawExecutionContext['host'], string>();
const slotMutationTails = new WeakMap<LawExecutionContext['host'], Promise<void>>();

async function acquireSlotMutation(ctx: LawExecutionContext): Promise<() => void> {
  const host = ctx.host;
  const previous = slotMutationTails.get(host) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => { release = resolve; });
  const tail = previous.then(() => current);
  slotMutationTails.set(host, tail);
  await previous;
  return () => {
    release();
    if (slotMutationTails.get(host) === tail) slotMutationTails.delete(host);
  };
}

export function slotIsChanging(ctx: LawExecutionContext): boolean {
  return outgoing.has(ctx.host) && outgoing.get(ctx.host) === ctx.host.activeCommit;
}

export { reviewUsingBase } from './review-scope.js';

export function persistProposalRecord(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  rec: ProposalRecord,
  options: { localOnly?: boolean } = {},
): void {
  const saved = storage.polityDb
    .prepare(
      `INSERT INTO proposals (
        proposal_id, guild_id, tier, status, title, summary, proposer_domain,
        base_commit, candidate_commit, branch_name, diff_text, changed_files_json,
        test_passed, test_summary, court_approved, court_notes, social_score_json, created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, 'governance', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(proposal_id) DO UPDATE SET
        title = excluded.title, summary = excluded.summary, branch_name = excluded.branch_name,
        created_at_ms = excluded.created_at_ms,
        tier = excluded.tier,
        status = excluded.status,
        candidate_commit = excluded.candidate_commit,
        diff_text = excluded.diff_text,
        changed_files_json = excluded.changed_files_json,
        test_passed = excluded.test_passed,
        test_summary = excluded.test_summary,
        court_approved = excluded.court_approved,
        court_notes = excluded.court_notes,
        social_score_json = excluded.social_score_json
      WHERE proposals.guild_id = excluded.guild_id AND proposals.base_commit = excluded.base_commit
        AND proposals.status IN ('proposed', 'review_pending')
        AND (proposals.candidate_commit IS NULL OR proposals.candidate_commit = excluded.candidate_commit)`,
    )
    .run(
      rec.proposalId,
      rec.guildId,
      rec.tier,
      rec.status,
      rec.title,
      rec.summary,
      rec.baseCommit,
      rec.candidateCommit,
      rec.branchName,
      rec.diffText,
      JSON.stringify(rec.changedFiles),
      rec.testPassed ? 1 : 0,
      rec.testSummary,
      rec.courtApproved ? 1 : 0,
      rec.courtNotes,
      JSON.stringify(rec.socialScore ?? {}),
      rec.createdAtMs,
    );

  if (!saved.changes) throw new Error('Refusing to overwrite an existing proposal');
  if (rec.status !== 'review_pending') clearPendingReview(storage, rec.guildId, rec.proposalId);
  if (options.localOnly) return;
  const portal = ctx.services.get<WebPortalSyncApi>('society/web-portal');
  if (portal?.isConfigured()) {
    void portal
      .syncProposal({
        guildId: rec.guildId,
        proposalId: rec.proposalId,
        tier: rec.tier,
        status: rec.status,
        title: rec.title,
        summary: rec.summary,
        baseCommit: rec.baseCommit,
        candidateCommit: rec.candidateCommit,
        diffText: rec.diffText,
        changedFiles: rec.changedFiles,
        testPassed: rec.testPassed,
        testSummary: rec.testSummary,
        courtApproved: rec.courtApproved,
        courtNotes: rec.courtNotes,
        socialScore: publicBallot(rec.socialScore),
        createdAtMs: rec.createdAtMs,
      })
      .catch(() => {});
  }
}

function buildGateEvidence(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  row: Record<string, unknown>,
  mode: 'enact' | 'post_veto_check',
): GateEvidence {
  const guildId = String(row.guild_id);
  const proposalId = String(row.proposal_id);
  const signedActions = storage.listSignedHumanActions(guildId, proposalId);
  let socialBallot: GateEvidence['socialBallot'];
  try {
    const parsed = JSON.parse(String(row.social_score_json || '{}')) as Record<string, unknown>;
    if (typeof parsed.totalActiveCitizens === 'number') {
      const approvalRatePct = typeof parsed.approvalRatePct === 'number' ? parsed.approvalRatePct : 50;
      const weightedMargin = typeof parsed.weightedMargin === 'number' ? parsed.weightedMargin : 0;
      socialBallot = {
        totalActiveCitizens: parsed.totalActiveCitizens,
        evaluatedCitizens: typeof parsed.evaluatedCitizens === 'number' ? parsed.evaluatedCitizens : 0,
        approvalRatePct,
        weightedMargin,
        ...(parsed.stability ? { stability: parsed.stability as NonNullable<GateEvidence['socialBallot']>['stability'] } : {}),
        consistencyChecksPassed: parsed.consistencyChecksPassed === true && !("relevantWeight" in parsed),
      };
    }
  } catch {
    socialBallot = undefined;
  }
  const postVetoEndsAt = Number(row.post_veto_ends_at_ms ?? 0);
  const review = readPolicyRecord(storage, guildId, proposalId)?.record.review;
  return {
    proposalId,
    guildId,
    ...(review ? { reviewId: review.reviewId, reviewRevision: review.revision,
      reviewScoreDigest: scoreDigest(safeJsonParse(String(row.social_score_json ?? '{}'), {})),
      reviewDiffDigest: diffDigest(String(row.diff_text ?? '')) } : {}),
    proposerDomain: String(row.proposer_domain ?? 'governance'),
    title: String(row.title ?? ''),
    summary: String(row.summary ?? ''),
    proposedAtMs: Number(row.created_at_ms ?? 0),
    evaluatedAtMs: ctx.now(),
    testsPassed: Number(row.test_passed ?? 0) === 1,
    testSummary: String(row.test_summary ?? ''),
    courtApproved: Number(row.court_approved ?? 0) === 1,
    courtNotes: String(row.court_notes ?? ''),
    observerRoleId: observerRoleIdFor(),
    signedActions,
    mode,
    ...(row.candidate_commit ? { targetCommit: String(row.candidate_commit) } : {}),
    ...(mode === 'post_veto_check' && postVetoEndsAt > 0 ? { postVetoDeadlineMs: postVetoEndsAt } : {}),
    ...(socialBallot ? { socialBallot } : {}),
  };
}

async function syncProposalChannelsFromDb(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  proposalId: string,
  options: { readonly tally?: { approve?: number; reject?: number }; readonly eventNote?: string; readonly emitRecordLog?: boolean } = {},
): Promise<void> {
  const freshRow = storage.polityDb.prepare(`SELECT * FROM proposals WHERE proposal_id = ?`).get(proposalId) as Record<string, unknown> | undefined;
  if (!freshRow) return;
  await syncProposalPublicChannels(ctx, storage, freshRow, options);
}

async function syncProposalStatus(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  proposalId: string,
  updates: {
    status: string;
    windowEndsAtMs?: number | null;
    enactedAtMs?: number | null;
    postVetoEndsAtMs?: number | null;
    resolvedAtMs?: number | null;
    tally?: { approve?: number; reject?: number };
  },
): Promise<void> {
  storage.polityDb
    .prepare(
      `UPDATE proposals
       SET status = ?,
           window_ends_at_ms = COALESCE(?, window_ends_at_ms),
           enacted_at_ms = COALESCE(?, enacted_at_ms),
           post_veto_ends_at_ms = COALESCE(?, post_veto_ends_at_ms),
           resolved_at_ms = COALESCE(?, resolved_at_ms)
       WHERE proposal_id = ?`,
    )
    .run(
      updates.status,
      updates.windowEndsAtMs ?? null,
      updates.enactedAtMs ?? null,
      updates.postVetoEndsAtMs ?? null,
      updates.resolvedAtMs ?? null,
      proposalId,
    );

  const row = storage.polityDb.prepare(`SELECT * FROM proposals WHERE proposal_id = ?`).get(proposalId) as Record<string, unknown> | undefined;
  // Queuing, passing review and provisional enactment still permit rejection or rollback.
  if (row && updates.status === 'finalized') {
    const guildId = String(row.guild_id);
    const petitionId = storage.getLawKv<string>('governance', `proposal_petition:${guildId}:${proposalId}`);
    if (petitionId) markCourtPetitionRemediated(ctx, storage, guildId, petitionId);
  }
  const portal = ctx.services.get<WebPortalSyncApi>('society/web-portal');
  if (row && portal?.isConfigured()) {
    const guildId = String(row.guild_id);
    const st = String(row.status);
    const parlRef = storage.getLawKv<{ threadId?: string }>('governance', `parliament_thread:${proposalId}`);
    const courtRef = storage.getLawKv<{ threadId?: string }>('governance', `court_review_thread:${proposalId}`);
    const voteChId = resolveVoteChannelId();
    const voteRef = voteChId ? storage.getLawKv<{ messageId?: string }>('governance', `voting_card:${proposalId}:${voteChId}`) : null;
    const discordLinks: Record<string, string> = {};
    if (parlRef?.threadId) discordLinks.parliamentThreadUrl = `https://discord.com/channels/${encodeURIComponent(guildId)}/${encodeURIComponent(parlRef.threadId)}`;
    if (courtRef?.threadId) discordLinks.courtThreadUrl = `https://discord.com/channels/${encodeURIComponent(guildId)}/${encodeURIComponent(courtRef.threadId)}`;
    if (voteChId && voteRef?.messageId) {
      discordLinks.voteMessageUrl = `https://discord.com/channels/${encodeURIComponent(guildId)}/${encodeURIComponent(voteChId)}/${encodeURIComponent(voteRef.messageId)}`;
    }
    const deadlineMs =
      st === 'enacted_post_veto'
        ? Number(row.post_veto_ends_at_ms ?? 0) || null
        : st === 'voting_window'
          ? Number(row.window_ends_at_ms ?? 0) || null
          : null;
    await portal
      .syncProposal({
        guildId,
        proposalId,
        tier: String(row.tier),
        status: st,
        title: String(row.title),
        summary: String(row.summary),
        baseCommit: String(row.base_commit),
        candidateCommit: row.candidate_commit ? String(row.candidate_commit) : null,
        diffText: String(row.diff_text),
        changedFiles: safeJsonParse<string[]>(String(row.changed_files_json || '[]'), []),
        testPassed: Number(row.test_passed) === 1,
        testSummary: String(row.test_summary),
        courtApproved: Number(row.court_approved) === 1,
        courtNotes: String(row.court_notes),
        socialScore: publicBallot(safeJsonParse<Record<string, unknown>>(String(row.social_score_json || '{}'), {})),
        tally: updates.tally ?? {},
        windowEndsAtMs: deadlineMs,
        discordLinks,
        createdAtMs: Number(row.created_at_ms),
      })
      .catch(() => {});
  }
}

const WATCHDOG_ENACT_IPC_TIMEOUT_MS = 240_000;

async function callWatchdogActivate(ctx: LawExecutionContext, newCommit: string, evidence: GateEvidence): Promise<SlotActivationResult | null> {
  const wd = ctx.host.watchdog as WatchdogIpcTransport | null | undefined;
  if (!wd || typeof wd.call !== 'function') return null;
  return await wd.call<SlotActivationResult>('activate_proposal', { newCommit, evidence }, WATCHDOG_ENACT_IPC_TIMEOUT_MS);
}

async function callWatchdogPostVeto(
  ctx: LawExecutionContext,
  evidence: GateEvidence,
): Promise<{ rolledBack: boolean; verdict: GateVerdict; state: WatchdogSlotState } | null> {
  const wd = ctx.host.watchdog as WatchdogIpcTransport | null | undefined;
  if (!wd || typeof wd.call !== 'function') return null;
  return await wd.call<{ rolledBack: boolean; verdict: GateVerdict; state: WatchdogSlotState }>(
    'evaluate_post_veto',
    { evidence },
    WATCHDOG_ENACT_IPC_TIMEOUT_MS,
  );
}

export async function advanceSingleProposal(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  proposalId: string,
  options: { readonly isWindowTick?: boolean } = {},
): Promise<BrakeOutcome> {
  const row = storage.polityDb.prepare(`SELECT * FROM proposals WHERE proposal_id = ?`).get(proposalId) as Record<string, unknown> | undefined;
  if (!row) return { proposalId, status: 'missing', enacted: false, rolledBack: false, reason: 'Proposal not found' };

  const tier = String(row.tier);
  const status = String(row.status);
  const candidateCommit = row.candidate_commit ? String(row.candidate_commit) : null;
  const now = ctx.now();

  // Strict terminal-status guard: closed/rejected/rolled_back/finalized proposals can NEVER be resurrected or corrupted!
  if (!OPEN_PROPOSAL_STATUSES.has(status)) {
    return {
      proposalId,
      status,
      enacted: status === 'finalized',
      rolledBack: status === 'rolled_back' || status === 'boot_rollback',
      reason: `Proposal is already closed (${status})`,
    };
  }
  if (!candidateCommit) return { proposalId, status, enacted: false, rolledBack: false, reason: 'No candidate commit' };

  const guildId = String(row.guild_id);
  const policy = readPolicyRecord(storage, guildId, proposalId)?.record;
  const review = policy?.review;
  const stop = async (next: string, reason: string): Promise<BrakeOutcome> => {
    await syncProposalStatus(ctx, storage, proposalId, { status: next, resolvedAtMs: now });
    clearPendingReview(storage, guildId, proposalId);
    await syncProposalChannelsFromDb(ctx, storage, proposalId, { eventNote: reason, emitRecordLog: true });
    return { proposalId, status: next, enacted: false, rolledBack: false, reason };
  };
  if (status !== 'enacted_post_veto' && ctx.host.activeCommit !== row.base_commit &&
      candidateCommit !== ctx.host.activeCommit && recoverParallelDraft(ctx, storage, row)) {
    return stop('stale_conflict', '別の案が施行されたため、草案を保存しました。新しい法に基づき改めて審査します。');
  }
  if (status === 'review_pending') {
    const waiting = pendingReview(storage, guildId, proposalId);
    if (!waiting || ctx.host.activeCommit !== row.base_commit) {
      return stop('stale_conflict', '同じ候補と審査条件を再現できないため、この議案を終了しました。');
    }
    if (reviewInFlight(guildId, proposalId) || now < waiting.retryAtMs) return { proposalId, status, enacted: false, rolledBack: false, reason: '審査再開待ち' };
    const { record, reason } = await requestMandateReview(ctx, storage, {
      proposalId, guildId, candidateCommit, tier: tier as ProposalRecord['tier'], baseCommit: String(row.base_commit),
      title: String(row.title), summary: String(row.summary), diffText: String(row.diff_text),
      changedFiles: safeJsonParse<string[]>(String(row.changed_files_json), []),
    }, waiting.request, waiting.attempts, waiting.identity);
    // The original submitter can finish while this scheduler joins its review.
    // Save only if this exact candidate still needs a result.
    const winner = storage.polityDb.transaction(() => {
      const current = storage.polityDb.prepare(
        'SELECT status FROM proposals WHERE guild_id=? AND proposal_id=? AND base_commit=? AND candidate_commit=?',
      ).get(guildId, proposalId, row.base_commit, candidateCommit) as { status: string } | undefined;
      if (current?.status !== 'review_pending') {
        if (current) clearPendingReview(storage, guildId, proposalId);
        return current?.status ?? 'missing';
      }
      persistProposalRecord(ctx, storage, record);
      return null;
    }).immediate();
    if (winner !== null) return { proposalId, status: winner, enacted: false, rolledBack: false, reason: '審査は別の処理で完了しました。' };
    if (record.status === 'reviewed_approved') return advanceSingleProposal(ctx, storage, proposalId, options);
    if (record.status !== status) await syncProposalChannelsFromDb(ctx, storage, proposalId, { eventNote: reason });
    return { proposalId, status: record.status, enacted: false, rolledBack: false, reason };
  }

  // Recovery guard if Watchdog reloaded Slot B before Slot A committed `syncProposalStatus`:
  if ((status === 'reviewed_approved' || status === 'voting_window') && candidateCommit === ctx.host.activeCommit) {
    const wd = ctx.host.watchdog as WatchdogIpcTransport | undefined;
    const recovered = await wd?.call<{ state: WatchdogSlotState | null }>('ping').catch(() => null);
    const recorded = recovered?.state;
    if (!recorded || recorded.activeCommit !== candidateCommit || recorded.activeProposalId !== proposalId ||
        !Number.isSafeInteger(recorded.enactedAtMs)) {
      return { proposalId, status, enacted: false, rolledBack: false, reason: '発効時の記録を確認しています。' };
    }
    const recoveredStatus = recorded.postVetoDeadlineMs ? 'enacted_post_veto' : 'finalized';
    await syncProposalStatus(ctx, storage, proposalId, {
      status: recoveredStatus,
      enactedAtMs: recorded.enactedAtMs,
      postVetoEndsAtMs: recorded.postVetoDeadlineMs,
      resolvedAtMs: recoveredStatus === 'finalized' ? recorded.enactedAtMs : null,
    });
    await syncProposalChannelsFromDb(ctx, storage, proposalId, {
      emitRecordLog: recoveredStatus === 'finalized',
    });
    return { proposalId, status: recoveredStatus, enacted: true, rolledBack: false, reason: 'Recovered already-enacted activeCommit status' };
  }

  // Post-veto window check for enacted Tier 1 patches
  if (status === 'enacted_post_veto') {
    const releaseSlot = await acquireSlotMutation(ctx);
    try {
      if (options.isWindowTick && slotIsChanging(ctx)) return { proposalId, status, enacted: true, rolledBack: false, reason: '発効処理の完了を待っています。' };
      const latest = storage.polityDb.prepare('SELECT status FROM proposals WHERE proposal_id=?').get(proposalId) as { status: string } | undefined;
      if (latest?.status !== 'enacted_post_veto') return { proposalId, status: latest?.status ?? 'missing', enacted: false, rolledBack: false, reason: '別の処理が議案を更新しました。' };
      const deadline = Number(row.post_veto_ends_at_ms ?? 0);
      const rb = await callWatchdogPostVeto(ctx, buildGateEvidence(ctx, storage, row, 'post_veto_check'));
      if (!rb) return { proposalId, status, enacted: true, rolledBack: false, reason: 'Watchdog unavailable in test mode' };

      if (rb.rolledBack) {
        outgoing.set(ctx.host, ctx.host.activeCommit);
        await syncProposalStatus(ctx, storage, proposalId, { status: 'rolled_back', resolvedAtMs: now, tally: rb.verdict.tally });
        await syncProposalChannelsFromDb(ctx, storage, proposalId, { tally: rb.verdict.tally, eventNote: rb.verdict.reason, emitRecordLog: true });
        ctx.host.auditAppend?.({
          eventType: 'proposal_rolled_back',
          guildId: String(row.guild_id),
          oldCommit: candidateCommit,
          newCommit: rb.state.activeCommit,
          payload: { proposalId, reason: rb.verdict.reason, tally: rb.verdict.tally },
        });
        return { proposalId, status: 'rolled_back', enacted: false, rolledBack: true, reason: rb.verdict.reason };
      }
      if (rb.verdict.rollbackTriggered) {
        // Automatic revert hit a Git merge conflict: NEVER silently mark an Observer-vetoed proposal `finalized`!
        await syncProposalStatus(ctx, storage, proposalId, { status: 'rollback_conflict', resolvedAtMs: now, tally: rb.verdict.tally });
        await syncProposalChannelsFromDb(ctx, storage, proposalId, {
          tally: rb.verdict.tally,
          eventNote: rb.verdict.reason,
          emitRecordLog: true,
        });
        ctx.host.auditAppend?.({
          eventType: 'proposal_rollback_conflict',
          guildId: String(row.guild_id),
          oldCommit: candidateCommit,
          payload: { proposalId, reason: rb.verdict.reason, tally: rb.verdict.tally },
        });
        return { proposalId, status: 'rollback_conflict', enacted: true, rolledBack: false, reason: rb.verdict.reason };
      }
      if (deadline > 0 && now >= deadline) {
        await syncProposalStatus(ctx, storage, proposalId, { status: 'finalized', resolvedAtMs: now, tally: rb.verdict.tally });
        await syncProposalChannelsFromDb(ctx, storage, proposalId, {
          tally: rb.verdict.tally,
          eventNote: '確認期間が終わり、確定しました。',
          emitRecordLog: true,
        });
        return { proposalId, status: 'finalized', enacted: true, rolledBack: false, reason: 'Post-veto window elapsed with no majority rejection' };
      }
      await syncProposalStatus(ctx, storage, proposalId, { status, tally: rb.verdict.tally });
      await syncProposalChannelsFromDb(ctx, storage, proposalId, { tally: rb.verdict.tally });
      return { proposalId, status, enacted: true, rolledBack: false, reason: 'Post-veto window open' };
    } finally {
      releaseSlot();
    }
  }

  if (!review || review.baseCommit !== row.base_commit || ctx.host.activeCommit !== row.base_commit) {
    return stop('stale_conflict', '現在の基点に対応する審査記録がありません。新しい議案として審査してください。');
  }
  const projectedScore = safeJsonParse<Record<string, unknown>>(String(row.social_score_json ?? '{}'), {});
  if (!policy?.rationale || !projectedScore || projectedScore.policyDigest !== review.policyDigest ||
      canonicalJson(projectedScore.policyRationale) !== canonicalJson(policy.rationale) ||
      review.diffDigest !== diffDigest(String(row.diff_text ?? ''))) {
    return stop('stale_conflict', '審査時の変更または政策理由と表示内容が一致しないため、施行を停止しました。');
  }
  const correction = storage.getLawKv<{ reviewId: string }>('governance', `policy_re_review:${guildId}:${proposalId}`);
  if (correction?.reviewId === review.reviewId) {
    return stop('mandate_held', '個人評価の訂正が認められたため、施行を保留して再審査に回しました。');
  }

  // Enactment evaluation via isolated H_old Constitutional Gatekeeper
  const windowEnds = Number(row.window_ends_at_ms ?? 0);
  if (status === 'reviewed_approved' && (tier === 'restricted' || tier === 'constitutional')) {
    const windowMs =
      tier === 'constitutional' ? INITIAL_CONSTITUTION.constitutionalApprovalWindowMs : INITIAL_CONSTITUTION.restrictedPreVetoWindowMs;
    const targetEnd = Number(row.created_at_ms) + windowMs;
    await syncProposalStatus(ctx, storage, proposalId, { status: 'voting_window', windowEndsAtMs: targetEnd });
    await syncProposalChannelsFromDb(ctx, storage, proposalId, { eventNote: '投票を始めました。' });
    if (now < targetEnd) {
      return { proposalId, status: 'voting_window', enacted: false, rolledBack: false, reason: 'Pre-enactment window opened' };
    }
  }

  // Avoid spawning isolated `H_old` + D1 full PUT 1,440x/day during an open voting window!
  if (options.isWindowTick && status === 'voting_window' && windowEnds > 0 && now < windowEnds) {
    // The local mirror can wake the gate after a missed button event. Only
    // the Watchdog's independent record can authorize an actual switch.
    const latest = new Map<string, string>();
    for (const a of storage.listSignedHumanActions(guildId, proposalId)) {
      if (a.timestampMs >= Number(row.created_at_ms) && a.timestampMs <= now &&
          (a.kind === 'observer_vote_approve' || a.kind === 'observer_vote_reject')) latest.set(a.actorUserId, a.kind);
    }
    const support = [...latest.values()].filter(k => k === 'observer_vote_approve').length;
    if (support < 2 || support * 2 <= latest.size) {
      await syncProposalChannelsFromDb(ctx, storage, proposalId);
      return { proposalId, status, enacted: false, rolledBack: false, reason: 'Pre-enactment window still open' };
    }
  }

  const releaseSlot = await acquireSlotMutation(ctx);
  try {
    if (slotIsChanging(ctx)) return { proposalId, status, enacted: false, rolledBack: false, reason: '発効処理の完了を待っています。' };
    if (ctx.host.activeCommit !== row.base_commit) {
      return { proposalId, status, enacted: false, rolledBack: false, reason: '別の議案の切替を確認し、次の処理周期に進行を再確認します。' };
    }
    const latest = storage.polityDb.prepare('SELECT status FROM proposals WHERE proposal_id=?').get(proposalId) as { status: string } | undefined;
    if (latest?.status !== status) return { proposalId, status: latest?.status ?? 'missing', enacted: false, rolledBack: false, reason: '別の処理が議案を更新しました。' };
    const evidence = buildGateEvidence(ctx, storage, row, 'enact');
    let activation: SlotActivationResult | null;
    try {
      activation = await callWatchdogActivate(ctx, candidateCommit, evidence);
    } catch (error) {
      if (error instanceof Error && /Assessment correction upheld/.test(error.message)) {
        return stop('mandate_held', '個人評価の訂正が認められたため、再審査に回しました。');
      }
      if (error instanceof Error && /Watchdog review|Reviewed tree|review identity|registered candidate|evidence changed/.test(error.message)) {
        return stop('stale_conflict', '審査記録の一致と有効性を確認できないため、施行を停止しました。');
      }
      ctx.log('warn', 'Activation unavailable', { proposalId });
      return { proposalId, status, enacted: false, rolledBack: false, reason: '施行処理の再接続を待っています。' };
    }
    if (!activation) return { proposalId, status: 'awaiting_watchdog', enacted: false, rolledBack: false, reason: 'No watchdog attached' };

    if (activation.ok) {
      outgoing.set(ctx.host, ctx.host.activeCommit);
      const enactedCommit = activation.state.activeCommit || candidateCommit;
      const enactedBase = activation.state.previousCommit || String(row.base_commit);
      if (enactedCommit !== candidateCommit) throw new Error('Activation returned a different candidate');
      const nextStatus = activation.verdict.requiresPostVetoWindowMs > 0 ? 'enacted_post_veto' : 'finalized';
      await syncProposalStatus(ctx, storage, proposalId, {
        status: nextStatus,
        enactedAtMs: activation.state.enactedAtMs,
        postVetoEndsAtMs: activation.state.postVetoDeadlineMs,
        resolvedAtMs: nextStatus === 'finalized' ? now : null,
        tally: activation.verdict.tally,
      });
      await syncProposalChannelsFromDb(ctx, storage, proposalId, {
        tally: activation.verdict.tally,
        eventNote: activation.verdict.reason,
        emitRecordLog: nextStatus === 'finalized',
      });
      ctx.host.auditAppend?.({
        eventType: 'proposal_enacted',
        guildId: String(row.guild_id),
        oldCommit: enactedBase,
        newCommit: enactedCommit,
        payload: {
          proposalId,
          version: activation.version ?? activation.state.activeVersion ?? null,
          tier: activation.verdict.tier,
          tally: { approve: activation.verdict.tally.approve, reject: activation.verdict.tally.reject },
          workerDeployment: activation.state.workerDeployment?.status ?? null,
          workerDeployed: activation.workerDeployed ?? false,
          workerDeployError: activation.workerDeployError ?? null,
        },
      });
      return { proposalId, status: nextStatus, enacted: true, rolledBack: false, reason: activation.verdict.reason };
    }

    // If `H_old` explicitly reports the Tier 2/3 window has not elapsed yet (including any T0/T1 registry skew),
    // ALWAYS keep `status = 'voting_window'` and never prematurely fail the proposal!
    const reasonLower = activation.verdict.reason.toLowerCase();
    const windowStillOpenByGate =
      reasonLower.includes('window has not elapsed') || reasonLower.includes('window still open');
    if (
      !activation.staleConflict &&
      (tier === 'restricted' || tier === 'constitutional') &&
      (windowStillOpenByGate || (windowEnds > 0 && now < windowEnds))
    ) {
      const nextWindowEnd = windowStillOpenByGate && now >= windowEnds ? now + 60_000 : undefined;
      await syncProposalStatus(ctx, storage, proposalId, {
        status: 'voting_window',
        ...(nextWindowEnd ? { windowEndsAtMs: nextWindowEnd } : {}),
        tally: activation.verdict.tally,
      });
      await syncProposalChannelsFromDb(ctx, storage, proposalId, { tally: activation.verdict.tally });
      return { proposalId, status: 'voting_window', enacted: false, rolledBack: false, reason: activation.verdict.reason };
    }

    const failStatus = activation.rolledBack
      ? 'boot_rollback'
      : activation.staleConflict
        ? 'stale_conflict'
        : reasonLower.includes('ballot')
          ? 'ballot_rejected'
          : 'rejected';
    await syncProposalStatus(ctx, storage, proposalId, { status: failStatus, resolvedAtMs: now, tally: activation.verdict.tally });
    await syncProposalChannelsFromDb(ctx, storage, proposalId, {
      tally: activation.verdict.tally,
      eventNote: activation.verdict.reason,
      emitRecordLog: true,
    });
    return { proposalId, status: failStatus, enacted: false, rolledBack: activation.rolledBack, reason: activation.verdict.reason };
  } finally {
    releaseSlot();
  }
}

// A real startup failure can happen after the submitting process has already
// marked the proposal finalized. The restored slot must not try to enact it again.
export async function reconcileStartupRollback(ctx: LawExecutionContext, storage: PolityStorage) {
  const failure = ctx.host.startupRollback;
  if (!failure) return;
  const { proposalId, commit } = failure;
  const row = storage.polityDb.prepare(
    'SELECT guild_id, status FROM proposals WHERE proposal_id = ?',
  ).get(proposalId) as { guild_id: string; status: string } | undefined;
  if (!row || row.status === 'boot_rollback') return;
  await syncProposalStatus(ctx, storage, proposalId, { status: 'boot_rollback', resolvedAtMs: ctx.now() });
  ctx.host.auditAppend?.({ eventType: 'proposal_startup_rollback', guildId: row.guild_id,
    oldCommit: commit, newCommit: ctx.host.activeCommit, payload: { proposalId } });
  await syncProposalChannelsFromDb(ctx, storage, proposalId, {
    eventNote: '新版の起動を確認できなかったため、前のバージョンに戻しました。', emitRecordLog: true,
  });
}

export async function advanceAllOpenProposals(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  guildId?: string,
): Promise<BrakeOutcome[]> {
  const rows = guildId
    ? (storage.polityDb
        .prepare(`SELECT proposal_id, status FROM proposals WHERE guild_id = ? AND status IN ('review_pending', 'reviewed_approved', 'voting_window', 'enacted_post_veto') ORDER BY status='review_pending', created_at_ms ASC`)
        .all(guildId) as Array<{ proposal_id: string; status: string }>)
    : (storage.polityDb
        .prepare(`SELECT proposal_id, status FROM proposals WHERE status IN ('review_pending', 'reviewed_approved', 'voting_window', 'enacted_post_veto') ORDER BY status='review_pending', created_at_ms ASC`)
        .all() as Array<{ proposal_id: string; status: string }>);

  const outcomes: BrakeOutcome[] = new Array(rows.length);
  const concurrency = Math.min(AMENDMENT_CONCURRENCY, rows.length);
  let next = 0;
  const worker = async () => {
    while (next < rows.length) {
      const index = next++;
      const r = rows[index]!;
      if (slotIsChanging(ctx)) {
        outcomes[index] = { proposalId: r.proposal_id, status: r.status, enacted: false, rolledBack: false, reason: '発効処理の完了を待っています。' };
        continue;
      }
      try {
        outcomes[index] = await advanceSingleProposal(ctx, storage, r.proposal_id, { isWindowTick: true });
      } catch (error) {
        ctx.log('warn', 'Proposal window advancement failed', { proposalId: r.proposal_id });
        outcomes[index] = { proposalId: r.proposal_id, status: r.status, enacted: false, rolledBack: false,
          reason: error instanceof Error ? error.message : '議案の進行に失敗しました。' };
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return outcomes;
}
