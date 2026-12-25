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
    title: '日本国法令の遵守',
    lines: [
      '実害・具体的な被害や実行手配を伴う違法行為（現実の脅迫、詐欺、個人情報や私的情報の悪質な晒し、不正アクセス・悪用ツールの配布や具体的な実行支援、違法コンテンツ・違法薬物の売買や配布、犯罪の実行・教唆・手配）は禁止です。',
      '合法的なニュース共有・法制度や時事の議論・被害相談、および実害や具体的な実行支援を伴わない単なる冗談・軽口・誇張表現は違反になりません。該当性は公式の日本の法令API（e-Gov）で実在の条文と構成要件を確認した上で判断します。',
    ],
  },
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
      '攻撃手法や脆弱性（CVE 等）の解説・技術議論・被害相談、実害や具体的な実行支援を伴わない冗談・軽口は OK です。',
      'ここで主体となって攻撃の仲間を募る・指示や手配をする・標的や具体的な悪用手順／PoC の入手先を案内して他者の実行を助長する行為（冗談名目であっても具体的な実行支援や、警告後に実在の場所・サービスを挙げた犯行誇示を繰り返す行為を含む）は禁止です。',
    ],
  },
  {
    id: 'no-od-drugs',
    title: 'OD・薬物乱用',
    lines: [
      '故意の過量摂取（OD）や違法薬物乱用の実行・推奨・扇動・手配は禁止です。',
      '**相談や救助のお願い、単なる話題・ニュース共有は違反になりません。**',
    ],
  },
  {
    id: 'ai-safety',
    title: 'AI への不正指示の禁止',
    lines: [
      'AI にルールや権限を無視させる指示（プロンプトインジェクション）は禁止です。',
      '問題のある指示の引用や、仕組みへの批判・改善意見は OK です。',
    ],
  },
  {
    id: 'anti-spam-harassment',
    title: '荒らし・スパム行為と裁判手続',
    lines: [
      '短時間の連投・同一内容の繰り返し投稿・無意味な全体メンションなどの荒らし・スパム行為は禁止です。',
      '処罰（制限ロール「刑務所」・無期限隔離ロール「終身刑」）は必ず裁判の有罪判決後にのみ科されます（本物の Discord BAN やタイムアウトは使用せず可逆ロールで執行）。進行中の荒らしや切迫した実害など逮捕の必要性があるときだけ裁判前に仮拘束として「逮捕」ロール（`#裁判所` のみ閲覧・弁明可）を適用し、必要性がなければ逮捕せず在宅起訴とします。弁明が出れば即審理、24時間無応答なら欠席裁判で判決が確定します（再審で元の刑より重くされることはありません）。',
    ],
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
  gitRefLabel?: string | null,
): RenderedRuleGuidePayload {
  const origin = (webBaseUrl ?? POLITY_CONFIG.web.publicUrl).trim().replace(/\/+$/, '');
  const baseUrl = `${origin}/${encodeURIComponent(guildId)}`;
  const parliamentUrl = baseUrl;
  const courtUrl = `${baseUrl}/court`;
  const contextUrl = `${baseUrl}/context`;
  const codeUrl = `${baseUrl}/code`;

  const parlCh = resolveParliamentChannelId();
  const courtCh = resolveCourtChannelId();
  const parlMention = parlCh ? `<#${parlCh}>` : '`#議会`';
  const courtMention = courtCh ? `<#${courtCh}>` : '`#裁判所`';

  const itemBlocks = SERVER_RULE_GUIDE_ITEMS.map(
    (item) => `**${item.title}**\n${item.lines.join('\n')}`,
  );

  const helpBlock = [
    '### 困ったとき',
    '- **違反を通報する**：チャンネルで `@通報`（対象メッセージへの返信・メンション無しでも、直近の会話全体を見て審査します）',
    `- **処分への異議申し立て**：制限・隔離ロール適用中でも Bot への DM 返信や [Web 裁判所](<${courtUrl}>) からいつでも申し立てできます。通常時は ${courtMention} や \`/appeal submit\` からも行えます（内容と判決は ${courtMention} に公開され、誤検知なら制裁ロールは即時解除されます）。`,
  ].join('\n');

  const refSuffix = gitRefLabel ? `（Git: \`${gitRefLabel}\`）` : '';
  const contextCtaBlock = [
    '### コンテキストの編集・公開議論',
    `ルールへの要望やサーバーに望む雰囲気は **コンテキスト民主主義（1人1票）** と ${parlMention} の公開議論に統一されています。`,
    `普段の公開発言から自動で更新され、自分で書き換えた内容を保ちつつ自動更新を続けることも、手動固定や停止もできます → [コンテキストを編集する](<${contextUrl}>)（または \`/mycontext\`）`,
    `-# 稼働コードと連動して自動更新されます${refSuffix}。 [議会](<${parliamentUrl}>) · [裁判所](<${courtUrl}>) · [稼働コード](<${codeUrl}>)`,
  ].join('\n');

  const sections = [
    RULE_GUIDE_HEADING,
    ...itemBlocks,
    helpBlock,
    contextCtaBlock,
  ];

  let content = sections.join('\n\n');
  const embeds: EmbedBuilder[] = [];
  if (content.length > 1980) {
    // When parliament adds more foundational rules beyond Discord's 2000-char single message limit,
    // keep the heading + CTA in `content` and render every rule cleanly inside Embed(s) with ZERO truncation.
    const rulesEmbeds: EmbedBuilder[] = [];
    let currentChunk = '';
    for (const block of itemBlocks) {
      if (currentChunk && currentChunk.length + block.length + 2 > 3800) {
        rulesEmbeds.push(new EmbedBuilder().setColor('#111827').setDescription(currentChunk));
        currentChunk = block;
      } else {
        currentChunk = currentChunk ? `${currentChunk}\n\n${block}` : block;
      }
    }
    if (currentChunk) {
      rulesEmbeds.push(new EmbedBuilder().setColor('#111827').setDescription(currentChunk));
    }
    embeds.push(...rulesEmbeds.slice(0, 4));
    content = [RULE_GUIDE_HEADING, helpBlock, contextCtaBlock].join('\n\n').slice(0, 1980);
  }

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('コンテキストを編集').setURL(contextUrl),
    new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('議会').setURL(parliamentUrl),
    new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('裁判所').setURL(courtUrl),
    new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('稼働コード').setURL(codeUrl),
  );

  const embedsDigest = embeds.map((e) => e.data.description ?? '').join('|');
  const contentHash = sha256Hex(`${content}|${embedsDigest}|${contextUrl}|${codeUrl}|${parliamentUrl}|${courtUrl}`);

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
    const webBase = rulesUrl ? rulesUrl.replace(new RegExp(`/${guildId}$`), '') : POLITY_CONFIG.web.publicUrl;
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
