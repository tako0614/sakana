import { MessageFlags, SlashCommandBuilder, type ChatInputCommandInteraction, type Client, type Message } from 'discord.js';
import { POLITY_CONFIG } from '../../config.js';
import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';
import type { LawExecutionContext, LawModule, RuntimeEvent } from '../../constitution/types.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import type { SignedHumanAction } from '../../host/physics/types.js';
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
  .setDescription('【非公開・裁判所】処罰された案件の確認と、無罪を求める異議申し立て（再審請求）ができます')
  .addSubcommand((sc) => sc.setName('status').setDescription('異議申し立て可能な自分宛の処罰案件（非公開）を確認します'))
  .addSubcommand((sc) =>
    sc
      .setName('submit')
      .setDescription('処罰案件に対して無罪を求める異議申し立てを非公開で提出します')
      .addStringOption((o) =>
        o.setName('defense').setDescription('誤検知の理由や事情（最大1800文字・本人にのみ表示）').setMaxLength(1800).setRequired(true),
      )
      .addStringOption((o) =>
        o.setName('case_id').setDescription('対象の案件ID（省略すると最新の異議申し立て可能案件に紐付きます）').setRequired(false),
      ),
  );

/**
 * Real-Time Police & Private-Defense Module (`laws/police`).
 *
 * - The ONLY real-time enforcement event handler (zero governance cycles triggered by chat!).
 * - Runs $0 deterministic rules from `rules.ts` on `messageCreate` (banned words, flood, mass-ping).
 * - Files strictly private DM cases & adjudicates private DM defenses with minimal sanctions.
 * - Case / acquittal stats flow naturally into the periodic governance cycle (`laws/governance`).
 */
const REPORT_COOLDOWN_MS = 60_000;
const REPORT_DEDUP_WINDOW_MS = 10 * 60_000;
const MAX_REPORT_COOLDOWN_ENTRIES = 2_000;

export function createPoliceLaw(): LawModule<PoliceLawApi> {
  let ctxRef: LawExecutionContext | null = null;
  const engine = new PoliceRuleEngine();
  const lastReportByReporter = new Map<string, number>();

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
      title: 'リアルタイム警察・高頻度パトロール・非公開弁明執行機関',
      version: '4.2.0',
      summary: '決定論的コード条件によるリアルタイム保護、30分ごとの静かな高頻度パトロール（公開メッセージ送信なし）、非公開DM・/appeal・Web裁判所弁明を担う。',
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
              await interaction.reply({ content: '現在、異議申し立て可能な処罰案件はありません。', flags: MessageFlags.Ephemeral });
              return;
            }
            const lines = [
              `**異議申し立て可能な案件 (${rows.length}件・あなたにのみ表示)**`,
              ...rows.map(
                (r) =>
                  `- \`${r.case_id}\` (\`${r.rule_id}\` / ${r.severity}): ${String(r.evidence_summary ?? '').replace(/\s+/g, ' ').slice(0, 140)}`,
              ),
              '無罪を求める異議申し立ては `/appeal submit defense:<事情>`、Bot への DM 返信、または Web 裁判所から提出できます。',
            ];
            await interaction.reply({ content: lines.join('\n'), flags: MessageFlags.Ephemeral });
            return;
          }

          const defense = interaction.options.getString('defense', true).trim();
          const explicitCaseId = interaction.options.getString('case_id')?.trim().toLowerCase() ?? null;
          if (!defense) {
            await interaction.reply({ content: '異議申し立て内容を入力してください。', flags: MessageFlags.Ephemeral });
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
                ? `指定された案件 \`${explicitCaseId}\` は存在しないか、すでに再審済み／異議申立期限（7日）を過ぎています。`
                : '現在、異議申し立て可能な処罰案件はありません。',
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
          await interaction.editReply({
            content: `【裁判所・再審判決】案件 \`${verdict.caseId}\`：\`${verdict.status === 'acquitted' ? '無罪・処罰取消' : '違反確定（異議棄却）'}\`\n理由: ${verdict.verdictReason ?? ''}`,
          });
        },
      },
    ],
    onReconcile(ctx) {
      ctxRef = ctx;
      engine.reset();
      lastReportByReporter.clear();
    },
    async onEvent(event: RuntimeEvent, ctx: LawExecutionContext) {
      ctxRef = ctx;

      if (event.type === 'directMessage') {
        const userId = String(event.userId ?? '');
        const content = String(event.content ?? '').trim();
        if (!userId || !content) return;
        const storage = getStorage();
        const appealSinceMs = ctx.now() - APPEAL_WINDOW_MS;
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
        if (!targetRow?.case_id) return;

        const verdict = await api.submitPrivateDefense(targetRow.case_id, userId, content);
        const rawMsg = event.raw as Message | undefined;
        if (verdict && rawMsg && typeof rawMsg.reply === 'function') {
          await rawMsg
            .reply(
              `【裁判所・再審判決】案件 \`${verdict.caseId}\`：\`${verdict.status === 'acquitted' ? '無罪・処罰取消' : '違反確定（異議棄却）'}\`\n理由: ${verdict.verdictReason ?? ''}`,
            )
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
          const client = (ctx.host.discord as { client?: Client } | null)?.client;
          if (client?.isReady?.() && client.users?.fetch) {
            const user = await client.users.fetch(action.actorUserId).catch(() => null);
            await user
              ?.send(
                `【裁判所・再審判決】Web 裁判所から提出された異議申し立ての判決が確定しました。\n案件 \`${verdict.caseId}\`：\`${verdict.status === 'acquitted' ? '無罪・処罰取消' : '違反確定（異議棄却）'}\`\n理由: ${verdict.verdictReason ?? ''}`,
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

        // 1. ALWAYS run deterministic real-time police rules first ($0, never invokes governance!),
        //    so prefixing a message with `@通報` can NEVER bypass banned words, flood, or mass-ping rules.
        const match = engine.evaluate({
          guildId: snap.guildId,
          channelId: snap.channelId,
          messageId: String(snap.id ?? ''),
          authorId: snap.authorId,
          content,
          nowMs: ctx.now(),
        });
        if (match) {
          // Immediately remove the offending spam/banned message when possible so the channel stays clean.
          const offendingRawMsg = snap.raw as Message | undefined;
          if (offendingRawMsg && typeof offendingRawMsg.delete === 'function') {
            await offendingRawMsg.delete().catch(() => {});
          }

          // Count prior recent offenses/unanswered cases within 7 days for graduated sanction escalation.
          const storage = getStorage();
          const priorRecentCount = (
            storage.polityDb
              .prepare(
                `SELECT COUNT(*) AS c FROM law_cases
                 WHERE guild_id = ? AND target_user_id = ? AND status IN ('awaiting_defense', 'sanctioned') AND created_at_ms >= ?`,
              )
              .get(snap.guildId, snap.authorId, ctx.now() - POLICE_THRESHOLDS.repeatEscalationWindowMs) as { c?: number } | undefined
          )?.c ?? 0;

          const filed = await api.fileCase({
            guildId: snap.guildId,
            ruleId: match.ruleId,
            targetUserId: snap.authorId,
            channelId: snap.channelId,
            messageId: String(snap.id ?? ''),
            severity: match.severity,
            evidenceSummary: match.evidenceSummary,
          });

          // Enforce graduated timeout immediately (30m -> 6h -> 24h -> 7d -> 28d).
          // False positives can still clear instantaneously via private DM reply or `/appeal submit`.
          const escalated = computeEscalatedTimeout(match.severity, priorRecentCount);
          const mins = Math.round(escalated.durationMs / 60_000);
          await api.applySanction({
            guildId: snap.guildId,
            caseId: filed.caseId,
            targetUserId: snap.authorId,
            kind: 'timeout',
            durationMs: escalated.durationMs,
            reason: `段階的制限 第${escalated.strike}段階（${match.ruleId} / ${mins}分・無罪ならDM返信または /appeal submit で即時解除）`,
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

        // 2. Optional citizen report (`@通報` / report role)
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
            reportedMessageSnippet = body ? `【通報対象の発言】${body}${attachNote}` : `【通報対象の発言】（本文なし${attachNote}）`;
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
          // When reported via mention without reply, capture the target's most recent message in this channel (within 10m) as factual evidence.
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
              reportedMessageSnippet = body ? `【対象者の直近発言】${body}` : '';
            }
          }
        }
        if (!targetUserId) {
          // Never file a case against the reporter themselves when target is ambiguous.
          if (rawMsg && typeof rawMsg.react === 'function') await rawMsg.react('❓').catch(() => {});
          return;
        }

        // Anti-spam: enforce per-reporter cooldown + message-level deduplication (across ALL statuses)
        // + recent-case deduplication so malicious users cannot repeatedly harass citizens or burn LLM budget.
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
          reportedMessageSnippet || '【通報対象の発言】（メッセージ本文未特定）',
          `【通報メモ】${trimmed.slice(0, 300)}`,
        ];
        const evidenceSummary = evidenceParts.join('\n').slice(0, 950);

        // Immediately judge `@通報` reports (guilty -> immediate deletion + timeout + appealable `sanctioned`;
        // not guilty -> immediate `acquitted` with zero harassment to innocent citizens!).
        const initial = await adjudicateInitialReport(ctx, storage, {
          guildId: snap.guildId,
          targetUserId,
          evidenceSummary,
        });
        const initialStatus = initial.guilty === false ? 'acquitted' : 'sanctioned';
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
          initialVerdictReason: initial.reason,
        });
        if (initial.guilty === true && initial.timeoutMinutes > 0) {
          await api.applySanction({
            guildId: snap.guildId,
            caseId: filedReport.caseId,
            targetUserId,
            kind: 'timeout',
            durationMs: initial.timeoutMinutes * 60_000,
            reason: `通報即時審理（${initial.timeoutMinutes}分・不服ならDM・/appeal・Web裁判所で異議申し立て可）: ${initial.reason.slice(0, 140)}`,
          });
          if (initial.recommendBanOrKick) {
            await escalateSevereCaseToNoticeChannel(ctx, snap.guildId, {
              caseId: filedReport.caseId,
              targetUserId,
              ruleId: 'police/member-report',
              reason: initial.reason,
            });
          }
        } else if (initial.guilty === null) {
          // Offline / AI unavailable fallback: enforce provisional timeout only for repeat offenders within 7 days.
          const priorConfirmed = (
            storage.polityDb
              .prepare(
                `SELECT COUNT(*) AS c FROM law_cases
                 WHERE guild_id = ? AND target_user_id = ? AND case_id != ? AND status = 'sanctioned' AND created_at_ms >= ?`,
              )
              .get(snap.guildId, targetUserId, filedReport.caseId, nowMs - POLICE_THRESHOLDS.repeatEscalationWindowMs) as { c?: number } | undefined
          )?.c ?? 0;
          if (priorConfirmed > 0) {
            const esc = computeEscalatedTimeout('medium', priorConfirmed);
            await api.applySanction({
              guildId: snap.guildId,
              caseId: filedReport.caseId,
              targetUserId,
              kind: 'timeout',
              durationMs: esc.durationMs,
              reason: `再犯通報による制限（直近確定違反 ${priorConfirmed}件・不服ならDM・/appeal・Web裁判所で異議申し立て可）`,
            });
          }
        }
        if (rawMsg && typeof rawMsg.react === 'function') await rawMsg.react('⚖️').catch(() => {});
      }
    },
    async onSchedule(scheduleId, ctx) {
      ctxRef = ctx;
      if (scheduleId === 'expire-sanctions') {
        await api.expireDueSanctions();
      } else if (scheduleId === 'patrol-sweep') {
        const client = (ctx.host.discord as { client?: Client } | null)?.client;
        const guilds = client?.isReady?.() ? [...client.guilds.cache.keys()] : [];
        for (const gid of guilds) {
          await api.runPatrol(gid).catch((err) => {
            ctx.log('warn', 'Police patrol sweep failed', { guildId: gid, error: String(err) });
          });
        }
      }
    },
  };
}
