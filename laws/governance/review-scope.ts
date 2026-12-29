import type { PolityStorage } from '../../host/physics/storage.js';
import { safeJsonParse } from '../shared/polity-utils.js';
import type { AmendmentPlan } from './api.js';
import type { PolicyRecord } from './policy-context.js';

export type Scope = Pick<AmendmentPlan, 'targetPaths' | 'petitionId' | 'deliberationId'>;

export function scopesOverlap(a: Scope, b: Scope): boolean {
  if (a.petitionId && a.petitionId === b.petitionId || a.deliberationId && a.deliberationId === b.deliberationId) return true;
  const paths = (p: Scope) => p.targetPaths.map(x => x.replace(/\/+$/, '') + '/');
  const left = paths(a), right = paths(b);
  return !left.length || !right.length || left.some(x => right.some(y => x.startsWith(y) || y.startsWith(x)));
}

export function changedPaths(raw: unknown): string[] {
  const paths = safeJsonParse<unknown>(String(raw), null);
  return Array.isArray(paths) && paths.every(p => typeof p === 'string' && p.trim()) ? paths : [];
}

// Missing scope on old records is treated as a conflict. Reservations end
// on enactment, even if a post-enactment veto window is still open.
export function reviewsOnBase(storage: PolityStorage, guildId: string, base: string) {
  const rows = storage.polityDb.prepare(
    "SELECT proposal_id, changed_files_json FROM proposals WHERE guild_id=? AND base_commit=? AND candidate_commit IS NOT NULL " +
    "AND status IN ('review_pending','reviewed_approved','voting_window') ORDER BY created_at_ms, proposal_id",
  ).all(guildId, base) as { proposal_id: string; changed_files_json: string }[];
  return rows.map(row => {
    const id = row.proposal_id;
    const policy = storage.getLawKv<PolicyRecord>('governance', 'policy_record:' + guildId + ':' + id);
    return { proposalId: id, targetPaths: changedPaths(row.changed_files_json),
      deliberationId: policy?.discussionId, petitionId: policy?.petitionId };
  });
}

export function reviewUsingBase(storage: PolityStorage, guildId: string, base: string, scope?: Scope) {
  return reviewsOnBase(storage, guildId, base).find(r => !scope || scopesOverlap(scope, r))?.proposalId;
}
