import { MessageFlags, SlashCommandBuilder, type ChatInputCommandInteraction, type Message } from 'discord.js';
import { POLITY_CONFIG, resolvePrimaryGuildId } from '../../config.js';
import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';
import type { LawExecutionContext, LawModule, RuntimeEvent } from '../../constitution/types.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import type { SignedHumanAction } from '../../host/physics/types.js';
import { getReadyDiscordClient } from '../shared/discord.js';
import { formatDurationJa, formatRuleNameJa, formatSeverityJa } from '../shared/polity-utils.js';
import type { WebPortalSyncApi } from '../society/web-portal/api.js';
import type { PoliceLawApi } from './api.js';
import {
  adjudicateInitialReport,
  adjudicatePrivateDefense,
  APPEAL_WINDOW_MS,
  applyPoliceSanction,
  escalateSevereCaseToNoticeChannel,
  expireDuePoliceSanctions,
  filePoliceCase,
  getPoliceCaseStats,
  restorePoliceSanctionsOnJoin,
  revokePoliceSanction,
} from './cases.js';
import { findCourtThreadCase } from './court-channel.js';
import { runPolicePatrol } from './patrol.js';
import { computeEscalatedTimeout, POLICE_THRESHOLDS, PoliceRuleEngine } from './rules.js';

const appealCommand = new SlashCommandBuilder()
  .setName('appeal')
  .setDescription('処分案件の確認と異議申し立てを行います（異議内容と判決は #裁判所 に公開されます）')
  .addSubcommand((sc) => sc.setName('status').setDescription('異議申し立て可能な自分宛の処分案件を確認します'))
  .addSubcommand((sc) =>
    sc
      .setName('submit')
      .setDescription('処分案件に対して異議申し立てを提出します（内容と判決は #裁判所 に公開）')
      .addStringOption((o) =>
        o.setName('defense').setDescription('誤検知の理由や当時の事情（最大1800文字・#裁判所 に公開されます）').setMaxLength(1800).setRequired(true),
      )
      .addStringOption((o) =>
        o.setName('case_id').setDescription('対象の案件ID（省略すると最新の異議申し立て可能案件に紐付きます）').setRequired(false),
      ),
  );

/**
 * Real-Time Police, Quiet Patrol & Public-Court Appeals Module (`laws/police`).
 *
 * - Runs $0 deterministic rules from `rules.ts` on `messageCreate` (banned words, flood, mass-ping).
 * - Runs quiet periodic patrol (`patrol.ts`) strictly focused on violation enforcement (zero chat spam).
 * - Adjudicates `@通報` reports immediately and handles appeals via Bot DM, `#裁判所`, `/appeal`, and Web `/court`.
 */
const REPORT_COOLDOWN_MS = 60_000;
const REPORT_DEDUP_WINDOW_MS = 10 * 60_000;
const MAX_REPORT_COOLDOWN_ENTRIES = 2_000;
const DM_EMPTY_HELP_COOLDOWN_MS = 60_000;

export function createPoliceLaw(): LawModule<PoliceLawApi> {
  let ctxRef: LawExecutionContext | null = null;
  const engine = new PoliceRuleEngine();
  const lastReportByReporter = new Map<string, number>();
  const lastEmptyDmReplyByUser = new Map<string, number>();

  const getStorage = (): PolityStorage => {
    const s = ctxRef?.host.storage as PolityStorage | null | undefined;
    if (!s) throw new Error('PolityStorage not bound to police');
    return s;
  };

  const api: PoliceLawApi = {
    evaluateMessage: (input) => engine.evaluate(input),
    fileCase: (input) => {
      if (!ctxRef) throw new Error('Police not initialized');
      return filePoliceCase(ctxRef, getStorage(), input);
    },
    submitPrivateDefense: (caseId, userId, defenseText) => {
      if (!ctxRef) throw new Error('Police not initialized');
      return adjudicatePrivateDefense(ctxRef, getStorage(), caseId, userId, defenseText);
    },
    applySanction: (input) => {
      if (!ctxRef) throw new Error('Police not initialized');
      return applyPoliceSanction(ctxRef, getStorage(), input);
    },
    revokeSanction: (sanctionId, reason) => revokePoliceSanction(ctxRef, getStorage(), sanctionId, reason),
    expireDueSanctions: () => expireDuePoliceSanctions(ctxRef, getStorage()),
    restoreSanctionsOnJoin: (guildId, userId) => restorePoliceSanctionsOnJoin(ctxRef, getStorage(), guildId, userId),
    getCaseStats: (guildId) => getPoliceCaseStats(getStorage(), guildId),
    runPatrol: (guildId, options) => {
      if (!ctxRef) throw new Error('Police not initialized');
      return runPolicePatrol(ctxRef, getStorage(), guildId, options);
    },
  };

  return {
    manifest: {
      domain: 'police',
      title: 'リアルタイム警察・静かな巡回パトロール・異議申し立て執行機関',
      version: '4.3.0',
      summary: '決定論的コード条件によるリアルタイム保護、30分ごとの静かな巡回パトロール、#裁判所での公開審理と DM / Web 異議申し立てを担う。',
      capabilities: [
        'discord.read',
        'discord.send',
        'discord.channels',
        'discord.commands',
        'discord.moderate',
        'discord.roles',
        'db.polity.read',
        'db.polity.write',
        'db.archive.read',
        'ai.canonical',
        'audit.append',
      ],
      schedules: [
        { id: 'expire-sanctions', intervalMs: 60_000, timeoutMs: 30_000 },
        { id: 'patrol-sweep', intervalMs: INITIAL_CONSTITUTION.patrolIntervalMs, timeoutMs: 900_000 },
      ],
      eventTimeoutMs: 45_000,
    },
    api,
    commands: [
      {
        name: 'appeal',
        dataJson: appealCommand.toJSON() as unknown as Record<string, unknown>,
        async execute(rawInteraction, ctx) {
          ctxRef = ctx;
          const interaction = rawInteraction as ChatInputCommandInteraction;
          const userId = interaction.user.id;
          const guildId = interaction.guildId;
          const storage = getStorage();
          const sub = interaction.options.getSubcommand(true);

          const appealSinceMs = ctx.now() - APPEAL_WINDOW_MS;
          if (sub === 'status') {
            const rows = (
              guildId
                ? storage.polityDb
                    .prepare(
                      `SELECT case_id, rule_id, severity, evidence_summary, created_at_ms
                       FROM law_cases
                       WHERE guild_id = ? AND target_user_id = ?
                         AND status IN ('sanctioned', 'awaiting_defense')
                         AND (defense_text IS NULL OR TRIM(defense_text) = '')
                         AND created_at_ms >= ?
                       ORDER BY created_at_ms DESC LIMIT 5`,
                    )
                    .all(guildId, userId, appealSinceMs)
                : storage.polityDb
                    .prepare(
                      `SELECT case_id, rule_id, severity, evidence_summary, created_at_ms
                       FROM law_cases
                       WHERE target_user_id = ?
                         AND status IN ('sanctioned', 'awaiting_defense')
                         AND (defense_text IS NULL OR TRIM(defense_text) = '')
                         AND created_at_ms >= ?
                       ORDER BY created_at_ms DESC LIMIT 5`,
                    )
                    .all(userId, appealSinceMs)
            ) as Array<{ case_id: string; rule_id: string; severity: string; evidence_summary: string; created_at_ms: number }>;

            if (rows.length === 0) {
              await interaction.reply({ content: '現在、異議申し立て可能な処分案件（7日以内・未申立）はありません。', flags: MessageFlags.Ephemeral });
              return;
            }
            const lines = [
              `**異議申し立て可能な案件 (${rows.length}件)**`,
              ...rows.map(
                (r) =>
                  `- **${formatRuleNameJa(r.rule_id)}**（${formatSeverityJa(r.severity)} / \`${r.case_id}\`）: ${String(r.evidence_summary ?? '').replace(/\s+/g, ' ').slice(0, 120)}`,
              ),
              '-# 異議申し立ては `/appeal submit`、Bot への DM 返信、または Web 裁判所から提出できます（タイムアウト中でも DM と Web 裁判所は利用可能）。提出内容と再審判決は `#裁判所` に公開されます。',
            ];
            await interaction.reply({ content: lines.join('\n'), flags: MessageFlags.Ephemeral });
            return;
          }

          const defense = interaction.options.getString('defense', true).trim();
          const explicitCaseId = interaction.options.getString('case_id')?.trim().toLowerCase() ?? null;
          if (!defense) {
            await interaction.reply({ content: '異議申し立ての内容を入力してください。', flags: MessageFlags.Ephemeral });
            return;
          }
          const targetRow = explicitCaseId
            ? (storage.polityDb
                .prepare(
                  `SELECT case_id FROM law_cases
                   WHERE case_id = ? AND target_user_id = ?
                     AND status IN ('sanctioned', 'awaiting_defense')
                     AND (defense_text IS NULL OR TRIM(defense_text) = '')
                     AND created_at_ms >= ?`,
                )
                .get(explicitCaseId, userId, appealSinceMs) as { case_id?: string } | undefined)
            : ((guildId
                ? storage.polityDb
                    .prepare(
                      `SELECT case_id FROM law_cases
                       WHERE guild_id = ? AND target_user_id = ?
                         AND status IN ('sanctioned', 'awaiting_defense')
                         AND (defense_text IS NULL OR TRIM(defense_text) = '')
                         AND created_at_ms >= ?
                       ORDER BY created_at_ms DESC LIMIT 1`,
                    )
                    .get(guildId, userId, appealSinceMs)
                : storage.polityDb
                    .prepare(
                      `SELECT case_id FROM law_cases
                       WHERE target_user_id = ?
                         AND status IN ('sanctioned', 'awaiting_defense')
                         AND (defense_text IS NULL OR TRIM(defense_text) = '')
                         AND created_at_ms >= ?
                       ORDER BY created_at_ms DESC LIMIT 1`,
                    )
                    .get(userId, appealSinceMs)) as { case_id?: string } | undefined);

          if (!targetRow?.case_id) {
            await interaction.reply({
              content: explicitCaseId
                ? `指定された案件（\`${explicitCaseId}\`）は見つからないか、すでに再審済み・期限切れ（7日）です。`
                : '現在、異議申し立て可能な処分案件（7日以内・未申立）はありません。',
              flags: MessageFlags.Ephemeral,
            });
            return;
          }

          await interaction.deferReply({ flags: MessageFlags.Ephemeral });
          const verdict = await api.submitPrivateDefense(targetRow.case_id, userId, defense);
          if (!verdict) {
            await interaction.editReply({ content: 'この案件はすでに再審中または確定しています。' });
            return;
          }
          const verdictLabel = verdict.status === 'acquitted' ? '処分取消（制限を即時解除）' : '処分確定（異議棄却）';
          await interaction.editReply({
            content: `**再審判決: ${verdictLabel}**（${formatRuleNameJa(verdict.ruleId)}）\n${verdict.verdictReason ?? ''}`,
          });
        },
      },
    ],
    onReconcile(ctx) {
      ctxRef = ctx;
      engine.reset();
      lastReportByReporter.clear();
      lastEmptyDmReplyByUser.clear();
    },
    async onEvent(event: RuntimeEvent, ctx: LawExecutionContext) {
      ctxRef = ctx;

      if (event.type === 'directMessage') {
        const userId = String(event.userId ?? '');
        const content = String(event.content ?? '').trim();
        if (!userId || !content) return;
        const storage = getStorage();
        const now = ctx.now();
        const appealSinceMs = now - APPEAL_WINDOW_MS;
        const explicitMatch = content.match(/\b(case-\d+-[a-z0-9]+)\b/i);
        const normalizedExplicitCaseId = explicitMatch ? explicitMatch[1]!.toLowerCase() : null;
        const targetRow = normalizedExplicitCaseId
          ? (storage.polityDb
              .prepare(
                `SELECT case_id FROM law_cases
                 WHERE case_id = ? AND target_user_id = ?
                   AND status IN ('sanctioned', 'awaiting_defense')
                   AND (defense_text IS NULL OR TRIM(defense_text) = '')
                   AND created_at_ms >= ?`,
              )
              .get(normalizedExplicitCaseId, userId, appealSinceMs) as { case_id?: string } | undefined)
          : (storage.polityDb
              .prepare(
                `SELECT case_id FROM law_cases
                 WHERE target_user_id = ?
                   AND status IN ('sanctioned', 'awaiting_defense')
                   AND (defense_text IS NULL OR TRIM(defense_text) = '')
                   AND created_at_ms >= ?
                 ORDER BY created_at_ms DESC LIMIT 1`,
              )
              .get(userId, appealSinceMs) as { case_id?: string } | undefined);

        const rawMsg = event.raw as Message | undefined;
        if (!targetRow?.case_id) {
          const lastSent = lastEmptyDmReplyByUser.get(userId) ?? 0;
          if (rawMsg && typeof rawMsg.reply === 'function' && now - lastSent >= DM_EMPTY_HELP_COOLDOWN_MS) {
            lastEmptyDmReplyByUser.set(userId, now);
            if (lastEmptyDmReplyByUser.size > 500) {
              for (const [k, ts] of lastEmptyDmReplyByUser.entries()) {
                if (now - ts >= DM_EMPTY_HELP_COOLDOWN_MS) lastEmptyDmReplyByUser.delete(k);
              }
            }
            const portal = ctx.services.get<WebPortalSyncApi>('society/web-portal');
            const courtUrl =
              portal?.courtUrl?.(resolvePrimaryGuildId()) ??
              `${POLITY_CONFIG.web.publicUrl.replace(/\/+$/, '')}/${encodeURIComponent(resolvePrimaryGuildId())}/court`;
            await rawMsg
              .reply(
                `現在、異議申し立て可能な処分案件（7日以内・未申立）は見つかりませんでした。\n過去の案件確認や手続きは Web 裁判所（${courtUrl}）またはサーバー内の \`#裁判所\` から行えます。`,
              )
              .catch(() => {});
          }
          return;
        }

        const verdict = await api.submitPrivateDefense(targetRow.case_id, userId, content);
        if (verdict && rawMsg && typeof rawMsg.reply === 'function') {
          const verdictLabel = verdict.status === 'acquitted' ? '処分取消（制限を即時解除）' : '処分確定（異議棄却）';
          await rawMsg
            .reply(`**再審判決: ${verdictLabel}**（${formatRuleNameJa(verdict.ruleId)}）\n${verdict.verdictReason ?? ''}`)
            .catch(() => {});
        }
        return;
      }

      if (event.type === 'webAction') {
        const action = event.action as SignedHumanAction | undefined;
        if (!action || action.kind !== 'citizen_case_defense') return;
        const caseId = String(action.targetId || action.data?.caseId || '').trim();
        const defense = String(action.data?.defense ?? '').trim();
        if (!caseId || !defense) return;
        const storage = getStorage();
        const ownsCase = storage.polityDb
          .prepare(
            `SELECT case_id FROM law_cases
             WHERE guild_id = ? AND case_id = ? AND target_user_id = ?
               AND status IN ('sanctioned', 'awaiting_defense')
               AND (defense_text IS NULL OR TRIM(defense_text) = '')
               AND created_at_ms >= ?`,
          )
          .get(action.guildId, caseId, action.actorUserId, ctx.now() - APPEAL_WINDOW_MS) as { case_id?: string } | undefined;
        if (!ownsCase?.case_id) return;
        const verdict = await api.submitPrivateDefense(caseId, action.actorUserId, defense);
        if (verdict) {
          const client = getReadyDiscordClient(ctx);
          if (client && client.users?.fetch) {
            const user = await client.users.fetch(action.actorUserId).catch(() => null);
            const verdictLabel = verdict.status === 'acquitted' ? '処分取消（制限を即時解除）' : '処分確定（異議棄却）';
            await user
              ?.send(
                `**再審判決: ${verdictLabel}**（${formatRuleNameJa(verdict.ruleId)}）\nWeb 裁判所から提出された異議申し立ての審理が完了しました。\n${verdict.verdictReason ?? ''}`,
              )
              .catch(() => {});
          }
        }
        return;
      }

      if (event.type === 'guildMemberAdd') {
        const guildId = String(event.guildId ?? '');
        const userId = String(event.userId ?? '');
        if (!guildId || !userId || Boolean(event.isBot)) return;
        await api.restoreSanctionsOnJoin(guildId, userId);
        return;
      }

      if (event.type === 'messageCreate') {
        const snap = event.message as {
          guildId?: string;
          channelId?: string;
          id?: string;
          authorId?: string;
          authorIsBot?: boolean;
          content?: string;
          referenceMessageId?: string | null;
          raw?: unknown;
        } | undefined;
        if (!snap?.guildId || !snap.channelId || !snap.authorId || snap.authorIsBot) return;
        const content = String(snap.content ?? '');

        // 1. Deterministic real-time police rules ($0)
        const match = engine.evaluate({
          guildId: snap.guildId,
          channelId: snap.channelId,
          messageId: String(snap.id ?? ''),
          authorId: snap.authorId,
          content,
          nowMs: ctx.now(),
        });
        if (match) {
          const offendingRawMsg = snap.raw as Message | undefined;
          if (offendingRawMsg && typeof offendingRawMsg.delete === 'function') {
            await offendingRawMsg.delete().catch(() => {});
          }

          const storage = getStorage();
          const priorRecentCount = (
            storage.polityDb
              .prepare(
                `SELECT COUNT(*) AS c FROM law_cases
                 WHERE guild_id = ? AND target_user_id = ? AND status IN ('awaiting_defense', 'sanctioned') AND created_at_ms >= ?`,
              )
              .get(snap.guildId, snap.authorId, ctx.now() - POLICE_THRESHOLDS.repeatEscalationWindowMs) as { c?: number } | undefined
          )?.c ?? 0;

          const escalated = computeEscalatedTimeout(match.severity, priorRecentCount);
          const filed = await api.fileCase({
            guildId: snap.guildId,
            ruleId: match.ruleId,
            targetUserId: snap.authorId,
            channelId: snap.channelId,
            messageId: String(snap.id ?? ''),
            severity: match.severity,
            evidenceSummary: match.evidenceSummary,
            plannedTimeoutMs: escalated.durationMs,
          });

          await api.applySanction({
            guildId: snap.guildId,
            caseId: filed.caseId,
            targetUserId: snap.authorId,
            kind: 'timeout',
            durationMs: escalated.durationMs,
            reason: `${formatRuleNameJa(match.ruleId)} 第${escalated.strike}段階（${formatDurationJa(escalated.durationMs)}）`,
          });

          if (escalated.escalateToObservers) {
            await escalateSevereCaseToNoticeChannel(ctx, snap.guildId, {
              caseId: filed.caseId,
              targetUserId: snap.authorId,
              ruleId: match.ruleId,
              reason: `7日以内の繰り返し違反（第${escalated.strike}回目・${match.evidenceSummary}）のため 28 日間タイムアウトを適用しました。`,
            });
          }
          return;
        }

        // 1b. Direct appeal reply inside an open `#裁判所` case thread by the accused citizen
        const courtBinding = findCourtThreadCase(getStorage(), snap.channelId);
        if (courtBinding && courtBinding.guildId === snap.guildId && courtBinding.targetUserId === snap.authorId && content.trim().length >= 2) {
          const adjudicated = await adjudicatePrivateDefense(ctx, getStorage(), courtBinding.caseId, snap.authorId, content.trim());
          if (adjudicated) return;
        }

        // 2. Citizen report (`@通報` / report role)
        const trimmed = content.trim();
        const reportRoleId = (process.env.POLITY_REPORT_ROLE_ID ?? POLITY_CONFIG.discord.reportRoleId).trim();
        const isReport =
          trimmed.startsWith('@通報') ||
          trimmed.startsWith('通報:') ||
          (Boolean(reportRoleId) && trimmed.includes(`<@&${reportRoleId}>`));
        if (!isReport) return;

        const rawMsg = snap.raw as Message | undefined;
        let targetUserId: string | null = null;
        let reportedMessageId: string | null = snap.referenceMessageId ?? null;
        let reportedMessageSnippet = '';
        let reportedRawMsg: Message | null = null;

        if (rawMsg?.reference?.messageId && rawMsg.channel && 'messages' in rawMsg.channel) {
          const ref = await rawMsg.channel.messages.fetch(rawMsg.reference.messageId).catch(() => null);
          if (ref && !ref.author.bot && ref.author.id !== snap.authorId) {
            reportedRawMsg = ref;
            targetUserId = ref.author.id;
            reportedMessageId = ref.id;
            const body = String(ref.content ?? '').trim().slice(0, 500);
            const attachCount = ref.attachments?.size ?? 0;
            const attachNote = attachCount > 0 ? ` [添付${attachCount}件]` : '';
            reportedMessageSnippet = body ? `対象発言: ${body}${attachNote}` : `対象発言: （本文なし${attachNote}）`;
          }
        }
        if (!targetUserId) {
          const mentionMatches = [...trimmed.matchAll(/<@!?(\d{16,21})>/g)].map((m) => m[1]!);
          for (const mentioned of mentionMatches) {
            if (mentioned === snap.authorId) continue;
            if (rawMsg?.guild) {
              const member = await rawMsg.guild.members.fetch(mentioned).catch(() => null);
              if (!member || member.user.bot) continue;
            }
            targetUserId = mentioned;
            break;
          }
          if (targetUserId && rawMsg?.channel && 'messages' in rawMsg.channel) {
            const recent = await rawMsg.channel.messages.fetch({ limit: 10 }).catch(() => null);
            const tenMinAgo = ctx.now() - 10 * 60_000;
            const latestTargetMsg = recent
              ? [...recent.values()]
                  .filter((m) => m.author.id === targetUserId && m.id !== rawMsg.id && m.createdTimestamp >= tenMinAgo)
                  .sort((a, b) => b.createdTimestamp - a.createdTimestamp)[0]
              : undefined;
            if (latestTargetMsg) {
              reportedRawMsg = latestTargetMsg;
              reportedMessageId = latestTargetMsg.id;
              const body = String(latestTargetMsg.content ?? '').trim().slice(0, 500);
              reportedMessageSnippet = body ? `直近発言: ${body}` : '';
            }
          }
        }
        if (!targetUserId) {
          if (rawMsg && typeof rawMsg.react === 'function') await rawMsg.react('❓').catch(() => {});
          return;
        }

        const nowMs = ctx.now();
        const reporterKey = `${snap.guildId}:${snap.authorId}`;
        const lastReportAt = lastReportByReporter.get(reporterKey) ?? 0;
        if (nowMs - lastReportAt < REPORT_COOLDOWN_MS) {
          if (rawMsg && typeof rawMsg.react === 'function') await rawMsg.react('⏳').catch(() => {});
          return;
        }
        const storage = getStorage();
        const targetMsgId = reportedMessageId ?? snap.id ?? null;
        const dupMsg = targetMsgId
          ? (storage.polityDb
              .prepare(
                `SELECT case_id FROM law_cases
                 WHERE guild_id = ? AND rule_id = 'police/member-report' AND message_id = ?
                 LIMIT 1`,
              )
              .get(snap.guildId, targetMsgId) as { case_id?: string } | undefined)
          : undefined;
        const dupRecent = storage.polityDb
          .prepare(
            `SELECT case_id FROM law_cases
             WHERE guild_id = ? AND target_user_id = ? AND status IN ('sanctioned', 'acquitted', 'awaiting_defense', 'adjudicating')
               AND created_at_ms >= ?
             LIMIT 1`,
          )
          .get(snap.guildId, targetUserId, nowMs - REPORT_DEDUP_WINDOW_MS) as { case_id?: string } | undefined;
        if (dupMsg?.case_id || dupRecent?.case_id) {
          if (rawMsg && typeof rawMsg.react === 'function') await rawMsg.react('⏳').catch(() => {});
          return;
        }
        lastReportByReporter.set(reporterKey, nowMs);
        if (lastReportByReporter.size > MAX_REPORT_COOLDOWN_ENTRIES) {
          for (const [k, ts] of lastReportByReporter.entries()) {
            if (nowMs - ts >= REPORT_COOLDOWN_MS * 2) lastReportByReporter.delete(k);
            if (lastReportByReporter.size <= MAX_REPORT_COOLDOWN_ENTRIES) break;
          }
        }

        const evidenceParts = [
          reportedMessageSnippet || '対象発言: （メッセージ本文未特定）',
          `通報メモ: ${trimmed.slice(0, 300)}`,
        ];
        const evidenceSummary = evidenceParts.join('\n').slice(0, 950);

        const initial = await adjudicateInitialReport(ctx, storage, {
          guildId: snap.guildId,
          targetUserId,
          evidenceSummary,
          channelId: snap.channelId,
          messageId: snap.referenceMessageId ?? snap.id,
        });

        // Fail-safe on AI outage (`initial.guilty === null`): only sanction repeat offenders with recent confirmed violations;
        // otherwise default to `acquitted` under benefit-of-the-doubt instead of falsely sanctioning an innocent citizen.
        let fallbackRepeatEsc: ReturnType<typeof computeEscalatedTimeout> | null = null;
        if (initial.guilty === null) {
          const priorConfirmed = (
            storage.polityDb
              .prepare(
                `SELECT COUNT(*) AS c FROM law_cases
                 WHERE guild_id = ? AND target_user_id = ? AND status = 'sanctioned' AND created_at_ms >= ?`,
              )
              .get(snap.guildId, targetUserId, nowMs - POLICE_THRESHOLDS.repeatEscalationWindowMs) as { c?: number } | undefined
          )?.c ?? 0;
          if (priorConfirmed > 0) {
            fallbackRepeatEsc = computeEscalatedTimeout('medium', priorConfirmed);
          }
        }

        const initialStatus: 'sanctioned' | 'acquitted' =
          initial.guilty === true || fallbackRepeatEsc !== null ? 'sanctioned' : 'acquitted';
        const plannedTimeoutMs =
          initial.guilty === true && initial.timeoutMinutes > 0
            ? initial.timeoutMinutes * 60_000
            : fallbackRepeatEsc?.durationMs;

        if (initial.guilty === true && reportedRawMsg && typeof reportedRawMsg.delete === 'function') {
          await reportedRawMsg.delete().catch(() => {});
        }
        const filedReport = await api.fileCase({
          guildId: snap.guildId,
          ruleId: 'police/member-report',
          targetUserId,
          channelId: snap.channelId,
          messageId: targetMsgId,
          severity: initial.recommendBanOrKick ? 'high' : 'medium',
          evidenceSummary,
          initialStatus,
          initialVerdictReason:
            initial.guilty === null && initialStatus === 'acquitted'
              ? '一次審査 AI が応答しなかったため、疑わしきは罰せずの原則により今回は不問としました。'
              : initial.reason,
          plannedTimeoutMs,
        });
        if (initial.guilty === true && initial.timeoutMinutes > 0) {
          await api.applySanction({
            guildId: snap.guildId,
            caseId: filedReport.caseId,
            targetUserId,
            kind: 'timeout',
            durationMs: initial.timeoutMinutes * 60_000,
            reason: `通報一次審査（${formatDurationJa(initial.timeoutMinutes * 60_000)}）: ${initial.reason.slice(0, 140)}`,
          });
          if (initial.recommendBanOrKick) {
            await escalateSevereCaseToNoticeChannel(ctx, snap.guildId, {
              caseId: filedReport.caseId,
              targetUserId,
              ruleId: 'police/member-report',
              reason: initial.reason,
            });
          }
        } else if (fallbackRepeatEsc) {
          await api.applySanction({
            guildId: snap.guildId,
            caseId: filedReport.caseId,
            targetUserId,
            kind: 'timeout',
            durationMs: fallbackRepeatEsc.durationMs,
            reason: `再犯通報による暫定制限（${formatDurationJa(fallbackRepeatEsc.durationMs)}）`,
          });
        }
        if (rawMsg && typeof rawMsg.react === 'function') await rawMsg.react('⚖️').catch(() => {});
      }
    },
    async onSchedule(scheduleId, ctx) {
      ctxRef = ctx;
      if (scheduleId === 'expire-sanctions') {
        await api.expireDueSanctions();
      } else if (scheduleId === 'patrol-sweep') {
        const client = getReadyDiscordClient(ctx);
        const guilds = client ? [...client.guilds.cache.keys()] : [];
        for (const gid of guilds) {
          await api.runPatrol(gid).catch((err) => {
            ctx.log('warn', 'Police patrol sweep failed', { guildId: gid, error: String(err) });
          });
        }
      }
    },
  };
}
