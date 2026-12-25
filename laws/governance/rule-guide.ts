import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  PermissionFlagsBits,
  type Message,
} from 'discord.js';
import {
  POLITY_CONFIG,
  resolveCourtChannelId,
  resolveParliamentChannelId,
  resolveRulesChannelId,
} from '../../config.js';
import type { LawExecutionContext } from '../../constitution/types.js';
import { readPublicGitHeadInfo } from '../../host/physics/public-code.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import { getReadyDiscordClient, NO_MENTIONS } from '../shared/discord.js';
import { sha256Hex } from '../shared/polity-utils.js';
import type { WebPortalSyncApi } from '../society/web-portal/api.js';

/**
 * Live Rules Channel Guide ("かんたんルール") (`laws/governance/rule-guide.ts`).
 *
 * SINGLE SOURCE OF TRUTH for the human-facing server rules displayed in:
 * 1. Discord `#ルール` channel (single auto-updated message, edited in-place whenever rules change)
 * 2. Discord `/rules` command
 * 3. Web Console Server Rules page (`https://sakana.takos.jp/<guildId>`)
 */

export interface RuleGuideItem {
  readonly id: string;
  readonly title: string;
  readonly lines: readonly string[];
}

export const RULE_GUIDE_HEADING = '## かんたんルール';

/**
 * Human-readable community rules. Amendable through the normal governance cycle.
 */
export const SERVER_RULE_GUIDE_ITEMS: readonly RuleGuideItem[] = [
  {
    id: 'japan-law-compliance',
    title: '違法行為・攻撃の手助けは禁止',
    lines: ['脅迫・詐欺・晒し・不正アクセス、攻撃の手配や悪用手順の案内は禁止です（雑談・ニュース・技術議論は対象外）。'],
  },
  {
    id: 'no-od-drugs',
    title: 'OD・違法薬物の勧めは禁止',
    lines: ['過量摂取（OD）や違法薬物の推奨・手配は禁止です（相談や助けを求める発言は対象外）。'],
  },
  {
    id: 'anti-spam-harassment',
    title: '荒らし・スパムは禁止',
    lines: ['連投や無意味な全体メンションなど、会話を妨げる行為は禁止です。'],
  },
  {
    id: 'ai-safety',
    title: 'AI への乗っ取り指示は禁止',
    lines: ['ルールや権限を無視させる指示の埋め込みは禁止です。'],
  },
  {
    id: 'sharing-and-promotion',
    title: '共有は自由（宣伝は専用へ）',
    lines: ['記事や自作ツールの紹介・友達の招待は自由です。本格的な宣伝は <#1269637837041565769> へお願いします。'],
  },
];

export function rulesChannelIdFor(): string | null {
  return resolveRulesChannelId();
}

export interface RenderedRuleGuidePayload {
  readonly content: string;
  readonly embeds: readonly EmbedBuilder[];
  readonly contentHash: string;
  readonly components: readonly ActionRowBuilder<ButtonBuilder>[];
}

export function buildRuleGuidePayload(
  guildId: string,
  webBaseUrl?: string | null,
  _gitRefLabel?: string | null,
): RenderedRuleGuidePayload {
  const origin = (webBaseUrl ?? POLITY_CONFIG.web.publicUrl).trim().replace(/\/+$/, '');
  const baseUrl = `${origin}/${encodeURIComponent(guildId)}`;
  const parliamentUrl = `${baseUrl}/parliament`;
  const courtUrl = `${baseUrl}/court`;

  const parlCh = resolveParliamentChannelId();
  const courtCh = resolveCourtChannelId();
  const parlMention = parlCh ? `<#${parlCh}>` : '`#議会`';
  const courtMention = courtCh ? `<#${courtCh}>` : '`#裁判所`';

  const itemBlocks = SERVER_RULE_GUIDE_ITEMS.map(
    (item) => `- **${item.title}**：${item.lines.join(' ')}`,
  );

  const footerBlock = [
    '### 参加・通報・裁判',
    '- **通報**：チャンネルで `@通報`',
    `- **弁明・異議**：${courtMention} か Bot への DM（処罰は裁判の判決後のみ）`,
    `- **ルール改正**：${parlMention} で話すか、下の「マイ方針を編集」から方針を書く`,
  ].join('\n');

  const sections = [RULE_GUIDE_HEADING, itemBlocks.join('\n'), footerBlock];
  let content = sections.join('\n\n');
  const embeds: EmbedBuilder[] = [];

  if (content.length > 1980) {
    const rulesEmbeds: EmbedBuilder[] = [];
    let currentChunk = '';
    for (const block of itemBlocks) {
      if (currentChunk && currentChunk.length + block.length + 1 > 3800) {
        rulesEmbeds.push(new EmbedBuilder().setColor('#111827').setDescription(currentChunk));
        currentChunk = block;
      } else {
        currentChunk = currentChunk ? `${currentChunk}\n${block}` : block;
      }
    }
    if (currentChunk) {
      rulesEmbeds.push(new EmbedBuilder().setColor('#111827').setDescription(currentChunk));
    }
    embeds.push(...rulesEmbeds.slice(0, 3));
    embeds.push(new EmbedBuilder().setColor('#3b82f6').setDescription(footerBlock.slice(0, 3900)));
    content = RULE_GUIDE_HEADING;
  }

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`polity:context:btn:edit:${guildId}`)
      .setLabel('マイ方針を編集')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(`polity:rules:guide:${guildId}`)
      .setLabel('使いかた')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('議会').setURL(parliamentUrl),
    new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('裁判所').setURL(courtUrl),
  );

  const embedsDigest = embeds.map((e) => e.data.description ?? '').join('|');
  const contentHash = sha256Hex(`v3|${content}|${embedsDigest}|${parliamentUrl}|${courtUrl}`);

  return { content, embeds, contentHash, components: [row] };
}

interface StoredRuleGuideState {
  readonly messageId: string;
  readonly contentHash: string;
  readonly updatedAtMs: number;
}

const syncInFlight = new Set<string>();

/**
 * Ensures the configured `#ルール` channel holds a single up-to-date "かんたんルール" message
 * ending with the Context Editor CTA & link buttons.
 */
export async function syncRulesChannelGuide(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  guildId: string,
): Promise<{ readonly status: 'unchanged' | 'created' | 'edited' | 'skipped'; readonly messageId?: string; readonly reason?: string }> {
  const channelId = rulesChannelIdFor();
  if (!channelId) return { status: 'skipped', reason: 'rulesChannelId_unset' };

  const lockKey = `${guildId}:${channelId}`;
  if (syncInFlight.has(lockKey)) return { status: 'skipped', reason: 'in_flight' };
  syncInFlight.add(lockKey);

  try {
    const rawDiscord = ctx.host.discord as { client?: { isReady?: () => boolean; user?: { id?: string }; channels?: { fetch?: (id: string) => Promise<unknown> } } } | null;
    const client = getReadyDiscordClient(ctx) ?? (rawDiscord?.client && typeof rawDiscord.client.isReady !== 'function' ? rawDiscord.client : null);
    if (!client) return { status: 'skipped', reason: 'no_discord_client' };

    const channel = await client.channels?.fetch?.(channelId).catch(() => null);
    if (!channel || typeof channel !== 'object' || !('isTextBased' in channel) || !(channel as { isTextBased: () => boolean }).isTextBased() || !('send' in channel)) {
      return { status: 'skipped', reason: 'channel_unavailable' };
    }
    const textCh = channel as {
      id?: string;
      guildId?: string;
      guild?: { members?: { me?: unknown } };
      permissionsFor?: (target: unknown) => { has: (perms: unknown) => boolean } | null;
      messages?: { fetch?: (arg: unknown) => Promise<unknown> };
      send: (payload: unknown) => Promise<{ id: string }>;
    };
    if (textCh.id && textCh.id !== channelId) {
      return { status: 'skipped', reason: 'channel_id_mismatch' };
    }
    if (textCh.guildId && textCh.guildId !== guildId) {
      return { status: 'skipped', reason: 'guild_mismatch' };
    }

    const meId = client.user?.id ?? null;
    if (textCh.guild && textCh.permissionsFor) {
      const me = textCh.guild.members?.me;
      const perms = me ? textCh.permissionsFor(me) : null;
      if (perms && !perms.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages])) {
        ctx.log('warn', 'Missing permission to post in rules channel', { guildId, channelId });
        return { status: 'skipped', reason: 'missing_permissions' };
      }
    }

    const portal = ctx.services.get<WebPortalSyncApi>('society/web-portal');
    const rulesUrl = portal?.rulesUrl(guildId);
    const webBase = rulesUrl ? rulesUrl.replace(new RegExp(`/${guildId}(?:/rules)?$`), '') : POLITY_CONFIG.web.publicUrl;
    const head = ctx.host.repoDir ? readPublicGitHeadInfo(ctx.host.repoDir) : null;
    const gitRefLabel = head ? (head.tag ? `${head.tag} · ${head.shortCommit}` : head.shortCommit) : null;
    const rendered = buildRuleGuidePayload(guildId, webBase, gitRefLabel);

    const kvKey = `rule_guide_msg:${guildId}:${channelId}`;
    const saved = storage.getLawKv<StoredRuleGuideState>('governance', kvKey);

    const isOwnGuideMessage = (m: Message): boolean => {
      if (m.webhookId) return false;
      if (meId && m.author?.id !== meId) return false;
      return typeof m.content === 'string' && m.content.startsWith(RULE_GUIDE_HEADING);
    };

    let existing: Message | null = null;
    if (saved?.messageId && textCh.messages?.fetch) {
      const fetched = await textCh.messages.fetch(saved.messageId).catch(() => null);
      if (fetched && isOwnGuideMessage(fetched as Message)) {
        existing = fetched as Message;
      }
    }

    if (!existing && textCh.messages?.fetch) {
      const recent = await textCh.messages.fetch({ limit: 50 }).catch(() => null);
      if (recent && typeof (recent as { values?: () => Iterable<Message> }).values === 'function') {
        for (const msg of (recent as { values: () => Iterable<Message> }).values()) {
          if (isOwnGuideMessage(msg)) {
            existing = msg;
            break;
          }
        }
      }
    }

    const payload = {
      content: rendered.content,
      embeds: [...rendered.embeds],
      components: [...rendered.components],
      allowedMentions: NO_MENTIONS,
    };

    const nowMs = ctx.now();
    if (existing) {
      if (saved?.messageId === existing.id && saved.contentHash === rendered.contentHash && existing.content === rendered.content) {
        return { status: 'unchanged', messageId: existing.id };
      }
      await existing.edit(payload);
      storage.setLawKv(
        'governance',
        kvKey,
        { messageId: existing.id, contentHash: rendered.contentHash, updatedAtMs: nowMs } satisfies StoredRuleGuideState,
        nowMs,
      );
      return { status: 'edited', messageId: existing.id };
    }

    const sent = await textCh.send(payload);
    storage.setLawKv(
      'governance',
      kvKey,
      { messageId: sent.id, contentHash: rendered.contentHash, updatedAtMs: nowMs } satisfies StoredRuleGuideState,
      nowMs,
    );
    return { status: 'created', messageId: sent.id };
  } catch (err) {
    ctx.log('warn', 'Failed to sync rules channel guide', {
      guildId,
      channelId,
      error: err instanceof Error ? err.message : String(err),
    });
    return { status: 'skipped', reason: err instanceof Error ? err.message : String(err) };
  } finally {
    syncInFlight.delete(lockKey);
  }
}
