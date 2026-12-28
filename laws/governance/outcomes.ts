import { MAX_STORED_PETITIONS } from './court-intake.js';
import type { PolityStorage } from '../../host/physics/storage.js';

const WINDOW_MS = 14 * 24 * 60 * 60_000;
const MAX_PROPOSALS = 6;
const MAX_AGE_MS = 180 * 24 * 60 * 60_000;

interface ProposalOutcomeRow {
  proposal_id: string;
  title: string;
  status: string;
  candidate_commit: string | null;
  enacted_at_ms: number | null;
  resolved_at_ms: number | null;
}

interface Counts {
  cases: number | null;
  judgments: number | null;
  petitions: number | null;
}

export interface PolicyOutcome {
  readonly id: string;
  readonly title: string;
  readonly outcome: 'enacted' | 'rolled_back';
  readonly status: 'finalized' | 'enacted_post_veto' | 'rolled_back' | 'boot_rollback';
  readonly commit: string;
  readonly timeMs: number;
  readonly windowDaysEachSide: 14;
  readonly causalClaim: false;
  readonly evidence: 'observed' | 'wait' | 'insufficient' | 'unavailable';
  readonly reason: string | null;
  readonly before: Counts | null;
  readonly after: Counts | null;
}

export interface PolicyOutcomeUnavailable {
  readonly availability: 'unavailable';
  readonly reason: string;
}

export type PolicyOutcomeResult = PolicyOutcome | PolicyOutcomeUnavailable;

function safeTitle(value: unknown): string {
  return String(value ?? '').replace(/\d{15,22}/g, '…').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
}

function countPetitions(storage: PolityStorage, guildId: string, fromMs: number, toMs: number): number | null {
  const records = storage.getLawKv<unknown>('governance', `court_petitions:${guildId}`);
  if (!Array.isArray(records)) return null;
  // The intake registry retains only a bounded suffix. A missing prefix
  // cannot be treated as evidence of no petitions in an earlier period.
  if (records.length >= MAX_STORED_PETITIONS &&
      !records.some(item => item?.guildId === guildId && Number(item.createdAtMs) < fromMs)) return null;
  return records.reduce((count, item) => {
    if (!item || typeof item !== 'object' || item.privateAssessment || String(item.petitionId ?? '').startsWith('petition-ac-')) return count;
    if ('guildId' in item && item.guildId !== guildId) return count;
    const createdAtMs = Number((item as { createdAtMs?: unknown }).createdAtMs);
    return Number.isFinite(createdAtMs) && createdAtMs >= fromMs && createdAtMs < toMs ? count + 1 : count;
  }, 0);
}

function countsInWindow(storage: PolityStorage, guildId: string, fromMs: number, toMs: number): Counts {
  const row = storage.polityDb.prepare(`
    SELECT COUNT(*) AS cases,
      SUM(CASE WHEN verdict_json IS NOT NULL AND status IN ('sanctioned','acquitted','revoked') THEN 1 ELSE 0 END) AS judgments
    FROM law_cases
    WHERE guild_id = ? AND created_at_ms >= ? AND created_at_ms < ?
  `).get(guildId, fromMs, toMs) as { cases?: number; judgments?: number };
  return {
    cases: Number(row.cases ?? 0),
    judgments: Number(row.judgments ?? 0),
    petitions: countPetitions(storage, guildId, fromMs, toMs),
  };
}

/**
 * Returns a bounded array of anonymized observations. Each event
 * compares equal 14-day windows around its recorded enactment or rollback time.
 * Counts are descriptive only and do not establish causation.
 */
export function collectPolicyOutcomes(storage: PolityStorage, guildId: string, nowMs: number, proposalId?: string): PolicyOutcomeResult[] {
  let proposals: ProposalOutcomeRow[];
  try {
    proposals = storage.polityDb.prepare(`
      SELECT proposal_id, title, status, candidate_commit, enacted_at_ms, resolved_at_ms
      FROM proposals
      WHERE guild_id = ? AND (? IS NULL OR proposal_id = ?) AND status IN ('finalized','enacted_post_veto','rolled_back','boot_rollback')
      ORDER BY CASE WHEN status IN ('rolled_back','boot_rollback') THEN resolved_at_ms ELSE enacted_at_ms END DESC, proposal_id DESC
      LIMIT ?
    `).all(guildId, proposalId ?? null, proposalId ?? null, MAX_PROPOSALS) as ProposalOutcomeRow[];
  } catch {
    return [{ availability: 'unavailable', reason: 'proposal_or_outcome_schema_unavailable' }];
  }

  return proposals.flatMap((proposal): PolicyOutcome[] => {
    const rolledBack = proposal.status === 'rolled_back' || proposal.status === 'boot_rollback';
    const eventTimeMs = Number(rolledBack ? proposal.resolved_at_ms : proposal.enacted_at_ms);
    const commit = typeof proposal.candidate_commit === 'string' && /^[a-f\d]{7,64}$/i.test(proposal.candidate_commit)
      ? proposal.candidate_commit : null;
    // Status alone is not proof: require the corresponding recorded event time and commit.
    if (!commit || !Number.isFinite(eventTimeMs) || eventTimeMs <= 0) return [];
    const base = {
      id: String(proposal.proposal_id).slice(0, 100),
      title: safeTitle(proposal.title),
      outcome: (rolledBack ? 'rolled_back' : 'enacted') as PolicyOutcome['outcome'],
      status: proposal.status as PolicyOutcome['status'],
      commit,
      timeMs: eventTimeMs,
      windowDaysEachSide: 14 as const,
      causalClaim: false as const,
    };

    if (base.timeMs > nowMs || nowMs - base.timeMs > MAX_AGE_MS) {
      return [{ ...base, evidence: 'insufficient', reason: 'event_time_outside_observation_range', before: null, after: null }];
    }
    const beforeFrom = base.timeMs - WINDOW_MS;
    const afterTo = base.timeMs + WINDOW_MS;
    if (nowMs < afterTo) {
      return [{ ...base, evidence: 'wait', reason: 'post_event_window_incomplete', before: null, after: null }];
    }
    try {
      const before = countsInWindow(storage, guildId, beforeFrom, base.timeMs);
      const after = countsInWindow(storage, guildId, base.timeMs, afterTo);
      if (before.petitions === null || after.petitions === null) {
        return [{ ...base, evidence: 'unavailable', reason: 'petition_history_unavailable', before, after }];
      }
      // A judgment is a subset of cases, not an additional incident.
      const evidence: PolicyOutcome['evidence'] = (before.cases ?? 0) + (after.cases ?? 0) + before.petitions + after.petitions >= 3
        ? 'observed' : 'insufficient';
      return [{ ...base, evidence, reason: evidence === 'observed' ? null : 'too_few_recorded_events', before, after }];
    } catch {
      return [{ ...base, evidence: 'unavailable', reason: 'outcome_schema_unavailable', before: null, after: null }];
    }
  });
}
