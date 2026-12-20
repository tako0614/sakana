/** A punitive use of a law needs a proved act, version and statutory scope. */
export interface CivicLawTiming {
  id: number;
  guild_id: string;
  content_hash: string;
  enacted_at?: number | null;
  published_at?: number | null;
  effective_at: number;
  ended_at: number | null;
}

export interface CivicAct {
  guildId: string;
  lawId: number;
  lawHash: string;
  occurredAt: number | null | undefined;
  /** The caller has checked this act against the law's actor/channel/offense scope. */
  scopeVerified: boolean;
}

export type CivicEligibility =
  | { allowed: true; punishableFrom: number }
  | {
    allowed: false;
    reason: 'unknown_time' | 'wrong_law' | 'wrong_version' | 'outside_scope' | 'before_law' | 'after_law';
  };

export type CivicTimeEligibility =
  | { allowed: true; punishableFrom: number }
  | { allowed: false; reason: 'unknown_time' | 'before_law' | 'after_law' };

function knownTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Inclusive start, exclusive end. An unknown date never becomes a guessed date. */
export function civicPunishableFrom(law: CivicLawTiming): number | null {
  if (!knownTime(law.enacted_at) || !knownTime(law.published_at) || !knownTime(law.effective_at)) return null;
  return Math.max(law.enacted_at, law.published_at, law.effective_at);
}

/** Temporal proof only; callers must still verify law identity, version and scope. */
export function civicTimeForAct(law: CivicLawTiming, occurredAt: number | null | undefined): CivicTimeEligibility {
  const from = civicPunishableFrom(law);
  if (
    from === null || !knownTime(occurredAt) ||
    (law.ended_at !== null && !knownTime(law.ended_at))
  ) return { allowed: false, reason: 'unknown_time' };
  if (occurredAt < from) return { allowed: false, reason: 'before_law' };
  if (law.ended_at !== null && occurredAt >= law.ended_at) return { allowed: false, reason: 'after_law' };
  return { allowed: true, punishableFrom: from };
}

/** Call at intake, finding, interim protection, judgment and execution. */
export function civicLawForAct(law: CivicLawTiming | null | undefined, act: CivicAct): CivicEligibility {
  if (!law || !Number.isSafeInteger(act.lawId) || law.id !== act.lawId || law.guild_id !== act.guildId) {
    return { allowed: false, reason: 'wrong_law' };
  }
  if (!act.lawHash || law.content_hash !== act.lawHash) return { allowed: false, reason: 'wrong_version' };
  if (!act.scopeVerified) return { allowed: false, reason: 'outside_scope' };
  return civicTimeForAct(law, act.occurredAt);
}

export interface CivicObservedAct {
  created_at: number;
}

/** Only qualifying post-enactment activity can satisfy an automatic trigger. */
export function civicDetectionWindow<T extends CivicObservedAct>(
  law: CivicLawTiming,
  acts: readonly T[],
  windowStart: number,
  windowEnd: number,
): T[] {
  const from = civicPunishableFrom(law);
  if (
    from === null || !knownTime(windowStart) || !knownTime(windowEnd) || windowEnd < windowStart ||
    (law.ended_at !== null && !knownTime(law.ended_at))
  ) return [];
  const start = Math.max(windowStart, from);
  return acts.filter((act) =>
    knownTime(act.created_at) && act.created_at >= start &&
    act.created_at <= windowEnd && (law.ended_at === null || act.created_at < law.ended_at)
  );
}
