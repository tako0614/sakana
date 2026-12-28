import { labels as enactmentLabels } from '../../host/physics/enactment-history.js';
import { effectiveDates, effectRule } from '../conduct/effect.js';
import { COMMUNITY_PURPOSE } from '../../constitution/charter.js';
import { proposalListButton } from './proposal-panel.js';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  PermissionFlagsBits,
  StringSelectMenuBuilder,
  type Message,
} from 'discord.js';
import {
  resolveCourtChannelId,
  resolvePoliceDryRun,
  resolveParliamentChannelId,
  resolveRulesChannelId,
} from '../../config.js';
import type { LawExecutionContext } from '../../constitution/types.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import { getReadyDiscordClient, NO_MENTIONS } from '../shared/discord.js';
import { sha256Hex } from '../shared/polity-utils.js';
import { INITIAL_SERVER_STATUTES, temporaryRestrictionText } from '../conduct/index.js';

/**
 * Live Rules Channel Guide ("かんたんルール") (`laws/governance/rule-guide.ts`).
 *
 * SINGLE SOURCE OF TRUTH for the human-facing server rules displayed in:
 * 1. Discord `#ルール` channel (single auto-updated message, edited in-place whenever rules change)
 * 2. Discord `/rules` command
 * 3. Optional Web rules page
 */

export interface RuleGuideItem {
  readonly id: string;
  readonly title: string;
  readonly lines: readonly string[];
}

export const RULE_GUIDE_HEADING = '## かんたんルール';

/**
 * Human-readable community rules derived directly from the detailed internal statute registry
 * (`laws/conduct/index.ts`). Amendable through the normal Tier 2 governance cycle.
 */
export const SERVER_RULE_GUIDE_ITEMS: readonly RuleGuideItem[] = INITIAL_SERVER_STATUTES.map((statute) => ({
  id: statute.id,
  title: statute.title,
  lines: statute.publicLines,
}));

export function rulesChannelIdFor(): string | null {
  return resolveRulesChannelId();
}

export interface RenderedRuleGuidePayload {
  readonly content: string;
  readonly description: string;
  readonly embeds: readonly EmbedBuilder[];
  readonly contentHash: string;
  readonly components: readonly ActionRowBuilder<ButtonBuilder>[];
}

export function buildRuleGuidePayload(
  guildId: string,
  _webBaseUrl?: string | null,
  _gitRefLabel?: string | null,
): RenderedRuleGuidePayload {
  const parlCh = resolveParliamentChannelId();
  const courtCh = resolveCourtChannelId();
  const itemBlocks = [COMMUNITY_PURPOSE, ...SERVER_RULE_GUIDE_ITEMS.map(
    (item) => `- **${item.title}**　${item.lines.join(' ')}`,
  )];

  const footerBlock = [
    '### 困ったとき',
    '- **通報**　問題の発言に `@通報` と返信。非公開で知らせるには、投稿の「アプリ」→「このメッセージを通報」。',
    '- **弁明・異議**　' + (courtCh ? '<#' + courtCh + '> ' : '下の') + '「自分の案件」から。提出した内容は公開されます。',
    '- **ルールの相談・改正**　' + (parlCh ? '<#' + parlCh + '> のスレッドに返信できます。' : '「議案を見る」から提案を確認できます。'),
    '',
    effectRule.text,
    resolvePoliceDryRun()
      ? '現在はテスト運用中です。審査や通知は行いますが、警察による投稿削除・参加制限は行いません。'
      : '処分は裁判所の判決後に行います。今すぐ被害を止める必要があるときだけ、先に投稿の削除や一時制限を行います。',
    '自動投票では、各自が公開した元の発言をもとに改正案との適合度を推定します。50%は中立です。参加の停止・再開は「自動投票」から。',
  ].join('\n');

  const description = [itemBlocks.join('\n'), footerBlock].join('\n\n');
  let content = `${RULE_GUIDE_HEADING}\n\n${description}`;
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
    new ButtonBuilder().setCustomId(`polity:rules:details:${guildId}`).setLabel('判断基準と対象外').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`polity:participation:${guildId}`).setLabel('自動投票').setStyle(ButtonStyle.Secondary),
    proposalListButton(),
    new ButtonBuilder().setCustomId(`polity:court:mycases:${guildId}`).setLabel('自分の案件').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`polity:rules:guide:${guildId}`).setLabel('使いかた').setStyle(ButtonStyle.Secondary),
  );

  const embedsDigest = embeds.map((e) => e.data.description ?? '').join('|');
  const contentHash = sha256Hex(JSON.stringify([content, embedsDigest, row.toJSON()]));

  return { content, description: embeds.length ? '' : description, embeds, contentHash, components: [row] };
}

export function ruleDetailsPanel(guildId: string, selectedId?: string, procedure = false, storage?: PolityStorage) {
  const selected = INITIAL_SERVER_STATUTES.find((rule) => rule.id === selectedId);
  const select = new StringSelectMenuBuilder()
    .setCustomId(`polity:rules:select:${guildId}`)
    .setPlaceholder('知りたいルールを選んでください')
    .addOptions(INITIAL_SERVER_STATUTES.map((rule) => ({
      label: rule.title, value: rule.id, default: selected?.id === rule.id,
    })));
  const list = (lines: readonly string[]) => lines.map((v) => `・${v}`).join('\n');
  const fields = !selected ? [] : procedure ? [
    { name: '自動検知', value: selected.detectionSummary },
    { name: '一時制限をしない場合', value: list(selected.arrestCriteria.forbidArrestWhen) },
    { name: '一時制限', value: temporaryRestrictionText(selected) },
    { name: '初回の対応', value: selected.sanctionGuideline.firstOffense },
    { name: '繰り返しと重大な例外', value: selected.sanctionGuideline.severeOrRepeat },
  ] : [
    { name: 'このルールの目的', value: selected.rationale },
    { name: '対象となる行為', value: list(selected.elements) },
    { name: '対象外の例', value: list(selected.explicitExemptions) },
  ];
  const effectiveAt = selected && storage ? effectiveDates(storage)[selected.id] : undefined;
  if (effectiveAt) fields.push({ name: '現行の基準の施行日時',
    value: '<t:' + Math.floor(effectiveAt / 1000) + ':F>\n' + effectRule.text });
  if (storage?.enactments?.length) fields.push({ name: '法全体の施行履歴（直近5件）',
    value: storage.enactments.slice(-5).reverse().map(row =>
      '#' + row.sequence + ' ' + enactmentLabels[row.kind] + ' · ' + row.commit.slice(0, 12) +
      (row.atMs === null ? ' · 日時不明' : ' · <t:' + Math.floor(row.atMs / 1000) + ':f>')).join('\n') });
  const embed = new EmbedBuilder().setTitle(selected?.title ?? '判断基準と対象外')
    .setDescription(selected ? selected.publicLines.join('\n') : '下のメニューから、気になる項目だけ確認できます。')
    .addFields(fields);
  const components: Array<ActionRowBuilder<StringSelectMenuBuilder> | ActionRowBuilder<ButtonBuilder>> = [
    new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select),
  ];
  if (selected) {
    components.push(new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(`polity:rules:${procedure ? 'scope' : 'procedure'}:${guildId}:${selected.id}`)
        .setLabel(procedure ? '対象と対象外に戻る' : '検知と処分の基準').setStyle(ButtonStyle.Secondary),
    ));
  }
  return { embeds: [embed], components, allowedMentions: NO_MENTIONS };
}

interface StoredRuleGuideState {
  readonly messageId: string;
  readonly contentHash: string;
  readonly updatedAtMs: number;
}

const syncInFlight = new Set<string>();

/**
 * Ensures the configured `#ルール` channel holds a single up-to-date "かんたんルール" message
 * with native controls that open private panels.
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

    const rendered = buildRuleGuidePayload(guildId);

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
