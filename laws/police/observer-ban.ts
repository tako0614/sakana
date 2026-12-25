import { randomUUID } from 'node:crypto';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type GuildMember,
} from 'discord.js';
import { resolveInternalChannelId, resolveObserverRoleId } from '../../config.js';
import type { LawExecutionContext } from '../../constitution/types.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import { getReadyDiscordClient, NO_MENTIONS } from '../shared/discord.js';
import { applyPoliceSanction, filePoliceCase, notifySevereSanctionToObservers } from './cases.js';
import { formatSanctionMeasureJa, inferSanctionTier } from './roles-sync.js';

/**
 * Dual-Observer Role-Ban (`/ban`) Approval Flow (`laws/police/observer-ban.ts`).
 *
 * Security & Constitutional Invariants:
 * - Strictly role-only (`終身刑` indefinite isolation role, NEVER native Discord BAN — Article 3).
 * - Requires TWO DISTINCT Observers:
 *   1. Observer A runs `/ban user:<member> reason:<reason>` -> posts approval card into `#internal`.
 *   2. Observer B (`B !== A`, verified Observer role inside `#internal`) clicks `承認して終身刑を執行`
 *      -> creates a formal `#裁判所` police case & applies `終身刑` role (100% reversible via `/appeal lift` or appeal).
 * - Self-approval is strictly blocked (`requesterUserId !== approverUserId`).
 * - Protects Bots, self, other Observers, and server Administrators/Owner from being targeted.
 */

export const OBSERVER_BAN_BUTTON_PREFIX = 'polity:obsban:';
export const OBSERVER_BAN_REQUEST_TTL_MS = 24 * 60 * 60 * 1000;

export interface ObserverBanRequestRecord {
  readonly requestId: string;
  readonly guildId: string;
  readonly targetUserId: string;
  readonly targetTag: string;
  readonly requesterUserId: string;
  readonly reason: string;
  readonly status: 'pending' | 'approved' | 'rejected' | 'expired';
  readonly channelId: string;
  readonly messageId: string | null;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  readonly decidedByUserId?: string | null;
  readonly decidedAtMs?: number | null;
  readonly caseId?: string | null;
  readonly sanctionId?: string | null;
}

export const observerBanCommand = new SlashCommandBuilder()
  .setName('ban')
  .setDescription('（Observer 専用）終身刑ロール付与を申請し、#internal でもう1人の Observer が承認すると執行します')
  .addUserOption((o) => o.setName('user').setDescription('終身刑ロールを適用する対象ユーザー').setRequired(true))
  .addStringOption((o) =>
    o.setName('reason').setDescription('適用理由（最大400文字・#internal と #裁判所 に記録されます）').setMaxLength(400).setRequired(true),
  );

const inFlightRequestDecisions = new Set<string>();

function reqKvKey(requestId: string): string {
  return `observer_ban_req:${requestId}`;
}

function pendingTargetKvKey(guildId: string, targetUserId: string): string {
  return `observer_ban_pending:${guildId}:${targetUserId}`;
}

export function memberHasObserverRole(member: unknown): boolean {
  const observerRoleId = resolveObserverRoleId();
  if (!observerRoleId || !member || typeof member !== 'object' || !('roles' in member)) return false;
  const roles = (member as GuildMember | { roles?: { cache?: { has: (id: string) => boolean } } | readonly string[] }).roles;
  if (!roles) return false;
  if (Array.isArray(roles)) return roles.includes(observerRoleId);
  return Boolean('cache' in roles && typeof roles.cache?.has === 'function' && roles.cache.has(observerRoleId));
}

function isProtectedTargetMember(targetMember: GuildMember | null, observerRoleId: string | null): string | null {
  if (!targetMember) return null;
  if (targetMember.guild?.ownerId && targetMember.id === targetMember.guild.ownerId) {
    return 'サーバー所有者は対象にできません。';
  }
  if (observerRoleId && targetMember.roles?.cache?.has?.(observerRoleId)) {
    return 'Observer ロール保持者は `/ban` の対象にできません。';
  }
  if (targetMember.permissions?.has?.(PermissionFlagsBits.Administrator)) {
    return '管理者権限を持つメンバーは `/ban` の対象にできません。';
  }
  return null;
}

function hasActiveIndefiniteBanRole(storage: PolityStorage, guildId: string, userId: string, nowMs: number): boolean {
  const rows = storage.polityDb
    .prepare(
      `SELECT role_id, expires_at_ms FROM law_sanctions
       WHERE guild_id = ? AND target_user_id = ? AND status = 'active'
         AND (expires_at_ms = 0 OR expires_at_ms > ?)`,
    )
    .all(guildId, userId, nowMs) as Array<{ role_id?: string | null; expires_at_ms?: number }>;
  return rows.some((r) => inferSanctionTier(r.role_id ?? null, Number(r.expires_at_ms ?? 0)) === 'ban');
}

export function buildObserverBanCard(req: ObserverBanRequestRecord): {
  readonly content: string;
  readonly components: ActionRowBuilder<ButtonBuilder>[];
} {
  const deadlineUnix = Math.floor(req.expiresAtMs / 1000);
  let statusLine = `状態: **承認待ち**（申請者以外の Observer 1名の承認で執行 / 期限 <t:${deadlineUnix}:R>）`;
  if (req.status === 'approved') {
    const caseNote = req.caseId ? ` ｜ 案件 \`${req.caseId}\`` : '';
    statusLine = `状態: **✅ 承認・執行済み**（承認: <@${req.decidedByUserId}>${caseNote} / 解除は \`/appeal lift\`）`;
  } else if (req.status === 'rejected') {
    const bySelf = req.decidedByUserId && req.decidedByUserId === req.requesterUserId;
    statusLine = bySelf
      ? `状態: **❌ 申請者により取消**（<@${req.decidedByUserId}>）`
      : `状態: **❌ 却下済み**（操作: <@${req.decidedByUserId}>）`;
  } else if (req.status === 'expired') {
    statusLine = '状態: **⏱️ 期限切れ**（24時間以内に承認されなかったため自動失効）';
  }

  const content = [
    '### 終身刑ロール適用申請（Observer 2名承認制）',
    `対象: <@${req.targetUserId}>（\`${req.targetTag}\` / \`${req.targetUserId}\`）`,
    `申請者: <@${req.requesterUserId}> ｜ 申請ID: \`${req.requestId}\``,
    `理由: ${req.reason}`,
    statusLine,
    '-# 本物の Discord BAN は使用せず、可逆的な無期限隔離ロール（終身刑）を付与します。',
  ].join('\n');

  const disabled = req.status !== 'pending';
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${OBSERVER_BAN_BUTTON_PREFIX}approve:${req.guildId}:${req.requestId}`)
      .setLabel('承認して終身刑を執行')
      .setStyle(ButtonStyle.Danger)
      .setDisabled(disabled),
    new ButtonBuilder()
      .setCustomId(`${OBSERVER_BAN_BUTTON_PREFIX}reject:${req.guildId}:${req.requestId}`)
      .setLabel('却下 / 取消')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(disabled),
  );

  return { content: content.slice(0, 1980), components: [row] };
}

export async function handleObserverBanCommand(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  const guildId = interaction.guildId;
  if (!guildId) {
    await interaction.reply({ content: 'サーバー内で実行してください。', flags: MessageFlags.Ephemeral });
    return;
  }
  if (!memberHasObserverRole(interaction.member)) {
    await interaction.reply({ content: '`/ban` は Observer ロール保持者のみ実行できます。', flags: MessageFlags.Ephemeral });
    return;
  }

  const targetUser = interaction.options.getUser('user', true);
  const reason = interaction.options.getString('reason', true).trim().slice(0, 400);
  if (!reason) {
    await interaction.reply({ content: '理由を入力してください。', flags: MessageFlags.Ephemeral });
    return;
  }
  if (targetUser.id === interaction.user.id) {
    await interaction.reply({ content: '自分自身は対象にできません。', flags: MessageFlags.Ephemeral });
    return;
  }
  if (targetUser.bot) {
    await interaction.reply({ content: 'Bot アカウントは対象にできません。', flags: MessageFlags.Ephemeral });
    return;
  }

  const client = getReadyDiscordClient(ctx);
  if (client?.user?.id && targetUser.id === client.user.id) {
    await interaction.reply({ content: 'Bot 自身は対象にできません。', flags: MessageFlags.Ephemeral });
    return;
  }

  const observerRoleId = resolveObserverRoleId();
  const guild = client ? await client.guilds?.fetch?.(guildId).catch(() => null) : null;
  const targetMember = guild ? ((await guild.members?.fetch?.(targetUser.id).catch(() => null)) as GuildMember | null) : null;
  const protectedErr = isProtectedTargetMember(targetMember, observerRoleId);
  if (protectedErr) {
    await interaction.reply({ content: protectedErr, flags: MessageFlags.Ephemeral });
    return;
  }

  const now = ctx.now();
  if (hasActiveIndefiniteBanRole(storage, guildId, targetUser.id, now)) {
    await interaction.reply({
      content: `<@${targetUser.id}> にはすでに有効な無期限隔離ロール（終身刑）が適用されています。`,
      allowedMentions: NO_MENTIONS,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  // Prevent duplicate pending requests for the same target
  const existingReqId = storage.getLawKv<string>('police', pendingTargetKvKey(guildId, targetUser.id));
  if (existingReqId) {
    const existing = storage.getLawKv<ObserverBanRequestRecord>('police', reqKvKey(existingReqId));
    if (existing && existing.status === 'pending' && now < existing.expiresAtMs) {
      const link = existing.messageId
        ? `https://discord.com/channels/${guildId}/${existing.channelId}/${existing.messageId}`
        : `<#${existing.channelId}>`;
      await interaction.reply({
        content: `<@${targetUser.id}> にはすでに承認待ちの申請（\`${existing.requestId}\`）があります。${link} で確認してください。`,
        allowedMentions: NO_MENTIONS,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
  }

  const internalChannelId = resolveInternalChannelId();
  if (!internalChannelId) {
    await interaction.reply({
      content: '承認先チャンネル（`#internal`）が設定されていないため申請できません。',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const rawCh = client ? await client.channels?.fetch?.(internalChannelId).catch(() => null) : null;
  if (!rawCh || typeof rawCh !== 'object' || !('send' in rawCh) || typeof (rawCh as { send?: unknown }).send !== 'function') {
    await interaction.reply({
      content: `承認先チャンネル（<#${internalChannelId}>）へ送信できませんでした。Bot の閲覧・送信権限を確認してください。`,
      allowedMentions: NO_MENTIONS,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const requestId = `banreq-${now}-${randomUUID().slice(0, 6)}`;
  const targetTag = targetUser.username || targetUser.tag || targetUser.id;
  const draft: ObserverBanRequestRecord = {
    requestId,
    guildId,
    targetUserId: targetUser.id,
    targetTag,
    requesterUserId: interaction.user.id,
    reason,
    status: 'pending',
    channelId: internalChannelId,
    messageId: null,
    createdAtMs: now,
    expiresAtMs: now + OBSERVER_BAN_REQUEST_TTL_MS,
  };
  const card = buildObserverBanCard(draft);
  const textCh = rawCh as { send: (payload: unknown) => Promise<{ id: string }> };
  const sent = await textCh
    .send({
      content: card.content,
      components: card.components,
      allowedMentions: NO_MENTIONS,
    })
    .catch(() => null);

  if (!sent?.id) {
    await interaction.reply({
      content: `<#${internalChannelId}> への承認メッセージ送信に失敗しました。Bot の権限を確認してください。`,
      allowedMentions: NO_MENTIONS,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const stored: ObserverBanRequestRecord = { ...draft, messageId: sent.id };
  storage.setLawKv('police', reqKvKey(requestId), stored, now);
  storage.setLawKv('police', pendingTargetKvKey(guildId, targetUser.id), requestId, now);
  ctx.host.auditAppend?.({
    eventType: 'observer_ban_requested',
    guildId,
    payload: {
      requestId,
      targetUserId: targetUser.id,
      requesterUserId: interaction.user.id,
      channelId: internalChannelId,
      messageId: sent.id,
      reason: reason.slice(0, 200),
    },
  });

  const jumpUrl = `https://discord.com/channels/${guildId}/${internalChannelId}/${sent.id}`;
  await interaction.reply({
    content: [
      `終身刑ロール適用の承認申請を <#${internalChannelId}> に送信しました（申請ID: \`${requestId}\`）。`,
      `あなた以外の Observer 1名が承認すると執行されます → ${jumpUrl}`,
    ].join('\n'),
    allowedMentions: NO_MENTIONS,
    flags: MessageFlags.Ephemeral,
  });
}

export async function handleObserverBanButtonInteraction(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  button: ButtonInteraction,
): Promise<boolean> {
  const id = button.customId;
  if (!id.startsWith(OBSERVER_BAN_BUTTON_PREFIX)) return false;

  const guildId = button.guildId;
  if (!guildId) {
    await button.reply({ content: 'サーバー内で操作してください。', flags: MessageFlags.Ephemeral }).catch(() => {});
    return true;
  }

  const parts = id.slice(OBSERVER_BAN_BUTTON_PREFIX.length).split(':');
  const action = parts[0] ?? '';
  const targetGuild = parts[1] ?? '';
  const requestId = parts.slice(2).join(':').trim();
  if ((action !== 'approve' && action !== 'reject') || targetGuild !== guildId || !requestId) {
    await button.reply({ content: '無効な承認ボタンです。', flags: MessageFlags.Ephemeral }).catch(() => {});
    return true;
  }

  const configuredInternalId = resolveInternalChannelId();
  if (configuredInternalId && button.channelId && button.channelId !== configuredInternalId) {
    await button.reply({ content: 'この承認操作は `#internal` チャンネル内でのみ実行できます。', flags: MessageFlags.Ephemeral }).catch(() => {});
    return true;
  }

  if (!memberHasObserverRole(button.member)) {
    await button.reply({ content: 'Observer ロール保持者のみこの操作を行えます。', flags: MessageFlags.Ephemeral }).catch(() => {});
    return true;
  }

  if (inFlightRequestDecisions.has(requestId)) {
    await button.reply({ content: '現在この申請を処理中です。少しお待ちください。', flags: MessageFlags.Ephemeral }).catch(() => {});
    return true;
  }

  inFlightRequestDecisions.add(requestId);
  try {
    const req = storage.getLawKv<ObserverBanRequestRecord>('police', reqKvKey(requestId));
    if (!req || req.guildId !== guildId) {
      await button.reply({ content: '対象の申請データが見つかりませんでした。', flags: MessageFlags.Ephemeral }).catch(() => {});
      return true;
    }

    const now = ctx.now();
    if (req.status !== 'pending') {
      await button
        .reply({ content: `この申請（\`${requestId}\`）はすでに処理済みです（状態: ${req.status}）。`, flags: MessageFlags.Ephemeral })
        .catch(() => {});
      return true;
    }

    const updateCardMessage = async (updated: ObserverBanRequestRecord): Promise<void> => {
      const card = buildObserverBanCard(updated);
      if (button.message && typeof button.message.edit === 'function') {
        await button.message
          .edit({ content: card.content, components: card.components, allowedMentions: NO_MENTIONS })
          .catch(() => {});
      }
    };

    if (now > req.expiresAtMs) {
      const expired: ObserverBanRequestRecord = { ...req, status: 'expired', decidedAtMs: now };
      storage.setLawKv('police', reqKvKey(requestId), expired, now);
      storage.setLawKv('police', pendingTargetKvKey(guildId, req.targetUserId), null, now);
      await updateCardMessage(expired);
      await button
        .reply({ content: 'この申請は有効期限（24時間）を過ぎているため失効しました。必要なら再度 `/ban` を実行してください。', flags: MessageFlags.Ephemeral })
        .catch(() => {});
      return true;
    }

    if (action === 'reject') {
      const rejected: ObserverBanRequestRecord = {
        ...req,
        status: 'rejected',
        decidedByUserId: button.user.id,
        decidedAtMs: now,
      };
      storage.setLawKv('police', reqKvKey(requestId), rejected, now);
      storage.setLawKv('police', pendingTargetKvKey(guildId, req.targetUserId), null, now);
      ctx.host.auditAppend?.({
        eventType: 'observer_ban_rejected',
        guildId,
        payload: {
          requestId,
          targetUserId: req.targetUserId,
          requesterUserId: req.requesterUserId,
          decidedByUserId: button.user.id,
        },
      });
      await updateCardMessage(rejected);
      const label = button.user.id === req.requesterUserId ? '申請を取り消しました。' : '申請を却下しました。';
      await button.reply({ content: label, flags: MessageFlags.Ephemeral }).catch(() => {});
      return true;
    }

    // Strict two-person rule: requester CANNOT self-approve!
    if (button.user.id === req.requesterUserId) {
      await button
        .reply({
          content: '申請者本人は承認できません。別の Observer 1名の承認が必要です（取り消す場合は「却下 / 取消」を押してください）。',
          flags: MessageFlags.Ephemeral,
        })
        .catch(() => {});
      return true;
    }

    // Re-check target protection right before execution
    const observerRoleId = resolveObserverRoleId();
    const client = getReadyDiscordClient(ctx);
    const guild = client ? await client.guilds?.fetch?.(guildId).catch(() => null) : null;
    const targetMember = guild ? ((await guild.members?.fetch?.(req.targetUserId).catch(() => null)) as GuildMember | null) : null;
    const protectedErr = isProtectedTargetMember(targetMember, observerRoleId);
    if (protectedErr) {
      await button.reply({ content: `執行を中止しました: ${protectedErr}`, flags: MessageFlags.Ephemeral }).catch(() => {});
      return true;
    }

    await button.deferReply({ flags: MessageFlags.Ephemeral });

    const evidenceSummary = [
      `Observer 2名承認による終身刑ロール適用（申請ID: ${req.requestId}）`,
      `申請者: <@${req.requesterUserId}> / 承認者: <@${button.user.id}>`,
      `理由: ${req.reason}`,
    ].join('\n');

    const filed = await filePoliceCase(ctx, storage, {
      guildId,
      ruleId: 'police/observer-dual-ban',
      targetUserId: req.targetUserId,
      channelId: req.channelId,
      severity: 'high',
      evidenceSummary,
      initialStatus: 'sanctioned',
      initialVerdictReason: `Observer 2名の承認により無期限隔離ロール（終身刑）を適用しました。理由: ${req.reason}`,
      plannedDurationMs: 0,
      plannedIndefinite: true,
    });

    const sanction = await applyPoliceSanction(ctx, storage, {
      guildId,
      caseId: filed.caseId,
      targetUserId: req.targetUserId,
      kind: 'role',
      sanctionTier: 'ban',
      indefinite: true,
      durationMs: 0,
      reason: `Observer 2名承認（${formatSanctionMeasureJa({ tier: 'ban', indefinite: true })}）: ${req.reason.slice(0, 160)}`,
    });

    const approved: ObserverBanRequestRecord = {
      ...req,
      status: 'approved',
      decidedByUserId: button.user.id,
      decidedAtMs: now,
      caseId: filed.caseId,
      sanctionId: sanction.sanctionId,
    };
    storage.setLawKv('police', reqKvKey(requestId), approved, now);
    storage.setLawKv('police', pendingTargetKvKey(guildId, req.targetUserId), null, now);

    ctx.host.auditAppend?.({
      eventType: 'observer_ban_executed',
      guildId,
      payload: {
        requestId,
        caseId: filed.caseId,
        sanctionId: sanction.sanctionId,
        sanctionStatus: sanction.status,
        targetUserId: req.targetUserId,
        requesterUserId: req.requesterUserId,
        approverUserId: button.user.id,
      },
    });

    await updateCardMessage(approved);
    await notifySevereSanctionToObservers(ctx, guildId, {
      caseId: filed.caseId,
      targetUserId: req.targetUserId,
      ruleId: 'police/observer-dual-ban',
      reason: `Observer 2名（申請: <@${req.requesterUserId}> / 承認: <@${button.user.id}>）の承認により無期限隔離ロール（終身刑）を適用しました。理由: ${req.reason}`,
    });

    const applyStatusNote =
      sanction.status === 'active'
        ? '終身刑ロールを適用しました。'
        : '案件を記録しましたが、対象メンバーがサーバー不在または権限不足のため Discord ロール付与を完了できませんでした。';
    await button
      .editReply({
        content: `✅ <@${req.targetUserId}> への承認を確定し、${applyStatusNote}\n案件ID: \`${filed.caseId}\`（解除する場合は \`/appeal lift case_id:${filed.caseId}\`）`,
        allowedMentions: NO_MENTIONS,
      })
      .catch(() => {});
    return true;
  } finally {
    inFlightRequestDecisions.delete(requestId);
  }
}
