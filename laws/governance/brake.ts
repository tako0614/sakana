import { ActionRowBuilder, ButtonBuilder, ButtonStyle, type Client } from 'discord.js';
import { POLITY_CONFIG } from '../../config.js';
import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';
import { OPEN_PROPOSAL_STATUSES } from '../../constitution/proposal-state.js';
import type { LawExecutionContext } from '../../constitution/types.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import type { GateEvidence, GateVerdict, WatchdogSlotState } from '../../host/physics/types.js';
import type { SlotActivationResult } from '../../host/watchdog/index.js';
import type { WatchdogIpcTransport } from '../../host/watchdog/ipc.js';
import type { WebPortalSyncApi } from '../society/web-portal/api.js';
import type { BrakeOutcome, ProposalRecord } from './api.js';

/**
 * Constitutional Gate Bridge, Watchdog A/B Enactment & Governance Channel Notice (`laws/governance/brake.ts`).
 *
 * - Single privileged Watchdog path: ALWAYS invokes `ctx.host.watchdog.call(...)` (Watchdog IPC).
 * - Posts concise Observer voting/enactment/rollback notices with Web link buttons to the
 *   configured voting channel (`#投票`), while police sanctions/appeals stay strictly in private DMs.
 */

export function observerRoleIdFor(): string | null {
  return (process.env.POLITY_OBSERVER_ROLE_ID ?? process.env.GOVERNANCE_OBSERVER_ROLE_ID ?? POLITY_CONFIG.discord.observerRoleId).trim() || null;
}

export function noticeChannelIdFor(): string | null {
  const raw =
    process.env.POLITY_NOTICE_CHANNEL_ID ??
    process.env.POLITY_PARLIAMENT_CHANNEL_ID ??
    process.env.GOVERNANCE_CHANNEL_ID;
  if (raw !== undefined) return raw.trim() || null;
  return POLITY_CONFIG.discord.noticeChannelId.trim() || null;
}

export async function postGovernanceChannelNotice(
  ctx: LawExecutionContext,
  payload: { readonly content: string; readonly components?: readonly ActionRowBuilder<ButtonBuilder>[] },
): Promise<boolean> {
  const client = (ctx.host.discord as { client?: Client } | null)?.client;
  const channelId = noticeChannelIdFor();
  if (!client?.isReady?.() || !channelId) return false;
  const ch = await client.channels?.fetch?.(channelId).catch((err) => {
    ctx.log('warn', 'Failed to fetch voting/notice channel', { channelId, error: String(err) });
    return null;
  });
  if (!ch || !ch.isTextBased() || ch.isDMBased()) {
    ctx.log('warn', 'Configured voting/notice channel is missing or not text-based', { channelId });
    return false;
  }
  return await ch
    .send({
      content: payload.content,
      ...(payload.components ? { components: [...payload.components] } : {}),
      allowedMentions: { parse: [] },
    })
    .then(() => true)
    .catch((err) => {
      ctx.log('warn', 'Failed to send voting/notice message', { channelId, error: String(err) });
      return false;
    });
}

export function persistProposalRecord(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  rec: ProposalRecord,
): void {
  storage.polityDb
    .prepare(
      `INSERT INTO proposals (
        proposal_id, guild_id, tier, status, title, summary, proposer_domain,
        base_commit, candidate_commit, branch_name, diff_text, changed_files_json,
        test_passed, test_summary, court_approved, court_notes, social_score_json, created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, 'governance', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(proposal_id) DO UPDATE SET
        tier = excluded.tier,
        status = excluded.status,
        candidate_commit = excluded.candidate_commit,
        diff_text = excluded.diff_text,
        changed_files_json = excluded.changed_files_json,
        test_passed = excluded.test_passed,
        test_summary = excluded.test_summary,
        court_approved = excluded.court_approved,
        court_notes = excluded.court_notes,
        social_score_json = excluded.social_score_json`,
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
        socialScore: rec.socialScore ?? {},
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
      const relevantWeight = typeof parsed.relevantWeight === 'number' ? parsed.relevantWeight : 0;
      const weightedMargin = typeof parsed.weightedMargin === 'number' ? parsed.weightedMargin : 0;
      socialBallot = {
        totalActiveCitizens: parsed.totalActiveCitizens,
        evaluatedCitizens: typeof parsed.evaluatedCitizens === 'number' ? parsed.evaluatedCitizens : parsed.totalActiveCitizens,
        approvalRatePct,
        supportCount: Number(parsed.supportCount ?? 0),
        opposeCount: Number(parsed.opposeCount ?? 0),
        abstainCount: Number(parsed.abstainCount ?? 0),
        relevantWeight,
        weightedMargin,
        earlyStopped: Boolean(parsed.earlyStopped),
        ...(typeof parsed.consistencyChecksPassed === 'boolean' ? { consistencyChecksPassed: parsed.consistencyChecksPassed } : {}),
      };
    }
  } catch {
    socialBallot = undefined;
  }
  const postVetoEndsAt = Number(row.post_veto_ends_at_ms ?? 0);
  return {
    proposalId,
    guildId,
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

function formatJstShort(ms: number | null | undefined): string {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return '';
  return new Intl.DateTimeFormat('ja-JP', {
    timeZone: 'Asia/Tokyo',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(ms)) + ' JST';
}

function tierBadgeLabel(tier: string): string {
  if (tier === 'constitutional') return 'Tier 3 憲法（24h・Observer過半数承認が必要）';
  if (tier === 'restricted') return 'Tier 2 制限法（24h事前拒否権・過半数拒否で否決）';
  return 'Tier 1 通常法（即時発効・72h事後拒否権）';
}

function formatBallotSummaryLine(socialScoreJson: unknown): string {
  try {
    const s = JSON.parse(String(socialScoreJson || '{}')) as Record<string, unknown>;
    if (typeof s.approvalRatePct === 'number') {
      const total = Number(s.totalActiveCitizens ?? 0);
      const sup = Number(s.supportCount ?? 0);
      const opp = Number(s.opposeCount ?? 0);
      const abs = Number(s.abstainCount ?? 0);
      return `市民開票: 賛成率 **${s.approvalRatePct.toFixed(1)}%**（賛成 ${sup} / 反対 ${opp} / 棄権 ${abs}・アクティブ ${total} 名）`;
    }
  } catch {
    // ignore malformed score JSON
  }
  return '';
}

async function sendSimpleRuleNotice(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  row: Record<string, unknown>,
  kind: 'voting' | 'enacted' | 'rolled_back',
  fallbackNote = '',
): Promise<boolean> {
  const client = (ctx.host.discord as { client?: Client } | null)?.client;
  const channelId = noticeChannelIdFor();
  if (!client?.isReady?.() || !channelId) return false;

  const proposalId = String(row.proposal_id);
  const noticeKey = `voting_notice:${kind}:${proposalId}:${channelId}`;
  if (storage.getLawKv<number>('governance', noticeKey)) return true;

  const guildId = String(row.guild_id);
  const tier = String(row.tier ?? 'ordinary');
  const portal = ctx.services.get<WebPortalSyncApi>('society/web-portal');
  const url = portal?.proposalUrl(guildId, proposalId) ?? `${POLITY_CONFIG.web.publicUrl.replace(/\/+$/, '')}/${encodeURIComponent(guildId)}/parliament/${encodeURIComponent(proposalId)}`;
  const prefix =
    kind === 'voting'
      ? '改正案・Observer 投票受付'
      : kind === 'enacted'
        ? '改正案発効（ルール反映）'
        : '改正案取消（ロールバック）';
  const summaryLine = String(row.summary ?? '').replace(/\s+/g, ' ').trim().slice(0, 220) || fallbackNote;
  const ballotLine = formatBallotSummaryLine(row.social_score_json);
  const deadlineMs = kind === 'voting' ? Number(row.window_ends_at_ms ?? 0) : Number(row.post_veto_ends_at_ms ?? 0);
  const deadlineLine = deadlineMs > 0 ? `期限: ${formatJstShort(deadlineMs)}` : '';
  const lines = [
    `**[${prefix}] ${String(row.title)}**`,
    `区分: ${tierBadgeLabel(tier)}${deadlineLine ? ` ｜ ${deadlineLine}` : ''}`,
    summaryLine,
    ballotLine,
    `Web で詳細・コード差分・Observer 投票: ${url}`,
  ].filter(Boolean);
  const components = [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setStyle(ButtonStyle.Link)
        .setLabel(kind === 'voting' ? 'Web で差分確認・Observer 投票' : 'Web で詳細・コード差分を見る')
        .setURL(url),
    ),
  ];

  const sent = await postGovernanceChannelNotice(ctx, { content: lines.join('\n'), components });
  if (sent) {
    storage.setLawKv('governance', noticeKey, ctx.now(), ctx.now());
  }
  return sent;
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
  const portal = ctx.services.get<WebPortalSyncApi>('society/web-portal');
  if (row && portal?.isConfigured()) {
    await portal
      .syncProposal({
        guildId: String(row.guild_id),
        proposalId,
        tier: String(row.tier),
        status: String(row.status),
        title: String(row.title),
        summary: String(row.summary),
        baseCommit: String(row.base_commit),
        candidateCommit: row.candidate_commit ? String(row.candidate_commit) : null,
        diffText: String(row.diff_text),
        changedFiles: JSON.parse(String(row.changed_files_json || '[]')),
        testPassed: Number(row.test_passed) === 1,
        testSummary: String(row.test_summary),
        courtApproved: Number(row.court_approved) === 1,
        courtNotes: String(row.court_notes),
        socialScore: JSON.parse(String(row.social_score_json || '{}')),
        tally: updates.tally ?? {},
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

  // Recovery guard if Watchdog reloaded Slot B before Slot A committed `syncProposalStatus`:
  if ((status === 'reviewed_approved' || status === 'voting_window') && candidateCommit === ctx.host.activeCommit) {
    const postWindowMs = tier === 'ordinary' ? INITIAL_CONSTITUTION.ordinaryPostVetoWindowMs : 0;
    const recoveredStatus = postWindowMs > 0 ? 'enacted_post_veto' : 'finalized';
    await syncProposalStatus(ctx, storage, proposalId, {
      status: recoveredStatus,
      enactedAtMs: now,
      postVetoEndsAtMs: postWindowMs > 0 ? now + postWindowMs : null,
      resolvedAtMs: recoveredStatus === 'finalized' ? now : null,
    });
    return { proposalId, status: recoveredStatus, enacted: true, rolledBack: false, reason: 'Recovered already-enacted activeCommit status' };
  }

  // Post-veto window check for enacted Tier 1 patches
  if (status === 'enacted_post_veto') {
    const deadline = Number(row.post_veto_ends_at_ms ?? 0);
    const rb = await callWatchdogPostVeto(ctx, buildGateEvidence(ctx, storage, row, 'post_veto_check'));
    if (!rb) return { proposalId, status, enacted: true, rolledBack: false, reason: 'Watchdog unavailable in test mode' };

    if (rb.rolledBack) {
      await syncProposalStatus(ctx, storage, proposalId, { status: 'rolled_back', resolvedAtMs: now, tally: rb.verdict.tally });
      await sendSimpleRuleNotice(ctx, storage, row, 'rolled_back', rb.verdict.reason);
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
      return { proposalId, status: 'finalized', enacted: true, rolledBack: false, reason: 'Post-veto window elapsed with no majority rejection' };
    }
    await syncProposalStatus(ctx, storage, proposalId, { status, tally: rb.verdict.tally });
    await sendSimpleRuleNotice(ctx, storage, row, 'enacted', '事後拒否権受付中');
    return { proposalId, status, enacted: true, rolledBack: false, reason: 'Post-veto window open' };
  }

  // Enactment evaluation via isolated H_old Constitutional Gatekeeper
  const windowEnds = Number(row.window_ends_at_ms ?? 0);
  if (status === 'reviewed_approved' && (tier === 'restricted' || tier === 'constitutional')) {
    const windowMs =
      tier === 'constitutional' ? INITIAL_CONSTITUTION.constitutionalApprovalWindowMs : INITIAL_CONSTITUTION.restrictedPreVetoWindowMs;
    const targetEnd = Number(row.created_at_ms) + windowMs;
    await syncProposalStatus(ctx, storage, proposalId, { status: 'voting_window', windowEndsAtMs: targetEnd });
    await sendSimpleRuleNotice(ctx, storage, { ...row, window_ends_at_ms: targetEnd }, 'voting', 'Observer 投票受付を開始しました。');
    if (now < targetEnd) {
      return { proposalId, status: 'voting_window', enacted: false, rolledBack: false, reason: 'Pre-enactment window opened' };
    }
  }

  // Avoid spawning isolated `H_old` + D1 full PUT 1,440x/day during an open voting window!
  if (options.isWindowTick && status === 'voting_window' && windowEnds > 0 && now < windowEnds) {
    await sendSimpleRuleNotice(ctx, storage, row, 'voting', 'Observer 投票受付中です。');
    return { proposalId, status: 'voting_window', enacted: false, rolledBack: false, reason: 'Pre-enactment window still open' };
  }

  const evidence = buildGateEvidence(ctx, storage, row, 'enact');
  const activation = await callWatchdogActivate(ctx, candidateCommit, evidence);
  if (!activation) return { proposalId, status: 'awaiting_watchdog', enacted: false, rolledBack: false, reason: 'No watchdog attached' };

  if (activation.ok) {
    const enactedCommit = activation.state.activeCommit || candidateCommit;
    const enactedBase = activation.state.previousCommit || String(row.base_commit);
    if (enactedCommit !== candidateCommit) {
      storage.polityDb
        .prepare(`UPDATE proposals SET base_commit = ?, candidate_commit = ? WHERE proposal_id = ?`)
        .run(enactedBase, enactedCommit, proposalId);
    }
    const nextStatus = activation.verdict.requiresPostVetoWindowMs > 0 ? 'enacted_post_veto' : 'finalized';
    await syncProposalStatus(ctx, storage, proposalId, {
      status: nextStatus,
      enactedAtMs: now,
      postVetoEndsAtMs: activation.verdict.requiresPostVetoWindowMs > 0 ? now + activation.verdict.requiresPostVetoWindowMs : null,
      resolvedAtMs: nextStatus === 'finalized' ? now : null,
      tally: activation.verdict.tally,
    });
    await sendSimpleRuleNotice(
      ctx,
      storage,
      { ...row, post_veto_ends_at_ms: activation.verdict.requiresPostVetoWindowMs > 0 ? now + activation.verdict.requiresPostVetoWindowMs : null },
      'enacted',
      activation.verdict.reason,
    );
    ctx.host.auditAppend?.({
      eventType: 'proposal_enacted',
      guildId: String(row.guild_id),
      oldCommit: enactedBase,
      newCommit: enactedCommit,
      payload: {
        proposalId,
        version: activation.version ?? activation.state.activeVersion ?? null,
        tier: activation.verdict.tier,
        tally: activation.verdict.tally,
        rebasedFromCommit: activation.rebasedFromCommit ?? null,
        workerDeployed: activation.workerDeployed,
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
  if (activation.rolledBack) await sendSimpleRuleNotice(ctx, storage, row, 'rolled_back', activation.verdict.reason);
  return { proposalId, status: failStatus, enacted: false, rolledBack: activation.rolledBack, reason: activation.verdict.reason };
}

export async function advanceAllOpenProposals(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  guildId?: string,
): Promise<BrakeOutcome[]> {
  const rows = guildId
    ? (storage.polityDb
        .prepare(`SELECT proposal_id FROM proposals WHERE guild_id = ? AND status IN ('reviewed_approved', 'voting_window', 'enacted_post_veto') ORDER BY created_at_ms ASC`)
        .all(guildId) as Array<{ proposal_id: string }>)
    : (storage.polityDb
        .prepare(`SELECT proposal_id FROM proposals WHERE status IN ('reviewed_approved', 'voting_window', 'enacted_post_veto') ORDER BY created_at_ms ASC`)
        .all() as Array<{ proposal_id: string }>);

  const outcomes: BrakeOutcome[] = [];
  for (const r of rows) {
    outcomes.push(await advanceSingleProposal(ctx, storage, r.proposal_id, { isWindowTick: true }));
  }
  return outcomes;
}
