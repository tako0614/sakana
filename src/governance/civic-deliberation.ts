import type { Guild } from 'discord.js';
import { db } from '../db.js';
import {
  getGovernanceGuild,
  getProposal,
  getWorkflowInstance,
  recordProposalDeliberation,
  updateProposal,
} from './db.js';
import { canonicalJson, sha256 } from './policy.js';
import { collectCivicDiscussion, collectCivicSources } from './civic-sources.js';
import {
  civicEvent,
  type CivicIssue,
  finishCivicIssue,
  freezeCivicOpinions,
  getCivicIssue,
  issueDecision,
  issueEvidence,
  recordCivicNecessity,
} from './civic-store.js';
import { reviewCivicNecessity } from './llm.js';
import { postProposalUpdate } from './discord.js';
import { civicPublicText } from './civic-display.js';
import {
  aggregateCivicNecessity,
  civicReviewBatchHash,
  planCivicOpinionBatches,
  selectCivicAgendaSources,
  sourcesForCivicOpinionBatch,
} from './civic-opinion-batches.js';
import type { CivicSource, NecessityReview } from './civic-review.js';
import type { CivicPolicy, Constitution, Law, LegalProcedure, Proposal } from './types.js';

export function civicDue(issue: CivicIssue, now: number): boolean {
  return !issue.ready_at && issue.review_until !== null && now >= issue.review_until;
}

/** A timed-out review cannot count as an affirmative AI decision or a silent vote. */
export async function endCivicReview(
  guild: Guild,
  proposal: Proposal,
  procedure: LegalProcedure,
  now: number,
  reason: string,
  unavailable = false,
): Promise<void> {
  const interrupted = unavailable || Boolean(proposal.last_error || proposal.retry_after);
  if (interrupted && !unavailable) {
    reason =
      '通信または記録の障害で期限内に手続を完了できませんでした。賛否の結論はありません。この案から採決や執行は行いません。';
  }
  const terminal = procedure.states[procedure.initial]?.on.rejected;
  if (!terminal || procedure.states[terminal]?.handler !== 'terminal') {
    throw new Error('終了に必要な段階が手続法にありません。');
  }
  const current = db.transaction(() => {
    const row = getCivicIssue(proposal.id);
    if (!row || row.guild_id !== guild.id || row.ended_at !== null || row.ready_at !== null) {
      throw new Error('審議の状態が変わったため再確認が必要です。');
    }
    const result = updateProposal(proposal.id, {
      status: terminal,
      stage_ends_at: null,
      retry_after: null,
      workflowEventType: 'civic.closed',
      workflowPayload: { reason },
    });
    if (!result) throw new Error('終了する議案を確認できません。');
    recordProposalDeliberation({
      proposalId: proposal.id,
      revision: result.revision,
      outcome: interrupted ? 'interrupted' : 'incomplete',
      decision: { reasons: [reason], issueHash: row.issue_hash, opinionHash: row.opinion_hash },
    });
    finishCivicIssue(proposal.id, interrupted ? 'interrupted' : 'incomplete', now);
    return result;
  })();
  await postProposalUpdate(guild, current, `## 審議終了\n${reason}`, { state: '不成立' });
}

/** Only the first successful read at/after the deadline may freeze the record. */
export async function readCivicOpinions(guild: Guild, issue: CivicIssue, now: number): Promise<CivicSource[]> {
  const current = (issue.proposal_id ? getCivicIssue(issue.proposal_id) : null) ?? issue;
  if (!current.opened_at || !current.opinion_until || !current.thread_id || now < current.opinion_until) {
    throw new Error('意見期間の終了を確認できません。');
  }
  const governance = getGovernanceGuild(guild.id);
  if (!governance || governance.status !== 'active') throw new Error('議会が一時停止中です。');
  return freezeCivicOpinions(
    current,
    current.opinions_json === null
      ? await collectCivicDiscussion({
        guild,
        governance,
        threadId: current.thread_id,
        openedAt: current.opened_at,
        cutoff: current.opinion_until,
        now,
      })
      : [],
    now,
  );
}

/** The opinion record is immutable once made. Replies after the cut-off can still be ordinary conversation. */
export async function assessCivicDraft(input: {
  guild: Guild;
  proposal: Proposal;
  policy: CivicPolicy;
  constitution: Constitution;
  issue: CivicIssue;
  activeLaws: Law[];
  now: number;
}): Promise<NecessityReview> {
  const { guild, proposal, policy, constitution, issue, activeLaws, now } = input;
  const governance = getGovernanceGuild(guild.id);
  if (
    !governance || governance.status !== 'active' || !issue.opened_at || !issue.opinion_until ||
    !issue.thread_id ||
    issue.thread_id !== proposal.forum_thread_id || !proposal.body || now < issue.opinion_until ||
    civicDue(issue, now)
  ) {
    throw new Error('議案の公示・審査期間を確認できません。');
  }
  const draftHash = sha256(canonicalJson(proposal.body));
  const opinions = await readCivicOpinions(guild, issue, now);
  const frozen = getCivicIssue(proposal.id);
  if (!frozen || frozen.issue_hash !== issue.issue_hash) throw new Error('意見を受け付けた対象が変わりました。');
  const recent = await collectCivicSources({ guild, governance, constitution, policy, now });
  const evidence = issueEvidence(frozen);
  // Keep the evidence IDs originally cited, including a tombstone when a source has become
  // unavailable. Do not reuse text that is no longer verifiably public.
  const latest = new Map(recent.map((s) => [s.id, s]));
  const requiredEvidence: CivicSource[] = [];
  for (const s of evidence) {
    requiredEvidence.push(
      latest.get(s.id) ??
        (s.id.startsWith('q')
          ? s
          : { id: s.id, kind: s.kind, text: '現在は同一の公開資料を確認できません。事実認定に使用できません。' }),
    );
  }
  const batches = planCivicOpinionBatches({ requiredEvidence, opinions });
  const context = selectCivicAgendaSources(recent);
  const reviews: NecessityReview[] = [];
  const auditBatches: Array<{
    index: number;
    count: number;
    sourceHash: string;
    evidenceIds: string[];
    opinionIds: string[];
    verdict: NecessityReview['verdict'];
    reason: string;
    opinionAssessment: string;
    independentRecheck?: { verdict: NecessityReview['verdict']; reason: string };
  }> = [];
  const batchSources: CivicSource[][] = [];
  for (const batch of batches) {
    const sources = sourcesForCivicOpinionBatch({
      requiredEvidence,
      opinions: batch.opinions,
      context,
    });
    batchSources.push(sources);
    const reviewed = await reviewCivicNecessity({
      guildId: guild.id,
      constitution,
      issue: issueDecision(frozen),
      issueHash: frozen.issue_hash,
      draft: proposal.body,
      draftHash,
      sources,
      activeLaws,
      opinionDeadlineAt: issue.opinion_until,
      reviewedAt: now,
    });
    reviews.push(reviewed);
    auditBatches.push({
      index: batch.index,
      count: batch.count,
      sourceHash: civicReviewBatchHash(frozen.issue_hash, draftHash, sources),
      evidenceIds: reviewed.evidenceIds,
      opinionIds: batch.opinions.map((opinion) => opinion.id),
      verdict: reviewed.verdict,
      reason: civicPublicText(reviewed.reason, 330),
      opinionAssessment: civicPublicText(reviewed.opinionAssessment, 330),
    });
  }
  let review = aggregateCivicNecessity(reviews);
  // Closing a proposal requires a fresh, independent review of every identical batch.
  // The second pass receives no first-pass conclusion, only the same source material.
  if (review.verdict === 'close') {
    const rechecks: NecessityReview[] = [];
    for (let index = 0; index < batches.length; index++) {
      const rechecked = await reviewCivicNecessity({
        independent: true,
        guildId: guild.id,
        constitution,
        issue: issueDecision(frozen),
        issueHash: frozen.issue_hash,
        draft: proposal.body,
        draftHash,
        sources: batchSources[index]!,
        activeLaws,
        opinionDeadlineAt: issue.opinion_until,
        reviewedAt: now,
      });
      rechecks.push(rechecked);
      auditBatches[index]!.independentRecheck = {
        verdict: rechecked.verdict,
        reason: civicPublicText(rechecked.reason, 330),
      };
    }
    review = aggregateCivicNecessity([...reviews, ...rechecks]);
  }
  const live = getProposal(proposal.id);
  if (
    !live?.body || sha256(canonicalJson(live.body)) !== draftHash ||
    getWorkflowInstance('proposal', proposal.id)?.legal_snapshot_hash !== frozen.legal_hash
  ) {
    throw new Error('必要性審査中に本文または適用法令が変わりました。');
  }
  if (
    review.verdict === 'proceed' &&
    !review.evidenceIds.some((id) => latest.has(id) || opinions.some((o) => o.id === id) || id.startsWith('q'))
  ) {
    throw new Error('現在確認できる根拠に基づいた必要性判断がありません。');
  }
  db.transaction(() => {
    const recordedAt = Math.max(now, Date.now());
    recordCivicNecessity(frozen, review, recordedAt);
    civicEvent(frozen, 'necessity_batches', {
      issueHash: frozen.issue_hash,
      draftHash,
      opinionCount: opinions.length,
      distinctOpinionCount: batches.reduce((sum, batch) => sum + batch.opinions.length, 0),
      duplicateOpinions: batches[0]?.duplicateOpinionIds ?? [],
      batches: auditBatches,
    }, recordedAt);
  })();
  return review;
}

export function civicDecisionReasons(review: NecessityReview): string[] {
  return [review.reason, review.opinionAssessment, review.maintainComparison, review.lighterAlternative]
    .map((text) => civicPublicText(text, 330));
}
