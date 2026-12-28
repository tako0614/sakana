import { communityVision } from '../../laws/governance/policy-context.js';
import type { LawExecutionContext } from '../../constitution/types.js';
import type { PolityStorage } from '../physics/storage.js';
import { canonicalJson } from '../../constitution/audit.js';
import { readBallotContexts } from '../../laws/democracy/store.js';
import type { ArchiveLawApi } from '../../laws/society/archive/api.js';
import type { readPublicDeliberationMessages } from '../../laws/governance/discussion-read.js';
import { ballotChange, computeBallotAssessmentDigests, runFinalProposalBallot } from '../../laws/democracy/ballot.js';
import { reviewPatchConstitutionality } from '../../laws/governance/court.js';
import { judicialInputs } from './judicial-inputs.js';
import { ProposalSandboxSession } from './sandbox.js';
import { verifyReviewTests } from './review-tests.js';
import type { IndependentReviewer, ReviewJob, ReviewEvidence } from './review-contract.js';

/** Current-law code only. Court file access is read-only. */
export async function runIndependentReview(job: ReviewJob, deps: {
  repoDir: string;
  ctx: LawExecutionContext;
  storage: PolityStorage;
  currentMemberIds: ReadonlySet<string> | null;
  save: Parameters<IndependentReviewer>[1];
  verify?: typeof verifyReviewTests;
  readDiscussion?: typeof readPublicDeliberationMessages;
}): Promise<ReviewEvidence> {
  const { binding, request, changedFiles, diff, tier } = job;
  const { guildId, proposalId, candidateCommit, baseCommit, asOfMs } = binding;
  const { repoDir, ctx, storage, currentMemberIds } = deps;
  const expected = job.verifyOnly ?? job.progress ?? job.previousAssessment;
  if (!currentMemberIds) throw new Error('Current membership unavailable');
  const stopped = { testPassed: false, testSummary: '', courtApproved: false, courtNotes: '', incomplete: true };
  const input = judicialInputs(job, ctx, storage, deps.readDiscussion);
  if (input.changed || (job.priorCourt && !await input.matches(job.priorCourt.inputs))) return { ...stopped, inputState: 'changed' };
  if (input.missing || (expected && !job.priorCourt)) return stopped;
  if (expected) {
    const correction = storage.getLawKv<{ reviewId: string }>('governance', `policy_re_review:${guildId}:${proposalId}`);
    if (correction?.reviewId === binding.reviewId) return { ...stopped, inputState: 'corrected' };
    const slots = await readBallotContexts(storage, guildId, { nowMs: asOfMs, currentMemberIds,
      archive: ctx.services.get<ArchiveLawApi>('society/archive') });
    const assessment = computeBallotAssessmentDigests({ guildId, asOfMs, slots, diffText: diff,
      impactBrief: expected.impactBrief, baseCommit, candidateTree: binding.tree });
    if (canonicalJson(assessment) !== canonicalJson(expected.assessment)) return { ...stopped, inputState: 'changed' };
    if (job.verifyOnly) return { ...stopped, inputState: 'matches' };
  }
  const checked = (deps.verify ?? verifyReviewTests)({ repoDir, baseCommit, candidateCommit, changedFiles });
  const result = { testPassed: checked.ok, testSummary: checked.summary, courtApproved: false, courtNotes: '' };
  if (!checked.ok) return result;
  if (!ballotChange(diff)) return { ...result, testPassed: false,
    testSummary: '変更の影響を全文で確認できません。変更が説明だけの場合は対象を確認し、大きい変更は分割してください。' };
  let court = job.priorCourt;
  if (!court) {
    const candidate = new ProposalSandboxSession({ repoDir, baseCommit: candidateCommit, proposalId: 'inspect-' + binding.reviewId });
    try {
      const verdict = await reviewPatchConstitutionality(input.courtContext, {
        proposalId, guildId, tier, title: request.title, summary: request.summary, changedFiles, diffText: diff,
        candidate, readDiscussion: input.readDiscussion, onRulings: input.onRulings, testPassed: true, testSummary: checked.summary, evidenceSummary: request.evidenceSummary,
        policyContext: { baseCommit, vision: communityVision, rationale: request.rationale, tree: binding.tree, diffDigest: binding.diffDigest,
          sources: input.sources },
        discussion: input.discussion, ruling: input.ruling,
      });
      if (!verdict.approved) return { ...result, courtNotes: verdict.notes, incomplete: !!verdict.incomplete };
      court = { approved: true, notes: verdict.notes, inputs: input.snapshot() };
    } finally { candidate.close(); }
  }
  const score = await runFinalProposalBallot({ ctx, storage, guildId, currentMemberIds,
    proposal: { proposalId, title: '', summary: '', diffText: diff, evaluationAtMs: asOfMs, baseCommit, candidateTree: binding.tree },
    savedProgress: job.progress,
    onCheckpoint: event => deps.save(event.kind === 'begin' ? { ...event, court } : event) });
  return { ...result, courtApproved: true, courtNotes: court.notes, judicialInputs: court.inputs, score,
    incomplete: score.decision === 'incomplete',
    ...(score.retryAfterMs !== undefined ? { retryAfterMs: score.retryAfterMs } : {}) };
}
