import type { DecisionAnswer } from '../../constitution/types.js';
import type { CitizenEvaluationEntry, DeterministicSocialScore } from './api.js';

/**
 * Pure Deterministic Social-Choice Math (`laws/democracy/ballot-math.ts`).
 * - Per-citizen evaluation: either `relevant = false` (abstention, excluded from denominator)
 *   or `approvalPct ∈ [0, 100]` (`0%` = full oppose, `50%` = neutral, `100%` = full support).
 * - Equal ballot weight: every active citizen (auto or manual) has equal weight 1.0 (1 person = 1 vote).
 * - Generalized majority: approval rate `> 50%` (strictly `weightedMargin > 0` and `relevantWeight > 0`).
 */

export function clampApprovalPct(value: number): number {
  if (!Number.isFinite(value)) return 50;
  return Math.round(Math.max(0, Math.min(100, value)) * 10) / 10;
}

export function weightForSlotSource(source: 'human' | 'auto_draft' | 'unknown'): number {
  return source === 'unknown' ? 0 : 1;
}

export function approvalFromJevChoice(
  answer: DecisionAnswer | undefined,
): {
  readonly relevant: boolean;
  readonly approvalPct: number | null;
  readonly weight: number;
  readonly reason: string;
} {
  if (!answer) {
    return { relevant: false, approvalPct: null, weight: 0, reason: '無関係（棄権）' };
  }
  if (answer.type === 'noul') {
    const p = typeof answer.noul === 'number' && Number.isFinite(answer.noul) ? Math.max(0, Math.min(1, answer.noul)) : 0.5;
    const pct = clampApprovalPct(p * 100);
    return { relevant: true, approvalPct: pct, weight: 1, reason: `マイ方針との適合度 ${pct}%` };
  }
  if (answer.type !== 'choice') {
    return { relevant: false, approvalPct: null, weight: 0, reason: '無関係（棄権）' };
  }
  const probs = answer.probabilities ?? {};
  const pSupport = typeof probs.support === 'number' && Number.isFinite(probs.support) && probs.support > 0 ? probs.support : 0;
  const pOppose = typeof probs.oppose === 'number' && Number.isFinite(probs.oppose) && probs.oppose > 0 ? probs.oppose : 0;
  const pIrr = typeof probs.irrelevant === 'number' && Number.isFinite(probs.irrelevant) && probs.irrelevant > 0 ? probs.irrelevant : 0;
  const totalProb = pSupport + pOppose + pIrr;

  // Design X (Continuous 3-Way Probability, ZERO hard abstention cliff):
  // Let w(u) = (p_sup + p_opp) / total and a(u) = 100 * p_sup / (p_sup + p_opp).
  // Then Σ w(u)*(a(u) - 50) = 50 * Σ (p_sup - p_opp) and
  // approvalRatePct = 100 * Σ p_sup / Σ (p_sup + p_opp) — exact continuous probability ratio!
  if (totalProb > 1e-6) {
    const normSup = pSupport / totalProb;
    const normOpp = pOppose / totalProb;
    const normIrr = pIrr / totalProb;
    const relWeight = normSup + normOpp;
    if (relWeight < 1e-4) {
      return { relevant: false, approvalPct: null, weight: 0, reason: 'マイ方針と無関係（棄権）' };
    }
    const pct = clampApprovalPct((100 * normSup) / relWeight);
    const roundedWeight = Math.round(relWeight * 10_000) / 10_000;
    const relPct = Math.round(relWeight * 100);
    const supPct = Math.round(normSup * 100);
    const oppPct = Math.round(normOpp * 100);
    const irrPct = Math.round(normIrr * 100);
    const reason =
      relWeight < 0.2
        ? `マイ方針との関わりが薄い判定（関連度 ${relPct}%）`
        : `マイ方針との関連度 ${relPct}%（賛成 ${supPct}%・反対 ${oppPct}%・無関係 ${irrPct}%）`;
    return {
      relevant: true,
      approvalPct: pct,
      weight: roundedWeight,
      reason,
    };
  }

  if (answer.choice === 'support') return { relevant: true, approvalPct: 100, weight: 1, reason: '賛成（100%）' };
  if (answer.choice === 'oppose') return { relevant: true, approvalPct: 0, weight: 1, reason: '反対（0%）' };
  return { relevant: false, approvalPct: null, weight: 0, reason: '無関係（棄権）' };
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
        readonly impactBrief?: string;
      } = {},
): DeterministicSocialScore {
  const opts = typeof options === 'number' ? { batchesExecuted: options } : options;
  const evaluatedCitizens = entries.length;
  const totalActiveCitizens = opts.totalActiveCitizens ?? evaluatedCitizens;
  const batchesExecuted = opts.batchesExecuted ?? 0;
  const earlyStopped = opts.earlyStopped ?? false;
  const consistencyChecksPassed = opts.consistencyChecksPassed ?? true;
  const impactBrief = typeof opts.impactBrief === 'string' && opts.impactBrief.trim() ? opts.impactBrief.trim() : undefined;

  if (totalActiveCitizens === 0) {
    return {
      totalActiveCitizens: 0,
      evaluatedCitizens: 0,
      approvalRatePct: 100,
      relevantCount: 0,
      supportCount: 0,
      opposeCount: 0,
      neutralCount: 0,
      abstainCount: 0,
      strongOpposeCount: 0,
      relevantWeight: 0,
      weightedMargin: 0,
      recommended: consistencyChecksPassed,
      earlyStopped: false,
      consistencyChecksPassed,
      batchesExecuted,
      ...(impactBrief ? { impactBrief } : {}),
      entries: [],
    };
  }

  let relevantCount = 0;
  let supportCount = 0;
  let opposeCount = 0;
  let neutralCount = 0;
  let abstainCount = 0;
  let strongOpposeCount = 0;
  let relevantWeight = 0;
  let weightedMargin = 0;

  for (const e of entries) {
    const w = typeof e.weight === 'number' && Number.isFinite(e.weight) && e.weight > 0 ? e.weight : 0;
    if (!e.relevant || e.approvalPct === null || !Number.isFinite(e.approvalPct) || w <= 0) {
      abstainCount += 1;
      continue;
    }
    const pct = clampApprovalPct(e.approvalPct);
    relevantCount += 1;
    relevantWeight += w;
    weightedMargin += w * (pct - 50);
    // Display categorization: citizens with tiny continuous relevance weight (< 0.20, i.e. > 80% irrelevant)
    // still contribute their exact continuous probability to `approvalRatePct` / `weightedMargin`,
    // while displaying honestly in `abstainCount` rather than inflating visible support/oppose headcounts.
    if (w < 0.2) {
      abstainCount += 1;
    } else if (pct > 50) {
      supportCount += 1;
    } else if (pct < 50) {
      opposeCount += 1;
    } else {
      neutralCount += 1;
    }
    if (w >= 0.2 && pct <= 15) strongOpposeCount += 1;
  }

  const roundedWeight = Math.round(relevantWeight * 10_000) / 10_000;
  const roundedMargin = Math.round(weightedMargin * 10_000) / 10_000;
  let approvalRatePct = 50;
  if (roundedWeight > 0) {
    const rawPct = clampApprovalPct(50 + roundedMargin / roundedWeight);
    approvalRatePct =
      roundedMargin > 0 ? Math.max(50.1, rawPct) : roundedMargin < 0 ? Math.min(49.9, rawPct) : 50;
  }

  const remaining = Math.max(0, totalActiveCitizens - evaluatedCitizens);
  const completeOrLocked = evaluatedCitizens >= totalActiveCitizens || (earlyStopped && roundedMargin - 50 * remaining > 0);
  const recommended = consistencyChecksPassed && completeOrLocked && roundedWeight > 0 && roundedMargin > 0 && approvalRatePct > 50;

  return {
    totalActiveCitizens,
    evaluatedCitizens,
    approvalRatePct,
    relevantCount,
    supportCount,
    opposeCount,
    neutralCount,
    abstainCount,
    strongOpposeCount,
    relevantWeight: roundedWeight,
    weightedMargin: roundedMargin,
    recommended,
    earlyStopped,
    consistencyChecksPassed,
    batchesExecuted,
    ...(impactBrief ? { impactBrief } : {}),
    entries,
  };
}
