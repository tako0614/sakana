import { stripInvisibleAndBidi } from '../../host/physics/prompt-guard.js';
import type { PoliceMessageInput, PoliceRuleMatch } from '../police/api.js';
import { PROMO_CHANNEL_ID, REPEAT_WINDOW_MS, resolveStatuteForRuleId } from './index.js';
import { DETECTION_THRESHOLDS } from './thresholds.js';

export const POLICE_THRESHOLDS = {
  ...DETECTION_THRESHOLDS,
  repeatEscalationWindowMs: REPEAT_WINDOW_MS,
} as const;

/**
 * Banned words / prohibited phrases (empty at Genesis — amendable by periodic governance).
 */
export const BANNED_WORDS: readonly string[] = [];

/**
 * Channels exempt from burst/flood policing (e.g. casual chat channels if citizens desire it).
 */
export const FLOOD_EXEMPT_CHANNEL_IDS: readonly string[] = [];

/**
 * Promotion channels configured for this deployment. None are reserved by default.
 */
export const PROMO_CHANNEL_IDS: readonly string[] = PROMO_CHANNEL_ID ? [PROMO_CHANNEL_ID] : [];

export function isPromoChannel(channelId: string): boolean {
  return PROMO_CHANNEL_IDS.includes(channelId);
}

/** Strips fenced and inline code spans so technical discussions/code pastes do not false-positive. */
export function stripCodeSpans(text: string): string {
  return text.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ');
}

const URL_RE = /https?:\/\/[^\s<>()]+/gi;
const DISCORD_INVITE_RE = /(?:https?:\/\/)?(?:www\.)?(?:discord\.gg|discord(?:app)?\.com\/invite)\/[a-zA-Z0-9-]{2,32}/gi;
const USER_OR_ROLE_MENTION_RE = /<@[!&]?\d{16,21}>/g;

/** Official domains that MUST NEVER be flagged as typosquat phishing domains. */
const OFFICIAL_SAFE_HOSTS = new Set([
  'discord.com',
  'www.discord.com',
  'ptb.discord.com',
  'canary.discord.com',
  'discord.gg',
  'discordapp.com',
  'cdn.discordapp.com',
  'media.discordapp.net',
  'discord.media',
  'discordstatus.com',
  'support.discord.com',
  'steamcommunity.com',
  'www.steamcommunity.com',
  'store.steampowered.com',
  'help.steampowered.com',
  'steampowered.com',
  'github.com',
  'gist.github.com',
  'youtube.com',
  'www.youtube.com',
  'youtu.be',
  'x.com',
  'twitter.com',
  'qiita.com',
  'zenn.dev',
  'wikipedia.org',
  'ja.wikipedia.org',
  'en.wikipedia.org',
]);

/** Unambiguous typosquat / impersonation labels targeting Discord or Steam accounts. */
const PHISHING_HOST_PATTERNS: readonly RegExp[] = [
  /(?:^|\.)(?:dlscord|disc0rd|discrod|disccord|d1scord|diiscord|discorcl|discorde|discorb|dlscordapp|disc0rdapp)(?:-|\.)/i,
  /(?:^|\.)(?:discord-nitro|discord-gift|discord-app|discord-promo|discord-airdrop|discord-verify|discord-support|nitro-discord|free-nitro|gift-discord|discordgift|discordnitro)(?:-|\.)/i,
  /(?:^|\.)(?:steamcommunlty|stearncommunity|steamcornmunity|steamcommunity-|steampowered-|steam-gift|steams-gift|steamgift|steampromotion)(?:-|\.)/i,
];

const SCAM_LURE_PHRASE_RE =
  /(?:free\s+discord\s+nitro|discord\s+nitro\s+(?:for\s+)?free|claim\s+(?:your\s+)?(?:free\s+)?nitro|無料\s*nitro|nitro\s*無料配布|steam\s+(?:gift|50\$|50ドル)|50\$\s*(?:steam|gift|nitro)|airdrop\s+nitro)/i;

function extractHost(rawUrl: string): string | null {
  try {
    const cleaned = rawUrl.replace(/[),.;:!?]+$/, '');
    const u = new URL(cleaned.startsWith('http') ? cleaned : `https://${cleaned}`);
    return u.hostname.toLowerCase();
  } catch {
    return null;
  }
}

export function extractNormalizedUrls(text: string): string[] {
  const matches = text.match(URL_RE) ?? [];
  const out: string[] = [];
  for (const m of matches) {
    const cleaned = m.replace(/[),.;:!?]+$/, '').toLowerCase();
    if (cleaned) out.push(cleaned);
  }
  return out;
}

/**
 * Detects unambiguous high-confidence phishing / credential-theft domains and multi-signal Nitro/Steam scam lures.
 * Runs strictly on code-stripped text so security discussions quoting domains in backticks remain safe.
 */
export function detectHighConfidencePhishing(textOutsideCode: string): {
  readonly matched: boolean;
  readonly reason: string;
} {
  const { cleaned } = stripInvisibleAndBidi(textOutsideCode);
  const urls = extractNormalizedUrls(cleaned);

  for (const rawUrl of urls) {
    const host = extractHost(rawUrl);
    if (!host || OFFICIAL_SAFE_HOSTS.has(host)) continue;
    for (const pat of PHISHING_HOST_PATTERNS) {
      if (pat.test(host)) {
        return { matched: true, reason: `なりすましフィッシング疑いドメイン（${host}）を検知しました。` };
      }
    }
  }

  // Also catch bare typosquat domains written without https:// (e.g. "dlscord.com/nitro")
  const bareDomainMatches = cleaned.match(/\b[a-z0-9-]{4,40}\.(?:com|net|org|gg|xyz|ru|tk|top|site|gift|app|click|online|link)(?:\/[^\s]*)?/gi) ?? [];
  for (const candidate of bareDomainMatches) {
    const host = extractHost(candidate);
    if (!host || OFFICIAL_SAFE_HOSTS.has(host)) continue;
    for (const pat of PHISHING_HOST_PATTERNS) {
      if (pat.test(host)) {
        return { matched: true, reason: `なりすましフィッシング疑いドメイン（${host}）を検知しました。` };
      }
    }
  }

  // Multi-signal Nitro/Steam free-gift scam lure paired with an external non-official URL
  if (urls.length > 0 && SCAM_LURE_PHRASE_RE.test(cleaned)) {
    const suspiciousExternal = urls
      .map(extractHost)
      .filter((h): h is string => h !== null && !OFFICIAL_SAFE_HOSTS.has(h));
    if (suspiciousExternal.length > 0) {
      return {
        matched: true,
        reason: `無料 Nitro / Steam ギフト等の詐欺勧誘と外部URL（${suspiciousExternal[0]}）の組み合わせを検知しました。`,
      };
    }
  }

  return { matched: false, reason: '' };
}

/** Detects screen-clearing blank lines, extreme Zalgo diacritic walls, or massive single-character floods. */
export function detectChatObliteration(textOutsideCode: string): {
  readonly matched: boolean;
  readonly reason: string;
} {
  const { cleaned } = stripInvisibleAndBidi(textOutsideCode);
  const newlineCount = (cleaned.match(/\n/g) ?? []).length;
  if (newlineCount >= POLICE_THRESHOLDS.blankLineFloodCount) {
    const nonSpaceChars = cleaned.replace(/\s+/g, '').length;
    const avgCharsPerLine = nonSpaceChars / (newlineCount + 1);
    if (avgCharsPerLine < POLICE_THRESHOLDS.blankLineMaxAverageChars) {
      return {
        matched: true,
        reason: `大量の改行・空行による画面埋めを検知（${newlineCount}行）。`,
      };
    }
  }

  // Extreme Zalgo / combining diacritic flood
  const combiningCount = (cleaned.match(/\p{M}/gu) ?? []).length;
  if (combiningCount >= POLICE_THRESHOLDS.zalgoCombiningMinCount) {
    const baseChars = Math.max(1, cleaned.replace(/\s+/g, '').length - combiningCount);
    if (combiningCount / baseChars >= POLICE_THRESHOLDS.zalgoMinRatio) {
      return {
        matched: true,
        reason: `大量の結合文字（Zalgo）による表示妨害を検知（結合文字 ${combiningCount}個）。`,
      };
    }
  }

  // Extreme consecutive identical non-whitespace character flood (e.g. 300+ identical chars in a row)
  let runChar = '';
  let runLen = 0;
  for (const ch of cleaned) {
    if (/\s/.test(ch)) {
      runChar = '';
      runLen = 0;
      continue;
    }
    if (ch === runChar) {
      runLen += 1;
      if (runLen >= POLICE_THRESHOLDS.charRepeatFloodCount) {
        return {
          matched: true,
          reason: `同一文字の極端な連続投稿による画面埋めを検知（${runLen}文字以上）。`,
        };
      }
    } else {
      runChar = ch;
      runLen = 1;
    }
  }

  return { matched: false, reason: '' };
}

interface SlidingEntry {
  readonly messageId: string;
  readonly atMs: number;
  readonly channelId: string;
  readonly normalized: string;
  readonly urls: readonly string[];
  readonly hasMassPing: boolean;
  readonly mentionCount: number;
  readonly inviteCount: number;
  readonly isPromoCh: boolean;
}

const MAX_WINDOW_MS = Math.max(
  POLICE_THRESHOLDS.shortBurstWindowMs,
  POLICE_THRESHOLDS.duplicateWindowMs,
  POLICE_THRESHOLDS.crossChannelWindowMs,
  POLICE_THRESHOLDS.inviteSpamWindowMs,
);

export class PoliceRuleEngine {
  private readonly userWindows = new Map<string, SlidingEntry[]>();
  private readonly userCooldowns = new Map<string, number>();
  private readonly ongoingHazards = new Map<string, { untilMs: number; messageIds: Set<string> }>();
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
      const fresh = list.filter((e) => nowMs - e.atMs <= MAX_WINDOW_MS);
      if (fresh.length === 0) this.userWindows.delete(k);
      else this.userWindows.set(k, fresh);
    }
    for (const [k, until] of this.userCooldowns.entries()) {
      if (nowMs >= until) this.userCooldowns.delete(k);
    }
    for (const [k, state] of this.ongoingHazards.entries()) {
      if (nowMs >= state.untilMs) this.ongoingHazards.delete(k);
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

  evaluate(input: PoliceMessageInput, inForce: (id: string) => boolean = () => true): PoliceRuleMatch | null {
    const match = this.detect(input, inForce);
    if (!match) return null;
    const statute = resolveStatuteForRuleId(match.ruleId);
    if (!statute || statute.enforcementPosture !== 'punitive') return null;
    return { ...match, statuteId: statute.id };
  }

  private detect(input: PoliceMessageInput, inForce: (id: string) => boolean): Omit<PoliceRuleMatch, 'statuteId'> | null {
    this.pruneExpired(input.nowMs);
    const key = `${input.guildId}:${input.authorId}`;
    const messageId = input.messageId.trim();
    const cooldownUntil = this.userCooldowns.get(key) ?? 0;
    const coolingDown = input.nowMs < cooldownUntil;

    const { cleaned } = stripInvisibleAndBidi(input.content);
    const normalized = cleaned.trim().toLowerCase().replace(/\s+/g, ' ');
    if (!normalized) return null;

    // A single harmful post can be removed without detaining the author.
    // Keep removing repeats while case creation is throttled. Never keep the URL itself.
    const strippedOutsideCode = stripCodeSpans(cleaned);
    const normalizedOutsideCode = strippedOutsideCode.trim().toLowerCase().replace(/\s+/g, ' ');
    const phishing = detectHighConfidencePhishing(strippedOutsideCode);
    const exempt = FLOOD_EXEMPT_CHANNEL_IDS.includes(input.channelId);
    const hazard = phishing.matched ? phishing : exempt ? null : detectChatObliteration(strippedOutsideCode);
    if (hazard?.matched) {
      const ruleId = phishing.matched ? 'police/phishing-scam-link' : 'police/chat-obliteration-flood';
      if (!inForce(ruleId)) return null;
      const marker = `${key}:${ruleId}`;
      const previous = this.ongoingHazards.get(marker);
      const duplicate = Boolean(previous && previous.untilMs > input.nowMs && previous.messageIds.has(messageId));
      const repeated = Boolean(messageId && previous && previous.untilMs > input.nowMs && previous.messageIds.size > 0 && !duplicate);
      const seen = previous && previous.untilMs > input.nowMs ? previous.messageIds : new Set<string>();
      if (messageId && !duplicate) {
        seen.add(messageId);
        while (seen.size > 20) seen.delete(seen.values().next().value!);
        if (!previous && this.ongoingHazards.size >= 2000) this.ongoingHazards.delete(this.ongoingHazards.keys().next().value!);
        this.ongoingHazards.set(marker, { untilMs: input.nowMs + POLICE_THRESHOLDS.crossChannelWindowMs, messageIds: seen });
      }
      if (!duplicate && !coolingDown) this.userCooldowns.set(key, input.nowMs + POLICE_THRESHOLDS.perUserCooldownMs);
      return {
        ruleId,
        severity: phishing.matched ? 'high' : 'medium',
        arrestRecommended: repeated,
        deleteMessageRecommended: true,
        suppressCase: duplicate || coolingDown,
        evidenceSummary: repeated ? `同じ種類の投稿が続いています。${hazard.reason}` : hazard.reason,
      };
    }
    if (coolingDown) return null;

    // Never let an old post enter the windows used for subsequent violations.
    if (exempt || !inForce('police/anti-spam-harassment')) return null;

    // 1. Explicit banned words (when enacted into BANNED_WORDS via law amendment; invisible chars stripped)
    for (const word of BANNED_WORDS) {
      const needle = word.trim().toLowerCase();
      if (needle && normalizedOutsideCode.includes(needle)) {
        this.userCooldowns.set(key, input.nowMs + POLICE_THRESHOLDS.perUserCooldownMs);
        return {
          ruleId: 'police/banned-word',
          severity: 'medium',
          arrestRecommended: false,
          deleteMessageRecommended: true,
          evidenceSummary: `明文の禁止語句条件に一致しました（ch:${input.channelId}）。`,
        };
      }
    }

    // Count only identifiable posts, never delivery attempts. Replays must not
    // refresh the original event's timestamp or add mentions/invites again.
    if (!messageId || !normalizedOutsideCode) return null;
    const list = (this.userWindows.get(key) ?? []).filter(
      (e) => input.nowMs - e.atMs <= MAX_WINDOW_MS,
    );
    if (list.some((e) => e.messageId === messageId)) return null;

    const hasMassPing = strippedOutsideCode.includes('@everyone') || strippedOutsideCode.includes('@here');
    const distinctMentions = new Set(strippedOutsideCode.match(USER_OR_ROLE_MENTION_RE) ?? []);
    const mentionCount = distinctMentions.size;
    const urls = extractNormalizedUrls(strippedOutsideCode);
    const inviteMatches = strippedOutsideCode.match(DISCORD_INVITE_RE) ?? [];
    const inviteCount = inviteMatches.length;
    const promoCh = isPromoChannel(input.channelId);

    list.push({
      messageId,
      atMs: input.nowMs,
      channelId: input.channelId,
      normalized,
      urls,
      hasMassPing,
      mentionCount,
      inviteCount,
      isPromoCh: promoCh,
    });
    this.userWindows.set(key, list.slice(-30));

    const inBurstWindow = list.filter((e) => input.nowMs - e.atMs <= POLICE_THRESHOLDS.shortBurstWindowMs);
    const inDupWindow = list.filter((e) => input.nowMs - e.atMs <= POLICE_THRESHOLDS.duplicateWindowMs);
    const inCrossWindow = list.filter((e) => input.nowMs - e.atMs <= POLICE_THRESHOLDS.crossChannelWindowMs);
    const inInviteWindow = list.filter((e) => input.nowMs - e.atMs <= POLICE_THRESHOLDS.inviteSpamWindowMs && !e.isPromoCh);

    // 4a. Mass `@everyone`/`@here` OR user/role mention bomb
    const massPingsInWindow = inBurstWindow.filter((e) => e.hasMassPing).length;
    const totalMentionsInWindow = inBurstWindow.reduce((sum, e) => sum + e.mentionCount, 0);
    if (hasMassPing && massPingsInWindow >= POLICE_THRESHOLDS.massMentionCount) {
      this.userCooldowns.set(key, input.nowMs + POLICE_THRESHOLDS.perUserCooldownMs);
      return {
        ruleId: 'police/mass-mention-abuse',
        severity: 'high',
        arrestRecommended: true,
        deleteMessageRecommended: true,
        evidenceSummary: `短時間での全体メンション連投を検知（${massPingsInWindow}件/${POLICE_THRESHOLDS.shortBurstWindowMs / 1000}秒）。`,
      };
    }
    if (
      mentionCount >= POLICE_THRESHOLDS.mentionBombSingleCount ||
      (mentionCount >= POLICE_THRESHOLDS.mentionBombWindowMinCurrentCount && totalMentionsInWindow >= POLICE_THRESHOLDS.mentionBombWindowCount)
    ) {
      this.userCooldowns.set(key, input.nowMs + POLICE_THRESHOLDS.perUserCooldownMs);
      return {
        ruleId: 'police/mass-mention-abuse',
        severity: 'high',
        arrestRecommended: totalMentionsInWindow > mentionCount,
        deleteMessageRecommended: true,
        evidenceSummary: `大量の個人・ロールメンション爆撃を検知（${Math.max(mentionCount, totalMentionsInWindow)}件）。`,
      };
    }

    // 4b. Cross-channel identical broadcast / multi-channel URL scatter spam (hijacked-account raid signature)
    if (normalized.length >= POLICE_THRESHOLDS.crossChannelMinLength) {
      const sameMsgChannels = new Set(
        inCrossWindow.filter((e) => e.normalized === normalized).map((e) => e.channelId),
      );
      if (sameMsgChannels.size >= POLICE_THRESHOLDS.crossChannelDuplicateCount) {
        this.userCooldowns.set(key, input.nowMs + POLICE_THRESHOLDS.perUserCooldownMs);
        return {
          ruleId: 'police/cross-channel-spam',
          severity: 'high',
          arrestRecommended: true,
          deleteMessageRecommended: true,
          evidenceSummary: `複数チャンネルへの同一文面ばらまきを検知（${sameMsgChannels.size}チャンネル/${POLICE_THRESHOLDS.crossChannelWindowMs / 1000}秒）。`,
        };
      }
    }
    if (urls.length > 0) {
      for (const u of urls) {
        const sameUrlChannels = new Set(
          inCrossWindow.filter((e) => e.urls.includes(u)).map((e) => e.channelId),
        );
        if (sameUrlChannels.size >= POLICE_THRESHOLDS.crossChannelDuplicateCount) {
          this.userCooldowns.set(key, input.nowMs + POLICE_THRESHOLDS.perUserCooldownMs);
          return {
            ruleId: 'police/cross-channel-spam',
            severity: 'high',
            arrestRecommended: true,
            deleteMessageRecommended: true,
            evidenceSummary: `複数チャンネルへの同一URLばらまきを検知（${sameUrlChannels.size}チャンネル/${POLICE_THRESHOLDS.crossChannelWindowMs / 1000}秒）。`,
          };
        }
      }
    }

    // 4c. Repeated unsolicited Discord invite spam outside a configured promotion channel (single friend invite is ALWAYS allowed!)
    if (!promoCh && inviteCount > 0) {
      const totalInvites = inInviteWindow.reduce((sum, e) => sum + e.inviteCount, 0);
      const inviteChannels = new Set(inInviteWindow.filter((e) => e.inviteCount > 0).map((e) => e.channelId));
      if (
        totalInvites >= POLICE_THRESHOLDS.inviteSpamCount ||
        inviteChannels.size >= POLICE_THRESHOLDS.inviteSpamCrossChannelCount
      ) {
        this.userCooldowns.set(key, input.nowMs + POLICE_THRESHOLDS.perUserCooldownMs);
        return {
          ruleId: 'police/invite-spam',
          severity: 'medium',
          arrestRecommended: totalInvites > inviteCount,
          deleteMessageRecommended: true,
          evidenceSummary: `招待リンクの連続投稿を検知（${totalInvites}件・${inviteChannels.size}チャンネル/${POLICE_THRESHOLDS.inviteSpamWindowMs / 1000}秒）。`,
        };
      }
    }

    // A fast conversation alone is exempt. Short reactions need stronger
    // repetition evidence than longer duplicate posts.
    const burstRepeats = inBurstWindow.filter((e) => e.normalized === normalized).length;
    if (burstRepeats >= POLICE_THRESHOLDS.shortBurstCount) {
      this.userCooldowns.set(key, input.nowMs + POLICE_THRESHOLDS.perUserCooldownMs);
      return {
        ruleId: 'police/short-burst-flood',
        severity: 'medium',
        arrestRecommended: true,
        deleteMessageRecommended: true,
        evidenceSummary: `同じ文面の短時間連投を検知（${POLICE_THRESHOLDS.shortBurstWindowMs / 1000}秒間に${burstRepeats}件）。`,
      };
    }

    // 4e. Identical duplicate message spam
    const duplicates = normalized.length >= POLICE_THRESHOLDS.duplicateMinLength ? inDupWindow.filter((e) => e.normalized === normalized) : [];
    if (duplicates.length >= POLICE_THRESHOLDS.duplicateCount) {
      this.userCooldowns.set(key, input.nowMs + POLICE_THRESHOLDS.perUserCooldownMs);
      return {
        ruleId: 'police/duplicate-spam',
        severity: 'medium',
        arrestRecommended: true,
        deleteMessageRecommended: true,
        evidenceSummary: `同一内容の連続投稿を検知（${POLICE_THRESHOLDS.duplicateWindowMs / 1000}秒間に${duplicates.length}回）。`,
      };
    }

    return null;
  }

  reset(): void {
    this.userWindows.clear();
    this.userCooldowns.clear();
    this.ongoingHazards.clear();
    this.lastPruneMs = 0;
  }

  getTrackedStateSize(): { readonly windows: number; readonly cooldowns: number } {
    return { windows: this.userWindows.size, cooldowns: this.userCooldowns.size };
  }
}
