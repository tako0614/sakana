import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  type ForumChannel,
  type ThreadChannel,
} from 'discord.js';
import { resolveCourtChannelId, resolvePoliceDryRun } from '../../config.js';
import type { LawExecutionContext } from '../../constitution/types.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import { getReadyDiscordClient, NO_MENTIONS, resolveForumTagIds } from '../shared/discord.js';
import { sha256Short } from '../shared/polity-utils.js';
import type { PoliceCase } from './api.js';
import { publicCaseNotice, verdictMetadata } from './case-notifications.js';
import { detentionCriterion } from '../conduct/procedure.js';
import { holdDurationMs } from '../conduct/index.js';
import { formatSanctionMeasureJa } from './roles-sync.js';

/**
 * Public Court Forum Integration (`laws/police/court-channel.ts`).
 *
 * Publishes enforced police cases and appeal verdicts transparently into `#裁判所` (Forum Channel)
 * using native status tags. Only the affected user can be notified on a new
 * case or judgment. Edits and dry runs never ping anyone.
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
    readonly trialCompleted?: boolean;
    readonly defaultTrial?: boolean;
    readonly arrested?: boolean;
    readonly arrestRuleId?: string;
    readonly arrestReason?: string | null;
    readonly defenseDeadlineMs?: number;
    readonly timeServedRelease?: boolean;
    readonly liftedByObserver?: boolean;
    readonly recommendedDurationMinutes?: number;
    readonly recommendedIndefinite?: boolean;
    readonly plannedDurationMs?: number;
    readonly plannedIndefinite?: boolean;
    /** Legacy alias */
    readonly recommendedTimeoutMinutes?: number;
    /** Legacy alias */
    readonly plannedTimeoutMs?: number;
  } = {},
): Promise<string | null> {
  const client = getReadyDiscordClient(ctx);
  const courtChId = policeCourtChannelIdFor();
  if (!client || !courtChId) return null;

  const kvKey = `police_court_thread:${policeCase.caseId}`;
  const existing = storage.getLawKv<StoredCourtCaseThread>('police', kvKey);

  // Immediately dismissed false reports (no indictment, no prior court thread) do not create public threads.
  if (policeCase.status === 'acquitted' && !existing?.threadId && !options.appealed && !options.trialCompleted) {
    return null;
  }

  const ch = await client.channels?.fetch?.(courtChId).catch(() => null);
  if (!ch || ch.type !== ChannelType.GuildForum || ch.guildId !== policeCase.guildId) return null;
  const forum = ch as ForumChannel;

  const appealed = Boolean(options.appealed);
  const hasDefense = Boolean(policeCase.defenseText && policeCase.defenseText.trim().length > 0);
  const isPreTrial = policeCase.status === 'awaiting_defense';

  const row = storage.polityDb.prepare('SELECT verdict_json FROM law_cases WHERE case_id = ? AND guild_id = ?')
    .get(policeCase.caseId, policeCase.guildId) as { verdict_json: string | null } | undefined;
  const metadata = verdictMetadata(row?.verdict_json);
  const { label: ruleLabel, evidenceSummary, verdictReason } = publicCaseNotice(
    policeCase.ruleId, policeCase.evidenceSummary, policeCase.verdictReason ?? '', metadata,
  );
  const arrestRule = options.arrestRuleId ?? policeCase.ruleId;
  const arrestReason = detentionCriterion(arrestRule, metadata.arrestCriterionIndex);
  const statusLabel =
    policeCase.status === 'awaiting_defense'
      ? '裁判待ち'
      : policeCase.warningOnly ? '注意のみ'
      : policeCase.status === 'acquitted'
        ? '無罪'
        : policeCase.status === 'revoked'
          ? '解除済み'
          : appealed
            ? '再審終了（有罪）'
            : options.defaultTrial
              ? '有罪（異議申し立て可）'
              : options.trialCompleted || hasDefense
                ? '有罪確定'
                : '処分中';

  const preferredTags =
    policeCase.status === 'awaiting_defense'
      ? ['回答待ち', '審理中']
      : policeCase.status === 'acquitted' || policeCase.status === 'revoked'
        ? ['責任なし', '取消']
        : appealed || options.trialCompleted || hasDefense
          ? ['処分確定', '棄却']
          : ['処分中', '回答待ち'];
  const tagIds = resolveForumTagIds(forum, preferredTags);

  const isIndefinite = Boolean(options.recommendedIndefinite || options.plannedIndefinite);
  const recMins = options.recommendedDurationMinutes ?? options.recommendedTimeoutMinutes;
  const planMs = options.plannedDurationMs ?? options.plannedTimeoutMs;
  const durationMs =
    typeof recMins === 'number' && recMins > 0
      ? recMins * 60_000
      : typeof planMs === 'number' && planMs > 0
        ? planMs
        : 0;

  const deadlineUnix =
    typeof options.defenseDeadlineMs === 'number' && options.defenseDeadlineMs > 0
      ? Math.floor(options.defenseDeadlineMs / 1000)
      : null;

  const sanctionLine = isPreTrial
    ? options.arrested
      ? `一時制限　**最長${holdDurationMs(arrestRule) / 60_000}分**${arrestReason ? ` — ${arrestReason}` : ''}`
      : ''
    : policeCase.status === 'acquitted' || policeCase.status === 'revoked'
      ? '処分: 解除・元ロール復元済み'
      : options.timeServedRelease
        ? 'すでに制限された時間を差し引き、追加の制限はありません。'
        : isIndefinite
          ? `処分: ${formatSanctionMeasureJa({ tier: 'ban', indefinite: true })}`
          : durationMs > 0
            ? `処分: ${formatSanctionMeasureJa({ tier: 'mute', durationMs })}`
            : '';

  const dryRunBanner = resolvePoliceDryRun()
    ? '-# テスト中です。新たな制限ロールの付与や投稿の削除は行いません。'
    : '';
  const lines = [
    `### ${ruleLabel}`,
    dryRunBanner,
    `状態: **${statusLabel}** / 対象: <@${policeCase.targetUserId}>`,
    sanctionLine,
    Number.isSafeInteger(metadata.occurredAtMs) ? '対象の投稿日時　<t:' + Math.floor(Number(metadata.occurredAtMs) / 1000) + ':f>' : '',
    isPreTrial && deadlineUnix ? `弁明期限: <t:${deadlineUnix}:F>（<t:${deadlineUnix}:R>）` : '',
    `\n**${isPreTrial ? '内容' : '事案'}**\n${evidenceSummary}`,
    verdictReason ? `\n**${isPreTrial ? '起訴理由' : '判決理由'}**\n${verdictReason}` : '',
    policeCase.defenseText ? `\n**弁明・異議申し立て**\n${policeCase.defenseText.slice(0, 450)}` : '',
    isPreTrial
      ? '\n-# 弁明は1回限りです。「証拠を見て弁明する」で対象投稿を確認してから入力できます。提出内容と判決は公開されます。弁明がなくても期限後に証拠をもとに審理します。'
      : !hasDefense && policeCase.status === 'sanctioned'
        ? isIndefinite ? '\n-# 終身隔離中は期限を過ぎても下のボタンから1回だけ異議を申し立てられます。' : '\n-# 下のボタンから1回だけ異議を申し立てられます。再審で処分が重くなることはありません。'
        : '',
  ].filter(Boolean);
  const content = lines.join('\n').slice(0, 1980);
  const canOpenDefenseBtn = isPreTrial || (!hasDefense && policeCase.status === 'sanctioned');
  const actionButtons: ButtonBuilder[] = [];
  if (canOpenDefenseBtn) {
    actionButtons.push(
      new ButtonBuilder()
        .setCustomId(`polity:court:${isPreTrial ? 'defense' : 'appeal'}:${policeCase.guildId}:${policeCase.caseId}`)
        .setLabel(isPreTrial ? '証拠を見て弁明する' : '証拠を見て異議申し立て')
        .setStyle(ButtonStyle.Primary),
    );
  }
  const components = actionButtons.length > 0 ? [new ActionRowBuilder<ButtonBuilder>().addComponents(...actionButtons)] : [];
  const notice = resolvePoliceDryRun() ? NO_MENTIONS : { parse: [] as never[], users: [policeCase.targetUserId] };
  const nextHash = sha256Short(`${policeCase.status}|${appealed}|${Boolean(options.trialCompleted)}|${content}`);

  if (!existing?.threadId) {
    try {
      const threadName = `${ruleLabel} (${policeCase.caseId.slice(-6)})`.slice(0, 96);
      const created = await forum.threads.create({
        name: threadName,
        ...(tagIds.length > 0 ? { appliedTags: tagIds } : {}),
        message: {
          content,
          components,
          allowedMentions: isPreTrial ? notice : NO_MENTIONS,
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
    if (!thread?.isThread() || thread.guildId !== policeCase.guildId || thread.parentId !== courtChId) return null;
    if (tagIds.length > 0 && 'setAppliedTags' in thread && typeof thread.setAppliedTags === 'function') {
      await thread.setAppliedTags(tagIds).catch(() => {});
    }
    const starter = existing.starterMessageId
      ? await thread.messages.fetch(existing.starterMessageId).catch(() => null)
      : await thread.fetchStarterMessage().catch(() => null);
    if (starter && typeof starter.edit === 'function') {
      await starter.edit({ content, components, allowedMentions: NO_MENTIONS }).catch(() => {});
    }
    if ((options.trialCompleted || appealed || options.liftedByObserver) && existing.lastStatus !== statusLabel) {
      const measureNote =
        policeCase.status === 'sanctioned'
          ? options.timeServedRelease
            ? '\nすでに制限された時間を差し引き、追加の制限はありません。'
            : isIndefinite
              ? `\n措置: ${formatSanctionMeasureJa({ tier: 'ban', indefinite: true })}`
              : durationMs > 0
                ? `\n措置: ${formatSanctionMeasureJa({ tier: 'mute', durationMs })}`
                : ''
          : policeCase.status === 'acquitted' || policeCase.status === 'revoked'
            ? '\n措置: 適用中だった逮捕／制限ロールを即時解除し、元のロールを復元しました。'
            : '';
      const heading = options.liftedByObserver
        ? `**${statusLabel}**`
        : appealed
          ? `**再審判決: ${statusLabel}**`
          : `**裁判判決: ${statusLabel}**`;
      await thread
        .send({
          content: `<@${policeCase.targetUserId}> ${heading}\n${verdictReason || '処理が完了しました。'}${measureNote}`,
          allowedMentions: notice,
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
  } catch (err) {
    ctx.log('warn', 'Failed to update #裁判所 police case thread', { caseId: policeCase.caseId, error: String(err) });
  }
  return threadUrl;
}
