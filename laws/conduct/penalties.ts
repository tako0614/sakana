export type Severity = 'low' | 'medium' | 'high';
interface Band {
  readonly first: number;
  readonly repeat: number;
  readonly persistent: number;
  readonly firstLimit: number;
  readonly repeatLimit: number;
}
interface Penalty {
  readonly guidance: string;
  readonly bands: Record<Severity, Band>;
  readonly japanLawVerifyRequired: boolean;
  readonly exceptional?: { readonly when: string; readonly days: number; readonly indefiniteWhen?: string };
}
export const REPEAT_DAYS = 30;
export const REPEAT_WINDOW_MS = REPEAT_DAYS * 86400_000;

function duration(minutes: number): string {
  if (!minutes) return '注意のみ';
  return minutes % 60 ? minutes + '分' : minutes / 60 + '時間';
}
const levels = [['low', '軽微'], ['medium', '通常'], ['high', '重大']] as const;

export function definePenalty(policy: Penalty) {
  return {
    ...policy,
    get firstLimitMinutes(): number { return Math.max(...levels.map(([level]) => this.bands[level].firstLimit)); },
    get maxFiniteMinutes(): number { return Math.max(...levels.map(([level]) => this.bands[level].repeatLimit)); },
    get exceptionalDays(): number | undefined { return this.exceptional?.days; },
    get indefiniteEligible(): boolean { return Boolean(this.exceptional?.indefiniteWhen); },
    get firstOffense(): string {
      if (!this.firstLimitMinutes) return this.guidance;
      const lines = levels.map(([level, label]) => {
        const b = this.bands[level];
        return `${label}　${duration(b.first)}（上限${duration(b.firstLimit)}）`;
      });
      return [this.guidance, ...lines].join('\n');
    },
    get severeOrRepeat(): string {
      const lines = levels.map(([level, label]) => {
        const b = this.bands[level];
        return `${label}　${duration(b.repeat)} → ${duration(b.persistent)}（上限${duration(b.repeatLimit)}）`;
      });
      const extra = this.exceptional;
      return [
        `直近${REPEAT_DAYS}日に同じ条文で違反が確定した場合の目安（2回目 → 3回目以降）`,
        ...lines,
        extra ? `重大な例外　${extra.when}。対象投稿と危険が続く根拠を確認し、通常の上限で防げない場合は最長${extra.days}日。` : '',
        extra?.indefiniteWhen ? `終身隔離　${extra.indefiniteWhen}。期限付きでは防げない理由を判決に示します。` : '終身隔離はできません。',
      ].filter(Boolean).join('\n');
    },
  };
}
export type StatuteSanctionGuideline = ReturnType<typeof definePenalty>;

export function penaltyPlan(policy: StatuteSanctionGuideline, severity: Severity, count: number) {
  const prior = Math.max(0, Math.floor(count));
  const band = policy.bands[severity];
  const maxMinutes = prior ? band.repeatLimit : band.firstLimit;
  const minutes = Math.min(maxMinutes, prior >= 2 ? band.persistent : prior ? band.repeat : band.first);
  return {
    tier: minutes ? 'mute' : 'warning', durationMs: minutes * 60_000, maxMinutes,
    exceptionalMinutes: severity === 'high' && policy.exceptionalDays ? policy.exceptionalDays * 1440 : 0,
    indefiniteEligible: severity === 'high' && policy.indefiniteEligible,
    indefinite: false, escalateToObservers: false, strike: prior + 1,
  } as const;
}

export function decideSentence(plan: ReturnType<typeof penaltyPlan>, parsed: Record<string, unknown>, facts: {
  observed: string; caseMessageId: string | null; wasPreTrial: boolean;
  origWasIndefinite: boolean; origDurationMinutes: number | null;
}) {
  const { observed, caseMessageId, wasPreTrial, origWasIndefinite, origDurationMinutes } = facts;
  let indefiniteBanRole = false;
  let exceptional: { evidence: string; reason: string; messageId: string } | undefined;
  const requested = parsed.durationMinutes ?? parsed.timeoutMinutes;
  const minutes = typeof requested === 'number' && Number.isSafeInteger(requested) && requested >= 0
    ? requested : 0;
  // No duration, no restriction. An appeal of a warning can only uphold or remove it.
  const appealLimit = wasPreTrial || origWasIndefinite ? Infinity : (origDurationMinutes ?? 0);
  const quote = typeof parsed.exceptionalEvidence === 'string' ? parsed.exceptionalEvidence.trim() : '';
  const risk = typeof parsed.exceptionalReason === 'string' ? parsed.exceptionalReason.trim().slice(0, 200) : '';
  const requestedLife = parsed.indefiniteBanRole === true && plan.indefiniteEligible && (wasPreTrial || origWasIndefinite);
  if (plan.exceptionalMinutes && caseMessageId && risk && quote && quote.length <= 500 &&
      observed.includes(quote) && (requestedLife || Math.min(minutes, appealLimit) > plan.maxMinutes)) {
    exceptional = { evidence: quote, reason: risk, messageId: caseMessageId };
    indefiniteBanRole = requestedLife;
  }
  const recommendedDurationMinutes = indefiniteBanRole ? 0
    : Math.min(minutes, exceptional ? plan.exceptionalMinutes : plan.maxMinutes, appealLimit);
  return { recommendedDurationMinutes, exceptional, indefiniteBanRole };
}
