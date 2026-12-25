import { classifyAmendmentTier } from '../../constitution/amendment.js';
import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';
import type { AmendmentTier, LawExecutionContext } from '../../constitution/types.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import type { ProposalSandboxSession, SandboxVerifyCommand } from '../../host/watchdog/sandbox.js';
import type { DemocracyLawApi, DeterministicSocialScore } from '../democracy/api.js';
import type { ProposalRecord } from './api.js';
import { advanceSingleProposal, persistProposalRecord } from './brake.js';
import { bindDeliberationThreadToProposal, syncProposalPublicChannels } from './channels.js';
import { reviewPatchConstitutionality } from './court.js';
import { markCourtPetitionRemediated } from './court-intake.js';

/**
 * Shared Live Proposal Submission Gate (`laws/governance/submission-gate.ts`).
 *
 * Powers `submit_proposal` inside BOTH the Unified Parliament Agent and `legislator.ts`:
 *   Verify/Security/Closure -> Independent Court Agent -> Design X Jev Continuous Ballot
 *   -> Watchdog H_old Bundle Import -> Enact / Open Observer Veto Window.
 *
 * When Court or Ballot rejects on a non-final attempt, returns concrete structured feedback
 * straight back to the calling agent inside the SAME sandbox so it can revise autonomously!
 */

export const MAX_PROPOSAL_SUBMIT_ATTEMPTS = 3;

export interface RejectedDraftSnapshot {
  readonly proposalId: string;
  readonly guildId: string;
  readonly tier: AmendmentTier;
  readonly status: 'court_rejected' | 'ballot_rejected';
  readonly title: string;
  readonly summary: string;
  readonly baseCommit: string;
  readonly diffText: string;
  readonly changedFiles: readonly string[];
  readonly testPassed: boolean;
  readonly testSummary: string;
  readonly courtApproved: boolean;
  readonly courtNotes: string;
  readonly socialScore?: DeterministicSocialScore;
  readonly rejectionNote: string;
  readonly deliberationId?: string;
}

export interface SubmissionGateOutcome {
  readonly ok: boolean;
  readonly finalized: boolean;
  readonly stage: 'verify' | 'security' | 'court' | 'ballot' | 'enacted';
  readonly retryable: boolean;
  readonly feedback: Record<string, unknown>;
  readonly record?: ProposalRecord;
  readonly enactedNow?: boolean;
  readonly rejectedSnapshot?: RejectedDraftSnapshot;
}

export async function persistRejectedDraftSnapshot(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  snap: RejectedDraftSnapshot,
): Promise<ProposalRecord> {
  const now = ctx.now();
  const record: ProposalRecord = {
    proposalId: snap.proposalId,
    guildId: snap.guildId,
    tier: snap.tier,
    status: snap.status,
    title: snap.title,
    summary: snap.summary,
    baseCommit: snap.baseCommit,
    candidateCommit: null,
    branchName: null,
    diffText: snap.diffText,
    changedFiles: snap.changedFiles,
    testPassed: snap.testPassed,
    testSummary: snap.testSummary,
    courtApproved: snap.courtApproved,
    courtNotes: snap.courtNotes,
    socialScore: snap.socialScore,
    createdAtMs: now,
  };
  if (snap.deliberationId) {
    bindDeliberationThreadToProposal(ctx, storage, snap.guildId, snap.deliberationId, snap.proposalId);
  }
  persistProposalRecord(ctx, storage, record);
  ctx.host.auditAppend?.({
    eventType: 'proposal_created',
    guildId: snap.guildId,
    oldCommit: snap.baseCommit,
    newCommit: null,
    payload: {
      proposalId: snap.proposalId,
      tier: snap.tier,
      status: snap.status,
      changedFiles: snap.changedFiles,
      testPassed: snap.testPassed,
      courtApproved: snap.courtApproved,
      approvalRatePct: snap.socialScore?.approvalRatePct ?? null,
    },
  });
  const freshRow = storage.polityDb
    .prepare(`SELECT * FROM proposals WHERE proposal_id = ?`)
    .get(snap.proposalId) as Record<string, unknown> | undefined;
  if (freshRow) {
    await syncProposalPublicChannels(ctx, storage, freshRow, { eventNote: snap.rejectionNote });
  }
  return record;
}

export async function evaluateAndFinalizeSandboxSubmission(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  input: {
    readonly session: ProposalSandboxSession;
    readonly proposalId: string;
    readonly guildId: string;
    readonly title: string;
    readonly summary: string;
    readonly baseCommit: string;
    readonly verifyCommand?: SandboxVerifyCommand;
    readonly deliberationId?: string;
    readonly petitionId?: string;
    readonly attemptNumber: number;
    readonly maxAttempts?: number;
  },
): Promise<SubmissionGateOutcome> {
  const maxAttempts = input.maxAttempts ?? MAX_PROPOSAL_SUBMIT_ATTEMPTS;
  const attemptsRemaining = Math.max(0, maxAttempts - input.attemptNumber);
  const { session } = input;

  // 1. Live diff, tier, security & closure check
  const statusAndDiff = session.getStatusAndDiff();
  const changedFiles = statusAndDiff.changedFiles;
  if (changedFiles.length === 0) {
    return {
      ok: false,
      finalized: false,
      stage: 'verify',
      retryable: true,
      feedback: { ok: false, stage: 'verify', error: '変更ファイルがありません。先に edit_file / write_file で修正してください。' },
    };
  }
  const fullDiff = session.getLiveDiff();
  const tier = classifyAmendmentTier(changedFiles, INITIAL_CONSTITUTION, fullDiff);
  if (tier === 'forbidden') {
    return {
      ok: false,
      finalized: false,
      stage: 'security',
      retryable: true,
      feedback: {
        ok: false,
        stage: 'security',
        error: '編集禁止領域（host/** / config.ts / 秘密ファイル）への変更が含まれています。対象外の変更を取り除いてください。',
      },
    };
  }
  if (!statusAndDiff.securityScan.ok) {
    const detail = statusAndDiff.securityScan.findings
      .slice(0, 5)
      .map((f) => `${f.file}:${f.line} [${f.ruleId}] ${f.detail}`)
      .join('; ');
    return {
      ok: false,
      finalized: false,
      stage: 'security',
      retryable: true,
      feedback: {
        ok: false,
        stage: 'security',
        error: `静的セキュリティ検査で拒否されました: ${detail}`,
      },
    };
  }
  if (statusAndDiff.closureCheck && !statusAndDiff.closureCheck.ok) {
    return {
      ok: false,
      finalized: false,
      stage: 'security',
      retryable: true,
      feedback: {
        ok: false,
        stage: 'security',
        error: `憲法閉包チェック違反: ${statusAndDiff.closureCheck.detail}`,
      },
    };
  }

  // 2. Full verification gate (runs automatically if dirty)
  if (session.needsVerification()) {
    const check = input.verifyCommand ? session.runVerify(input.verifyCommand) : session.runSmartVerify();
    if (!check.ok) {
      return {
        ok: false,
        finalized: false,
        stage: 'verify',
        retryable: true,
        feedback: {
          ok: false,
          stage: 'verify',
          error: '自動テスト・型検査に失敗しました。エラーを修正して再提出してください。',
          summary: check.summary.slice(0, 2400),
        },
      };
    }
  }
  const verifyState = session.getLastVerifyState();

  // 3. Independent Judicial Constitutional Review Agent (isolated read-only Agent Loop)
  const courtVerdict = await reviewPatchConstitutionality(ctx, {
    proposalId: input.proposalId,
    guildId: input.guildId,
    tier,
    title: input.title,
    summary: input.summary,
    changedFiles,
    diffText: fullDiff,
    testPassed: verifyState.passed,
    testSummary: verifyState.summary,
  });

  if (!courtVerdict.approved) {
    const snap: RejectedDraftSnapshot = {
      proposalId: input.proposalId,
      guildId: input.guildId,
      tier,
      status: 'court_rejected',
      title: input.title,
      summary: input.summary,
      baseCommit: input.baseCommit,
      diffText: fullDiff,
      changedFiles,
      testPassed: verifyState.passed,
      testSummary: verifyState.summary,
      courtApproved: false,
      courtNotes: courtVerdict.notes,
      rejectionNote: courtVerdict.notes,
      deliberationId: input.deliberationId,
    };
    if (attemptsRemaining > 0) {
      return {
        ok: false,
        finalized: false,
        stage: 'court',
        retryable: true,
        rejectedSnapshot: snap,
        feedback: {
          ok: false,
          stage: 'court',
          approved: false,
          courtNotes: courtVerdict.notes,
          attemptsRemaining,
          guidance:
            '独立法案評価（憲法整合性・実装品質）で差し戻されました。指摘内容（明白な憲法違反・実害バグ・セキュリティ欠陥）を修正して run_verify 後に再提出するか、困難なら中止（abort_proposal / finish_cycle）してください。',
        },
      };
    }
    const record = await persistRejectedDraftSnapshot(ctx, storage, snap);
    return {
      ok: false,
      finalized: true,
      stage: 'court',
      retryable: false,
      record,
      feedback: { ok: false, finalized: true, stage: 'court', status: 'court_rejected', courtNotes: courtVerdict.notes },
    };
  }

  // 4. Design X Citizen Ballot (System-2 Neutral Impact Brief + Jev 3-way continuous probability)
  const democracy = ctx.services.get<DemocracyLawApi>('democracy');
  let socialScore: DeterministicSocialScore | undefined;
  let ballotRejectionNote = '';
  if (!democracy) {
    ballotRejectionNote = '民主主義モジュール未接続のため安全側で不成立としました。';
  } else {
    socialScore = await democracy.evaluateProposal(input.guildId, {
      proposalId: input.proposalId,
      title: input.title,
      summary: input.summary,
      diffText: fullDiff,
      independentEvaluation: courtVerdict.notes,
    });
    if (!socialScore.recommended) {
      ballotRejectionNote =
        socialScore.consistencyChecksPassed === false
          ? '開票の整合性検証でブレを検知したため安全側で不成立としました。'
          : `市民最終開票で過半数に届きませんでした（連続賛成確率比 ${socialScore.approvalRatePct.toFixed(1)}%）。`;
    }
  }

  if (!socialScore || !socialScore.recommended) {
    const snap: RejectedDraftSnapshot = {
      proposalId: input.proposalId,
      guildId: input.guildId,
      tier,
      status: 'ballot_rejected',
      title: input.title,
      summary: input.summary,
      baseCommit: input.baseCommit,
      diffText: fullDiff,
      changedFiles,
      testPassed: verifyState.passed,
      testSummary: verifyState.summary,
      courtApproved: true,
      courtNotes: courtVerdict.notes,
      socialScore,
      rejectionNote: ballotRejectionNote,
      deliberationId: input.deliberationId,
    };
    if (attemptsRemaining > 0) {
      const anonymizedOpposeReasons = (socialScore?.entries ?? [])
        .filter(
          (e) =>
            e.relevant &&
            e.approvalPct !== null &&
            e.approvalPct < 50 &&
            e.reason &&
            !/^(?:賛成 \d+% \/ 反対 \d+%|マイ方針との(?:関連度|関わりが薄い判定))/.test(e.reason),
        )
        .slice(0, 5)
        .map((e) => e.reason.replace(/<@!?\d{15,22}>/g, '[member]').slice(0, 140));
      return {
        ok: false,
        finalized: false,
        stage: 'ballot',
        retryable: true,
        rejectedSnapshot: snap,
        feedback: {
          ok: false,
          stage: 'ballot',
          approvalRatePct: socialScore?.approvalRatePct ?? 0,
          supportCount: socialScore?.supportCount ?? 0,
          neutralCount: socialScore?.neutralCount ?? 0,
          opposeCount: socialScore?.opposeCount ?? 0,
          strongOpposeCount: socialScore?.strongOpposeCount ?? 0,
          abstainCount: socialScore?.abstainCount ?? 0,
          courtNotes: courtVerdict.notes,
          ...(anonymizedOpposeReasons.length > 0 ? { sampleOppositionReasons: anonymizedOpposeReasons } : {}),
          reason: ballotRejectionNote,
          attemptsRemaining,
          guidance:
            '市民開票で過半数に届きませんでした。規制や変更範囲が広すぎないか・通常の雑談や技術交流への免責が明文化されているか・独立評価の懸念点を解消できないかを `search_will` とあわせて確認し、対象を絞って修正再提出するか、`#議会` 公開議論に切り替えてください。',
        },
      };
    }
    const record = await persistRejectedDraftSnapshot(ctx, storage, snap);
    return {
      ok: false,
      finalized: true,
      stage: 'ballot',
      retryable: false,
      record,
      feedback: {
        ok: false,
        finalized: true,
        stage: 'ballot',
        status: 'ballot_rejected',
        approvalRatePct: socialScore?.approvalRatePct ?? 0,
        reason: ballotRejectionNote,
      },
    };
  }

  // 5. BOTH Court AND Design X Ballot PASSED -> Commit, import bundle to Watchdog H_old, persist & advance!
  const sandbox = session.commitAndFinalize({
    commitMessage: `law(${input.proposalId}): ${input.title}`,
    verifyCommand: input.verifyCommand,
  });
  if (!sandbox.ok || !sandbox.candidateCommit) {
    return {
      ok: false,
      finalized: false,
      stage: 'verify',
      retryable: true,
      feedback: { ok: false, stage: 'verify', error: sandbox.error || 'パッチのコミット確定に失敗しました。' },
    };
  }

  let effectiveCreatedAtMs = ctx.now();
  const wd = ctx.host.watchdog as {
    call?: (op: string, payload: Record<string, unknown>) => Promise<{ firstSeenAtMs?: number }>;
  } | null | undefined;
  if (sandbox.bundleBase64 && typeof wd?.call === 'function') {
    const imported = await wd.call('import_proposal_bundle', {
      proposalId: input.proposalId,
      baseCommit: input.baseCommit,
      candidateCommit: sandbox.candidateCommit,
      bundleBase64: sandbox.bundleBase64,
    });
    if (typeof imported?.firstSeenAtMs === 'number' && Number.isFinite(imported.firstSeenAtMs)) {
      effectiveCreatedAtMs = Math.max(effectiveCreatedAtMs, imported.firstSeenAtMs);
    }
  }

  if (input.deliberationId) {
    bindDeliberationThreadToProposal(ctx, storage, input.guildId, input.deliberationId, input.proposalId);
  }
  if (input.petitionId) {
    markCourtPetitionRemediated(ctx, storage, input.guildId, input.petitionId);
  }

  const baseRecord: ProposalRecord = {
    proposalId: input.proposalId,
    guildId: input.guildId,
    tier,
    status: 'reviewed_approved',
    title: input.title,
    summary: input.summary,
    baseCommit: input.baseCommit,
    candidateCommit: sandbox.candidateCommit,
    branchName: sandbox.branchName,
    diffText: sandbox.diffText,
    changedFiles: sandbox.changedFiles,
    testPassed: sandbox.testPassed,
    testSummary: sandbox.testSummary,
    courtApproved: true,
    courtNotes: courtVerdict.notes,
    socialScore,
    createdAtMs: effectiveCreatedAtMs,
  };
  persistProposalRecord(ctx, storage, baseRecord);
  ctx.host.auditAppend?.({
    eventType: 'proposal_created',
    guildId: input.guildId,
    oldCommit: input.baseCommit,
    newCommit: sandbox.candidateCommit,
    payload: {
      proposalId: input.proposalId,
      tier,
      status: 'reviewed_approved',
      changedFiles: sandbox.changedFiles,
      testPassed: sandbox.testPassed,
      courtApproved: true,
      approvalRatePct: socialScore.approvalRatePct,
    },
  });

  const outcome = await advanceSingleProposal(ctx, storage, input.proposalId);
  const finalRecord: ProposalRecord = { ...baseRecord, status: outcome.status };
  const enactedNow = outcome.status === 'enacted_post_veto' || outcome.status === 'finalized';

  return {
    ok: true,
    finalized: true,
    stage: 'enacted',
    retryable: false,
    record: finalRecord,
    enactedNow,
    feedback: {
      ok: true,
      finalized: true,
      proposalId: finalRecord.proposalId,
      tier: finalRecord.tier,
      status: finalRecord.status,
      approvalRatePct: socialScore.approvalRatePct,
      courtNotes: courtVerdict.notes,
      enactedNow,
      ...(enactedNow
        ? { note: '即時発効しスロット切替が予約されました。追加の改正がある場合は queue_amendment で次スロットへ引き継いでから finish_cycle を呼んでください。' }
        : {}),
    },
  };
}
