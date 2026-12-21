import type { Message } from 'discord.js';
import type { LawExecutionContext, LawModule, RuleStatuteSpec, RuntimeEvent } from '../../../constitution/types.js';
import type { CourtLawApi } from '../../organs/court/api.js';
import type { RuleModuleApi } from '../core-civility/index.js';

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

export const CHANNEL_BOUNDARY_RULE_SPEC: RuleStatuteSpec = {
  ruleCode: 'R-04',
  domain: 'rules/channel-boundary',
  title: '宣伝・外部招待境界法',
  summary: '宣伝許可チャンネル以外での連続的な外部Discordサーバー招待リンク投稿を決定論的に抑止し、チャンネルの秩序を保ちます。',
  severity: 'low',
  detectionMode: 'deterministic',
  prohibitedBehaviors: [
    `宣伝許可チャンネル以外で${CHANNEL_BOUNDARY_CONFIG.windowMs / 60_000}分間に${CHANNEL_BOUNDARY_CONFIG.maxInvitesInWindow + 1}回以上の外部Discord招待リンク連投`,
  ],
  protectedBoundaries: [
    '会話の文脈に沿った単発（10分2回以内）のサーバー紹介や公式コミュニティ案内は許可されます',
    'GitHub・技術ブログ・ドキュメント・自作アプリURLの共有は本ルールの制限対象外です',
    '宣伝許可チャンネル内での招待リンク共有は制限されません',
  ],
  enforcementLadder: [
    '1. 10分間の許容回数を超過した招待リンク投稿のみを削除',
    '2. 本人へ非公開DMで通知（必要なら宣伝チャンネルを案内）',
    '3. 文脈上必要な案内だった場合は非公開DM弁明で解除可能',
  ],
  liveParameters: {
    maxInvitesInWindow: CHANNEL_BOUNDARY_CONFIG.maxInvitesInWindow,
    windowMinutes: CHANNEL_BOUNDARY_CONFIG.windowMs / 60_000,
    promoAllowedChannelsConfigured: CHANNEL_BOUNDARY_CONFIG.promoAllowedChannelIds.length,
  },
};

export function createChannelBoundaryRule(): LawModule<RuleModuleApi> {
  const inviteHistory = new Map<string, number[]>();

  const api: RuleModuleApi = {
    getRuleSpec: () => CHANNEL_BOUNDARY_RULE_SPEC,
  };

  return {
    manifest: {
      domain: 'rules/channel-boundary',
      category: 'rule',
      title: CHANNEL_BOUNDARY_RULE_SPEC.title,
      version: '2.0.0',
      statuteSummary: CHANNEL_BOUNDARY_RULE_SPEC.summary,
      capabilities: ['discord.read', 'discord.moderate', 'db.polity.read', 'db.polity.write', 'audit.append'],
      dependsOn: ['organs/court'],
      eventTimeoutMs: 3_000,
      ruleSpec: CHANNEL_BOUNDARY_RULE_SPEC,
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
