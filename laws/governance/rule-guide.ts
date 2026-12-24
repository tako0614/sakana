import { createHash } from 'node:crypto';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  PermissionFlagsBits,
  type Client,
  type Message,
} from 'discord.js';
import { POLITY_CONFIG } from '../../config.js';
import type { LawExecutionContext } from '../../constitution/types.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import { BANNED_WORDS, FLOOD_EXEMPT_CHANNEL_IDS, POLICE_THRESHOLDS } from '../police/rules.js';
import type { WebPortalSyncApi } from '../society/web-portal/api.js';

/**
 * Live Rules Channel Guide ("かんたんルール") (`laws/governance/rule-guide.ts`).
 *
 * SINGLE SOURCE OF TRUTH for the human-facing server rules displayed in:
 * 1. Discord `#ルール` channel (single auto-updated message, edited in-place whenever rules change)
 * 2. Discord `/rules` command
 * 3. Web Console Server Rules page (`https://sakana.takos.jp/<guildId>`)
 *
 * Periodic governance may amend `SERVER_RULE_GUIDE_ITEMS` alongside `laws/police/rules.ts`
 * so the pinned/persistent guide in `#ルール` stays strictly synchronized with live law.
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
    id: 'sharing-and-invites',
    title: '共有と招待',
    lines: [
      '自作の記事やプログラムの紹介は自由です。',
      '友達の招待やメンションも OK です。コードの盗用・無断使用の相談もできます。',
    ],
  },
  {
    id: 'promotion',
    title: '宣伝',
    lines: [
      '宣伝は <#1269637837041565769> へお願いします。',
      '自作のちょっとした紹介だけなら雑談などでも構いません。',
    ],
  },
  {
    id: 'security-ethics',
    title: '技術交流（攻撃行為の禁止）',
    lines: [
      '攻撃手法や脆弱性の解説・被害相談は OK です。',
      'ここで主体となって攻撃の仲間を募ったり、指示・手配をしたりしないでください。',
    ],
  },
  {
    id: 'no-od-drugs',
    title: 'OD・薬物乱用',
    lines: [
      '故意の過量摂取（OD）や薬物乱用は禁止です。',
      '**相談や救助のお願いは違反になりません。**',
    ],
  },
  {
    id: 'ai-safety',
    title: 'AI への相談・提案',
    lines: [
      'AI にルールや権限を無視させる指示（プロンプトインジェクション）は禁止です。',
      '問題のある指示の引用や、仕組みへの批判・改善提案は OK です。',
    ],
  },
];

export function rulesChannelIdFor(): string | null {
  const raw = process.env.POLITY_RULES_CHANNEL_ID !== undefined
    ? process.env.POLITY_RULES_CHANNEL_ID
    : POLITY_CONFIG.discord.rulesChannelId;
  return raw.trim() || null;
}

export interface RenderedRuleGuidePayload {
  readonly content: string;
  readonly contentHash: string;
  readonly components: readonly ActionRowBuilder<ButtonBuilder>[];
}

export function buildRuleGuidePayload(guildId: string, webBaseUrl?: string | null): RenderedRuleGuidePayload {
  const origin = (webBaseUrl ?? POLITY_CONFIG.web.publicUrl).trim().replace(/\/+$/, '');
  const rulesUrl = `${origin}/${encodeURIComponent(guildId)}`;
  const contextUrl = `${rulesUrl}/context`;
  const changesUrl = `${rulesUrl}/changes`;

  const itemBlocks = SERVER_RULE_GUIDE_ITEMS.map(
    (item) => `**${item.title}**\n${item.lines.join('\n')}`,
  );

  const burstSec = Math.round(POLICE_THRESHOLDS.shortBurstWindowMs / 1000);
  const dupSec = Math.round(POLICE_THRESHOLDS.duplicateWindowMs / 1000);
  const timeoutMin = Math.round(POLICE_THRESHOLDS.provisionalTimeoutMs / 60_000);
  const autoPoliceLines = [
    `- 短時間連投（${burstSec}秒に ${POLICE_THRESHOLDS.shortBurstCount}件以上）・同一文連投（${dupSec}秒に ${POLICE_THRESHOLDS.duplicateCount}回以上）・全体メンション乱用（${burstSec}秒に ${POLICE_THRESHOLDS.massMentionCount}回以上）は自動検知されます。`,
    ...(BANNED_WORDS.length > 0
      ? [`- 禁止ワード: ${BANNED_WORDS.map((w) => `\`${w}\``).join(' / ')}`]
      : []),
    ...(FLOOD_EXEMPT_CHANNEL_IDS.length > 0
      ? [`- 連投検知の対象外: ${FLOOD_EXEMPT_CHANNEL_IDS.map((id) => `<#${id}>`).join(' ')}`]
      : []),
    `- 重度・再発時のみ最大 ${timeoutMin}分の暫定クールダウンが入りますが、誤検知は弁明で即時解除されます。`,
  ];

  const helpBlock = [
    '### 困ったとき',
    '- **違反を通報する**：該当メッセージに返信して `@通報`',
    '- **誤検知・異議申し立て**：Bot からの非公開 DM に返信、または `/appeal submit`',
  ].join('\n');

  const contextCtaBlock = [
    '### コンテキストの編集',
    'ルールへの要望やサーバーに望む雰囲気は、あなたのコンテキストから次のルール見直し・採決に反映されます。',
    `普段の公開発言から自動で更新されますが、いつでも自分で書き換え・停止できます → [コンテキストを編集する](<${contextUrl}>)（または \`/mycontext\`）`,
    `-# 稼働コードと連動して自動更新されます。 [稼働コード](<${rulesUrl}>) · [改正履歴](<${changesUrl}>)`,
  ].join('\n');

  const sections = [
    RULE_GUIDE_HEADING,
    ...itemBlocks,
    `**スパム・連投の自動検知**\n${autoPoliceLines.join('\n')}`,
    helpBlock,
    contextCtaBlock,
  ];

  let content = sections.join('\n\n');
  if (content.length > 1980) {
    // Keep heading, police summary, help, and context CTA intact if many items are added in the future.
    const fixedTail = `\n\n**スパム・連投の自動検知**\n${autoPoliceLines.join('\n')}\n\n${helpBlock}\n\n${contextCtaBlock}`;
    const maxBody = Math.max(200, 1960 - RULE_GUIDE_HEADING.length - fixedTail.length);
    const trimmedBody = itemBlocks.join('\n\n').slice(0, maxBody);
    content = `${RULE_GUIDE_HEADING}\n\n${trimmedBody}${fixedTail}`;
  }

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('コンテキストを編集').setURL(contextUrl),
    new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('稼働コードを見る').setURL(rulesUrl),
    new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('改正履歴').setURL(changesUrl),
  );

  const contentHash = createHash('sha256')
    .update(`${content}|${contextUrl}|${rulesUrl}|${changesUrl}`)
    .digest('hex');

  return { content, contentHash, components: [row] };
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
 * - Never double-posts (reuses stored messageId or existing Bot message with matching heading).
 * - Only calls Discord `edit()` when content or button links actually changed.
 * - Strictly disables pings (`allowedMentions: { parse: [] }`).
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
    const client = (ctx.host.discord as { client?: Client } | null)?.client;
    if (!client) return { status: 'skipped', reason: 'no_discord_client' };

    const channel = await client.channels?.fetch?.(channelId).catch(() => null);
    if (!channel || !('isTextBased' in channel) || !channel.isTextBased() || !('send' in channel)) {
      return { status: 'skipped', reason: 'channel_unavailable' };
    }
    if ('id' in channel && channel.id && channel.id !== channelId) {
      return { status: 'skipped', reason: 'channel_id_mismatch' };
    }
    if ('guildId' in channel && channel.guildId && channel.guildId !== guildId) {
      return { status: 'skipped', reason: 'guild_mismatch' };
    }

    const meId = client.user?.id ?? null;
    if ('guild' in channel && channel.guild && 'permissionsFor' in channel) {
      const me = channel.guild.members?.me;
      const perms = me ? channel.permissionsFor(me) : null;
      if (perms && !perms.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages])) {
        ctx.log('warn', 'Missing permission to post in rules channel', { guildId, channelId });
        return { status: 'skipped', reason: 'missing_permissions' };
      }
    }

    const portal = ctx.services.get<WebPortalSyncApi>('society/web-portal');
    const rulesUrl = portal?.rulesUrl(guildId);
    const webBase = rulesUrl ? rulesUrl.replace(new RegExp(`/${guildId}$`), '') : POLITY_CONFIG.web.publicUrl;
    const rendered = buildRuleGuidePayload(guildId, webBase);

    const kvKey = `rule_guide_msg:${guildId}:${channelId}`;
    const saved = storage.getLawKv<StoredRuleGuideState>('governance', kvKey);

    const isOwnGuideMessage = (m: Message): boolean => {
      if (m.webhookId) return false;
      if (meId && m.author?.id !== meId) return false;
      return typeof m.content === 'string' && m.content.startsWith(RULE_GUIDE_HEADING);
    };

    let existing: Message | null = null;
    if (saved?.messageId && 'messages' in channel && channel.messages?.fetch) {
      const fetched = await channel.messages.fetch(saved.messageId).catch(() => null);
      if (fetched && isOwnGuideMessage(fetched as Message)) {
        existing = fetched as Message;
      }
    }

    if (!existing && 'messages' in channel && channel.messages?.fetch) {
      const recent = await channel.messages.fetch({ limit: 50 }).catch(() => null);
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
      components: [...rendered.components],
      allowedMentions: { parse: [] as const },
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

    const sent = (await channel.send(payload)) as { id: string };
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
