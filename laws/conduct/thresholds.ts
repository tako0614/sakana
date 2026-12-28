export const DETECTION_THRESHOLDS = {
  /** Distinct posts with identical normalized text, including short reactions, within `shortBurstWindowMs`. */
  shortBurstCount: 8,
  shortBurstWindowMs: 10_000,
  /** Identical normalized messages from the same author within `duplicateWindowMs`. */
  duplicateMinLength: 6,
  duplicateCount: 4,
  duplicateWindowMs: 30_000,
  /** Repeated `@everyone`/`@here` attempts within `shortBurstWindowMs`. */
  massMentionCount: 2,
  /** Distinct user/role mentions in a single message outside code blocks. */
  mentionBombSingleCount: 8,
  /** Cumulative user/role mentions within `shortBurstWindowMs` across messages. */
  mentionBombWindowMinCurrentCount: 3,
  mentionBombWindowCount: 10,
  /** Same normalized message (or same URL) broadcast across N distinct channels within `crossChannelWindowMs`. */
  crossChannelMinLength: 12,
  crossChannelDuplicateCount: 3,
  crossChannelWindowMs: 60_000,
  /** Blank-line screen-clearing flood threshold (newlines outside code blocks with sparse text). */
  blankLineMaxAverageChars: 6, // exclusive
  blankLineFloodCount: 45,
  /** Combining diacritics (Zalgo) count outside code blocks. */
  zalgoMinRatio: 1.5,
  zalgoCombiningMinCount: 80,
  /** Consecutive identical non-whitespace characters outside code blocks. */
  charRepeatFloodCount: 300,
  /** External Discord invite links outside a configured promotion channel within `inviteSpamWindowMs`. */
  inviteSpamCount: 3,
  /** External Discord invite links across distinct channels outside the configured promotion channel within `inviteSpamWindowMs`. */
  inviteSpamCrossChannelCount: 2,
  inviteSpamWindowMs: 120_000,
  /** Per-user cooldown between automatic police cases (ms). */
  perUserCooldownMs: 30_000,
  /** Minimum trimmed message length for contextual risk signals. */
  signalMinLength: 6,
  promptInjectionHighRiskScore: 5,
} as const;
