import type { Message } from 'discord.js';
import type { LawExecutionContext, LawModule, RuleStatuteSpec, RuntimeEvent } from '../../../constitution/types.js';
import type { CourtLawApi } from '../../organs/court/api.js';
import type { RuleModuleApi } from '../core-civility/index.js';

export const SPAM_FLOOD_CONFIG = {
  burstWindowMs: 5_000,
  burstMaxMessages: 6,
  duplicateWindowMs: 10_000,
  duplicateMaxCount: 4,
  maxDistinctMentionsPerMessage: 6,
  maxInvisibleControlChars: 12,
};

const USER_MENTION_RE = /<@!?\d{16,22}>/g;
const INVISIBLE_FLOOD_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;

export function countDistinctMentions(content: string): number {
  const matches = content.match(USER_MENTION_RE) ?? [];
  return new Set(matches.map((m) => m.replace('!', ''))).size;
}

export function countInvisibleControlChars(content: string): number {
  return (content.match(INVISIBLE_FLOOD_RE) ?? []).length;
}

export const SPAM_FLOOD_RULE_SPEC: RuleStatuteSpec = {
  ruleCode: 'R-03',
  domain: 'rules/spam-flood',
  title: 'スパム・連投・大量メンション妨害防止法',
  summary: '短時間での大量連投・同一文面の連続投稿・大量メンション荒らし・不可視制御文字攻撃を決定論的しきい値で抑止します。',
  severity: 'low',
  detectionMode: 'deterministic',
  prohibitedBehaviors: [
    `${SPAM_FLOOD_CONFIG.burstWindowMs / 1000}秒間に${SPAM_FLOOD_CONFIG.burstMaxMessages}件以上の連続投稿（バースト荒らし）`,
    `${SPAM_FLOOD_CONFIG.duplicateWindowMs / 1000}秒間に同一内容の${SPAM_FLOOD_CONFIG.duplicateMaxCount}回以上の重複連投`,
    `1メッセージあたり${SPAM_FLOOD_CONFIG.maxDistinctMentionsPerMessage}名以上の大量メンション荒らし`,
    `${SPAM_FLOOD_CONFIG.maxInvisibleControlChars}文字以上の不可視/Bidi制御文字による表示破壊・難読化攻撃`,
  ],
  protectedBoundaries: [
    'テンポの良い通常の雑談や連続した短い相づち（5秒5件以内）は自由に投稿できます',
    'スタンプ・リアクション・コードブロック貼り付け・長文の技術解説は制限されません',
    'イベント告知等で数名にメンションする通常の連絡（5名以内）は許可されます',
  ],
  enforcementLadder: [
    '1. しきい値を超過した連投・荒らし投稿のみを自動削除',
    '2. 初回超過時に本人へ非公開DMで通知（公開での警告は行いません）',
    '3. 誤検知・正当な理由がある場合は非公開DMへ返信して弁明可能',
  ],
  liveParameters: {
    burstWindowSec: SPAM_FLOOD_CONFIG.burstWindowMs / 1000,
    burstMaxMessages: SPAM_FLOOD_CONFIG.burstMaxMessages,
    duplicateWindowSec: SPAM_FLOOD_CONFIG.duplicateWindowMs / 1000,
    duplicateMaxCount: SPAM_FLOOD_CONFIG.duplicateMaxCount,
    maxDistinctMentionsPerMessage: SPAM_FLOOD_CONFIG.maxDistinctMentionsPerMessage,
    maxInvisibleControlChars: SPAM_FLOOD_CONFIG.maxInvisibleControlChars,
  },
};

interface RecentPost {
  readonly atMs: number;
  readonly normalized: string;
}

export function createSpamFloodRule(): LawModule<RuleModuleApi> {
  const historyByUserChannel = new Map<string, RecentPost[]>();

  const api: RuleModuleApi = {
    getRuleSpec: () => SPAM_FLOOD_RULE_SPEC,
  };

  return {
    manifest: {
      domain: 'rules/spam-flood',
      category: 'rule',
      title: SPAM_FLOOD_RULE_SPEC.title,
      version: '2.0.0',
      statuteSummary: SPAM_FLOOD_RULE_SPEC.summary,
      capabilities: ['discord.read', 'discord.moderate', 'db.polity.read', 'db.polity.write', 'audit.append'],
      dependsOn: ['organs/court'],
      eventTimeoutMs: 3_000,
      ruleSpec: SPAM_FLOOD_RULE_SPEC,
    },
    api,
    async onEvent(event: RuntimeEvent, ctx: LawExecutionContext) {
      if (event.type !== 'messageCreate') return;
      const snap = event.message as {
        id: string;
        guildId: string;
        channelId: string;
        authorId: string;
        authorIsBot: boolean;
        content: string;
        raw: unknown;
      };
      if (!snap || snap.authorIsBot) return;

      const rawMsg = snap.raw as Message | undefined;
      const mentionCount = countDistinctMentions(snap.content);
      const invisibleCount = countInvisibleControlChars(snap.content);

      if (mentionCount >= SPAM_FLOOD_CONFIG.maxDistinctMentionsPerMessage) {
        if (rawMsg && typeof rawMsg.delete === 'function') await rawMsg.delete().catch(() => {});
        const court = ctx.services.get<CourtLawApi>('organs/court');
        if (court) {
          await court.fileViolationCase({
            guildId: snap.guildId,
            ruleId: 'rules/spam-flood',
            targetUserId: snap.authorId,
            channelId: snap.channelId,
            messageId: snap.id,
            severity: 'medium',
            evidenceSummary: `1メッセージでの大量メンション（${mentionCount}名）を検知し保護削除しました。`,
          });
        }
        return;
      }

      if (invisibleCount >= SPAM_FLOOD_CONFIG.maxInvisibleControlChars) {
        if (rawMsg && typeof rawMsg.delete === 'function') await rawMsg.delete().catch(() => {});
        const court = ctx.services.get<CourtLawApi>('organs/court');
        if (court) {
          await court.fileViolationCase({
            guildId: snap.guildId,
            ruleId: 'rules/spam-flood',
            targetUserId: snap.authorId,
            channelId: snap.channelId,
            messageId: snap.id,
            severity: 'medium',
            evidenceSummary: `不可視・Bidi制御文字の大量混入（${invisibleCount}文字）を検知し保護削除しました。`,
          });
        }
        return;
      }

      const now = ctx.now();
      const key = `${snap.guildId}:${snap.channelId}:${snap.authorId}`;
      const normalized = snap.content.trim().toLowerCase().replace(/\s+/g, ' ');
      const list = (historyByUserChannel.get(key) ?? []).filter(
        (item) => now - item.atMs <= Math.max(SPAM_FLOOD_CONFIG.burstWindowMs, SPAM_FLOOD_CONFIG.duplicateWindowMs),
      );
      list.push({ atMs: now, normalized });
      historyByUserChannel.set(key, list);

      const burstCount = list.filter((item) => now - item.atMs <= SPAM_FLOOD_CONFIG.burstWindowMs).length;
      const dupCount = normalized.length > 0
        ? list.filter((item) => now - item.atMs <= SPAM_FLOOD_CONFIG.duplicateWindowMs && item.normalized === normalized).length
        : 0;

      if (burstCount >= SPAM_FLOOD_CONFIG.burstMaxMessages || dupCount >= SPAM_FLOOD_CONFIG.duplicateMaxCount) {
        if (rawMsg && typeof rawMsg.delete === 'function') {
          await rawMsg.delete().catch(() => {});
        }
        const court = ctx.services.get<CourtLawApi>('organs/court');
        if (court && (burstCount === SPAM_FLOOD_CONFIG.burstMaxMessages || dupCount === SPAM_FLOOD_CONFIG.duplicateMaxCount)) {
          await court.fileViolationCase({
            guildId: snap.guildId,
            ruleId: 'rules/spam-flood',
            targetUserId: snap.authorId,
            channelId: snap.channelId,
            messageId: snap.id,
            severity: 'low',
            evidenceSummary: `短時間連投を検知（burst=${burstCount}, dup=${dupCount}）し超過投稿を保護削除。`,
          });
        }
      }
    },
  };
}
