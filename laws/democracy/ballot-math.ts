import type { DecisionAnswer, LawExecutionContext } from '../../constitution/types.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import type { WebPortalSyncApi } from '../society/web-portal/api.js';
import type { CandidateComparisonResult, CitizenEvaluationEntry, DeterministicSocialScore } from './api.js';

/**
 * Pure Deterministic Social-Choice Math & Zero-Cost Override Recalculation (`laws/democracy/ballot-math.ts`).
 * - Equal weight per citizen: v(u, Δ) ∈ [-2, +2] relative to Status Quo (0).
 * - Generalized majority: `Score(Δ) = Σ v(u, Δ) > 0`.
 */

export function clampDiscreteScore(value: number): -2 | -1 | 0 | 1 | 2 {
  const r = Math.round(value);
  return r <= -2 ? -2 : r === -1 ? -1 : r === 0 ? 0 : r === 1 ? 1 : 2;
}

export function clampContinuousScore(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(Math.max(-2, Math.min(2, value)) * 10_000) / 10_000;
}

/**
 * 2-tier citizen ballot weighting:
 * - Human-authored C(u) (`human`) and direct human overrides carry full `[-2, +2]` resolution.
 * - Auto-generated active-user C(u) (`auto_draft`) carry bounded `[-1, +1]` inference weight
 *   (scaled by 0.5) so AI inference reflects active community direction without steamrolling
 *   explicit human convictions.
 */
export function scaleScoreForSlotSource(
  rawScore: number,
  source: 'human' | 'auto_draft' | 'unknown',
): number {
  const clamped = clampContinuousScore(rawScore);
  if (source === 'auto_draft') {
    return Math.round(Math.max(-1, Math.min(1, clamped * 0.5)) * 10_000) / 10_000;
  }
  return clamped;
}

export function expectedScoreFromJevChoice(answer: DecisionAnswer | undefined): { score: number; reason: string } {
  const scoreMap: Record<string, number> = { s_m2: -2, s_m1: -1, s_0: 0, s_p1: 1, s_p2: 2 };
  if (!answer || answer.type !== 'choice') return { score: 0, reason: '未言及（中立）' };
  const probs = answer.probabilities ?? {};
  let totalProb = 0;
  let expected = 0;
  for (const [k, val] of Object.entries(scoreMap)) {
    const p = probs[k];
    if (typeof p === 'number' && Number.isFinite(p) && p > 0) {
      totalProb += p;
      expected += p * val;
    }
  }
  if (totalProb > 0.01) {
    const s = clampContinuousScore(expected / totalProb);
    return { score: s, reason: `Jev開票 (${answer.choice ?? 's_0'}, E=${s >= 0 ? `+${s}` : s})` };
  }
  const discrete = scoreMap[answer.choice ?? 's_0'] ?? 0;
  return { score: discrete, reason: `Jev開票 (${answer.choice ?? 's_0'})` };
}

export function aggregateSocialScores(
  entries: readonly CitizenEvaluationEntry[],
  options:
    | number
    | {
        readonly totalActiveCitizens?: number;
        readonly batchesExecuted?: number;
        readonly earlyStopped?: boolean;
        readonly consistencyChecksPassed?: boolean;
      } = {},
): DeterministicSocialScore {
  const opts = typeof options === 'number' ? { batchesExecuted: options } : options;
  const evaluatedCitizens = entries.length;
  const totalActiveCitizens = opts.totalActiveCitizens ?? evaluatedCitizens;
  const batchesExecuted = opts.batchesExecuted ?? 0;
  const earlyStopped = opts.earlyStopped ?? false;
  const consistencyChecksPassed = opts.consistencyChecksPassed ?? true;

  if (totalActiveCitizens === 0) {
    return {
      totalActiveCitizens: 0,
      evaluatedCitizens: 0,
      netScore: 0,
      meanScore: 0,
      supportCount: 0,
      opposeCount: 0,
      neutralCount: 0,
      severeHarmCount: 0,
      recommended: consistencyChecksPassed,
      earlyStopped: false,
      consistencyChecksPassed,
      batchesExecuted,
      entries: [],
    };
  }

  let sum = 0;
  let supportCount = 0;
  let opposeCount = 0;
  let neutralCount = 0;
  let severeHarmCount = 0;
  for (const e of entries) {
    const s = clampContinuousScore(e.score);
    sum += s;
    if (s > 0.15) supportCount += 1;
    else if (s < -0.15) opposeCount += 1;
    else neutralCount += 1;
    if (s <= -1.5) severeHarmCount += 1;
  }

  const netScore = Math.round(sum * 10_000) / 10_000;
  const meanScore = evaluatedCitizens > 0 ? Math.round((sum / evaluatedCitizens) * 10_000) / 10_000 : 0;
  const remaining = Math.max(0, totalActiveCitizens - evaluatedCitizens);
  const completeOrLocked = evaluatedCitizens >= totalActiveCitizens || (earlyStopped && netScore - 2 * remaining > 0);
  const recommended = consistencyChecksPassed && completeOrLocked && netScore > 0;

  return {
    totalActiveCitizens,
    evaluatedCitizens,
    netScore,
    meanScore,
    supportCount,
    opposeCount,
    neutralCount,
    severeHarmCount,
    recommended,
    earlyStopped,
    consistencyChecksPassed,
    batchesExecuted,
    entries,
  };
}

export function rankEvaluatedCandidates(
  evaluated: readonly {
    readonly candidateId: string;
    readonly title: string;
    readonly diffLines: number;
    readonly score: DeterministicSocialScore;
  }[],
): CandidateComparisonResult {
  const ranked = [...evaluated].sort((a, b) => {
    if (a.score.recommended !== b.score.recommended) return a.score.recommended ? -1 : 1;
    if (a.score.netScore !== b.score.netScore) return b.score.netScore - a.score.netScore;
    if (a.score.severeHarmCount !== b.score.severeHarmCount) return a.score.severeHarmCount - b.score.severeHarmCount;
    if (a.score.opposeCount !== b.score.opposeCount) return a.score.opposeCount - b.score.opposeCount;
    return a.diffLines - b.diffLines;
  });

  const best = ranked[0];
  const winnerId = best && best.score.recommended ? best.candidateId : null;
  const rationale = ranked
    .map(
      (r, idx) =>
        `#${idx + 1} ${r.title} (${r.candidateId}): Score=${r.score.netScore > 0 ? `+${r.score.netScore}` : r.score.netScore} (+${r.score.supportCount}/-${r.score.opposeCount}/=${r.score.neutralCount}), diff=${r.diffLines}行${r.candidateId === winnerId ? ' [採択]' : ''}`,
    )
    .join(' | ');

  return { winnerId, ranked, rationale };
}

const MUTABLE_BALLOT_STATUSES = new Set([
  'pending_review',
  'reviewed_approved',
  'voting_window',
  'awaiting_watchdog',
  'enacted_post_veto',
]);

/**
 * Zero-cost live recalculation of an OPEN proposal's persisted `social_score_json`
 * whenever a citizen submits an explicit Web/Discord score override during an open window.
 * Closed/finalized historical proposals remain immutable.
 */
export function recalculateProposalBallotFromOverrides(
  ctx: LawExecutionContext | null,
  storage: PolityStorage,
  guildId: string,
  proposalId: string,
  currentMemberIds?: ReadonlySet<string> | null,
): DeterministicSocialScore | null {
  const row = storage.polityDb
    .prepare(`SELECT * FROM proposals WHERE guild_id = ? AND proposal_id = ?`)
    .get(guildId, proposalId) as Record<string, unknown> | undefined;
  if (!row) return null;
  if (!MUTABLE_BALLOT_STATUSES.has(String(row.status))) return null;

  let prev: Partial<DeterministicSocialScore> = {};
  try {
    prev = JSON.parse(String(row.social_score_json || '{}')) as Partial<DeterministicSocialScore>;
  } catch {
    prev = {};
  }

  const memberFilter = currentMemberIds && currentMemberIds.size > 0 ? currentMemberIds : null;
  const entryMap = new Map<string, CitizenEvaluationEntry>();
  if (Array.isArray(prev.entries)) {
    for (const e of prev.entries) {
      if (e && typeof e.userId === 'string') {
        if (memberFilter && !memberFilter.has(e.userId)) continue;
        entryMap.set(e.userId, {
          userId: e.userId,
          score: clampContinuousScore(Number(e.score ?? 0)),
          reason: String(e.reason ?? ''),
          overriddenByHuman: Boolean(e.overriddenByHuman),
        });
      }
    }
  }

  const overrideRows = storage.polityDb
    .prepare(`SELECT user_id, score, reason FROM citizen_overrides WHERE guild_id = ? AND proposal_id = ?`)
    .all(guildId, proposalId) as Array<{ user_id: string; score: number; reason: string }>;
  for (const ovr of overrideRows) {
    if (memberFilter && !memberFilter.has(ovr.user_id)) continue;
    entryMap.set(ovr.user_id, {
      userId: ovr.user_id,
      score: clampContinuousScore(ovr.score),
      reason: ovr.reason || '本人による直接評価上書き',
      overriddenByHuman: true,
    });
  }

  const ordered = [...entryMap.values()].sort((a, b) => a.userId.localeCompare(b.userId));
  const totalActiveCitizens = Math.max(Number(prev.totalActiveCitizens ?? 0), ordered.length);
  const updated = aggregateSocialScores(ordered, {
    totalActiveCitizens,
    batchesExecuted: Number(prev.batchesExecuted ?? 0),
    earlyStopped: Boolean(prev.earlyStopped),
    consistencyChecksPassed: prev.consistencyChecksPassed !== false,
  });

  storage.polityDb
    .prepare(`UPDATE proposals SET social_score_json = ? WHERE guild_id = ? AND proposal_id = ?`)
    .run(JSON.stringify(updated), guildId, proposalId);

  const portal = ctx?.services.get<WebPortalSyncApi>('society/web-portal');
  if (portal?.isConfigured()) {
    void portal
      .syncProposal({
        guildId,
        proposalId,
        tier: String(row.tier),
        status: String(row.status),
        title: String(row.title),
        summary: String(row.summary),
        baseCommit: String(row.base_commit),
        candidateCommit: row.candidate_commit ? String(row.candidate_commit) : null,
        diffText: String(row.diff_text),
        changedFiles: JSON.parse(String(row.changed_files_json || '[]')),
        testPassed: Number(row.test_passed) === 1,
        testSummary: String(row.test_summary),
        courtApproved: Number(row.court_approved) === 1,
        courtNotes: String(row.court_notes),
        socialScore: updated,
        createdAtMs: Number(row.created_at_ms),
      })
      .catch(() => {});
  }

  return updated;
}
