const LEGACY_SCORE_FIELDS = ['relevantWeight', 'supportCount', 'opposeCount', 'neutralCount', 'abstainCount'] as const;

export function currentApprovalRate(score: Record<string, unknown>): number | null {
  if (score.decision === 'incomplete') return null;
  if (score.totalActiveCitizens === 0 || score.consistencyChecksPassed === false) return null;
  if (LEGACY_SCORE_FIELDS.some((key) => key in score)) return null;
  const pct = score.approvalRatePct;
  return typeof pct === 'number' && Number.isFinite(pct) && pct >= 0 && pct <= 100 ? pct : null;
}

export function formatAggregateApproval(score: Record<string, unknown>): string | null {
  if (score.totalActiveCitizens === 0) return '対象者なし';
  if (score.decision === 'incomplete') return '評価未完了・再試行可能';
  if (currentApprovalRate(score) !== null) {
    return [`平均適合度 ${score.approvalRatePct}%`, stabilityText(score)].filter(Boolean).join(' ・ ');
  }
  const hasLegacyScore = LEGACY_SCORE_FIELDS.some((key) => key in score);
  return hasLegacyScore || typeof score.approvalRatePct === 'number' || score.consistencyChecksPassed === false
    ? '過去の評価は利用できません'
    : null;
}

export function publicPolicyRationale(value: unknown): Record<string, string> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const fields = ['issue', 'currentState', 'proposedChange', 'expectedBurden', 'observableResult'] as const;
  const result: Record<string, string> = {};
  for (const key of fields) {
    const item = raw[key];
    if (typeof item === 'string' && item.trim()) result[key] = item.trim().slice(0, 500);
  }
  return Object.keys(result).length ? result : null;
}

export function stabilityText(score: Record<string, unknown>): string {
  const mode = (score.assessment as { stabilityMode?: string } | undefined)?.stabilityMode ?? score.stabilityMode;
  const totals = score.stability as { count: number; lowerTenths: number; neutralizedTenths: number } | undefined;
  if (!totals || !Number.isSafeInteger(totals.count) || totals.count <= 0 ||
      (mode !== 'paired' && mode !== 'paired_single')) return '';
  const pct = (n: number) => Number((n / (10 * totals.count)).toFixed(Math.max(2, Math.ceil(Math.log10(totals.count)) + 1)));
  if (![totals.lowerTenths, totals.neutralizedTenths].every(n =>
    Number.isSafeInteger(n) && n >= 0 && n <= totals.count * 1000)) return '';
  const lower = `二通りの低い方の平均 ${pct(totals.lowerTenths)}%`;
  return mode === 'paired_single' ? lower + ` ・ 最大の寄与を中立にした平均 ${pct(totals.neutralizedTenths)}%` : lower;
}

// Only aggregate display fields cross the public sync boundary. Personal entries,
// turnout counts, and unrecognized fields remain in the local proposal record.
export function publicBallot(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object') return {};
  const raw = value as Record<string, unknown>;
  const summary: Record<string, unknown> = {};
  const pct = currentApprovalRate(raw);
  if (pct !== null) summary.approvalRatePct = pct;
  if (typeof raw.consistencyChecksPassed === 'boolean') summary.consistencyChecksPassed = raw.consistencyChecksPassed;
  if (typeof raw.impactBrief === 'string') summary.impactBrief = raw.impactBrief.slice(0, 1200);
  if (typeof raw.decision === 'string' && ['pass', 'reject', 'hold', 'incomplete'].includes(raw.decision)) summary.decision = raw.decision;
  const mode = (raw.assessment as { stabilityMode?: string } | undefined)?.stabilityMode ?? raw.stabilityMode;
  if (mode === 'paired' || mode === 'paired_single') summary.stabilityMode = mode;
  const stability = raw.stability;
  if (stability && typeof stability === 'object' && !Array.isArray(stability)) {
    const totals = stability as Record<string, unknown>;
    const safeTotals: Record<string, number> = {};
    for (const key of ['count', 'aTenths', 'lowerTenths', 'neutralizedTenths'] as const) {
      if (typeof totals[key] === 'number' && Number.isFinite(totals[key])) safeTotals[key] = totals[key] as number;
    }
    if (Object.keys(safeTotals).length) summary.stability = safeTotals;
  }
  const rationale = publicPolicyRationale(raw.policyRationale);
  if (rationale) summary.policyRationale = rationale;
  return summary;
}
