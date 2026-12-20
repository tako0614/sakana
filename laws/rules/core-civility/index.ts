import type { Message } from 'discord.js';
import type { LawExecutionContext, LawModule, RuntimeEvent } from '../../../constitution/types.js';
import type { CourtLawApi } from '../../organs/court/api.js';

const PHISHING_PATTERNS: readonly RegExp[] = [
  /https?:\/\/(?:dlscord|discorcl|disc0rd|steamcommunitv|steamcommunity-gift)\.[a-z]{2,}/i,
  /@everyone[\s\S]{0,120}(?:free\s+nitro|無料\s*nitro|steam\s*gift)/i,
];

export function matchesPhishingScam(content: string): boolean {
  return PHISHING_PATTERNS.some((re) => re.test(content));
}

export function createCoreCivilityRule(): LawModule {
  return {
    manifest: {
      domain: 'rules/core-civility',
      category: 'rule',
      title: 'コミュニティ基本安全・境界法',
      version: '1.0.0',
      statuteSummary: 'フィッシング詐欺リンクの高速保護および旧基本ルール（#28-#35）の最小制約原則を継承。',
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
      if (!snap || snap.authorIsBot || !snap.content) return;
      if (!matchesPhishingScam(snap.content)) return;

      const rawMsg = snap.raw as Message | undefined;
      if (rawMsg && typeof rawMsg.delete === 'function') {
        await rawMsg.delete().catch(() => {});
      }
      const court = ctx.services.get<CourtLawApi>('organs/court');
      if (court) {
        await court.fileViolationCase({
          guildId: snap.guildId,
          ruleId: 'rules/core-civility',
          targetUserId: snap.authorId,
          channelId: snap.channelId,
          messageId: snap.id,
          severity: 'high',
          evidenceSummary: '既知のフィッシング詐欺パターンに該当したため即時保護削除しました。',
        });
      }
    },
  };
}
