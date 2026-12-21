import type { Message } from 'discord.js';
import type { LawExecutionContext, LawModule, RuntimeEvent } from '../../../constitution/types.js';
import type { CourtLawApi } from '../../organs/court/api.js';

export const CHANNEL_BOUNDARY_CONFIG = {
  /** Channel IDs where sharing external Discord invites is explicitly permitted. */
  promoAllowedChannelIds: (process.env.POLITY_PROMO_CHANNEL_IDS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  /** Max unsolicited external invite posts by the same user outside promo channels within windowMs before action. */
  maxInvitesInWindow: 2,
  windowMs: 10 * 60_000,
};

const INVITE_REGEX = /(?:https?:\/\/)?(?:discord\.gg|discord\.com\/invite)\/[A-Za-z0-9-]{4,}/i;

export function containsExternalDiscordInvite(content: string): boolean {
  return INVITE_REGEX.test(content);
}

export function createChannelBoundaryRule(): LawModule {
  const inviteHistory = new Map<string, number[]>();

  return {
    manifest: {
      domain: 'rules/channel-boundary',
      category: 'rule',
      title: '宣伝・外部招待境界法',
      version: '1.0.0',
      statuteSummary: '宣伝チャンネル以外での連続的な外部Discord招待リンク投稿を決定論的に抑止。',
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
      if (CHANNEL_BOUNDARY_CONFIG.promoAllowedChannelIds.includes(snap.channelId)) return;
      if (!containsExternalDiscordInvite(snap.content)) return;

      const now = ctx.now();
      const key = `${snap.guildId}:${snap.authorId}`;
      const list = (inviteHistory.get(key) ?? []).filter((ts) => now - ts <= CHANNEL_BOUNDARY_CONFIG.windowMs);
      list.push(now);
      inviteHistory.set(key, list);

      if (list.length > CHANNEL_BOUNDARY_CONFIG.maxInvitesInWindow) {
        const rawMsg = snap.raw as Message | undefined;
        if (rawMsg && typeof rawMsg.delete === 'function') {
          await rawMsg.delete().catch(() => {});
        }
        const court = ctx.services.get<CourtLawApi>('organs/court');
        if (court) {
          await court.fileViolationCase({
            guildId: snap.guildId,
            ruleId: 'rules/channel-boundary',
            targetUserId: snap.authorId,
            channelId: snap.channelId,
            messageId: snap.id,
            severity: 'low',
            evidenceSummary: `宣伝チャンネル以外での外部Discord招待リンク連続投稿（${list.length}回/10分）を検知しました。`,
          });
        }
      }
    },
  };
}
