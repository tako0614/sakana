import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  type ForumChannel,
  type ThreadChannel,
} from 'discord.js';
import { POLITY_CONFIG, resolveCourtChannelId } from '../../config.js';
import type { LawExecutionContext } from '../../constitution/types.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import { getReadyDiscordClient, NO_MENTIONS, resolveForumTagIds } from '../shared/discord.js';
import { formatDurationJa, formatRuleNameJa, formatSeverityJa, sha256Short } from '../shared/polity-utils.js';
import type { WebPortalSyncApi } from '../society/web-portal/api.js';
import type { PoliceCase } from './api.js';

/**
 * Public Court Forum Integration (`laws/police/court-channel.ts`).
 *
 * Publishes enforced police cases and appeal verdicts transparently into `#裁判所` (Forum Channel)
 * using native status tags (`処分中` / `処分確定` / `責任なし` / `取消`), with zero `@` pings
 * (`allowedMentions: { parse: [] }`), while keeping Bot DM and Web `/court` always available
 * during active timeouts.
 */

export function policeCourtChannelIdFor(): string | null {
  return resolveCourtChannelId();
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
    readonly plannedTimeoutMs?: number;
  } = {},
): Promise<string | null> {
  const client = getReadyDiscordClient(ctx);
  const courtChId = policeCourtChannelIdFor();
  if (!client || !courtChId) return null;

  const kvKey = `police_court_thread:${policeCase.caseId}`;
  const existing = storage.getLawKv<StoredCourtCaseThread>('police', kvKey);

  // Immediately dismissed false reports (no sanction, no prior court thread) do not create public threads.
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

  const ruleLabel = formatRuleNameJa(policeCase.ruleId);
  const severityLabel = formatSeverityJa(policeCase.severity);
  const statusLabel =
    policeCase.status === 'acquitted'
      ? '処分取消（違反なし）'
      : appealed
        ? '処分確定（異議棄却）'
        : '処分適用中（異議申し立て受付）';

  const preferredTags =
    policeCase.status === 'acquitted'
      ? ['責任なし', '取消']
      : appealed
        ? ['処分確定', '棄却']
        : ['処分中', '回答待ち'];
  const tagIds = resolveForumTagIds(forum, preferredTags);

  const timeoutMs =
    typeof options.recommendedTimeoutMinutes === 'number' && options.recommendedTimeoutMinutes > 0
      ? options.recommendedTimeoutMinutes * 60_000
      : typeof options.plannedTimeoutMs === 'number' && options.plannedTimeoutMs > 0
        ? options.plannedTimeoutMs
        : 0;
  const sanctionLine =
    policeCase.status === 'acquitted'
      ? '措置: 適用中の処分を解除済み'
      : timeoutMs > 0
        ? `措置: タイムアウト ${formatDurationJa(timeoutMs)}`
        : '';

  const lines = [
    `### ${ruleLabel}`,
    `状態: **${statusLabel}** ｜ 重大度: ${severityLabel} ｜ 対象: <@${policeCase.targetUserId}>`,
    sanctionLine,
    `\n**事案の概要**\n${policeCase.evidenceSummary.slice(0, 650)}`,
    policeCase.verdictReason ? `\n**判断理由**\n${policeCase.verdictReason.slice(0, 400)}` : '',
    policeCase.defenseText ? `\n**当事者からの異議申し立て**\n${policeCase.defenseText.slice(0, 450)}` : '',
    !appealed && policeCase.status === 'sanctioned'
      ? '\n-# 異議申し立て（7日以内）：タイムアウト中はサーバー内で発言できないため、Bot への DM 返信または下の Web 裁判所から提出してください。通常時はこのスレッドへの本人返信でも受け付けます。'
      : '',
  ].filter(Boolean);
  const content = lines.join('\n').slice(0, 1980);
  const components = [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Web 裁判所を開く').setURL(courtUrl),
    ),
  ];
  const nextHash = sha256Short(`${policeCase.status}|${appealed}|${content}`);

  if (!existing?.threadId) {
    try {
      const threadName = `${ruleLabel} (${policeCase.caseId.slice(-6)})`.slice(0, 96);
      const created = await forum.threads.create({
        name: threadName,
        ...(tagIds.length > 0 ? { appliedTags: tagIds } : {}),
        message: {
          content,
          components,
          allowedMentions: NO_MENTIONS,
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
        await starter.edit({ content, components, allowedMentions: NO_MENTIONS }).catch(() => {});
      }
      if (appealed && existing.lastStatus !== statusLabel) {
        const timeoutNote =
          policeCase.status === 'sanctioned' && options.recommendedTimeoutMinutes && options.recommendedTimeoutMinutes > 0
            ? `\n措置: タイムアウト ${formatDurationJa(options.recommendedTimeoutMinutes * 60_000)}`
            : policeCase.status === 'acquitted'
              ? '\n措置: 適用中だった処分を即時解除しました。'
              : '';
        await thread
          .send({
            content: `**再審判決: ${statusLabel}**\n${policeCase.verdictReason ?? '再審を完了しました。'}${timeoutNote}`,
            allowedMentions: NO_MENTIONS,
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
