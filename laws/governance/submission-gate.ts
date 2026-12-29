import { ballotChange } from '../../constitution/assessment-change.js';
import { readFileAtCommit } from '../../host/watchdog/sandbox.js';
import { policyDigest } from '../../host/watchdog/review-contract.js';
import { buildPolicyContext, preparePolicyReview, validatePolicyRationale, type PolicyContext } from './policy-context.js';
import { classifyAmendmentTier } from '../../constitution/amendment.js';
import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';
import type { AmendmentTier, LawExecutionContext } from '../../constitution/types.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import type { ProposalSandboxSession, SandboxVerifyCommand } from '../../host/watchdog/sandbox.js';
import type { DeterministicSocialScore } from '../democracy/api.js';
import type { ProposalRecord } from './api.js';
import { advanceSingleProposal, persistProposalRecord, reviewUsingBase, slotIsChanging } from './brake.js';
import { bindDeliberationThreadToProposal, listPublicDeliberations, syncProposalPublicChannels } from './channels.js';
import { clearPendingReview, requestMandateReview, stageReview } from './mandate.js';
import { reviewRulings } from './petition-visibility.js';

// Only technical and judicial findings can be returned for revision. A
// submitted citizen assessment ends the drafting cycle, including on failure.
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

// Unapproved work only. Never carry a review, a signature or a ballot across bases.
export interface PreparedDraft {
  targetPaths: readonly string[];
  baseCommit: string;
  tree: string;
  change: string;
  title: string;
  summary: string;
  rationale: import('./api.js').PolicyRationale;
  evidenceSummary?: string;
  sourceMessageIds?: readonly string[];
  files?: { path: string; content: string | null }[];
}

export interface SubmissionGateOutcome {
  readonly deferred?: boolean;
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
    readonly evidenceSummary?: string;
    readonly rationale?: import('./api.js').PolicyRationale;
    readonly sourceMessageIds?: readonly string[];
    readonly frame?: PolicyContext;
    readonly planningFrameId?: string;
    readonly attemptNumber: number;
    readonly maxAttempts?: number;
    readonly defer?: (draft: PreparedDraft) => void;
    readonly expectedTree?: string;
  },
): Promise<SubmissionGateOutcome> {
  const maxAttempts = input.maxAttempts ?? MAX_PROPOSAL_SUBMIT_ATTEMPTS;
  const attemptsRemaining = Math.max(0, maxAttempts - input.attemptNumber);
  const { session } = input;
  const rationale = validatePolicyRationale(input.rationale);
  if (!rationale) return { ok: false, finalized: false, stage: 'verify', retryable: true,
    feedback: { ok: false, stage: 'verify', error: '課題・現状・変更・負担・観測したい結果を指定してください。' } };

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
        error: '改正対象外の変更が含まれています。運用設定・秘密ファイル・ローカルデータなど、対象外の変更を取り除いてください。',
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
  let frozen, exported;
  try {
    frozen = session.freezeCandidate();
    exported = session.exportForReview(frozen);
  } catch {
    return { ok: false, finalized: false, stage: 'verify', retryable: true,
      feedback: { ok: false, stage: 'verify', error: '検証した変更を確定できませんでした。再検証してください。' } };
  }
  const { guildId, proposalId, baseCommit } = input;
  if (input.expectedTree && input.expectedTree !== frozen.tree) throw new Error('Prepared draft changed');
  if (slotIsChanging(ctx) || ctx.host.activeCommit !== baseCommit) throw new Error('Draft base changed');
  const discussion = input.deliberationId
    ? listPublicDeliberations(storage, guildId).find(d => d.deliberationId === input.deliberationId && d.guildId === guildId)
    : undefined;
  const ruling = input.petitionId
    ? reviewRulings(storage, guildId).find(p => p.petitionId === input.petitionId)
    : undefined;
  const frame = input.frame ?? buildPolicyContext(ctx, storage, guildId);

  const request = {
    guildId, proposalId, baseCommit, candidateCommit: exported.candidateCommit,
    title: input.title.slice(0, 120), summary: input.summary.slice(0, 600),
    rationale, evidenceSummary: input.evidenceSummary,
    deliberationId: discussion?.deliberationId, petitionId: ruling?.petitionId,
  };
  const draft = {
    guildId, proposalId, baseCommit, candidateCommit: exported.candidateCommit,
    title: request.title, summary: request.summary, tier, changedFiles: exported.changedFiles, diffText: exported.diffText,
  };
  // No external request until the same candidate can be resumed after a crash.
  const submitted = storage.polityDb.transaction(() => {
    if (storage.polityDb.prepare('SELECT 1 FROM proposals WHERE proposal_id=?').get(proposalId)) {
      throw new Error('Proposal already submitted');
    }
    const waitingFor = reviewUsingBase(storage, guildId, baseCommit, {
      targetPaths: exported.changedFiles, deliberationId: input.deliberationId, petitionId: input.petitionId,
    });
    if (waitingFor) {
      const change = ballotChange(exported.diffText);
      if (!input.defer || !change) return { waitingFor, saved: false } as const;
      // Read immutable Git blobs, never a live sandbox path. Large drafts
      // retain only the bounded change for a fresh pass through the drafter.
      const files: NonNullable<PreparedDraft['files']> = [];
      let bytes = 0;
      for (const path of exported.changedFiles) {
        const content = readFileAtCommit(session.sandboxDir, exported.candidateCommit, path);
        bytes += Buffer.byteLength(content ?? '');
        if (bytes > 1024 * 1024) break;
        files.push({ path, content });
      }
      input.defer({ baseCommit, targetPaths: exported.changedFiles, tree: frozen.tree, change, title: request.title, summary: request.summary,
        evidenceSummary: request.evidenceSummary, sourceMessageIds: input.sourceMessageIds, rationale,
        files: files.length === exported.changedFiles.length ? files : undefined });
      return { waitingFor, saved: true } as const;
    }
    const prepared = preparePolicyReview(ctx, storage, frame, input, exported.diffText, discussion, ruling);
    // A missing citation goes back to the drafter. Never silently remove a
    // reference while leaving a claim in the evidence summary.
    if (prepared.record.sources.some(s => !s.available) || (input.petitionId && !ruling) ||
        (input.deliberationId && !discussion)) return null;
    const payload = { ...request, bundleBase64: exported.bundleBase64,
      sourceMessageIds: prepared.record.sources.map(s => s.id),
      policyReference: { frameId: frame.id, planningFrameId: prepared.record.planningFrameId,
        digest: policyDigest(frame.evidence.visionDigest, prepared.record) } };
    stageReview(storage, payload, frozen, ctx.now());
    persistProposalRecord(ctx, storage, {
      ...draft, status: 'review_pending', branchName: null, testPassed: false, testSummary: '',
      courtApproved: false, courtNotes: '', createdAtMs: ctx.now(),
    }, { localOnly: true });
    return { policy: prepared, payload };
  }).immediate();
  if (!submitted) return { ok: false, finalized: false, stage: 'verify', retryable: true,
    feedback: { ok: false, stage: 'verify', error: '根拠の発言、話し合い、判決を確認できません。公開中の資料を確認し、引用と説明を修正してください。' } };
  if ('waitingFor' in submitted) return {
    ok: false, finalized: false, stage: 'verify', deferred: submitted.saved, retryable: !submitted.saved,
    feedback: { waitingFor: submitted.waitingFor, saved: submitted.saved,
      message: submitted.saved ? '検証した草案を保存しました。' : '対象のファイル・話し合い・申立てが審査中の案と重なっています。変更範囲を確認してください。' },
  };
  const { policy, payload } = submitted;
  const { record, reason } = await requestMandateReview(ctx, storage, draft, payload, 0, frozen);
  if (slotIsChanging(ctx) && record.status === 'stale_conflict') {
    // The incoming slot will compare the persisted candidate with the actual winner.
    throw new Error('Review interrupted by a change of parent');
  }
  if (attemptsRemaining && ['sandbox_failed', 'court_rejected'].includes(record.status)) {
    storage.polityDb.transaction(() => {
      storage.polityDb.prepare(`DELETE FROM proposals WHERE guild_id=? AND proposal_id=?
        AND status='review_pending' AND candidate_commit=?`).run(guildId, proposalId, exported.candidateCommit);
      clearPendingReview(storage, guildId, proposalId);
    })();
  }
  if (attemptsRemaining && record.status === 'sandbox_failed') {
    return { ok: false, finalized: false, stage: 'verify', retryable: true, feedback: {
      ok: false, stage: 'verify', error: reason, summary: record.testSummary.slice(0, 2400), attemptsRemaining,
    } };
  }
  if (attemptsRemaining && record.status === 'court_rejected') {
    return { ok: false, finalized: false, stage: 'court', retryable: true,
      rejectedSnapshot: { ...record, status: 'court_rejected', rejectionNote: reason, deliberationId: discussion?.deliberationId },
      feedback: { ok: false, stage: 'court', approved: false, courtNotes: record.courtNotes, attemptsRemaining } };
  }
  if (discussion) bindDeliberationThreadToProposal(ctx, storage, guildId, discussion.deliberationId, proposalId);
  if (ruling?.remediationPending && ruling.verdict === 'unconstitutional') {
    storage.setLawKv('governance', `proposal_petition:${guildId}:${proposalId}`, ruling.petitionId, ctx.now());
  }
  persistProposalRecord(ctx, storage, record);
  ctx.host.auditAppend?.({
    eventType: 'proposal_created', guildId, oldCommit: baseCommit, newCommit: record.candidateCommit,
    payload: { proposalId, tier: record.tier, status: record.status, policyFrameId: frame.id,
      reviewedDiffHash: policy.record.diffHash, changedFiles: record.changedFiles,
      testPassed: record.testPassed, courtApproved: record.courtApproved },
  });
  const ok = record.status === 'reviewed_approved';
  let status = record.status;
  if (ok) {
    status = (await advanceSingleProposal(ctx, storage, proposalId)).status;
  } else {
    const row = storage.polityDb.prepare('SELECT * FROM proposals WHERE proposal_id = ? AND guild_id = ?')
      .get(proposalId, guildId) as Record<string, unknown> | undefined;
    if (row) await syncProposalPublicChannels(ctx, storage, row, { eventNote: reason });
  }
  const enactedNow = status === 'enacted_post_veto' || status === 'finalized';
  const stage = ok ? 'enacted' : status === 'court_rejected' ? 'court' : status === 'sandbox_failed' ? 'verify' : 'ballot';
  return { ok, finalized: true, stage, retryable: false, record: { ...record, status }, enactedNow,
    feedback: { ok, finalized: true, proposalId, tier: record.tier, status, stage, enactedNow } };
}
