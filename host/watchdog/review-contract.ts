import type { PolicyRationale } from '../../constitution/policy-rationale.js';
import { createHash } from 'node:crypto';
import { canonicalJson } from '../../constitution/audit.js';
import type { AmendmentTier, BallotGateSummary } from '../../constitution/types.js';
import type { DeterministicSocialScore } from '../../laws/democracy/api.js';
import type { BallotCheckpoint, BallotProgress } from '../../laws/democracy/ballot.js';
import type { CandidateIdentity } from './candidate.js';

export interface PolicyReference {
  frameId: string;
  planningFrameId?: string;
  digest: string;
}

// Both the applicant and the isolated current-law reviewer compute this from
// the same links. The actual texts stay in the archive and out of the receipt.
export function policyDigest(visionDigest: string, evidence: {
  frameId: string; planningFrameId?: string; discussionId?: string; petitionId?: string;
  sources: readonly { id: string; available: boolean; digest?: string }[];
}) {
  return scoreDigest([visionDigest, evidence.frameId, evidence.planningFrameId || null,
    evidence.discussionId || null, evidence.petitionId || null,
    evidence.sources.map(s => [s.id, s.available, s.digest ?? null])]);
}

export interface ReviewRequest {
  proposalId: string;
  guildId: string;
  baseCommit: string;
  candidateCommit: string;
  bundleBase64?: string;
  title: string;
  summary: string;
  rationale: PolicyRationale;
  evidenceSummary?: string;
  deliberationId?: string;
  petitionId?: string;
  sourceMessageIds?: readonly string[];
  policyReference?: PolicyReference;
}
export interface ReviewBinding extends CandidateIdentity {
  guildId: string;
  proposalId: string;
  candidateCommit: string;
  revision: number;
  reviewId: string;
  asOfMs: number;
}
export interface JudicialInputs {
  contextDigest: string;
  messages: { id: string; digest: string }[];
  discussions: { before?: string; digest: string }[];
  pastRulings: { limit: number; digest: string }[];
}
export type ApprovedCourt = { approved: true; notes: string; inputs: JudicialInputs };
export interface ReviewJob {
  binding: ReviewBinding;
  request: Omit<ReviewRequest, 'bundleBase64'>;
  changedFiles: readonly string[];
  diff: string;
  tier: AmendmentTier;
  progress?: BallotProgress;
  priorCourt?: ApprovedCourt;
  verifyOnly?: { assessment: NonNullable<DeterministicSocialScore['assessment']>; impactBrief: string };
  previousAssessment?: { assessment: NonNullable<DeterministicSocialScore['assessment']>; impactBrief: string };
}

export interface ReviewEvidence {
  testPassed: boolean;
  testSummary: string;
  courtApproved: boolean;
  courtNotes: string;
  judicialInputs?: JudicialInputs;
  score?: DeterministicSocialScore & { policyRationale?: PolicyRationale; policyDigest?: string };
  incomplete?: boolean;
  /** Safe to return with pending status; intermediate votes remain private. */
  retryAfterMs?: number;
  inputState?: 'matches' | 'changed' | 'corrected';
}

export type ReviewStatus = 'review_pending' | 'sandbox_failed' | 'court_rejected' | 'ballot_rejected'
  | 'mandate_held' | 'reviewed_approved' | 'stale_conflict';

export interface ReviewResult extends ReviewEvidence {
  binding: ReviewBinding;
  tier: AmendmentTier;
  status: ReviewStatus;
  reviewedAtMs: number;
  reason: string;
  summary?: BallotGateSummary;
}

// Older active laws can still send a full snapshot during a supervisor upgrade.
export type ReviewCheckpoint = (BallotCheckpoint & { court?: ApprovedCourt })
  | (BallotProgress & { court?: ApprovedCourt });

export type IndependentReviewer = (
  job: ReviewJob,
  recordProgress: (progress: ReviewCheckpoint) => void | Promise<void>,
) => Promise<ReviewEvidence>;

export function gateSummary(score: DeterministicSocialScore): BallotGateSummary {
  const { totalActiveCitizens, evaluatedCitizens, approvalRatePct, weightedMargin, consistencyChecksPassed, stability } = score;
  return { totalActiveCitizens, evaluatedCitizens, approvalRatePct, weightedMargin, consistencyChecksPassed,
    ...(stability ? { stability } : {}) };
}

// Include the published policy rationale in the final readback. It is attached
// after the independent assessment and is never a personal scoring input.
export function scoreDigest(score: unknown): string {
  if (!score || typeof score !== 'object') throw new Error('Missing reviewed score');
  return createHash('sha256').update(canonicalJson(JSON.parse(JSON.stringify(score)))).digest('hex');
}
export function diffDigest(diff: string): string {
  return createHash('sha256').update(diff).digest('hex');
}
