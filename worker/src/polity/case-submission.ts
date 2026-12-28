import type { PoliceCaseRow } from './views/shared.ts';

export type SubmissionCase = Pick<PoliceCaseRow,
  'status' | 'defense_text' | 'created_at_ms' | 'active_sanction_expires_at_ms' | 'updated_at_ms'>;

export const APPEAL_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

// The host accepts a defense until the trial actually starts, including during deadline processing.
export function caseSubmission(c: SubmissionCase, now: number) {
  if (c.defense_text?.trim()) return null;
  if (c.status === 'awaiting_defense') return { kind: 'defense' } as const;
  if (c.status !== 'sanctioned') return null;
  const deadline = c.active_sanction_expires_at_ms === 0 ? null : c.created_at_ms + APPEAL_WINDOW_MS;
  if (deadline !== null && now > deadline) return null;
  return { kind: 'appeal', deadline } as const;
}
