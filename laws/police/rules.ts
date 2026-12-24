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
  perUserCooldownMs: 3 * 60_000,
  /** Short provisional timeout (ms) for high-severity / banned-word / repeat ignored-DM spam. */
  provisionalTimeoutMs: 5 * 60_000,
  /** Window (ms) in which an unanswered `awaiting_defense` case escalates repeat spam to provisional timeout. */
  repeatEscalationWindowMs: 30 * 60_000,
} as const;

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
}

export class PoliceRuleEngine {
  private readonly userWindows = new Map<string, SlidingEntry[]>();
  private readonly userCooldowns = new Map<string, number>();
  private lastPruneMs = 0;

  private pruneExpired(nowMs: number): void {
    if (nowMs - this.lastPruneMs < 5 * 60_000 && this.userWindows.size <= 250 && this.userCooldowns.size <= 250) {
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
    const list = (this.userWindows.get(key) ?? []).filter(
      (e) => input.nowMs - e.atMs <= POLICE_THRESHOLDS.duplicateWindowMs,
    );
    list.push({ atMs: input.nowMs, normalized });
    this.userWindows.set(key, list.slice(-20));

    const inBurstWindow = list.filter((e) => input.nowMs - e.atMs <= POLICE_THRESHOLDS.shortBurstWindowMs);
    const duplicates = normalized.length >= 6 ? list.filter((e) => e.normalized === normalized) : [];
    const hasMassPing = input.content.includes('@everyone') || input.content.includes('@here');

    if (hasMassPing && inBurstWindow.length >= POLICE_THRESHOLDS.massMentionCount) {
      this.userCooldowns.set(key, input.nowMs + POLICE_THRESHOLDS.perUserCooldownMs);
      return {
        ruleId: 'police/mass-mention-abuse',
        severity: 'high',
        evidenceSummary: `短時間での全体メンション連投を検知（${inBurstWindow.length}件/${POLICE_THRESHOLDS.shortBurstWindowMs / 1000}秒）。`,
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
