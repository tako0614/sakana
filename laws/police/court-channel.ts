import { createHash } from 'node:crypto';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  type Client,
  type ForumChannel,
  type ThreadChannel,
} from 'discord.js';
import { POLITY_CONFIG } from '../../config.js';
import type { LawExecutionContext } from '../../constitution/types.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import type { WebPortalSyncApi } from '../society/web-portal/api.js';
import type { PoliceCase } from './api.js';

/**
 * Public Court Forum Integration (`laws/police/court-channel.ts`).
 *
 * Publishes enforced police cases and appeal verdicts transparently into `#裁判所` (Forum Channel)
 * using the guild's native status tags (`処分中` / `処分確定` / `責任なし` / `取消`), while keeping
 * zero `@` pings (`allowedMentions: { parse: [] }`) and simultaneously preserving DM / `/appeal` /
 * Web `/court` appeal pathways so even timed-out citizens can always contest sanctions.
 */

export function policeCourtChannelIdFor(): string | null {
  const raw = process.env.POLITY_COURT_CHANNEL_ID;
  if (raw !== undefined) return raw.trim() || null;
  return POLITY_CONFIG.discord.courtChannelId.trim() || null;
}

interface StoredCourtCaseThread {
  readonly threadId: string;
  readonly starterMessageId?: string | null;
  readonly lastHash?: string;
  readonly lastStatus?: string;
}

export interface CourtThreadCaseBinding {
  readonly caseId: string;
  readonly guildId: string;
  readonly targetUserId: string;
}

function resolveCourtTagIds(forum: ForumChannel, preferredNames: readonly string[]): string[] {
  const tags = Array.isArray(forum.availableTags) ? forum.availableTags : [];
  for (const name of preferredNames) {
    const found = tags.find((t) => t.name === name);
    if (found?.id) return [found.id];
  }
  return [];
}

function hashText(s: string): string {
  return createHash('sha256').update(s).digest('hex').slice(0, 16);
}

export function findCourtThreadCase(storage: PolityStorage, threadId: string): CourtThreadCaseBinding | null {
  if (!threadId) return null;
  return storage.getLawKv<CourtThreadCaseBinding>('police', `police_court_thread_by_tid:${threadId}`) ?? null;
}

export async function syncPoliceCaseCourtThread(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  policeCase: PoliceCase,
  options: {
    readonly appealed?: boolean;
    readonly recommendedTimeoutMinutes?: number;
  } = {},
): Promise<string | null> {
  const client = (ctx.host.discord as { client?: Client } | null)?.client;
  const courtChId = policeCourtChannelIdFor();
  if (!client?.isReady?.() || !courtChId) return null;

  const kvKey = `police_court_thread:${policeCase.caseId}`;
  const existing = storage.getLawKv<StoredCourtCaseThread>('police', kvKey);

  // Immediately dismissed false reports (no sanction, no prior court thread) do not create unnecessary public threads.
  if (policeCase.status === 'acquitted' && !existing?.threadId && !options.appealed) {
    return null;
  }

  const ch = await client.channels?.fetch?.(courtChId).catch(() => null);
  if (!ch || ch.type !== ChannelType.GuildForum) return null;
  const forum = ch as ForumChannel;

  const appealed = Boolean(options.appealed || (policeCase.defenseText && policeCase.defenseText.trim().length > 0));
  const portal = ctx.services.get<WebPortalSyncApi>('society/web-portal');
  const courtUrl =
    portal?.courtUrl?.(policeCase.guildId) ??
    `${POLITY_CONFIG.web.publicUrl.replace(/\/+$/, '')}/${encodeURIComponent(policeCase.guildId)}/court`;

  const statusLabel =
    policeCase.status === 'acquitted'
      ? '無罪・処罰取消'
      : appealed
        ? '違反確定（異議棄却）'
        : '処罰適用中（異議申立受付）';

  const preferredTags =
    policeCase.status === 'acquitted'
      ? ['責任なし', '取消']
      : appealed
        ? ['処分確定', '棄却']
        : ['処分中', '回答待ち'];
  const tagIds = resolveCourtTagIds(forum, preferredTags);

  const lines = [
    `**[裁判所・${statusLabel}] 案件 \`${policeCase.caseId}\`**`,
    `ルール: \`${policeCase.ruleId}\` ｜ 重大度: \`${policeCase.severity}\` ｜ 対象ユーザーID: \`${policeCase.targetUserId}\``,
    `\n**事案・証拠概要:**\n${policeCase.evidenceSummary.slice(0, 650)}`,
    policeCase.verdictReason ? `\n**判断理由:**\n${policeCase.verdictReason.slice(0, 400)}` : '',
    policeCase.defenseText ? `\n**当事者からの異議申し立て:**\n${policeCase.defenseText.slice(0, 450)}` : '',
    !appealed && policeCase.status === 'sanctioned'
      ? `\n**異議申し立て（無罪請求・7日以内）:**\n- このスレッドへの当事者本人からの返信（タイムアウト中で発言できない場合は Bot への DM 返信・\`/appeal submit\`・Web 裁判所から常時提出できます）`
      : '',
  ].filter(Boolean);
  const content = lines.join('\n').slice(0, 1980);
  const components = [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Web 裁判所を開く').setURL(courtUrl),
    ),
  ];
  const nextHash = hashText(`${policeCase.status}|${appealed}|${content}`);

  if (!existing?.threadId) {
    try {
      const threadName = `【${statusLabel}】${policeCase.ruleId} (${policeCase.caseId.slice(-6)})`.slice(0, 96);
      const created = await forum.threads.create({
        name: threadName,
        ...(tagIds.length > 0 ? { appliedTags: tagIds } : {}),
        message: {
          content,
          components,
          allowedMentions: { parse: [] },
        },
      });
      const starter = await created.fetchStarterMessage().catch(() => null);
      const now = ctx.now();
      storage.setLawKv(
        'police',
        kvKey,
        { threadId: created.id, starterMessageId: starter?.id ?? null, lastHash: nextHash, lastStatus: statusLabel },
        now,
      );
      storage.setLawKv(
        'police',
        `police_court_thread_by_tid:${created.id}`,
        { caseId: policeCase.caseId, guildId: policeCase.guildId, targetUserId: policeCase.targetUserId },
        now,
      );
      return `https://discord.com/channels/${encodeURIComponent(policeCase.guildId)}/${encodeURIComponent(created.id)}`;
    } catch (err) {
      ctx.log('warn', 'Failed to create #裁判所 police case thread', { caseId: policeCase.caseId, error: String(err) });
      return null;
    }
  }

  const threadUrl = `https://discord.com/channels/${encodeURIComponent(policeCase.guildId)}/${encodeURIComponent(existing.threadId)}`;
  if (existing.lastHash === nextHash) return threadUrl;

  try {
    const thread = (await client.channels?.fetch?.(existing.threadId).catch(() => null)) as ThreadChannel | null;
    if (thread && thread.isThread()) {
      if (tagIds.length > 0 && 'setAppliedTags' in thread && typeof thread.setAppliedTags === 'function') {
        await thread.setAppliedTags(tagIds).catch(() => {});
      }
      const starter = existing.starterMessageId
        ? await thread.messages.fetch(existing.starterMessageId).catch(() => null)
        : await thread.fetchStarterMessage().catch(() => null);
      if (starter && typeof starter.edit === 'function') {
        await starter.edit({ content, components, allowedMentions: { parse: [] } }).catch(() => {});
      }
      if (appealed && existing.lastStatus !== statusLabel) {
        const timeoutNote =
          policeCase.status === 'sanctioned' && options.recommendedTimeoutMinutes && options.recommendedTimeoutMinutes > 0
            ? `\n制裁: ${options.recommendedTimeoutMinutes} 分タイムアウト`
            : policeCase.status === 'acquitted'
              ? '\n措置: 適用中だった処罰を即時解除しました。'
              : '';
        await thread
          .send({
            content: `**【再審判決: ${statusLabel}】**\n理由: ${policeCase.verdictReason ?? '再審完了'}${timeoutNote}`,
            allowedMentions: { parse: [] },
          })
          .catch(() => {});
      }
      storage.setLawKv(
        'police',
        kvKey,
        {
          threadId: existing.threadId,
          starterMessageId: starter?.id ?? existing.starterMessageId ?? null,
          lastHash: nextHash,
          lastStatus: statusLabel,
        },
        ctx.now(),
      );
    }
  } catch (err) {
    ctx.log('warn', 'Failed to update #裁判所 police case thread', { caseId: policeCase.caseId, error: String(err) });
  }
  return threadUrl;
}
