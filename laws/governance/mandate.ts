import type { LawExecutionContext } from '../../constitution/types.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import type { WatchdogIpcTransport } from '../../host/watchdog/ipc.js';
import type { ReviewRequest, ReviewResult } from '../../host/watchdog/review-contract.js';
import { attachPolicyReview } from './policy-context.js';
import type { ProposalRecord } from './api.js';

type Draft = Pick<ProposalRecord, 'proposalId' | 'guildId' | 'title' | 'summary' | 'baseCommit' | 'candidateCommit' | 'tier' | 'changedFiles' | 'diffText'>;
interface WaitingReview {
  request: ReviewRequest;
  retryAtMs: number;
  attempts: number;
  identity?: import('../../host/watchdog/candidate.js').CandidateIdentity;
}
const key = (guildId: string, id: string) => `waiting_review:${guildId}:${id}`;

const inFlight = new Set<string>();
export function reviewInFlight(guildId: string, id: string) {
  return inFlight.has(key(guildId, id));
}

export function stageReview(storage: PolityStorage, request: ReviewRequest, identity: WaitingReview['identity'], now: number) {
  const waiting: WaitingReview = { request, identity, retryAtMs: now + 60_000, attempts: 0 };
  storage.setLawKv('governance', key(request.guildId, request.proposalId), waiting, now);
}

export function clearPendingReview(storage: PolityStorage, guildId: string, id: string) {
  storage.polityDb.prepare("DELETE FROM law_kv WHERE domain='governance' AND key=?").run(key(guildId, id));
}

export function pendingReview(storage: PolityStorage, guildId: string, id: string) {
  return storage.getLawKv<WaitingReview>('governance', key(guildId, id));
}

/** Browser/Discord-owned data is just a projection. Only the Watchdog can
 * issue a review and determine whether the registered candidate qualifies. */
export async function requestMandateReview(
  ctx: LawExecutionContext, storage: PolityStorage, draft: Draft, request: ReviewRequest, attempts = 0,
  identity?: WaitingReview['identity'],
): Promise<{ record: ProposalRecord; reason: string }> {
  const { proposalId, guildId } = draft;
  const watchdog = ctx.host.watchdog as WatchdogIpcTransport | undefined;
  const empty = { ...draft, branchName: null, testPassed: false, testSummary: '', courtApproved: false,
    courtNotes: '', createdAtMs: ctx.now() };
  let review: ReviewResult | undefined;
  if (request.guildId !== guildId || request.proposalId !== proposalId || request.baseCommit !== draft.baseCommit ||
      request.candidateCommit !== draft.candidateCommit || ctx.host.activeCommit !== draft.baseCommit) {
    return { record: { ...empty, status: 'stale_conflict' }, reason: '審査開始時の変更と稼働中の基点が一致しません。' };
  }
  const lock = key(guildId, proposalId);
  if (inFlight.has(lock)) throw new Error('Review in progress');
  inFlight.add(lock);
  try {
    // A scheduled retry may outlive the scheduler tick. The Watchdog joins
    // identical in-flight requests and persists the completed result.
    review = await watchdog?.call<ReviewResult>('review_proposal', { ...request }, attempts ? 10_000 : 30 * 60_000);
  } catch (error) {
    if (error instanceof Error && /Missing policy rationale|Invalid review (sources|policy reference)|Stale review base|already has a review|requires a new proposal|different candidate|Candidate does not pass/.test(error.message)) {
      return { record: { ...empty, status: 'stale_conflict' }, reason: '同じ候補の再提出または審査の基点変更を検出しました。' };
    }
    ctx.log('warn', 'Independent review is unavailable', { proposalId, error: error instanceof Error ? error.name : 'RPC' });
  } finally { inFlight.delete(lock); }
  const waiting = !review || review.status === 'review_pending';
  if (waiting) {
    const next: WaitingReview = {
      request: review ? { ...request, bundleBase64: undefined } : request,
      attempts: attempts + 1, identity,
      retryAtMs: ctx.now() + Math.max(Math.min(60, 2 ** Math.min(attempts, 6)) * 60_000,
        review?.retryAfterMs ?? 0),
    };
    storage.setLawKv('governance', key(guildId, proposalId), next, ctx.now());
  }
  if (!review) return { record: { ...empty, status: 'review_pending' }, reason: '審査の再開を待っています。' };
  const { binding } = review;
  if (binding.proposalId !== proposalId || binding.guildId !== guildId || binding.baseCommit !== draft.baseCommit ||
      binding.candidateCommit !== draft.candidateCommit || (identity && (identity.tree !== binding.tree ||
      identity.diffDigest !== binding.diffDigest || identity.baseCommit !== binding.baseCommit))) throw new Error('Mismatched review response');
  const { reviewId, revision, baseCommit, tree, diffDigest } = binding;
  if (review.score && request.policyReference && review.score.policyDigest !== request.policyReference.digest) {
    throw new Error('Mismatched policy evidence');
  }
  attachPolicyReview(storage, guildId, proposalId, { reviewId, revision, baseCommit, tree, diffDigest,
    ...(request.policyReference ? { policyDigest: request.policyReference.digest } : {}) });
  const score = review.score && !waiting ? review.score : undefined;
  return {
    record: {
      ...empty, status: review.status, tier: review.tier, testPassed: review.testPassed,
      testSummary: review.testSummary, courtApproved: review.courtApproved, courtNotes: review.courtNotes,
      socialScore: score, createdAtMs: review.reviewedAtMs,
    },
    reason: review.reason,
  };
}
