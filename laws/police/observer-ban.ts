import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
} from 'discord.js';
import { resolveInternalChannelId } from '../../config.js';
import type { LawExecutionContext } from '../../constitution/types.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import { getReadyDiscordClient, NO_MENTIONS } from '../shared/discord.js';
import {
  applyPoliceSanction,
  clearStrippedRolesRecord,
  filePoliceCase,
  revokePoliceSanction,
} from './cases.js';

/**
 * Dual-Observer Native Discord BAN (`/ban`) Coordinator (`laws/police/observer-ban.ts`).
 *
 * Security & Separation-of-Powers Architecture:
 * - Real Discord Guild BAN (`PUT /guilds/:id/bans/:user` with `delete_message_seconds`) is
 *   executed EXCLUSIVELY by the immutable privileged Watchdog parent (`host/watchdog/ipc.ts`)
 *   ONLY after Watchdog independently verifies TWO DISTINCT human Observers via Discord REST API.
 * - `laws/**` STILL has zero capability to call `.ban()` or Watchdog's dual-ban IPC ops!
 * - Lifecycle:
 *   1. Observer A runs `/ban user:<target> reason:<reason> [delete_hours:<0..168, default 24>]`:
 *      - Watchdog verifies Observer A -> emits `dualObserverBanRegistered`.
 *      - This module IMMEDIATELY applies provisional 24h `刑務所` role + strips ALL other
 *        removable roles (zero DM sent to target!) and posts the approval card into `#internal`.
 *   2. Observer B (`B !== A`) clicks `承認して BAN＋削除を確定` in `#internal`:
 *      - Watchdog independently verifies Observer B + `#internal` channel -> executes real Discord
 *        BAN with `delete_message_seconds = deleteHours * 3600` (atomically deletes target's
 *        messages across the entire guild) -> emits `dualObserverBanExecuted`.
 *      - This module updates `#internal` card, clears provisional `刑務所` DB state, and logs a
 *        public `#裁判所` record with `suppressDm: true` (ZERO DM sent to target!).
 *   3. Observer A or B clicks `却下 / 取消` in `#internal` (or request expires after 24h):
 *      - Watchdog marks request rejected/expired -> emits `dualObserverBanRejected`.
 *      - This module IMMEDIATELY lifts provisional `刑務所` role AND restores all stripped roles!
 */

export const OBSERVER_BAN_BUTTON_PREFIX = 'polity:obsban:';
export const OBSERVER_BAN_REQUEST_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_BAN_DELETE_HOURS = 24;
export const MAX_BAN_DELETE_HOURS = 168; // 7 days (Discord API max for delete_message_seconds = 604800s)

export interface ObserverBanRequestRecord {
  readonly requestId: string;
  readonly guildId: string;
  readonly targetUserId: string;
  readonly targetTag: string;
  readonly requesterUserId: string;
  readonly reason: string;
  readonly deleteHours: number;
  readonly originChannelId?: string | null;
  readonly provisionalSanctionId?: string | null;
  readonly provisionalApplied?: boolean;
  readonly status: 'pending' | 'approved' | 'rejected' | 'expired';
  readonly channelId: string;
  readonly messageId: string | null;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  readonly decidedByUserId?: string | null;
  readonly decidedAtMs?: number | null;
  readonly caseId?: string | null;
}

export const observerBanCommand = new SlashCommandBuilder()
  .setName('ban')
  .setDescription('（Observer 専用）即時で仮制限＋他ロール剥奪を行い、#internal の別 Observer 承認で本 BAN＋メッセージ削除を確定します')
  .addUserOption((o) => o.setName('user').setDescription('BAN 対象ユーザー').setRequired(true))
  .addStringOption((o) =>
    o.setName('reason').setDescription('BAN 理由（最大400文字・#internal と #裁判所 に記録されます）').setMaxLength(400).setRequired(true),
  )
  .addIntegerOption((o) =>
    o
      .setName('delete_hours')
      .setDescription('BAN 確定時に一括削除する対象者の直近メッセージ期間（既定: 24時間）')
      .setRequired(false)
      .addChoices(
        { name: '直近 24時間（既定）', value: 24 },
        { name: '直近 1時間', value: 1 },
        { name: '直近 6時間', value: 6 },
        { name: '直近 72時間（3日）', value: 72 },
        { name: '直近 168時間（7日）', value: 168 },
        { name: 'メッセージは削除しない（0時間）', value: 0 },
      ),
  );

function reqKvKey(requestId: string): string {
  return `observer_ban_req:${requestId}`;
}

function clampDeleteHours(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_BAN_DELETE_HOURS;
  return Math.max(0, Math.min(MAX_BAN_DELETE_HOURS, Math.round(raw)));
}

function formatDeleteHoursLabel(hours: number): string {
  if (hours <= 0) return '削除なし';
  if (hours >= 24 && hours % 24 === 0) return `直近 ${hours / 24}日（${hours}時間）分を一括削除`;
  return `直近 ${hours}時間分を一括削除`;
}

export function buildObserverBanCard(req: ObserverBanRequestRecord): {
  readonly content: string;
  readonly components: ActionRowBuilder<ButtonBuilder>[];
} {
  const deadlineUnix = Math.floor(req.expiresAtMs / 1000);
  const deleteHours = clampDeleteHours(req.deleteHours);
  const provisionalLine = req.provisionalApplied
    ? '仮措置: **刑務所ロール（最長24時間）を即時適用＋それ以外のロールをすべて剥奪済み**（却下・期限切れで自動復元）'
    : '仮措置: 刑務所ロール未適用（対象不在または権限不足）';

  let statusLine = `状態: **承認待ち**（申請者以外の Observer 1名の承認で **Discord 本 BAN＋メッセージ削除** を確定 / 期限 <t:${deadlineUnix}:R>）`;
  if (req.status === 'approved') {
    const caseNote = req.caseId ? ` ｜ 記録 \`${req.caseId}\`` : '';
    const delNote = deleteHours > 0 ? ` ｜ メッセージ削除: **直近 ${deleteHours}時間分**` : ' ｜ メッセージ削除: なし';
    statusLine = `状態: **✅ 承認・Discord BAN 執行済み**（承認: <@${req.decidedByUserId}>${caseNote}${delNote}）`;
  } else if (req.status === 'rejected') {
    const bySelf = req.decidedByUserId && req.decidedByUserId === req.requesterUserId;
    statusLine = bySelf
      ? `状態: **❌ 申請者により取消（仮制限解除・元ロール復元済み）**（<@${req.decidedByUserId}>）`
      : `状態: **❌ 却下済み（仮制限解除・元ロール復元済み）**（操作: <@${req.decidedByUserId}>）`;
  } else if (req.status === 'expired') {
    statusLine = '状態: **⏱️ 期限切れ（仮制限解除・元ロール復元済み）**（24時間以内に承認されなかったため自動失効）';
  }

  const content = [
    '### Discord BAN 申請（Observer 2名承認制・Watchdog 執行）',
    `対象: <@${req.targetUserId}>（\`${req.targetTag}\` / \`${req.targetUserId}\`）`,
    `申請者: <@${req.requesterUserId}> ｜ 申請ID: \`${req.requestId}\``,
    `理由: ${req.reason}`,
    `確定時のメッセージ削除: ${formatDeleteHoursLabel(deleteHours)}`,
    ...(req.status === 'pending' ? [provisionalLine] : []),
    statusLine,
    '-# 対象者への DM は送信しません。承認確定時は Watchdog 親プロセスが Discord ネイティブ BAN を直接執行します。',
  ].join('\n');

  const disabled = req.status !== 'pending';
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${OBSERVER_BAN_BUTTON_PREFIX}approve:${req.guildId}:${req.requestId}`)
      .setLabel(deleteHours > 0 ? '承認して BAN＋削除を確定' : '承認して BAN を確定')
      .setStyle(ButtonStyle.Danger)
      .setDisabled(disabled),
    new ButtonBuilder()
      .setCustomId(`${OBSERVER_BAN_BUTTON_PREFIX}reject:${req.guildId}:${req.requestId}`)
      .setLabel('却下 / 取消（仮制限・ロール復元）')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(disabled),
  );

  return { content: content.slice(0, 1980), components: [row] };
}

/** Fallback handler if `/ban` is invoked without Watchdog IPC attached. */
export async function handleObserverBanCommandFallback(interaction: ChatInputCommandInteraction): Promise<void> {
  if (!interaction.replied && !interaction.deferred) {
    await interaction
      .reply({
        content: '`/ban` は特権 Watchdog IPC 経由でのみ動作します。Watchdog の稼働状態を確認してください。',
        flags: MessageFlags.Ephemeral,
      })
      .catch(() => {});
  }
}

async function editCardMessage(
  ctx: LawExecutionContext,
  req: ObserverBanRequestRecord,
  rawMessage?: unknown,
): Promise<void> {
  const card = buildObserverBanCard(req);
  const payload = { content: card.content, components: card.components, allowedMentions: NO_MENTIONS };
  if (rawMessage && typeof rawMessage === 'object' && 'edit' in rawMessage && typeof (rawMessage as { edit?: unknown }).edit === 'function') {
    await (rawMessage as { edit: (p: unknown) => Promise<unknown> }).edit(payload).catch(() => {});
    return;
  }
  if (!req.channelId || !req.messageId) return;
  const client = getReadyDiscordClient(ctx);
  if (!client) return;
  const ch = await client.channels?.fetch?.(req.channelId).catch(() => null);
  if (!ch || typeof ch !== 'object' || !('messages' in ch)) return;
  const msg = await (ch as { messages?: { fetch?: (id: string) => Promise<{ edit?: (p: unknown) => Promise<unknown> } | null> } }).messages
    ?.fetch?.(req.messageId)
    .catch(() => null);
  if (msg && typeof msg.edit === 'function') {
    await msg.edit(payload).catch(() => {});
  }
}

/**
 * Step 1 (post-Watchdog registration): immediately apply provisional 24h `刑務所` role +
 * strip all other removable roles (NO DM!), then post the `#internal` approval card.
 */
export async function handleDualObserverBanRegistered(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  ev: {
    readonly requestId: string;
    readonly guildId: string;
    readonly originChannelId: string | null;
    readonly requesterUserId: string;
    readonly targetUserId: string;
    readonly targetTag: string;
    readonly reason: string;
    readonly deleteHours: number;
    readonly expiresAtMs: number;
    readonly replyEdit?: (content: string) => Promise<void>;
  },
): Promise<ObserverBanRequestRecord | null> {
  const now = ctx.now();
  const deleteHours = clampDeleteHours(ev.deleteHours);
  const internalChannelId = resolveInternalChannelId();
  const client = getReadyDiscordClient(ctx);

  // Immediately isolate target with provisional `刑務所` role + strip ALL other removable roles (NO DM!)
  const provisional = await applyPoliceSanction(ctx, storage, {
    guildId: ev.guildId,
    caseId: ev.requestId,
    targetUserId: ev.targetUserId,
    kind: 'role',
    sanctionTier: 'mute',
    indefinite: false,
    durationMs: Math.max(60_000, ev.expiresAtMs - now),
    reason: `Observer /ban 承認待ち仮制限（申請者: ${ev.requesterUserId}）: ${ev.reason.slice(0, 140)}`,
  });
  const provisionalApplied = provisional.status === 'active';

  const draft: ObserverBanRequestRecord = {
    requestId: ev.requestId,
    guildId: ev.guildId,
    targetUserId: ev.targetUserId,
    targetTag: ev.targetTag,
    requesterUserId: ev.requesterUserId,
    reason: ev.reason,
    deleteHours,
    originChannelId: ev.originChannelId,
    provisionalSanctionId: provisional.sanctionId,
    provisionalApplied,
    status: 'pending',
    channelId: internalChannelId ?? '',
    messageId: null,
    createdAtMs: now,
    expiresAtMs: ev.expiresAtMs,
  };

  let sentId: string | null = null;
  if (internalChannelId && client) {
    const rawCh = await client.channels?.fetch?.(internalChannelId).catch(() => null);
    if (rawCh && typeof rawCh === 'object' && 'send' in rawCh && typeof (rawCh as { send?: unknown }).send === 'function') {
      const card = buildObserverBanCard(draft);
      const sent = await (rawCh as { send: (p: unknown) => Promise<{ id: string }> })
        .send({ content: card.content, components: card.components, allowedMentions: NO_MENTIONS })
        .catch(() => null);
      sentId = sent?.id ?? null;
    }
  }

  const stored: ObserverBanRequestRecord = { ...draft, messageId: sentId };
  storage.setLawKv('police', reqKvKey(ev.requestId), stored, now);
  ctx.host.auditAppend?.({
    eventType: 'observer_ban_requested',
    guildId: ev.guildId,
    payload: {
      requestId: ev.requestId,
      targetUserId: ev.targetUserId,
      requesterUserId: ev.requesterUserId,
      channelId: internalChannelId,
      messageId: sentId,
      deleteHours,
      provisionalSanctionId: provisional.sanctionId,
      provisionalApplied,
      reason: ev.reason.slice(0, 200),
    },
  });

  if (ev.replyEdit) {
    const provisionalLine = provisionalApplied
      ? '対象には即時で **刑務所ロール（仮制限・最長24時間）を付与し、それ以外のロールをすべて剥奪** しました（DM 送信なし）。'
      : '※ 対象が現在サーバー不在または権限不足のため、仮制限ロールは付与できませんでした（BAN 申請自体は進行可能です）。';
    const linkLine =
      internalChannelId && sentId
        ? `承認申請を <#${internalChannelId}> に送信しました（確定時: **Discord 本 BAN＋${formatDeleteHoursLabel(deleteHours)}**）。\nあなた以外の Observer 1名が承認すると確定します → https://discord.com/channels/${ev.guildId}/${internalChannelId}/${sentId}`
        : `承認申請（\`${ev.requestId}\`）を登録しましたが、<#${internalChannelId ?? 'internal'}> へのカード送信に失敗しました。Bot 権限を確認してください。`;
    await ev.replyEdit(`${provisionalLine}\n${linkLine}`);
  }
  return stored;
}

/**
 * Step 2a (post-Watchdog real Discord BAN execution):
 * Clear provisional `刑務所` DB state & stripped-role record, file public `#裁判所` record
 * with `suppressDm: true` (ZERO DM!), update `#internal` card, and notify Observers.
 */
export async function handleDualObserverBanExecuted(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  ev: {
    readonly requestId: string;
    readonly guildId: string;
    readonly targetUserId: string;
    readonly requesterUserId: string;
    readonly approverUserId: string;
    readonly reason: string;
    readonly deleteHours: number;
    readonly message?: unknown;
  },
): Promise<ObserverBanRequestRecord> {
  const now = ctx.now();
  const existing = storage.getLawKv<ObserverBanRequestRecord>('police', reqKvKey(ev.requestId));
  const deleteHours = clampDeleteHours(ev.deleteHours);

  // Close provisional sanction row cleanly in DB & clear stripped-role snapshot (target is now Discord-banned)
  storage.polityDb
    .prepare(`UPDATE law_sanctions SET status = 'revoked', updated_at_ms = ? WHERE guild_id = ? AND case_id = ? AND status = 'active'`)
    .run(now, ev.guildId, ev.requestId);
  clearStrippedRolesRecord(storage, ev.guildId, ev.targetUserId, now);

  const evidenceSummary = [
    `Observer 2名承認による Discord BAN 執行（申請ID: ${ev.requestId}）`,
    `申請者: <@${ev.requesterUserId}> / 承認者: <@${ev.approverUserId}>`,
    `メッセージ削除: ${formatDeleteHoursLabel(deleteHours)}`,
    `理由: ${ev.reason}`,
  ].join('\n');

  const filed = await filePoliceCase(ctx, storage, {
    guildId: ev.guildId,
    ruleId: 'police/observer-dual-ban',
    targetUserId: ev.targetUserId,
    channelId: existing?.originChannelId ?? existing?.channelId ?? resolveInternalChannelId(),
    severity: 'high',
    evidenceSummary,
    initialStatus: 'sanctioned',
    initialVerdictReason: `Observer 2名の承認により Watchdog が Discord BAN を執行しました（${formatDeleteHoursLabel(deleteHours)}）。理由: ${ev.reason}`,
    plannedDurationMs: 0,
    plannedIndefinite: true,
    suppressDm: true, // NEVER send DM to banned user!
  });

  const updated: ObserverBanRequestRecord = {
    requestId: ev.requestId,
    guildId: ev.guildId,
    targetUserId: ev.targetUserId,
    targetTag: existing?.targetTag ?? ev.targetUserId,
    requesterUserId: ev.requesterUserId,
    reason: ev.reason,
    deleteHours,
    originChannelId: existing?.originChannelId ?? null,
    provisionalSanctionId: existing?.provisionalSanctionId ?? null,
    provisionalApplied: existing?.provisionalApplied ?? false,
    status: 'approved',
    channelId: existing?.channelId ?? resolveInternalChannelId() ?? '',
    messageId: existing?.messageId ?? null,
    createdAtMs: existing?.createdAtMs ?? now,
    expiresAtMs: existing?.expiresAtMs ?? now,
    decidedByUserId: ev.approverUserId,
    decidedAtMs: now,
    caseId: filed.caseId,
  };
  storage.setLawKv('police', reqKvKey(ev.requestId), updated, now);

  ctx.host.auditAppend?.({
    eventType: 'observer_ban_executed',
    guildId: ev.guildId,
    payload: {
      requestId: ev.requestId,
      caseId: filed.caseId,
      targetUserId: ev.targetUserId,
      requesterUserId: ev.requesterUserId,
      approverUserId: ev.approverUserId,
      deleteHours,
      nativeDiscordBan: true,
    },
  });

  await editCardMessage(ctx, updated, ev.message);
  return updated;
}

/**
 * Step 2b (post-Watchdog rejection / cancellation / expiry):
 * Immediately revoke provisional `刑務所` role AND restore all stripped original roles!
 */
export async function handleDualObserverBanRejected(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  ev: {
    readonly requestId: string;
    readonly guildId: string;
    readonly targetUserId: string;
    readonly requesterUserId: string;
    readonly decidedByUserId: string;
    readonly expired?: boolean;
    readonly message?: unknown;
  },
): Promise<ObserverBanRequestRecord | null> {
  const now = ctx.now();
  const existing = storage.getLawKv<ObserverBanRequestRecord>('police', reqKvKey(ev.requestId));

  // Revoke provisional `刑務所` sanction (automatically restores all stripped original roles via reconcileDiscordSanctionOnClear!)
  const provisionalIds = new Set<string>();
  if (existing?.provisionalSanctionId) provisionalIds.add(existing.provisionalSanctionId);
  const activeRows = storage.polityDb
    .prepare(`SELECT sanction_id FROM law_sanctions WHERE guild_id = ? AND case_id = ? AND status = 'active'`)
    .all(ev.guildId, ev.requestId) as Array<{ sanction_id: string }>;
  for (const r of activeRows) provisionalIds.add(r.sanction_id);

  const revokeReason = ev.expired
    ? 'BAN 申請の有効期限切れのため仮制限解除・元ロール復元'
    : ev.decidedByUserId === ev.requesterUserId
      ? 'BAN 申請の取消により仮制限解除・元ロール復元'
      : 'BAN 申請の却下により仮制限解除・元ロール復元';
  for (const sid of provisionalIds) {
    await revokePoliceSanction(ctx, storage, sid, revokeReason).catch(() => {});
  }

  const status: ObserverBanRequestRecord['status'] = ev.expired ? 'expired' : 'rejected';
  const updated: ObserverBanRequestRecord = {
    requestId: ev.requestId,
    guildId: ev.guildId,
    targetUserId: ev.targetUserId,
    targetTag: existing?.targetTag ?? ev.targetUserId,
    requesterUserId: ev.requesterUserId,
    reason: existing?.reason ?? '',
    deleteHours: existing?.deleteHours ?? DEFAULT_BAN_DELETE_HOURS,
    originChannelId: existing?.originChannelId ?? null,
    provisionalSanctionId: existing?.provisionalSanctionId ?? null,
    provisionalApplied: existing?.provisionalApplied ?? false,
    status,
    channelId: existing?.channelId ?? resolveInternalChannelId() ?? '',
    messageId: existing?.messageId ?? null,
    createdAtMs: existing?.createdAtMs ?? now,
    expiresAtMs: existing?.expiresAtMs ?? now,
    decidedByUserId: ev.decidedByUserId,
    decidedAtMs: now,
  };
  storage.setLawKv('police', reqKvKey(ev.requestId), updated, now);

  ctx.host.auditAppend?.({
    eventType: ev.expired ? 'observer_ban_expired' : 'observer_ban_rejected',
    guildId: ev.guildId,
    payload: {
      requestId: ev.requestId,
      targetUserId: ev.targetUserId,
      requesterUserId: ev.requesterUserId,
      decidedByUserId: ev.decidedByUserId,
      provisionalRevoked: provisionalIds.size > 0,
    },
  });

  await editCardMessage(ctx, updated, ev.message);
  return updated;
}
