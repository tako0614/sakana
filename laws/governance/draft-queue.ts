import { ballotChange } from '../../constitution/assessment-change.js';
import type { LawExecutionContext } from '../../constitution/types.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import { sha256Short } from '../shared/polity-utils.js';
import type { AmendmentPlan } from './api.js';
import type { PreparedDraft } from './submission-gate.js';
import { readPolicyRecord } from './policy-store.js';
import { changedPaths, scopesOverlap } from './review-scope.js';

// Each pool refills a freed slot immediately. Voting windows do not occupy a worker.
export const AMENDMENT_CONCURRENCY = 6;
export const MAX_PENDING_PLANS = 15;
export type PendingPlan = AmendmentPlan & {
  readonly prepared?: PreparedDraft;
  readonly proposalId?: string;
  readonly retryAtMs?: number;
  readonly failures?: number;
};

export function readPendingAmendmentPlans(storage: PolityStorage, guildId: string): PendingPlan[] {
  const parsed = storage.getLawKv<unknown>('governance', `pending_amendment_plans:${guildId}`);
  return Array.isArray(parsed) ? (parsed as PendingPlan[]) : [];
}

export function writePendingAmendmentPlans(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  guildId: string,
  plans: readonly PendingPlan[],
): void {
  if (plans.length > MAX_PENDING_PLANS) throw new Error('改正の待ち行列が満杯です。');
  storage.setLawKv('governance', `pending_amendment_plans:${guildId}`, plans, ctx.now());
}

// A new parent invalidates the entire mandate, even for disjoint files.
// Recover only the original work, never a receipt, approval, or candidate.
export function recoverParallelDraft(ctx: LawExecutionContext, storage: PolityStorage, row: Record<string, unknown>) {
  const guild = String(row.guild_id), id = String(row.proposal_id);
  const db = storage.polityDb;
  if (row.base_commit === ctx.host.activeCommit || row.candidate_commit === ctx.host.activeCommit ||
      !['review_pending', 'reviewed_approved', 'voting_window'].includes(String(row.status))) return false;
  const sibling = db.prepare(
    "SELECT changed_files_json FROM proposals WHERE guild_id=? AND base_commit=? AND candidate_commit=? AND proposal_id<>? " +
    "AND status IN ('reviewed_approved','voting_window','enacted_post_veto','finalized')",
  ).get(guild, row.base_commit, ctx.host.activeCommit, id) as { changed_files_json: string } | undefined;
  const paths = changedPaths(row.changed_files_json);
  if (!sibling || scopesOverlap({ targetPaths: paths }, { targetPaths: changedPaths(sibling.changed_files_json) })) return false;
  const policy = readPolicyRecord(storage, guild, id);
  const diff = String(row.diff_text ?? '');
  const change = ballotChange(diff);
  if (!change || !policy?.record.rationale || policy.frame.baseCommit !== row.base_commit ||
      policy.record.diffHash !== sha256Short(diff, 32) ||
      storage.getLawKv('governance', 'policy_re_review:' + guild + ':' + id)) return false;
  // A change of parent must not automatically resubmit a contested proposal.
  if (storage.listSignedHumanActions(guild, id).some(a => a.kind === 'observer_vote_reject')) return false;
  return db.transaction(() => {
    const queue = readPendingAmendmentPlans(storage, guild);
    if (queue.some(p => p.draftChange === change && p.proposalId !== id)) return true;
    const existing = queue.findIndex(p => p.proposalId === id);
    const draft: PendingPlan = {
      kind: 'build', title: String(row.title), problemStatement: String(row.summary),
      evidenceSummary: '別の案が施行されたため、新しい法の下で必要性と根拠を再確認してください。',
      targetPaths: paths, draftChange: change, rationale: policy.record.rationale,
      sourceMessageIds: policy.record.sources.map(s => s.id),
      petitionId: policy.record.petitionId, deliberationId: policy.record.discussionId,
      cycleRunId: queue[existing]?.cycleRunId,
    };
    if (existing >= 0) queue[existing] = draft;
    else queue.push(draft);
    writePendingAmendmentPlans(ctx, storage, guild, queue);
    return true;
  }).immediate();
}
