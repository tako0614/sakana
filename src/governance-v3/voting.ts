import { ORDINARY_ROLE_SANCTIONS, SERIOUS_SANCTIONS, type BillRecord, type RestrictionDelta, type SanctionKind, type StatuteRecord, type StatuteSpec } from './types.js';

/**
 * Exact Bayesian posterior probability P(p > 0.5 | A approvals, V vetoes)
 * starting from an uninformative uniform prior Beta(1, 1) (unvoted = unknown, never assumed consent).
 *
 * Uses the exact identity for integer Beta(A+1, V+1):
 *   P(Beta(A+1, V+1) > 0.5) = 2^{-(A+V+1)} * sum_{k=0}^{A} C(A+V+1, k)
 * Computed via log-space binomial terms so it never overflows even for large rosters.
 */
export function betaMajorityProb(approvals: number, vetoes: number): number {
  const a = Math.max(0, Math.floor(approvals));
  const v = Math.max(0, Math.floor(vetoes));
  const n = a + v + 1;
  // Exact symmetry shortcut when tied
  if (a === v) return 0.5;

  // Log-factorial table up to n
  const logFact = new Float64Array(n + 1);
  for (let i = 2; i <= n; i++) {
    logFact[i] = logFact[i - 1]! + Math.log(i);
  }
  const nLog2 = n * Math.LN2;
  let prob = 0;
  for (let k = 0; k <= a; k++) {
    const logTerm = logFact[n]! - logFact[k]! - logFact[n - k]! - nLog2;
    prob += Math.exp(logTerm);
  }
  return Math.max(0, Math.min(1, prob));
}

function sanctionTier(kind: SanctionKind): 0 | 1 | 2 | 3 {
  if (SERIOUS_SANCTIONS.has(kind)) return 3;
  if (kind === 'timeout' || ORDINARY_ROLE_SANCTIONS.has(kind)) return 2;
  return 1;
}

function maxOffenseTier(spec: StatuteSpec | null): 0 | 1 | 2 | 3 {
  if (!spec?.offense?.sanctions.length) return 0;
  let tier: 0 | 1 | 2 | 3 = 0;
  for (const s of spec.offense.sanctions) {
    const t = sanctionTier(s.kind);
    if (t > tier) tier = t;
  }
  if (spec.offense.emergencyDelete && tier < 2) tier = 2;
  return tier;
}

const CONFIDENCE_BY_DELTA: Record<0 | 1 | 2 | 3, number> = {
  0: 0.5, // No added restriction (guidance / relaxation / repeal of penal rule) -> A >= V
  1: 0.75, // Light restriction (reprimand / message delete) -> e.g. 1-0 (75%), 3-1 (81.25%)
  2: 0.85, // Moderate restriction (timeout / capability role / emergencyDelete) -> e.g. 2-0 (87.5%), 4-1 (89.1%)
  3: 0.93, // Serious restriction (prison / life) -> e.g. 3-0 (93.75%), 5-1 (93.75%)
};

/**
 * Deterministically compute how much a bill narrows members' freedom of action (RestrictionDelta).
 * Inspects actual rule differences (new offenses, heavier measures, removed exceptions, broadened scope,
 * or repealing a rights-protecting non-penal rule) rather than relying on the bill's title.
 */
export function computeRestrictionDelta(
  kind: BillRecord['kind'],
  targetStatute: StatuteRecord | null,
  proposedSpec: StatuteSpec | null,
): RestrictionDelta {
  const reasons: string[] = [];

  if (kind === 'repeal') {
    if (targetStatute && !targetStatute.spec.offense) {
      reasons.push('権利・保護規定の廃止');
      return { level: 1, requiredConfidence: CONFIDENCE_BY_DELTA[1], reasons };
    }
    reasons.push('既存制限の廃止（余地拡大）');
    return { level: 0, requiredConfidence: CONFIDENCE_BY_DELTA[0], reasons };
  }

  const newTier = maxOffenseTier(proposedSpec);
  if (kind === 'enact' || !targetStatute) {
    if (newTier === 0) {
      reasons.push('制限規定を含まない案内・権利規定');
    } else if (newTier === 1) {
      reasons.push('軽微な措置（注意・投稿削除）を伴う新規規約');
    } else if (newTier === 2) {
      reasons.push('タイムアウト・機能制限または緊急保全削除を伴う新規規約');
    } else {
      reasons.push('重大な利用制限（期間限定・無期限）を伴う新規規約');
    }
    return { level: newTier, requiredConfidence: CONFIDENCE_BY_DELTA[newTier], reasons };
  }

  // Amendment diff against targetStatute
  const oldSpec = targetStatute.spec;
  const oldTier = maxOffenseTier(oldSpec);
  let level: 0 | 1 | 2 | 3 = 0;

  if (newTier > oldTier) {
    level = newTier;
    reasons.push(`措置水準の引き上げ（水準 ${oldTier} → ${newTier}）`);
  }
  const oldOff = oldSpec.offense;
  const newOff = proposedSpec?.offense ?? null;
  if (oldOff && newOff) {
    if (!oldOff.emergencyDelete && newOff.emergencyDelete) {
      level = Math.max(level, 2) as 0 | 1 | 2 | 3;
      reasons.push('緊急保全削除の追加');
    }
    if (!oldOff.deleteOnViolation && newOff.deleteOnViolation) {
      level = Math.max(level, 1) as 0 | 1 | 2 | 3;
      reasons.push('違反確定時の投稿削除併用の追加');
    }
    if (newOff.exceptions.length < oldOff.exceptions.length) {
      level = Math.max(level, Math.max(1, newTier)) as 0 | 1 | 2 | 3;
      reasons.push('保護例外の縮小');
    }
    const oldScope = oldOff.scopeChannelIds?.length ?? 0;
    const newScope = newOff.scopeChannelIds?.length ?? 0;
    if (oldScope > 0 && (newScope === 0 || newScope > oldScope)) {
      level = Math.max(level, Math.max(1, newTier)) as 0 | 1 | 2 | 3;
      reasons.push('適用チャンネル範囲の拡大');
    }
    // Check if any existing timed sanction duration increased
    const oldDurByKind = new Map(oldOff.sanctions.map((s) => [s.kind, s.durationSeconds ?? 0]));
    for (const s of newOff.sanctions) {
      const prevDur = oldDurByKind.get(s.kind);
      if (prevDur === undefined || (s.durationSeconds ?? 0) > prevDur) {
        const t = sanctionTier(s.kind);
        if (t > level) level = t;
        reasons.push(`措置「${s.kind}」の追加・期間延長`);
      }
    }
  } else if (!oldOff && newOff) {
    level = newTier;
    reasons.push('非処罰規定への措置追加');
  }

  if (level === 0) {
    reasons.push('制限を増やさない明確化・緩和・例外拡充');
  }
  return { level, requiredConfidence: CONFIDENCE_BY_DELTA[level], reasons };
}

export function evaluateBallotConfidence(
  approvals: number,
  vetoes: number,
  delta: RestrictionDelta,
): { passed: boolean; confidence: number; required: number; delta: RestrictionDelta } {
  const confidence = betaMajorityProb(approvals, vetoes);
  const passed = confidence + 1e-9 >= delta.requiredConfidence;
  return { passed, confidence, required: delta.requiredConfidence, delta };
}
