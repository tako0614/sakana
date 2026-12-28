import { activateConduct, applicableStatutes, effectRule, eventTime, lawAtEvent, referralLaw } from '../conduct/effect.js';
import { complaintRule } from '../conduct/complaints.js';
import { attachPendingReport, readReportStanding, REQUEST_TRIAL_PREFIX, requestedPost, requestTrialButton } from './report-intake.js';
import { queryUserOpenAppealableCases } from './trial-state.js';
import { randomUUID } from 'node:crypto';
import {
  ActionRowBuilder,
  ApplicationCommandType,
  ContextMenuCommandBuilder,
  type MessageContextMenuCommandInteraction,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  SlashCommandBuilder,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type GuildMember,
  type Message,
  type VoiceState,
} from 'discord.js';
import {
  POLITY_CONFIG,
  resolveCourtChannelId,
  resolveInternalChannelId,
  resolveObserverRoleId,
  resolvePoliceDryRun,
  resolvePrimaryGuildId,
} from '../../config.js';
import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';
import { readReportMedia, describeReportMedia } from '../../host/physics/report-media.js';
import type { LawExecutionContext, LawModule, RuntimeEvent } from '../../constitution/types.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import type { SignedHumanAction } from '../../host/physics/types.js';
import { getReadyDiscordClient, isPublicTextChannel } from '../shared/discord.js';
import { allowedGuilds, isAllowedGuild } from '../../engines/shared/guilds.js';
import { formatRuleNameJa } from '../shared/polity-utils.js';
import type { PoliceLawApi } from './api.js';
import { retryPoliceReleases } from './sanctions.js';
import { publicCaseNotice } from './case-notifications.js';
import { casePicker, pendingTrialNotice } from './case-picker.js';
import {
  adjudicateInitialReport,
  adjudicatePrivateDefense,
  applyPoliceSanction,
  expireDuePoliceSanctions,
  filePoliceCase,
  getPoliceCaseStats,
  hasActivePoliceSanction,
  investigateChannelReport,
  liftPoliceCaseSanctions,
  recordOngoingPoliceEvidence,
  restorePoliceSanctionsOnJoin,
  revokePoliceSanction,
  runDueDefaultTrials,
  TRIAL_DEFENSE_WINDOW_MS,
  type ChannelReportCandidateMessage,
} from './cases.js';
import { findCourtThreadCase, syncPoliceCaseCourtThread } from './court-channel.js';
import {
  expireStaleObserverBanCards,
  handleDualObserverBanExecuted,
  handleDualObserverBanRegistered,
  handleDualObserverBanRejected,
  handleObserverBanCommandFallback,
  observerBanCommand,
} from './observer-ban.js';
import { runPolicePatrol } from './patrol.js';
import { detentionReason } from '../conduct/procedure.js';
import { holdDurationMs, resolveStatuteForRuleId, requiredArrestCriterionIndexForRuleId } from '../conduct/index.js';
import { formatSanctionMeasureJa, syncSanctionRoleOverwrites, syncSingleChannelSanctionOverwrites } from './roles-sync.js';
import { PoliceRuleEngine } from '../conduct/rules.js';
import { scanRealtimeRiskSignals } from '../conduct/signals.js';
import { resetRealtimeTriageState, triageRealtimeSignal } from './triage.js';

const reportCommand = new ContextMenuCommandBuilder()
  .setName('このメッセージを通報')
  .setType(ApplicationCommandType.Message);

const appealCommand = new SlashCommandBuilder()
  .setName('appeal')
  .setDescription('自分宛の裁判・処分を確認し、弁明や異議を提出します')
  .addSubcommand((sc) => sc.setName('status').setDescription('受付中の自分宛の案件を確認します'))
  .addSubcommand((sc) =>
    sc
      .setName('submit')
      .setDescription('弁明または異議申し立てを提出します（#裁判所 に公開）')
      .addStringOption((o) =>
        o.setName('defense').setDescription('事情や理由（最大1800文字・#裁判所 に公開）').setMaxLength(1800).setRequired(true),
      )
      .addStringOption((o) =>
        o.setName('case_id').setDescription('案件ID（省略可）').setRequired(false),
      ),
  )
  .addSubcommand((sc) =>
    sc
      .setName('lift')
      .setDescription('（管理者用）案件の処分ロールを解除します')
      .addStringOption((o) => o.setName('case_id').setDescription('案件ID').setRequired(true))
      .addStringOption((o) => o.setName('reason').setDescription('解除理由（任意）').setMaxLength(300).setRequired(false)),
  );

/**
 * Real-Time Police, Quiet Patrol & Role-Only Sanction Enforcement Module (`laws/police`).
 *
 * - Runs $0 deterministic rules from `rules.ts` on `messageCreate` (banned words, flood, mass-ping).
 * - Enforces all sanctions exclusively via reversible Discord roles (time-limited),
 *   NEVER Discord native timeout, kick, or ban.
 * - Includes real-time message-delete & VC-disconnect enforcement backstop for actively sanctioned users.
 * - Runs quiet periodic patrol (`patrol.ts`) strictly focused on violation enforcement (zero chat spam).
 * - Adjudicates `@通報` reports immediately and handles appeals via `#裁判所`, `/appeal`, and Web `/court`.
 */
const REPORT_COOLDOWN_MS = 5_000;
const MAX_REPORT_COOLDOWN_ENTRIES = 2_000;
const PENDING_THREAD_DEFENSE_TTL_MS = 15 * 60_000;
const MAX_PENDING_THREAD_DEFENSES = 500;
const THREAD_CONFIRM_PREFIX = 'polity:police:threadconfirm:';
const THREAD_CANCEL_PREFIX = 'polity:police:threadcancel:';

function isObserverMember(interaction: ChatInputCommandInteraction): boolean {
  const observerRoleId = resolveObserverRoleId();
  if (!observerRoleId) return false;
  const member = interaction.member as GuildMember | { roles?: { cache?: { has: (id: string) => boolean } } | readonly string[] } | null;
  if (!member || !('roles' in member) || !member.roles) return false;
  if (Array.isArray(member.roles)) return member.roles.includes(observerRoleId);
  return Boolean('cache' in member.roles && member.roles.cache?.has(observerRoleId));
}

export function createPoliceLaw(): LawModule<PoliceLawApi> {
  let ctxRef: LawExecutionContext | null = null;
  const engine = new PoliceRuleEngine();
  const lastReportByReporter = new Map<string, number>();
  function rememberReport(key: string, now: number) {
    lastReportByReporter.delete(key);
    lastReportByReporter.set(key, now);
    if (lastReportByReporter.size > MAX_REPORT_COOLDOWN_ENTRIES) {
      const oldest = lastReportByReporter.keys().next().value;
      if (oldest !== undefined) lastReportByReporter.delete(oldest);
    }
  }
  const pendingThreadDefenseByUser = new Map<
    string, { guildId: string; channelId: string; caseId: string; draftId: string; defenseText: string; createdAtMs: number; status: string }
  >();

  async function confirmDefense(
    message: Message, userId: string, defenseText: string, now: number,
    row: { case_id: string; rule_id: string; status: string },
  ) {
    if (!message.guildId) return;
    if (defenseText.length > 1800) {
      await message.reply({ content: '1,800文字以内にまとめて送り直してください。まだ提出されていません。',
        allowedMentions: { parse: [], repliedUser: false } }).catch(() => {});
      return;
    }
    // A button must authorize exactly the draft shown above it, even after a second reply.
    const draftId = randomUUID();
    pendingThreadDefenseByUser.delete(userId);
    if (pendingThreadDefenseByUser.size >= MAX_PENDING_THREAD_DEFENSES) {
      const oldest = pendingThreadDefenseByUser.keys().next().value;
      if (oldest) pendingThreadDefenseByUser.delete(oldest);
    }
    pendingThreadDefenseByUser.set(userId, { guildId: message.guildId, channelId: message.channelId, caseId: row.case_id, draftId, defenseText, createdAtMs: now, status: row.status });
    const action = row.status === 'awaiting_defense' ? '弁明' : '異議申し立て';
    const buttons = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(THREAD_CONFIRM_PREFIX + draftId).setLabel('提出する').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId(THREAD_CANCEL_PREFIX + draftId).setLabel('やめる').setStyle(ButtonStyle.Secondary),
    );
    await message.reply({
      content: [
        `**${action}の提出確認**（${formatRuleNameJa(row.rule_id)}）`,
        `> ${defenseText.replace(/\s+/g, ' ').slice(0, 320)}${defenseText.length > 320 ? '…（元の投稿全文を提出）' : ''}`,
        '提出は1回限りです。内容と判決は #裁判所 に公開されます。個人情報を含めないでください。',
        '-# 最新の確認ボタンだけが15分間有効です。',
      ].join('\n'),
      components: [buttons],
      allowedMentions: { parse: [], repliedUser: false },
    }).catch(() => {
      if (pendingThreadDefenseByUser.get(userId)?.draftId === draftId) pendingThreadDefenseByUser.delete(userId);
    });
  }

  const getStorage = (): PolityStorage => {
    const s = ctxRef?.host.storage as PolityStorage | null | undefined;
    if (!s) throw new Error('PolityStorage not bound to police');
    return s;
  };

  const api: PoliceLawApi = {
    evaluateMessage: (input) => engine.evaluate(input),
    fileCase: (input) => {
      if (!ctxRef) throw new Error('Police not initialized');
      // Filing a report cannot itself create a guilty verdict.
      return filePoliceCase(ctxRef, getStorage(), {
        ...input,
        initialStatus: input.initialStatus === 'acquitted' ? 'acquitted' : 'awaiting_defense',
      });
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
    liftCaseSanctions: (input) => {
      if (!ctxRef) throw new Error('Police not initialized');
      return liftPoliceCaseSanctions(ctxRef, getStorage(), input);
    },
    hasActiveSanction: (guildId, userId) => hasActivePoliceSanction(getStorage(), guildId, userId, ctxRef?.now() ?? Date.now()),
    expireDueSanctions: () => expireDuePoliceSanctions(ctxRef, getStorage()),
    runDueDefaultTrials: () => runDueDefaultTrials(ctxRef, getStorage()),
    restoreSanctionsOnJoin: (guildId, userId) => restorePoliceSanctionsOnJoin(ctxRef, getStorage(), guildId, userId),
    getCaseStats: (guildId) => getPoliceCaseStats(getStorage(), guildId),
    runPatrol: (guildId, options) => {
      if (!ctxRef) throw new Error('Police not initialized');
      if (!isAllowedGuild(guildId)) return Promise.resolve({
        ran: false, skippedReason: 'guild_not_allowed', scannedMessages: 0, casesFiled: 0, actionsTaken: 0,
        summary: '許可されていないサーバーの巡回は行いません。'
      });
      return runPolicePatrol(ctxRef, getStorage(), guildId, options);
    },
  };

  const reviewingMessages = new Set<string>();
  async function reviewReportedMessage(ctx: LawExecutionContext, report: {
    guildId: string; channelId: string; reporterId: string; targetUserId: string; targetMsgId: string | null;
    reportedMessageSnippet: string; note: string; reportedRawMsg: Message | null; rawMsg?: Message;
    selectedPost: boolean; requestId?: string;
    replyReport: (text: string, components?: ActionRowBuilder<ButtonBuilder>[]) => Promise<void>;
  }) {
    const { guildId, channelId, reporterId, targetUserId, targetMsgId, reportedMessageSnippet, note,
      reportedRawMsg, rawMsg, replyReport } = report;
    const storage = getStorage();
    const courtChId = resolveCourtChannelId();
    const courtMention = courtChId ? `<#${courtChId}>` : '`#裁判所`';
    const source = { messageId: targetMsgId, occurredAtMs: reportedRawMsg?.createdTimestamp };
    const occurredAtMs = eventTime(source, ctx.now());
    if (!occurredAtMs || !applicableStatutes(storage, source, ctx.now()).length) return replyReport(effectRule.declined);
    const standing = await readReportStanding(report);
    const { claim } = standing;
    if (report.requestId && !claim) return replyReport(complaintRule.ineligible);
    const askForComplaint = () => {
      if (!lawAtEvent(storage, source, complaintRule.statuteId, ctx.now())) return replyReport(effectRule.declined);
      if (!report.selectedPost || !reportedRawMsg) return replyReport(complaintRule.missing);
      if (!standing.addressed) return replyReport(complaintRule.unclear);
      if (!standing.eligible) return replyReport(complaintRule.ineligible);
      const url = 'https://discord.com/channels/' + [guildId, channelId, reportedRawMsg.id].join('/');
      return replyReport(complaintRule.confirm(url), [requestTrialButton(reportedRawMsg, reporterId)]);
    };
    const key = targetMsgId ? [guildId, targetMsgId, !!standing.eligible, !!claim].join(':') : null;
    if (key && reviewingMessages.has(key)) return replyReport('この投稿はすでに確認中です。');
    if (key) reviewingMessages.add(key);
    try {
      const nowMs = ctx.now();
      const reporterKey = (claim ? 'claim:' : '') + guildId + ':' + reporterId;
      const lastReportAt = lastReportByReporter.get(reporterKey) ?? 0;
      if (nowMs - lastReportAt < REPORT_COOLDOWN_MS) {
        if (rawMsg && typeof rawMsg.react === 'function') await rawMsg.react('⏳').catch(() => {});
        await replyReport('少し時間を置いてからもう一度お試しください。');
        return;
      }
      const dupMsg = targetMsgId
        ? (storage.polityDb
            .prepare(
              `SELECT case_id, status FROM law_cases
               WHERE guild_id = ? AND message_id = ?
               LIMIT 1`,
            )
            .get(guildId, targetMsgId) as { case_id?: string; status?: string } | undefined)
        : undefined;
      if (dupMsg?.case_id) {
        if (dupMsg.status === 'awaiting_defense') {
          const attached = attachPendingReport(storage, dupMsg.case_id, claim, nowMs, reportedRawMsg?.editedTimestamp ?? 0);
          if (attached === 'notInForce') return replyReport(effectRule.declined);
          if (attached === 'revised') return replyReport(complaintRule.revised);
          if (attached === 'needsComplaint') return askForComplaint();
          if (attached) {
            rememberReport(reporterKey, nowMs);
            return replyReport('この投稿への申し立てを、審理待ちの案件に追加しました。');
          }
        }
        if (rawMsg && typeof rawMsg.react === 'function') await rawMsg.react('⏳').catch(() => {});
        const dupStage = dupMsg.status === 'awaiting_defense' || dupMsg.status === 'adjudicating' ? '裁判待ち' : '審理済み';
        await replyReport(`この発言はすでに${dupStage}です。`);
        return;
      }
      rememberReport(reporterKey, nowMs);

      // Resolve evidence only for a verified target, never from the reporter's memo.
      const media = reportedRawMsg && reportedRawMsg.id === targetMsgId && reportedRawMsg.author.id === targetUserId
        ? await readReportMedia(reportedRawMsg, INITIAL_CONSTITUTION.canonicalLawModel.provider === 'openai')
        : undefined;
      if (media?.incomplete) ctx.log('warn', 'Report media incomplete', {
        stage: 'intake', images: media.images.length, failures: media.failureCodes,
      });
      const mediaStatus = describeReportMedia(media);
      const unavailable = '画像をすべて確認できませんでした。違反なしとは確定していません。対象の投稿に返信して再度通報できます。';
      if (media?.incomplete && !media.images.length && !reportedRawMsg?.content?.replace(/https?:\/\/\S+/gi, '').trim()) {
        await replyReport(unavailable);
        return;
      }
      const evidenceParts = [
        ...(mediaStatus ? [mediaStatus] : []),
        reportedMessageSnippet || '対象発言: （本文未特定）',
        `通報メモ: ${note.slice(0, 300)}`,
      ];
      const evidenceSummary = evidenceParts.join('\n').slice(0, 950);

      const initial = await adjudicateInitialReport(ctx, storage, {
        claim, occurredAtMs, eligible: standing.eligible,
        reportedAtMs: rawMsg?.createdTimestamp ?? nowMs,
        reportMessageId: rawMsg?.id,
        reportNote: note,
        guildId,
        targetUserId,
        evidenceSummary,
        observedText: reportedRawMsg?.content ?? '',
        reportImages: media?.images,
        mediaStatus,
        channelId,
        messageId: targetMsgId ?? undefined,
      });

      // A preliminary inquiry never consumes the affected member's right to file.
      if (initial.needsComplaint) return askForComplaint();
      // An unavailable image must not leave a terminal acquittal that prevents a retry.
      if (initial.guilty === false && (media?.incomplete || media?.animated || media?.videoFrames)) {
        await replyReport(media.incomplete
          ? unavailable
          : 'GIF・動画は静止画のみ確認しました。動きや音声については判断を保留します。必要なら問題の場面を通報メモに書き添えてください。');
        return;
      }
      if (initial.guilty === null) {
        await replyReport('今は投稿を確認できませんでした。少し待ってから再度お試しください。');
        return;
      }
      const rule = referralLaw({ ruleId: 'police/member-report', ...initial });
      if (!lawAtEvent(storage, source, rule, ctx.now())) return replyReport(effectRule.declined);
      const shouldIndict = initial.guilty === true;
      const arrestNeeded = shouldIndict && initial.arrestNeeded === true;
      const verdictReason = initial.reason;

      if (!shouldIndict && (!report.selectedPost || !standing.canClose)) {
        return replyReport('通報を確認しましたが、明確なルール違反は見つかりませんでした。');
      }
      const filedReport = await filePoliceCase(ctx, storage, {
        guildId, occurredAtMs, statuteId: initial.statuteId, offense: initial.offense,
        ruleId: 'police/member-report',
        targetUserId,
        channelId,
        messageId: targetMsgId,
        severity: initial.severity,
        evidenceSummary,
        initialStatus: shouldIndict ? 'awaiting_defense' : 'acquitted',
        initialVerdictReason: verdictReason,
        arrested: arrestNeeded,
        arrestReason: arrestNeeded ? initial.arrestReason || null : null,
        arrestRuleId: arrestNeeded ? initial.arrestRuleId : undefined,
        arrestCriterionIndex: arrestNeeded ? initial.arrestCriterionIndex : undefined,
        arrestEvidence: arrestNeeded ? initial.arrestEvidence : undefined,
        arrestObservedText: reportedRawMsg?.content ?? '',
        defenseDeadlineMs: nowMs + TRIAL_DEFENSE_WINDOW_MS,
      }, claim);
      if (filedReport.duplicate) return void await replyReport('この投稿はすでに受け付けています。');
      // Only delete message pre-trial when arrest is necessary to stop ongoing harm (and not in dry-run).
      if (arrestNeeded && lawAtEvent(storage, source, rule, ctx.now()) && !resolvePoliceDryRun() && reportedRawMsg && typeof reportedRawMsg.delete === 'function') {
        await reportedRawMsg.delete().catch(() => {});
      }
      let detained = false;
      if (arrestNeeded) {
        const sanction = await api.applySanction({
          guildId,
          caseId: filedReport.caseId,
          targetUserId,
          kind: 'role',
          sanctionTier: 'arrest',
          durationMs: holdDurationMs(initial.arrestRuleId),
          reason: (initial.arrestReason || initial.reason).slice(0, 200),
        });
        detained = sanction.status === 'active';
      }
      if (rawMsg && typeof rawMsg.react === 'function') await rawMsg.react('⚖️').catch(() => {});
      if (shouldIndict) {
        const dryNote = resolvePoliceDryRun()
          ? '\n-# テスト運用中のため実際のロール変更・削除は行われません。'
          : '';
        const thRef = storage.getLawKv<{ threadId?: string }>('police', `police_court_thread:${filedReport.caseId}`);
        const thBtns = thRef?.threadId
          ? [
              new ActionRowBuilder<ButtonBuilder>().addComponents(
                new ButtonBuilder()
                  .setStyle(ButtonStyle.Link)
                  .setLabel('裁判スレッドを見る')
                  .setURL(`https://discord.com/channels/${encodeURIComponent(guildId)}/${encodeURIComponent(thRef.threadId)}`),
              ),
            ]
          : undefined;
        await replyReport(
          [
            `**通報を確認し、裁判へ送りました**`,
            detained ? '被害を止めるため、一時的に参加を制限しました。' : '',
            `判断は ${courtMention} で確認できます。${dryNote}`,
          ].join('\n'),
          thBtns,
        );
      } else {
        await replyReport('通報を確認しましたが、明確なルール違反は見つかりませんでした。');
      }
    } finally {
      if (key) reviewingMessages.delete(key);
    }
  }

  async function reviewSelectedPost(ctx: LawExecutionContext, interaction: MessageContextMenuCommandInteraction | ButtonInteraction,
    guildId: string, target: Message, explicitRequest: boolean) {
    try {
      const attachments = target.attachments.size;
      await reviewReportedMessage(ctx, {
        guildId, channelId: target.channelId, reporterId: interaction.user.id, targetUserId: target.author.id,
        targetMsgId: target.id, reportedRawMsg: target, selectedPost: true, requestId: explicitRequest ? interaction.id : undefined,
        note: explicitRequest ? '対象の投稿について本人から申し立て' : '投稿メニューからの通報',
        reportedMessageSnippet: `対象発言: ${target.content.trim().slice(0, 500) || '（本文なし）'}${attachments ? ` [添付${attachments}件]` : ''}`,
        replyReport: async (content, components) => {
          await interaction.editReply({ content, components, allowedMentions: { parse: [] } });
        },
      });
    } catch (error) {
      ctx.log('warn', 'Message report failed', { guildId, messageId: target.id, error: String(error) });
      await interaction.editReply({ content: '確認結果を表示できませんでした。少し待ってからもう一度お試しください。' }).catch(() => {});
    }
  }

  return {
    manifest: {
      domain: 'police',
      title: '警察・裁判・ロール処分',
      version: '4.5.0',
      summary: '通報や巡回で状況を確認し、進行中の被害を止めます。裁判では必要に応じて注意、期限付きの参加制限、重大な危険が続く場合の終身隔離を判断します。',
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
        'japan_law.read',
      ],
      schedules: [
        { id: 'due-trials', intervalMs: 60_000, timeoutMs: 180_000 },
        { id: 'expire-sanctions', intervalMs: 60_000, timeoutMs: 180_000 },
        { id: 'patrol-sweep', intervalMs: INITIAL_CONSTITUTION.patrolIntervalMs, timeoutMs: 900_000 },
      ],
      eventTimeoutMs: 45_000,
    },
    api,
    commands: [
      {
        name: reportCommand.name,
        dataJson: reportCommand.toJSON() as unknown as Record<string, unknown>,
        async execute(raw, ctx) {
          ctxRef = ctx;
          const interaction = raw as MessageContextMenuCommandInteraction;
          const { guildId, guild, targetMessage: target } = interaction;
          const channel = target?.channel;
          const excluded = [resolveCourtChannelId(), resolveInternalChannelId()].filter(Boolean);
          if (!guild || !guildId || !target || target.guildId !== guildId || target.channelId !== interaction.channelId ||
              !channel || channel.isDMBased() || !isPublicTextChannel(channel, guild) ||
              excluded.includes(channel.id) || (channel.parentId && excluded.includes(channel.parentId))) {
            await interaction.reply({ content: 'この場所では通報できません。公開チャンネルの投稿を選んでください。', flags: MessageFlags.Ephemeral });
            return;
          }
          if (interaction.user.bot || target.author.bot || target.author.id === interaction.user.id || target.system) {
            await interaction.reply({ content: 'ほかのメンバーの投稿を選んでください。', flags: MessageFlags.Ephemeral });
            return;
          }
          await interaction.deferReply({ flags: MessageFlags.Ephemeral });
          await reviewSelectedPost(ctx, interaction, guildId, target, false);
        },
      },
      {
        name: 'appeal',
        dataJson: appealCommand.toJSON() as unknown as Record<string, unknown>,
        async execute(rawInteraction, ctx) {
          ctxRef = ctx;
          const interaction = rawInteraction as ChatInputCommandInteraction;
          const userId = interaction.user.id;
          const guildId = interaction.guildId;
          if (!guildId) return;
          const storage = getStorage();
          const sub = interaction.options.getSubcommand(true);

          if (sub === 'lift') {
            if (!guildId || !isObserverMember(interaction)) {
              await interaction.reply({ content: 'Observer のみ実行できます。', flags: MessageFlags.Ephemeral });
              return;
            }
            const caseId = interaction.options.getString('case_id', true).trim().toLowerCase();
            const liftReason = interaction.options.getString('reason')?.trim();
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });
            const res = await api.liftCaseSanctions({
              guildId,
              caseId,
              actorUserId: userId,
              reason: liftReason,
            });
            if (!res.lifted) {
              await interaction.editReply({ content: `案件 \`${caseId}\` が見つかりませんでした。` });
              return;
            }
            await interaction.editReply({
              content: `案件 \`${caseId}\` の処分ロールを解除しました（${res.revokedCount}件）。`,
            });
            return;
          }

          const now = ctx.now();
          if (sub === 'status') {
            const rows = queryUserOpenAppealableCases(storage, guildId, userId, now);
            if (rows.length === 0) {
              await interaction.reply({ content: '現在、受付中の自分宛の案件はありません。', flags: MessageFlags.Ephemeral });
              return;
            }
            if (guildId) await interaction.reply(casePicker(guildId, rows));
            else await interaction.reply({ content: 'サーバー内で案件を確認してください。', flags: MessageFlags.Ephemeral });
            return;
          }

          const defense = interaction.options.getString('defense', true).trim();
          const explicitCaseId = interaction.options.getString('case_id')?.trim().toLowerCase() ?? null;
          if (!defense) {
            await interaction.reply({ content: '内容を入力してください。', flags: MessageFlags.Ephemeral });
            return;
          }
          const matches = queryUserOpenAppealableCases(storage, guildId, userId, now, explicitCaseId);
          if (guildId && matches.length > 1 && !explicitCaseId) {
            await interaction.reply(casePicker(guildId, matches));
            return;
          }
          const targetRow = matches[0];
          if (!targetRow?.case_id) {
            await interaction.reply({
              content: explicitCaseId
                ? `案件 \`${explicitCaseId}\` は見つからないか、受付を終了しています。`
                : '現在、提出できる案件はありません。',
              flags: MessageFlags.Ephemeral,
            });
            return;
          }

          await interaction.deferReply({ flags: MessageFlags.Ephemeral });
          const verdict = await api.submitPrivateDefense(targetRow.case_id, userId, defense);
          if (!verdict) {
            await interaction.editReply({ content: pendingTrialNotice(getStorage(), targetRow.case_id, userId) ?? 'この案件はすでに審理中または確定しています。' });
            return;
          }
          const verdictLabel = verdict.status === 'acquitted' ? '無罪判決（解除）' : verdict.warningOnly ? '注意のみ' : '有罪確定';
          await interaction.editReply({
            content: `**${verdictLabel}**（${formatRuleNameJa(verdict.ruleId)}）\n${publicCaseNotice(verdict.ruleId, verdict.evidenceSummary, verdict.verdictReason ?? '').verdictReason}`,
          });
        },
      },
      {
        name: 'ban',
        dataJson: observerBanCommand.toJSON() as unknown as Record<string, unknown>,
        async execute(rawInteraction, ctx) {
          ctxRef = ctx;
          await handleObserverBanCommandFallback(rawInteraction as ChatInputCommandInteraction);
        },
      },
    ],
    onReconcile(ctx) {
      ctxRef = ctx;
      activateConduct(getStorage(), ctx.now(), ctx.host.activeCommit);
      engine.reset();
      resetRealtimeTriageState();
      lastReportByReporter.clear();
      pendingThreadDefenseByUser.clear();
    },
    async onEvent(event: RuntimeEvent, ctx: LawExecutionContext) {
      ctxRef = ctx;

      if (event.type === 'ready') {
        await retryPoliceReleases(ctx, getStorage());
        if (resolvePoliceDryRun()) {
          ctx.log('info', 'Police dry-run enforcement mode ACTIVE (POLITY_POLICE_DRY_RUN=1): actual role/delete/VC enforcement suspended for testing');
        }
        if (!resolvePoliceDryRun()) {
          const guildIds = Array.isArray(event.guildIds) ? (event.guildIds as string[]) : [];
          for (const gid of guildIds) {
            void syncSanctionRoleOverwrites(ctx, gid).catch((err) => {
              ctx.log('warn', 'Background sanction role overwrite sync failed', { guildId: gid, error: String(err) });
            });
          }
        }
        return;
      }

      if (event.type === 'channelCreate') {
        if (resolvePoliceDryRun()) return;
        const guildId = String(event.guildId ?? '');
        if (!guildId) return;
        await syncSingleChannelSanctionOverwrites(ctx, guildId, event.raw).catch(() => {});
        return;
      }

      if (event.type === 'dualObserverBanRegistered') {
        await handleDualObserverBanRegistered(ctx, getStorage(), event as unknown as Parameters<typeof handleDualObserverBanRegistered>[2]);
        return;
      }

      if (event.type === 'dualObserverBanExecuted') {
        await handleDualObserverBanExecuted(ctx, getStorage(), event as unknown as Parameters<typeof handleDualObserverBanExecuted>[2]);
        return;
      }

      if (event.type === 'dualObserverBanRejected') {
        await handleDualObserverBanRejected(ctx, getStorage(), event as unknown as Parameters<typeof handleDualObserverBanRejected>[2]);
        return;
      }

      if (event.type === 'voiceStateUpdate') {
        if (resolvePoliceDryRun()) return;
        const guildId = String(event.guildId ?? '');
        const userId = String(event.userId ?? '');
        const newChannelId = event.newChannelId ? String(event.newChannelId) : null;
        if (!guildId || !userId || !newChannelId || Boolean(event.isBot)) return;
        if (hasActivePoliceSanction(getStorage(), guildId, userId, ctx.now())) {
          const raw = event.raw as { newState?: VoiceState } | undefined;
          if (raw?.newState && typeof raw.newState.disconnect === 'function') {
            await raw.newState.disconnect('Lexernel: 制裁ロール適用中のため通話に参加できません').catch(() => {});
          }
        }
        return;
      }

      if (event.type === 'interaction' && event.kind === 'button') {
        const btn = event.raw as ButtonInteraction | undefined;
        if (!btn?.guildId) return;
        const cid = String(btn.customId ?? '');
        if (cid.startsWith(REQUEST_TRIAL_PREFIX)) {
          await btn.deferReply({ flags: MessageFlags.Ephemeral });
          const target = await requestedPost(btn);
          if (!target) {
            await btn.editReply({ content: '通報した本人だけが使えるボタンです。元の投稿を確認できない場合や、編集された場合は使えません。' });
            return;
          }
          await reviewSelectedPost(ctx, btn, btn.guildId, target, true);
          return;
        }
        if (!cid.startsWith(THREAD_CONFIRM_PREFIX) && !cid.startsWith(THREAD_CANCEL_PREFIX)) return;
        const isConfirm = cid.startsWith(THREAD_CONFIRM_PREFIX);
        const draftId = cid.slice((isConfirm ? THREAD_CONFIRM_PREFIX : THREAD_CANCEL_PREFIX).length).trim();
        const userId = btn.user.id;
        const pending = pendingThreadDefenseByUser.get(userId);
        const now = ctx.now();

        if (!pending || pending.draftId !== draftId || pending.guildId !== btn.guildId || pending.channelId !== btn.channelId) {
          await btn.reply({ content: 'この確認は無効です。最新の確認ボタンを使ってください。', flags: MessageFlags.Ephemeral }).catch(() => {});
          return;
        }
        const caseId = pending.caseId;
        const current = queryUserOpenAppealableCases(getStorage(), btn.guildId, userId, now, caseId)[0];
        if (now - pending.createdAtMs >= PENDING_THREAD_DEFENSE_TTL_MS || current?.status !== pending.status) {
          pendingThreadDefenseByUser.delete(userId);
          await btn.update({ content: '期限が切れたか、案件の状態が変わりました。裁判所でご確認ください。', components: [] }).catch(() => {});
          return;
        }

        pendingThreadDefenseByUser.delete(userId);
        if (!isConfirm) {
          await btn
            .update({
              content: '取り消しました。書き直す場合はこのスレッドに返信してください。',
              components: [],
            })
            .catch(() => {});
          return;
        }

        await btn.deferUpdate().catch(() => {});
        const verdict = await api.submitPrivateDefense(caseId, userId, pending.defenseText);
        if (!verdict) {
          await btn
            .editReply({
              content: pendingTrialNotice(getStorage(), caseId, userId) ?? 'この案件はすでに審理済みか、期限を過ぎています。',
              components: [],
            })
            .catch(() => {});
          return;
        }
        const verdictLabel = verdict.status === 'acquitted' ? '無罪判決（解除）' : verdict.warningOnly ? '注意のみ' : '有罪確定';
        await btn
          .editReply({
            content: `**${verdictLabel}**（${formatRuleNameJa(verdict.ruleId)}）\n${publicCaseNotice(verdict.ruleId, verdict.evidenceSummary, verdict.verdictReason ?? '').verdictReason}`,
            components: [],
          })
          .catch(() => {});
        return;
      }

      if (event.type === 'webAction') {
        const action = event.action as SignedHumanAction | undefined;
        if (!action || action.kind !== 'citizen_case_defense') return;
        const caseId = String(action.targetId || action.data?.caseId || '').trim();
        const defense = String(action.data?.defense ?? '').trim();
        if (!caseId || !defense) return;
        const storage = getStorage();
        const eligible = queryUserOpenAppealableCases(storage, action.guildId, action.actorUserId, ctx.now(), caseId);
        if (eligible.length === 0) return;
        await api.submitPrivateDefense(caseId, action.actorUserId, defense);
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
          createdAtMs?: number;
          referenceMessageId?: string | null;
          raw?: unknown;
        } | undefined;
        if (!snap?.guildId || !snap.channelId || !snap.authorId || snap.authorIsBot) return;
        const content = String(snap.content ?? '');
        const storage = getStorage();

        // 0. Direct appeal reply inside an open `#裁判所` case thread by the accused citizen
        const courtBinding = findCourtThreadCase(storage, snap.channelId);
        if (courtBinding && courtBinding.guildId === snap.guildId && courtBinding.targetUserId === snap.authorId && content.trim().length >= 2) {
          const openRow = queryUserOpenAppealableCases(storage, snap.guildId, snap.authorId, ctx.now(), courtBinding.caseId)[0];
          if (openRow) {
            const rawThreadMsg = snap.raw as Message | undefined;
            if (rawThreadMsg && typeof rawThreadMsg.reply === 'function') {
              await confirmDefense(rawThreadMsg, snap.authorId, content.trim(), ctx.now(), openRow);
            }
            return;
          }
        }

        const post = { messageId: snap.id, occurredAtMs: snap.createdAtMs ?? (snap.raw as Message | undefined)?.createdTimestamp };
        const occurredAtMs = eventTime(post, ctx.now());
        // 0b. Real-time role-sanction backstop (bypassed during dry-run enforcement mode).
        if (
          !resolvePoliceDryRun() &&
          !(courtBinding && courtBinding.targetUserId === snap.authorId) &&
          occurredAtMs && hasActivePoliceSanction(storage, snap.guildId, snap.authorId, ctx.now(), occurredAtMs)
        ) {
          const rawBypassMsg = snap.raw as Message | undefined;
          if (rawBypassMsg && typeof rawBypassMsg.delete === 'function') {
            await rawBypassMsg.delete().catch(() => {});
          }
          return;
        }

        // Keep every moderation route within public channels.
        const rawMsg = snap.raw as Message | undefined;
        const excluded = [resolveCourtChannelId(), resolveInternalChannelId()].filter(Boolean);
        const parentId = rawMsg?.channel && 'parentId' in rawMsg.channel ? rawMsg.channel.parentId : null;
        if (excluded.includes(snap.channelId) || (parentId && excluded.includes(parentId))) return;
        if (rawMsg?.guild && (!rawMsg.channel || rawMsg.channel.isDMBased() || !isPublicTextChannel(rawMsg.channel, rawMsg.guild))) return;

        // 1. Deterministic real-time police rules ($0) — NEVER sentence before trial!
        //    Only active ongoing disruption (flood / duplicate / mass-ping / high severity) triggers temporary `逮捕` pending trial.
        const effective = occurredAtMs ? applicableStatutes(storage, post, ctx.now()) : [];
        const match = occurredAtMs && effective.length ? engine.evaluate({
          guildId: snap.guildId,
          channelId: snap.channelId,
          messageId: String(snap.id ?? ''),
          authorId: snap.authorId,
          content,
          nowMs: occurredAtMs,
        }, ruleId => effective.some(e => e.statuteId === resolveStatuteForRuleId(ruleId)?.id)) : null;
        if (match && occurredAtMs) {
          if (!lawAtEvent(storage, post, match.ruleId, ctx.now())) return;
          const offendingRawMsg = snap.raw as Message | undefined;
          const shouldDelete = match.deleteMessageRecommended !== false;
          // Start removal immediately, but record the first case before yielding to another message.
          const removal = shouldDelete && !resolvePoliceDryRun() && offendingRawMsg?.delete
            ? offendingRawMsg.delete().catch(() => null) : null;
          const isOngoingSpamDisruption = match.arrestRecommended === true;
          const arrestEvidence = isOngoingSpamDisruption ? content.trim().slice(0, 120) : '';
          const arrestCriterionIndex = isOngoingSpamDisruption ? requiredArrestCriterionIndexForRuleId(match.ruleId) : undefined;
          const arrestReason = detentionReason(isOngoingSpamDisruption, match.ruleId, arrestCriterionIndex, arrestEvidence, content) || null;
          const arrestNeeded = Boolean(arrestReason);
          const nowMs = ctx.now();

          const hazard = resolveStatuteForRuleId(match.ruleId)?.arrestCriteria.mergeContinuations?.includes(match.ruleId);
          const existing = hazard && arrestNeeded ? recordOngoingPoliceEvidence(ctx, storage, {
            guildId: snap.guildId, ruleId: match.ruleId, targetUserId: snap.authorId, occurredAtMs,
            channelId: snap.channelId, messageId: snap.id ?? '', evidenceSummary: match.evidenceSummary,
            arrestRecommended: true, arrestReason, arrestCriterionIndex, arrestEvidence, arrestObservedText: content,
          }) : null;
          if (match.suppressCase && !existing) {
            await removal;
            return;
          }
          const filed = existing ?? await api.fileCase({
            guildId: snap.guildId,
            ruleId: match.ruleId, occurredAtMs,
            targetUserId: snap.authorId,
            channelId: snap.channelId,
            messageId: String(snap.id ?? ''),
            severity: match.severity,
            evidenceSummary: match.evidenceSummary,
            initialStatus: 'awaiting_defense',
            arrested: arrestNeeded,
            arrestReason,
            arrestCriterionIndex,
            arrestEvidence,
            arrestObservedText: content,
            defenseDeadlineMs: nowMs + TRIAL_DEFENSE_WINDOW_MS,
          });

          if (filed.duplicate) { await removal; return; }
          if (arrestNeeded) {
            const applied = await api.applySanction({
              guildId: snap.guildId,
              caseId: filed.caseId,
              targetUserId: snap.authorId,
              kind: 'role',
              sanctionTier: 'arrest',
              durationMs: holdDurationMs(match.ruleId),
              reason: arrestReason ?? `${formatRuleNameJa(match.ruleId)}による仮拘束`,
            });
            if (existing && storage.getLawKv('police', `police_court_thread:${existing.caseId}`)) {
              const row = storage.polityDb.prepare('SELECT created_at_ms FROM law_cases WHERE case_id = ?')
                .get(existing.caseId) as { created_at_ms: number };
              await syncPoliceCaseCourtThread(ctx, storage, existing, {
                arrested: applied.status === 'active', arrestReason,
                defenseDeadlineMs: row.created_at_ms + TRIAL_DEFENSE_WINDOW_MS,
              });
            }
          }
          await removal;
          return;
        }

        // 2. Citizen report (`@通報` / report role)
        const trimmed = content.trim().replace(/^＠通報/u, '@通報');
        const reportRoleId = (process.env.POLITY_REPORT_ROLE_ID ?? POLITY_CONFIG.discord.reportRoleId).trim();
        const isReport =
          trimmed.startsWith('@通報') ||
          trimmed.startsWith('通報:') ||
          (Boolean(reportRoleId) && trimmed.includes(`<@&${reportRoleId}>`));
        if (!isReport) {
          // 3. Stage-1 real-time semantic risk signal scan ($0, <1ms) -> Stage-2 non-blocking contextual AI triage
          if (!ctx.host.canonicalAi || !occurredAtMs || !effective.length) return;
          const rawCandidate = rawMsg;
          const signal = scanRealtimeRiskSignals({ channelId: snap.channelId, content });
          if (signal) {
            void triageRealtimeSignal(ctx, storage, {
              guildId: snap.guildId,
              channelId: snap.channelId,
              messageId: String(snap.id ?? ''),
              authorId: snap.authorId, occurredAtMs,
              content,
              signal,
              rawMessage: rawCandidate,
              api,
            }).catch((err) => {
              ctx.log('warn', 'Background real-time signal triage error', {
                guildId: snap.guildId,
                signalKind: signal.signalKind,
                error: String(err),
              });
            });
          }
          return;
        }

        let targetUserId: string | null = null;
        let reportedMessageId: string | null = snap.referenceMessageId ?? null;
        let reportedMessageSnippet = '';
        let reportedRawMsg: Message | null = null;

        const referenceId = rawMsg?.reference?.messageId ?? snap.referenceMessageId;
        if (referenceId) {
          const ref = rawMsg?.channel && 'messages' in rawMsg.channel
            ? await rawMsg.channel.messages.fetch(referenceId).catch(() => null) : null;
          if (!ref || ref.id !== referenceId || ref.author.bot || ref.author.id === snap.authorId ||
              (ref.channelId && ref.channelId !== snap.channelId) || (ref.guildId && ref.guildId !== snap.guildId)) {
            await rawMsg?.reply?.({ content: '返信先を確認できませんでした。対象の投稿メニューから通報してください。',
              allowedMentions: { parse: [], repliedUser: false } }).catch(() => {});
            return;
          }
          reportedRawMsg = ref;
          targetUserId = ref.author.id;
          reportedMessageId = ref.id;
          const body = String(ref.content ?? '').trim().slice(0, 500);
          const count = ref.attachments?.size ?? 0;
          reportedMessageSnippet = `対象発言: ${body || '（本文なし）'}${count ? ` [添付${count}件]` : ''}`;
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
                  .filter((m) => m.author.id === targetUserId && !m.author.bot && m.id !== rawMsg.id &&
                    (!m.guildId || m.guildId === snap.guildId) && (!m.channelId || m.channelId === snap.channelId) &&
                    m.createdTimestamp >= tenMinAgo && m.createdTimestamp <= (rawMsg.createdTimestamp ?? ctx.now()))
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
        const replyReport = async (content: string, components?: ActionRowBuilder<ButtonBuilder>[]): Promise<void> => {
          if (rawMsg && typeof rawMsg.reply === 'function') {
            await rawMsg
              .reply({
                content: content.slice(0, 1950),
                ...(components && components.length > 0 ? { components } : {}),
                allowedMentions: { parse: [], repliedUser: false },
              })
              .catch(() => {});
          }
        };
        if (targetUserId && !reportedRawMsg) {
          await replyReport('対象の発言を特定できませんでした。その投稿に `@通報` と返信してください。');
          return;
        }
        const courtChId = resolveCourtChannelId();
        const courtMention = courtChId ? `<#${courtChId}>` : '`#裁判所`';

        if (!targetUserId) {
          // Mention-free / reply-free `@通報`: inspect recent channel conversation holistically.
          const rawById = new Map<string, Message>();
          const candidates: ChannelReportCandidateMessage[] = [];
          if (rawMsg?.channel && 'messages' in rawMsg.channel) {
            const fetched = await rawMsg.channel.messages.fetch({ limit: 35 }).catch(() => null);
            if (fetched) {
              const sorted = [...fetched.values()]
                .filter((m) => m.id !== snap.id && !m.author?.bot && (!m.guildId || m.guildId === snap.guildId) &&
                  (!m.channelId || m.channelId === snap.channelId))
                .sort((a, b) => a.createdTimestamp - b.createdTimestamp)
                .slice(-30);
              for (const m of sorted) {
                rawById.set(m.id, m);
                const attachCount = m.attachments?.size ?? 0;
                const body = String(m.content ?? '').trim();
                const contentText = attachCount > 0 ? `${body} [添付${attachCount}件]`.trim() : body;
                candidates.push({
                  messageId: m.id,
                  authorId: m.author.id,
                  authorName: m.member?.displayName ?? m.author.displayName ?? m.author.username ?? m.author.id,
                  content: contentText,
                  createdAtMs: m.createdTimestamp,
                  isReporter: m.author.id === snap.authorId,
                });
              }
            }
          }
          if (candidates.length === 0) {
            const archive = ctx.services.get<{
              getRecentPublicMessages?: (
                guildId: string,
                opts?: { sinceMs?: number; limit?: number; excludeBots?: boolean },
              ) => readonly { id: string; channelId: string; authorId: string; authorName?: string; content: string; createdAtMs: number }[];
            }>('society/archive');
            const archived = archive?.getRecentPublicMessages?.(snap.guildId, {
              limit: 120,
              excludeBots: true,
            }) ?? [];
            for (const m of [...archived]
              .filter((r) => r.channelId === snap.channelId && r.id !== snap.id)
              .sort((a, b) => a.createdAtMs - b.createdAtMs)
              .slice(-30)) {
              candidates.push({
                messageId: m.id,
                authorId: m.authorId,
                authorName: m.authorName || m.authorId,
                content: m.content,
                createdAtMs: m.createdAtMs,
                isReporter: m.authorId === snap.authorId,
              });
            }
          }

          const hasOtherHuman = candidates.some((c) => !c.isReporter);
          if (!hasOtherHuman) {
            if (rawMsg && typeof rawMsg.react === 'function') await rawMsg.react('❓').catch(() => {});
            await replyReport(
              'このチャンネルに確認できる直近の他メンバーの発言が見つかりませんでした。該当メッセージに返信して `@通報` してください。',
            );
            return;
          }

          const nowMs = ctx.now();
          const reporterKey = `${snap.guildId}:${snap.authorId}`;
          const lastReportAt = lastReportByReporter.get(reporterKey) ?? 0;
          if (nowMs - lastReportAt < REPORT_COOLDOWN_MS) {
            if (rawMsg && typeof rawMsg.react === 'function') await rawMsg.react('⏳').catch(() => {});
            await replyReport('少し時間を置いてからもう一度お試しください。');
            return;
          }
          rememberReport(reporterKey, nowMs);

          const investigation = await investigateChannelReport(ctx, storage, {
            guildId: snap.guildId,
            channelId: snap.channelId,
            reporterUserId: snap.authorId,
            reportMessageText: trimmed,
            candidates,
          });
          if (!investigation.ok) {
            if (rawMsg && typeof rawMsg.react === 'function') await rawMsg.react('❓').catch(() => {});
            await replyReport('現在確認できませんでした。少し時間を置いてもう一度お試しください。');
            return;
          }

          const candById = new Map(candidates.map((c) => [c.messageId, c]));
          const indictedFindings: string[] = [];
          let inapplicable = investigation.inapplicable === true;
          let skippedDupCount = 0;
          for (const finding of investigation.findings) {
            const cand = candById.get(finding.messageId);
            const rule = referralLaw({ ruleId: 'police/member-report', ...finding });
            const source = { messageId: finding.messageId, occurredAtMs: cand?.createdAtMs };
            if (!cand || !lawAtEvent(storage, source, rule, ctx.now())) { inapplicable = true; continue; }
            const snippet = cand?.content ? `対象発言: ${cand.content.slice(0, 500)}` : '対象発言: （直近ログから特定）';
            const evidenceSummary = `${snippet}\n通報メモ（チャンネル全体捜査）: ${trimmed.slice(0, 300)}`.slice(0, 950);

            const filed = await api.fileCase({
              guildId: snap.guildId,
              ruleId: 'police/member-report',
              targetUserId: finding.targetUserId,
              channelId: snap.channelId,
              messageId: finding.messageId, occurredAtMs: cand.createdAtMs, statuteId: finding.statuteId,
              severity: finding.severity,
              evidenceSummary,
              initialStatus: 'awaiting_defense',
              initialVerdictReason: finding.reason, offense: finding.offense,
              arrested: finding.arrestNeeded,
              arrestReason: finding.arrestReason || null,
              arrestRuleId: finding.arrestRuleId,
              arrestCriterionIndex: finding.arrestCriterionIndex,
              arrestEvidence: finding.arrestEvidence,
              arrestObservedText: cand?.content ?? '',
              defenseDeadlineMs: nowMs + TRIAL_DEFENSE_WINDOW_MS,
            });
            if (filed.duplicate) { skippedDupCount++; continue; }
            // Only delete message before trial when arrest is necessary to stop ongoing harm (and not in dry-run).
            const offendingRaw = rawById.get(finding.messageId);
            if (finding.arrestNeeded && lawAtEvent(storage, source, rule, ctx.now()) && !resolvePoliceDryRun() && offendingRaw && typeof offendingRaw.delete === 'function') {
              await offendingRaw.delete().catch(() => {});
            }
            if (finding.arrestNeeded) {
              await api.applySanction({
                guildId: snap.guildId,
                caseId: filed.caseId,
                targetUserId: finding.targetUserId,
                kind: 'role',
                sanctionTier: 'arrest',
                durationMs: holdDurationMs(finding.arrestRuleId),
                reason: (finding.arrestReason || finding.reason).slice(0, 200),
              });
            }
            indictedFindings.push(filed.caseId);
          }
          if (rawMsg && typeof rawMsg.react === 'function') await rawMsg.react('⚖️').catch(() => {});
          if (indictedFindings.length > 0) {
            const dryNote = resolvePoliceDryRun()
              ? '\n-# テスト運用中のため実際のロール変更・削除は行われません。'
              : '';
            const lines = [
              `**直近の会話を確認し、${indictedFindings.length}件を裁判へ送りました**`,
              `判断は ${courtMention} で確認できます。${dryNote}`,
            ];
            const threadBtns: ButtonBuilder[] = [];
            for (const caseId of indictedFindings.slice(0, 3)) {
              const th = storage.getLawKv<{ threadId?: string }>('police', `police_court_thread:${caseId}`);
              if (th?.threadId) {
                threadBtns.push(
                  new ButtonBuilder()
                    .setStyle(ButtonStyle.Link)
                    .setLabel(indictedFindings.length > 1 ? `裁判スレッド (${threadBtns.length + 1})` : '裁判スレッドを見る')
                    .setURL(`https://discord.com/channels/${encodeURIComponent(snap.guildId)}/${encodeURIComponent(th.threadId)}`),
                );
              }
            }
            await replyReport(
              lines.join('\n'),
              threadBtns.length > 0 ? [new ActionRowBuilder<ButtonBuilder>().addComponents(...threadBtns)] : undefined,
            );
          } else if (investigation.needsComplaint) {
            await replyReport(complaintRule.missing);
          } else if (inapplicable) {
            await replyReport(effectRule.declined);
          } else if (skippedDupCount > 0) {
            await replyReport('該当の発言はすでに受付済みでした。');
          } else {
            const hasMedia = candidates.some(c => !c.isReporter &&
              (/\[添付\d+件\]|https?:\/\/\S+\.(?:gif|png|jpe?g|webp|mp4|webm|mov)\b/i.test(c.content) || rawById.get(c.messageId)?.embeds?.some(e => e.image || e.thumbnail)));
            await replyReport(hasMedia
              ? '直近の文章を確認しました。画像・GIF・動画の確認には、対象の投稿に `@通報` と返信してください。'
              : '直近の会話を確認しましたが、明確なルール違反は見つかりませんでした。');
          }
          return;
        }

        await reviewReportedMessage(ctx, {
          guildId: snap.guildId, channelId: snap.channelId, reporterId: snap.authorId, targetUserId,
          targetMsgId: reportedMessageId, reportedMessageSnippet, reportedRawMsg, selectedPost: !!referenceId,
          note: trimmed, rawMsg, replyReport,
        });
      }
    },
    async onSchedule(scheduleId, ctx) {
      ctxRef = ctx;
      if (scheduleId === 'expire-sanctions') {
        await api.expireDueSanctions();
        await expireStaleObserverBanCards(ctx, getStorage()).catch(() => {});
      } else if (scheduleId === 'due-trials') {
        await api.runDueDefaultTrials?.();
      } else if (scheduleId === 'patrol-sweep') {
        const client = getReadyDiscordClient(ctx);
        const guilds = client ? allowedGuilds.filter(guildId => client.guilds.cache.has(guildId)) : [];
        for (const gid of guilds) {
          await api.runPatrol(gid).catch((err) => {
            ctx.log('warn', 'Police patrol sweep failed', { guildId: gid, error: String(err) });
          });
        }
      }
    },
  };
}
