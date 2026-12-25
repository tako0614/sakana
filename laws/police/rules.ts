import type { PoliceMessageInput, PoliceRuleMatch } from './api.js';

/**
 * Real-time Police Trigger Conditions (`laws/police/rules.ts`).
 *
 * - Pure deterministic code ($0, <1ms). NEVER calls AI or triggers governance cycles.
 * - All thresholds, banned words, and channel-scoped conditions live right here as
 *   executable law code and can be freely amended/repealed by the periodic governance cycle.
 */

export const POLICE_THRESHOLDS = {
  /** Messages from the same author within `shortBurstWindowMs` to flag rapid flood. */
  shortBurstCount: 8,
  shortBurstWindowMs: 10_000,
  /** Identical normalized messages from the same author within `duplicateWindowMs`. */
  duplicateCount: 4,
  duplicateWindowMs: 30_000,
  /** Repeated `@everyone`/`@here` attempts within `shortBurstWindowMs`. */
  massMentionCount: 2,
  /** Per-user cooldown between automatic police cases (ms). */
  perUserCooldownMs: 30_000,
  /** Lookback window (ms) for repeat-offender sanction escalation (7 days). */
  repeatEscalationWindowMs: 7 * 24 * 60 * 60 * 1000,
} as const;

/**
 * Graduated Role-Only Sanction Ladder (`POLICE_SANCTION_LADDER`).
 *
 * Every sanction is enforced exclusively via reversible Discord roles — NEVER native Discord
 * timeout, kick, or ban:
 *  - Strike 1–3: timed `刑務所` role (30m / 6h -> 24h -> 7d), auto-expires on schedule.
 *  - Strike 4+ or extreme violation (`indefiniteBanRole`): indefinite `終身刑` isolation role
 *    (BAN-equivalent isolation, 100% reversible via appeal acquittal or Observer `/appeal lift`).
 */
export const POLICE_SANCTION_LADDER = {
  firstMediumMs: 30 * 60_000, // 30 min (刑務所)
  firstHighMs: 6 * 60 * 60_000, // 6 hours (刑務所)
  secondOffenseMs: 24 * 60 * 60_000, // 24 hours (刑務所)
  thirdOffenseMs: 7 * 24 * 60 * 60_000, // 7 days (刑務所)
  fourthPlusOffenseMs: 0, // 0 = indefinite 終身刑 (BAN-equivalent isolation role)
  maxFiniteDurationMinutes: 90 * 24 * 60, // 90 days max finite 刑務所
  maxAdjudicatedTimeoutMinutes: 90 * 24 * 60, // Legacy alias
  minGuiltyDurationMinutes: 30,
  minGuiltyTimeoutMinutes: 30, // Legacy alias
  observerEscalationOffenseCount: 3, // >= 3 prior recent offenses (4th strike) applies 終身刑 + notifies Observers
} as const;

export interface EscalatedSanctionPlan {
  readonly tier: 'mute' | 'ban';
  /** Finite duration in ms, or `0` when `indefinite === true` (`終身刑`). */
  readonly durationMs: number;
  readonly indefinite: boolean;
  readonly escalateToObservers: boolean;
  readonly strike: number;
}

export function computeEscalatedSanction(
  severity: 'low' | 'medium' | 'high',
  priorRecentOffenseCount: number,
): EscalatedSanctionPlan {
  const prior = Math.max(0, Math.floor(priorRecentOffenseCount));
  const strike = prior + 1;
  if (prior >= POLICE_SANCTION_LADDER.observerEscalationOffenseCount) {
    return {
      tier: 'ban',
      durationMs: 0,
      indefinite: true,
      escalateToObservers: true,
      strike,
    };
  }
  if (prior === 2) {
    return {
      tier: 'mute',
      durationMs: POLICE_SANCTION_LADDER.thirdOffenseMs,
      indefinite: false,
      escalateToObservers: false,
      strike,
    };
  }
  if (prior === 1) {
    return {
      tier: 'mute',
      durationMs: POLICE_SANCTION_LADDER.secondOffenseMs,
      indefinite: false,
      escalateToObservers: false,
      strike,
    };
  }
  return {
    tier: 'mute',
    durationMs: severity === 'high' ? POLICE_SANCTION_LADDER.firstHighMs : POLICE_SANCTION_LADDER.firstMediumMs,
    indefinite: false,
    escalateToObservers: false,
    strike,
  };
}

/** Legacy alias for `computeEscalatedSanction`. */
export const computeEscalatedTimeout = computeEscalatedSanction;

/**
 * Banned words / prohibited phrases (empty at Genesis — amendable by periodic governance).
 */
export const BANNED_WORDS: readonly string[] = [];

/**
 * Channels exempt from burst/flood policing (e.g. casual chat channels if citizens desire it).
 */
export const FLOOD_EXEMPT_CHANNEL_IDS: readonly string[] = [];

interface SlidingEntry {
  readonly atMs: number;
  readonly normalized: string;
  readonly hasMassPing: boolean;
}

function stripCodeSpans(text: string): string {
  return text.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ');
}

export class PoliceRuleEngine {
  private readonly userWindows = new Map<string, SlidingEntry[]>();
  private readonly userCooldowns = new Map<string, number>();
  private lastPruneMs = 0;

  private pruneExpired(nowMs: number): void {
    const overSoftCap = this.userWindows.size > 250 || this.userCooldowns.size > 250;
    const overHardCap = this.userWindows.size > 2_000 || this.userCooldowns.size > 2_000;
    const interval = overHardCap ? 0 : overSoftCap ? 10_000 : 5 * 60_000;
    if (nowMs - this.lastPruneMs < interval) {
      return;
    }
    this.lastPruneMs = nowMs;
    for (const [k, list] of this.userWindows.entries()) {
      const fresh = list.filter((e) => nowMs - e.atMs <= POLICE_THRESHOLDS.duplicateWindowMs);
      if (fresh.length === 0) this.userWindows.delete(k);
      else this.userWindows.set(k, fresh);
    }
    for (const [k, until] of this.userCooldowns.entries()) {
      if (nowMs >= until) this.userCooldowns.delete(k);
    }
    if (this.userWindows.size > 2_000) {
      for (const k of this.userWindows.keys()) {
        this.userWindows.delete(k);
        if (this.userWindows.size <= 1_500) break;
      }
    }
    if (this.userCooldowns.size > 2_000) {
      for (const k of this.userCooldowns.keys()) {
        this.userCooldowns.delete(k);
        if (this.userCooldowns.size <= 1_500) break;
      }
    }
  }

  evaluate(input: PoliceMessageInput): PoliceRuleMatch | null {
    this.pruneExpired(input.nowMs);
    const key = `${input.guildId}:${input.authorId}`;
    const cooldownUntil = this.userCooldowns.get(key) ?? 0;
    if (input.nowMs < cooldownUntil) return null;

    const normalized = input.content.trim().toLowerCase().replace(/\s+/g, ' ');
    if (!normalized) return null;

    // 1. Explicit banned words (when enacted into BANNED_WORDS via law amendment)
    for (const word of BANNED_WORDS) {
      const needle = word.trim().toLowerCase();
      if (needle && normalized.includes(needle)) {
        this.userCooldowns.set(key, input.nowMs + POLICE_THRESHOLDS.perUserCooldownMs);
        return {
          ruleId: 'police/banned-word',
          severity: 'medium',
          evidenceSummary: `禁止語句条件に一致しました（ch:${input.channelId}）。`,
        };
      }
    }

    if (FLOOD_EXEMPT_CHANNEL_IDS.includes(input.channelId)) {
      return null;
    }

    // 2. Sliding-window flood / duplicate spam / mass-mention disruption
    const strippedForPing = stripCodeSpans(input.content);
    const hasMassPing = strippedForPing.includes('@everyone') || strippedForPing.includes('@here');
    const list = (this.userWindows.get(key) ?? []).filter(
      (e) => input.nowMs - e.atMs <= POLICE_THRESHOLDS.duplicateWindowMs,
    );
    list.push({ atMs: input.nowMs, normalized, hasMassPing });
    this.userWindows.set(key, list.slice(-20));

    const inBurstWindow = list.filter((e) => input.nowMs - e.atMs <= POLICE_THRESHOLDS.shortBurstWindowMs);
    const duplicates = normalized.length >= 6 ? list.filter((e) => e.normalized === normalized) : [];
    const massPingsInWindow = inBurstWindow.filter((e) => e.hasMassPing).length;

    if (hasMassPing && massPingsInWindow >= POLICE_THRESHOLDS.massMentionCount) {
      this.userCooldowns.set(key, input.nowMs + POLICE_THRESHOLDS.perUserCooldownMs);
      return {
        ruleId: 'police/mass-mention-abuse',
        severity: 'high',
        evidenceSummary: `短時間での全体メンション連投を検知（${massPingsInWindow}件/${POLICE_THRESHOLDS.shortBurstWindowMs / 1000}秒）。`,
      };
    }

    if (inBurstWindow.length >= POLICE_THRESHOLDS.shortBurstCount) {
      this.userCooldowns.set(key, input.nowMs + POLICE_THRESHOLDS.perUserCooldownMs);
      return {
        ruleId: 'police/short-burst-flood',
        severity: 'medium',
        evidenceSummary: `短時間連投を検知（${POLICE_THRESHOLDS.shortBurstWindowMs / 1000}秒間に${inBurstWindow.length}件）。`,
      };
    }

    if (duplicates.length >= POLICE_THRESHOLDS.duplicateCount) {
      this.userCooldowns.set(key, input.nowMs + POLICE_THRESHOLDS.perUserCooldownMs);
      return {
        ruleId: 'police/duplicate-spam',
        severity: 'medium',
        evidenceSummary: `同一内容の連続投稿を検知（${POLICE_THRESHOLDS.duplicateWindowMs / 1000}秒間に${duplicates.length}回）。`,
      };
    }

    return null;
  }

  reset(): void {
    this.userWindows.clear();
    this.userCooldowns.clear();
    this.lastPruneMs = 0;
  }

  getTrackedStateSize(): { readonly windows: number; readonly cooldowns: number } {
    return { windows: this.userWindows.size, cooldowns: this.userCooldowns.size };
  }
}
