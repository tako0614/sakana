/**
 * Canonical Proposal Lifecycle State Machine (`constitution/proposal-state.ts`).
 *
 * SINGLE SOURCE OF TRUTH shared across Governance (`laws/governance`),
 * Democracy (`laws/democracy`), and Cloudflare Worker (`worker/src/polity`).
 * ZERO Node built-in or external imports so it runs identically in Node and Workers.
 */

export const OPEN_PROPOSAL_STATUSES_LIST = [
  'proposed',
  'reviewed_approved',
  'voting_window',
  'enacted_post_veto',
  'awaiting_watchdog',
] as const;

export const PRE_VOTE_REJECTED_STATUSES_LIST = [
  'sandbox_failed',
  'court_rejected',
  'ballot_rejected',
  'forbidden',
  'stale_conflict',
] as const;

export const CLOSED_PROPOSAL_STATUSES_LIST = [
  'enacted',
  'finalized',
  'rejected',
  'rolled_back',
  'boot_rollback',
  ...PRE_VOTE_REJECTED_STATUSES_LIST,
  'expired',
  'failed',
] as const;

export const ALL_PROPOSAL_STATUSES_LIST = [
  ...OPEN_PROPOSAL_STATUSES_LIST,
  ...CLOSED_PROPOSAL_STATUSES_LIST,
  'rollback_conflict',
] as const;

export type ProposalStatus = (typeof ALL_PROPOSAL_STATUSES_LIST)[number];

export const OPEN_PROPOSAL_STATUSES: ReadonlySet<string> = new Set(OPEN_PROPOSAL_STATUSES_LIST);
export const CLOSED_PROPOSAL_STATUSES: ReadonlySet<string> = new Set(CLOSED_PROPOSAL_STATUSES_LIST);
export const PRE_VOTE_REJECTED_STATUSES: ReadonlySet<string> = new Set(PRE_VOTE_REJECTED_STATUSES_LIST);

/** Statuses where a citizen ballot override may still update live `social_score_json`. */
export const MUTABLE_BALLOT_STATUSES: ReadonlySet<string> = new Set([
  'proposed',
  'pending_review',
  'reviewed_approved',
  'voting_window',
  'enacted_post_veto',
  'awaiting_watchdog',
]);

export function isProposalOpen(status: string): boolean {
  return OPEN_PROPOSAL_STATUSES.has(String(status || '').toLowerCase());
}

export function isProposalClosed(status: string): boolean {
  return CLOSED_PROPOSAL_STATUSES.has(String(status || '').toLowerCase());
}

export function isProposalActive(status: string): boolean {
  return !isProposalClosed(status);
}

export function isPreVoteRejected(status: string): boolean {
  return PRE_VOTE_REJECTED_STATUSES.has(String(status || '').toLowerCase());
}
