import type { PolityEnv } from './security.ts';
import type { ProposalRow } from './views/shared.ts';
import { APPEAL_WINDOW_MS } from './case-submission.ts';

// An active proposal may still be in review. Only a real voting window has a control.
export function acceptsObserverVote(proposal: Pick<ProposalRow, 'status' | 'window_ends_at_ms'>, now: number) {
  const status = proposal.status.toLowerCase();
  return (status === 'voting_window' || status === 'enacted_post_veto') &&
    (proposal.window_ends_at_ms == null || proposal.window_ends_at_ms > now);
}

// Also used by the court list, so a time-sensitive case cannot fall behind history.
export const CASE_ORDER = `
  CASE
    WHEN status = 'awaiting_defense' AND COALESCE(TRIM(defense_text), '') = '' THEN 0
    WHEN status = 'sanctioned' AND COALESCE(TRIM(defense_text), '') = ''
      AND (created_at_ms >= ?3 OR active_sanction_expires_at_ms = 0) THEN 1
    WHEN status = 'adjudicating' THEN 2
    ELSE 3
  END,
  CASE WHEN status = 'awaiting_defense' THEN COALESCE(defense_deadline_ms, created_at_ms) END,
  updated_at_ms DESC`;

export interface Participation {
  case_id: string | null;
  status: string | null;
  defense_deadline_ms: number | null;
}

// Only return the public court-case shortcut. Personal voting profiles are not read by Web.
export async function loadParticipation(env: PolityEnv, guildId: string, userId: string, now: number) {
  return env.LAWS.prepare(`
    SELECT c.case_id, c.status, c.defense_deadline_ms
    FROM (SELECT 1) AS anchor
    LEFT JOIN (
      SELECT case_id, status, defense_deadline_ms FROM polity_police_cases
      WHERE guild_id = ?1 AND target_user_id = ?2 AND COALESCE(TRIM(defense_text), '') = ''
        AND (status = 'awaiting_defense' OR
             (status = 'sanctioned' AND (created_at_ms >= ?3 OR active_sanction_expires_at_ms = 0)))
      ORDER BY ${CASE_ORDER} LIMIT 1
    ) AS c ON 1 = 1
  `).bind(guildId, userId, now - APPEAL_WINDOW_MS).first<Participation>();
}
