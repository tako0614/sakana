import type { Message } from 'discord.js';
import type { LawExecutionContext, LawModule, RuntimeEvent } from '../../../constitution/types.js';
import type { CourtLawApi } from '../../organs/court/api.js';

export const SPAM_FLOOD_CONFIG = {
  burstWindowMs: 5_000,
  burstMaxMessages: 6,
  duplicateWindowMs: 10_000,
  duplicateMaxCount: 4,
};

interface RecentPost {
  readonly atMs: number;
  readonly normalized: string;
}

export function createSpamFloodRule(): LawModule {
  const historyByUserChannel = new Map<string, RecentPost[]>();

  return {
    manifest: {
      domain: 'rules/spam-flood',
      category: 'rule',
      title: 'スパム・連投妨害防止法',
      version: '1.0.0',
      statuteSummary: '5秒6連投・10秒4重複連投を決定論的コードで即時抑止し、必要時のみ司法へ非公開送致。',
      capabilities: ['discord.read', 'discord.moderate', 'db.polity.read', 'db.polity.write', 'audit.append'],
      dependsOn: ['organs/court'],
      eventTimeoutMs: 3_000,
    },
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
        const rawMsg = snap.raw as Message | undefined;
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
