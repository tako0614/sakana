import { scoreDigest } from '../host/watchdog/review-contract.ts';
import { ProposalSandboxSession } from '../host/watchdog/sandbox.ts';
import { createHash } from 'node:crypto';
import { runIndependentReview } from '../host/watchdog/review-execution.ts';
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function bindFixtureReviewer(watchdog, { runtime, storage, repoDir, now = Date.now, verifyCommand, currentMemberIds: explicitIds }) {
  watchdog.setReviewer(async (job, save) => {
    const host = runtime.host;
    const client = host.discord?.client;
    const guild = client ? await client.guilds.fetch(job.binding.guildId) : null;
    const members = guild ? await guild.members.fetch() : null;
    const currentMemberIds = explicitIds ? new Set(explicitIds) : members ? new Set([...members.values()].filter(m => !m.user.bot).map(m => m.id)) : null;
    const ctx = {
      host: { ...host, cloudflare: null, watchdog: null }, now, log: () => {},
      services: { get: name => name === 'society/web-portal' ? undefined : runtime.getService(name) },
    };
    const verify = ({ candidateCommit }) => {
      const copy = new ProposalSandboxSession({ repoDir, baseCommit: candidateCommit, proposalId: 'host-verify' });
      try { return verifyCommand ? copy.runVerify(verifyCommand) : copy.runSmartVerify(); }
      finally { copy.close(); }
    };
    return runIndependentReview(job, { ctx, storage, currentMemberIds, repoDir, verify, save });
  });
}

// Direct switch/recovery tests use a trusted fixture evaluator, never a socket override.
export async function authorizeFixture(watchdog, candidateCommit, evidence) {
  const { proposalId, guildId, title, summary } = evidence;
  const ids = ['fixture-1', 'fixture-2'];
  const socialBallot = { totalActiveCitizens: 2, evaluatedCitizens: 2, approvalRatePct: 100,
    weightedMargin: 100, consistencyChecksPassed: true };
  watchdog.setReviewer(async ({ binding }, save) => {
    const assessment = { asOfMs: binding.asOfMs, rulesVersion: 'fixture', model: 'fixture', stabilityMode: 'off',
      electorateDigest: digest([guildId, binding.asOfMs, ids]), inputDigest: digest('fixture'), impactDigest: digest(binding.diffDigest) };
    const entries = ids.map(userId => ({ userId, approvalPct: 100, reason: 'fixture' }));
    const impactBrief = 'fixture';
    await save({ assessment, impactBrief, records: entries.map(e => ({ ...e, contextHash: digest(e.userId), reading: 'A' })) });
    return {
      testPassed: true, testSummary: 'ok', courtApproved: true, courtNotes: 'ok',
      score: { ...socialBallot, recommended: true, decision: 'pass', entries, assessment, impactBrief },
    };
  }, { revalidate: false });
  const approved = await watchdog.reviewProposal({ proposalId, guildId, title, summary, candidateCommit,
    rationale: { issue: 'fixture', currentState: 'old', proposedChange: 'new', expectedBurden: 'none', observableResult: 'ok' },
    baseCommit: watchdog.readState().activeCommit }, () => evidence.proposedAtMs);
  if (approved.status !== 'reviewed_approved') throw new Error('Fixture review failed: ' + approved.reason);
  return Object.assign(evidence, { socialBallot, testSummary: 'ok', courtNotes: 'ok',
    reviewId: approved.binding.reviewId, reviewRevision: approved.binding.revision,
    reviewDiffDigest: approved.binding.diffDigest, reviewScoreDigest: scoreDigest(approved.score) });
}
