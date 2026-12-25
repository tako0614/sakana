import {
  MessageFlags,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
  type GuildMember,
  type Message,
  type VoiceState,
} from 'discord.js';
import { POLITY_CONFIG, resolveCourtChannelId, resolveObserverRoleId, resolvePoliceDryRun, resolvePrimaryGuildId } from '../../config.js';
import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';
import type { LawExecutionContext, LawModule, RuntimeEvent } from '../../constitution/types.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import type { SignedHumanAction } from '../../host/physics/types.js';
import { getReadyDiscordClient } from '../shared/discord.js';
import { formatRuleNameJa, formatSeverityJa } from '../shared/polity-utils.js';
import type { WebPortalSyncApi } from '../society/web-portal/api.js';
import type { PoliceLawApi } from './api.js';
import {
  adjudicateInitialReport,
  adjudicatePrivateDefense,
  APPEAL_WINDOW_MS,
  applyPoliceSanction,
  expireDuePoliceSanctions,
  filePoliceCase,
  getPoliceCaseStats,
  hasActivePoliceSanction,
  investigateChannelReport,
  liftPoliceCaseSanctions,
  restorePoliceSanctionsOnJoin,
  revokePoliceSanction,
  runDueDefaultTrials,
  TRIAL_DEFENSE_WINDOW_MS,
  type ChannelReportCandidateMessage,
} from './cases.js';
import { findCourtThreadCase } from './court-channel.js';
import {
  handleDualObserverBanExecuted,
  handleDualObserverBanRegistered,
  handleDualObserverBanRejected,
  handleObserverBanCommandFallback,
  observerBanCommand,
} from './observer-ban.js';
import { runPolicePatrol } from './patrol.js';
import { formatSanctionMeasureJa, syncSanctionRoleOverwrites, syncSingleChannelSanctionOverwrites } from './roles-sync.js';
import { PoliceRuleEngine } from './rules.js';

const appealCommand = new SlashCommandBuilder()
  .setName('appeal')
  .setDescription('処分案件の確認・異議申し立て、および Observer による制裁ロール解除を行います')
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
  )
  .addSubcommand((sc) =>
    sc
      .setName('lift')
      .setDescription('（Observer 専用）案件に紐付く制限・隔離ロール（刑務所・終身刑）を恩赦・解除します')
      .addStringOption((o) => o.setName('case_id').setDescription('解除対象の案件ID').setRequired(true))
      .addStringOption((o) => o.setName('reason').setDescription('解除・恩赦の理由（省略可）').setMaxLength(300).setRequired(false)),
  );

/**
 * Real-Time Police, Quiet Patrol & Role-Only Sanction Enforcement Module (`laws/police`).
 *
 * - Runs $0 deterministic rules from `rules.ts` on `messageCreate` (banned words, flood, mass-ping).
 * - Enforces all sanctions exclusively via reversible Discord roles (`刑務所` timed / `終身刑` indefinite),
 *   NEVER Discord native timeout, kick, or ban.
 * - Includes real-time message-delete & VC-disconnect enforcement backstop for actively sanctioned users.
 * - Runs quiet periodic patrol (`patrol.ts`) strictly focused on violation enforcement (zero chat spam).
 * - Adjudicates `@通報` reports immediately and handles appeals via Bot DM, `#裁判所`, `/appeal`, and Web `/court`.
 */
const REPORT_COOLDOWN_MS = 5_000;
const MAX_REPORT_COOLDOWN_ENTRIES = 2_000;
const DM_EMPTY_HELP_COOLDOWN_MS = 60_000;

function isObserverMember(interaction: ChatInputCommandInteraction): boolean {
  const observerRoleId = resolveObserverRoleId();
  if (!observerRoleId) return false;
  const member = interaction.member as GuildMember | { roles?: { cache?: { has: (id: string) => boolean } } | readonly string[] } | null;
  if (!member || !('roles' in member) || !member.roles) return false;
  if (Array.isArray(member.roles)) return member.roles.includes(observerRoleId);
  return Boolean('cache' in member.roles && member.roles.cache?.has(observerRoleId));
}

function findAppealableCasesForUser(
  storage: PolityStorage,
  userId: string,
  guildId: string | null,
  appealSinceMs: number,
  explicitCaseId?: string | null,
): Array<{ case_id: string; rule_id: string; severity: string; evidence_summary: string; created_at_ms: number }> {
  const whereIndefiniteOrRecent = `(
    lc.created_at_ms >= ?
    OR EXISTS (
      SELECT 1 FROM law_sanctions ls
      WHERE ls.case_id = lc.case_id AND ls.status = 'active' AND ls.expires_at_ms = 0
    )
  )`;
  if (explicitCaseId) {
    const row = storage.polityDb
      .prepare(
        `SELECT lc.case_id, lc.rule_id, lc.severity, lc.evidence_summary, lc.created_at_ms
         FROM law_cases lc
         WHERE lc.case_id = ? AND lc.target_user_id = ?
           AND lc.status IN ('sanctioned', 'awaiting_defense')
           AND (lc.defense_text IS NULL OR TRIM(lc.defense_text) = '')
           AND ${whereIndefiniteOrRecent}
         LIMIT 1`,
      )
      .get(explicitCaseId, userId, appealSinceMs) as
      | { case_id: string; rule_id: string; severity: string; evidence_summary: string; created_at_ms: number }
      | undefined;
    return row ? [row] : [];
  }
  if (guildId) {
    return storage.polityDb
      .prepare(
        `SELECT lc.case_id, lc.rule_id, lc.severity, lc.evidence_summary, lc.created_at_ms
         FROM law_cases lc
         WHERE lc.guild_id = ? AND lc.target_user_id = ?
           AND lc.status IN ('sanctioned', 'awaiting_defense')
           AND (lc.defense_text IS NULL OR TRIM(lc.defense_text) = '')
           AND ${whereIndefiniteOrRecent}
         ORDER BY lc.created_at_ms DESC LIMIT 5`,
      )
      .all(guildId, userId, appealSinceMs) as Array<{
      case_id: string;
      rule_id: string;
      severity: string;
      evidence_summary: string;
      created_at_ms: number;
    }>;
  }
  return storage.polityDb
    .prepare(
      `SELECT lc.case_id, lc.rule_id, lc.severity, lc.evidence_summary, lc.created_at_ms
       FROM law_cases lc
       WHERE lc.target_user_id = ?
         AND lc.status IN ('sanctioned', 'awaiting_defense')
         AND (lc.defense_text IS NULL OR TRIM(lc.defense_text) = '')
         AND ${whereIndefiniteOrRecent}
       ORDER BY lc.created_at_ms DESC LIMIT 5`,
    )
    .all(userId, appealSinceMs) as Array<{
    case_id: string;
    rule_id: string;
    severity: string;
    evidence_summary: string;
    created_at_ms: number;
  }>;
}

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
      return runPolicePatrol(ctxRef, getStorage(), guildId, options);
    },
  };

  return {
    manifest: {
      domain: 'police',
      title: 'リアルタイム警察・静かな巡回パトロール・ロール制裁執行機関',
      version: '4.4.0',
      summary: '決定論的コード条件によるリアルタイム保護、30分ごとの静かな巡回パトロール、可逆的制裁ロール（刑務所・終身刑）の執行、#裁判所での公開審理と DM / Web 異議申し立てを担う。',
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
        { id: 'expire-sanctions', intervalMs: 60_000, timeoutMs: 180_000 },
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

          if (sub === 'lift') {
            if (!guildId || !isObserverMember(interaction)) {
              await interaction.reply({ content: 'このコマンドはサーバー内の Observer ロール保持者のみ実行できます。', flags: MessageFlags.Ephemeral });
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
              await interaction.editReply({ content: `案件（\`${caseId}\`）が見つかりませんでした。` });
              return;
            }
            await interaction.editReply({
              content: `案件 \`${caseId}\` の制裁ロールを解除しました（解除件数: ${res.revokedCount}件）。`,
            });
            return;
          }

          const appealSinceMs = ctx.now() - APPEAL_WINDOW_MS;
          if (sub === 'status') {
            const rows = findAppealableCasesForUser(storage, userId, guildId, appealSinceMs);
            if (rows.length === 0) {
              await interaction.reply({ content: '現在、異議申し立て可能な処分案件はありません。', flags: MessageFlags.Ephemeral });
              return;
            }
            const lines = [
              `**異議申し立て可能な案件 (${rows.length}件)**`,
              ...rows.map(
                (r) =>
                  `- **${formatRuleNameJa(r.rule_id)}**（${formatSeverityJa(r.severity)} / \`${r.case_id}\`）: ${String(r.evidence_summary ?? '').replace(/\s+/g, ' ').slice(0, 120)}`,
              ),
              '-# 異議申し立ては `/appeal submit`、Bot への DM 返信、または Web 裁判所から提出できます（制限・隔離ロール適用中でも利用可能）。提出内容と再審判決は `#裁判所` に公開されます。',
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
          const matches = findAppealableCasesForUser(storage, userId, guildId, appealSinceMs, explicitCaseId);
          const targetRow = matches[0];
          if (!targetRow?.case_id) {
            await interaction.reply({
              content: explicitCaseId
                ? `指定された案件（\`${explicitCaseId}\`）は見つからないか、すでに再審済み・期限切れです。`
                : '現在、異議申し立て可能な処分案件はありません。',
              flags: MessageFlags.Ephemeral,
            });
            return;
          }

          await interaction.deferReply({ flags: MessageFlags.Ephemeral });
          const verdict = await api.submitPrivateDefense(targetRow.case_id, userId, defense);
          if (!verdict) {
            await interaction.editReply({ content: 'この案件はすでに審理中または確定しています。' });
            return;
          }
          const verdictLabel = verdict.status === 'acquitted' ? '無罪判決（釈放・制裁ロール解除）' : '有罪確定';
          await interaction.editReply({
            content: `**裁判判決: ${verdictLabel}**（${formatRuleNameJa(verdict.ruleId)}）\n${verdict.verdictReason ?? ''}`,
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
      engine.reset();
      lastReportByReporter.clear();
      lastEmptyDmReplyByUser.clear();
    },
    async onEvent(event: RuntimeEvent, ctx: LawExecutionContext) {
      ctxRef = ctx;

      if (event.type === 'ready') {
        if (resolvePoliceDryRun()) {
          ctx.log('info', 'Police dry-run enforcement mode ACTIVE (POLITY_POLICE_DRY_RUN=1): actual role/delete/VC/DM enforcement suspended for testing');
        }
        const guildIds = Array.isArray(event.guildIds) ? (event.guildIds as string[]) : [];
        for (const gid of guildIds) {
          void syncSanctionRoleOverwrites(ctx, gid).catch((err) => {
            ctx.log('warn', 'Background sanction role overwrite sync failed', { guildId: gid, error: String(err) });
          });
        }
        return;
      }

      if (event.type === 'channelCreate') {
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
            await raw.newState.disconnect('Polity OS: 制裁ロール適用中のため通話に参加できません').catch(() => {});
          }
        }
        return;
      }

      if (event.type === 'directMessage') {
        const userId = String(event.userId ?? '');
        const content = String(event.content ?? '').trim();
        if (!userId || !content) return;
        const storage = getStorage();
        const now = ctx.now();
        const appealSinceMs = now - APPEAL_WINDOW_MS;
        const explicitMatch = content.match(/\b(case-\d+-[a-z0-9]+)\b/i);
        const normalizedExplicitCaseId = explicitMatch ? explicitMatch[1]!.toLowerCase() : null;
        const targetRow = findAppealableCasesForUser(storage, userId, null, appealSinceMs, normalizedExplicitCaseId)[0];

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
                `現在、異議申し立て可能な処分案件は見つかりませんでした。\n過去の案件確認や手続きは Web 裁判所（${courtUrl}）またはサーバー内の \`#裁判所\` から行えます。`,
              )
              .catch(() => {});
          }
          return;
        }

        const verdict = await api.submitPrivateDefense(targetRow.case_id, userId, content);
        if (verdict && rawMsg && typeof rawMsg.reply === 'function') {
          const verdictLabel = verdict.status === 'acquitted' ? '無罪判決（釈放・制裁ロール解除）' : '有罪確定';
          await rawMsg
            .reply(`**裁判判決: ${verdictLabel}**（${formatRuleNameJa(verdict.ruleId)}）\n${verdict.verdictReason ?? ''}`)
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
        const eligible = findAppealableCasesForUser(storage, action.actorUserId, action.guildId, ctx.now() - APPEAL_WINDOW_MS, caseId);
        if (eligible.length === 0) return;
        const verdict = await api.submitPrivateDefense(caseId, action.actorUserId, defense);
        if (verdict) {
          const client = getReadyDiscordClient(ctx);
          if (client && client.users?.fetch) {
            const user = await client.users.fetch(action.actorUserId).catch(() => null);
            const verdictLabel = verdict.status === 'acquitted' ? '無罪判決（釈放・制裁ロール解除）' : '有罪確定';
            await user
              ?.send(
                `**裁判判決: ${verdictLabel}**（${formatRuleNameJa(verdict.ruleId)}）\nWeb 裁判所から提出された弁明・異議申し立ての審理が完了しました。\n${verdict.verdictReason ?? ''}`,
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
        const storage = getStorage();

        // 0. Direct appeal reply inside an open `#裁判所` case thread by the accused citizen
        const courtBinding = findCourtThreadCase(storage, snap.channelId);
        if (courtBinding && courtBinding.guildId === snap.guildId && courtBinding.targetUserId === snap.authorId && content.trim().length >= 2) {
          const adjudicated = await adjudicatePrivateDefense(ctx, storage, courtBinding.caseId, snap.authorId, content.trim());
          if (adjudicated) return;
        }

        // 0b. Real-time role-sanction backstop (bypassed during dry-run enforcement mode).
        if (
          !resolvePoliceDryRun() &&
          !(courtBinding && courtBinding.targetUserId === snap.authorId) &&
          hasActivePoliceSanction(storage, snap.guildId, snap.authorId, ctx.now())
        ) {
          const rawBypassMsg = snap.raw as Message | undefined;
          if (rawBypassMsg && typeof rawBypassMsg.delete === 'function') {
            await rawBypassMsg.delete().catch(() => {});
          }
          return;
        }

        // 1. Deterministic real-time police rules ($0) — NEVER sentence before trial!
        //    Only active ongoing disruption (flood / duplicate / mass-ping / high severity) triggers temporary `逮捕` pending trial.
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
          if (!resolvePoliceDryRun() && offendingRawMsg && typeof offendingRawMsg.delete === 'function') {
            await offendingRawMsg.delete().catch(() => {});
          }

          const isOngoingSpamDisruption =
            match.ruleId === 'police/short-burst-flood' ||
            match.ruleId === 'police/duplicate-spam' ||
            match.ruleId === 'police/mass-mention-abuse' ||
            match.severity === 'high';
          const arrestReason = isOngoingSpamDisruption
            ? `進行中のリアルタイム荒らし・スパム（${formatRuleNameJa(match.ruleId)}）の継続を防ぐため裁判確定まで仮拘束`
            : null;
          const nowMs = ctx.now();

          const filed = await api.fileCase({
            guildId: snap.guildId,
            ruleId: match.ruleId,
            targetUserId: snap.authorId,
            channelId: snap.channelId,
            messageId: String(snap.id ?? ''),
            severity: match.severity,
            evidenceSummary: match.evidenceSummary,
            initialStatus: 'awaiting_defense',
            arrested: isOngoingSpamDisruption,
            arrestReason,
            defenseDeadlineMs: nowMs + TRIAL_DEFENSE_WINDOW_MS,
          });

          if (isOngoingSpamDisruption) {
            await api.applySanction({
              guildId: snap.guildId,
              caseId: filed.caseId,
              targetUserId: snap.authorId,
              kind: 'role',
              sanctionTier: 'arrest',
              durationMs: TRIAL_DEFENSE_WINDOW_MS,
              reason: `${formatRuleNameJa(match.ruleId)} 現行犯による仮拘束（${formatSanctionMeasureJa({ tier: 'arrest', durationMs: TRIAL_DEFENSE_WINDOW_MS })}）`,
            });
          }
          return;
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
        const replyReport = async (content: string): Promise<void> => {
          if (rawMsg && typeof rawMsg.reply === 'function') {
            await rawMsg
              .reply({ content: content.slice(0, 1950), allowedMentions: { parse: [], repliedUser: false } })
              .catch(() => {});
          }
        };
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
                .filter((m) => m.id !== snap.id && !m.author?.bot)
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
              '❓ 通報を受け付けましたが、このチャンネルに審査対象となる直近の他メンバーの発言が見つかりませんでした。該当メッセージに返信するか、発言があるチャンネルで `@通報` してください。',
            );
            return;
          }

          const nowMs = ctx.now();
          const reporterKey = `${snap.guildId}:${snap.authorId}`;
          const lastReportAt = lastReportByReporter.get(reporterKey) ?? 0;
          if (nowMs - lastReportAt < REPORT_COOLDOWN_MS) {
            if (rawMsg && typeof rawMsg.react === 'function') await rawMsg.react('⏳').catch(() => {});
            await replyReport('⏳ 短時間の連続通報のため、少し時間を置いてから再度お試しください。');
            return;
          }
          lastReportByReporter.set(reporterKey, nowMs);
          if (lastReportByReporter.size > MAX_REPORT_COOLDOWN_ENTRIES) {
            for (const [k, ts] of lastReportByReporter.entries()) {
              if (nowMs - ts >= REPORT_COOLDOWN_MS * 2) lastReportByReporter.delete(k);
              if (lastReportByReporter.size <= MAX_REPORT_COOLDOWN_ENTRIES) break;
            }
          }

          const investigation = await investigateChannelReport(ctx, storage, {
            guildId: snap.guildId,
            channelId: snap.channelId,
            reporterUserId: snap.authorId,
            reportMessageText: trimmed,
            candidates,
          });
          if (!investigation.ok) {
            if (rawMsg && typeof rawMsg.react === 'function') await rawMsg.react('❓').catch(() => {});
            await replyReport('❓ 一次審査 AI の応答を取得できなかったため判断を保留しました。少し時間を置いて再度お試しください。');
            return;
          }

          const candById = new Map(candidates.map((c) => [c.messageId, c]));
          const indictedFindings: Array<{ caseId: string; targetUserId: string; arrested: boolean; reason: string }> = [];
          let skippedDupCount = 0;
          for (const finding of investigation.findings) {
            const dupMsg = storage.polityDb
              .prepare(
                `SELECT case_id FROM law_cases
                 WHERE guild_id = ? AND rule_id = 'police/member-report' AND message_id = ?
                   AND status IN ('sanctioned', 'awaiting_defense', 'adjudicating')
                 LIMIT 1`,
              )
              .get(snap.guildId, finding.messageId) as { case_id?: string } | undefined;
            if (dupMsg?.case_id) {
              skippedDupCount += 1;
              continue;
            }

            // Only delete message before trial when arrest is necessary to stop ongoing harm (and not in dry-run).
            const offendingRaw = rawById.get(finding.messageId);
            if (finding.arrestNeeded && !resolvePoliceDryRun() && offendingRaw && typeof offendingRaw.delete === 'function') {
              await offendingRaw.delete().catch(() => {});
            }
            const cand = candById.get(finding.messageId);
            const snippet = cand?.content ? `対象発言: ${cand.content.slice(0, 500)}` : '対象発言: （直近ログから特定）';
            const evidenceSummary = `${snippet}\n通報メモ（チャンネル全体捜査）: ${trimmed.slice(0, 300)}`.slice(0, 950);

            const filed = await api.fileCase({
              guildId: snap.guildId,
              ruleId: 'police/member-report',
              targetUserId: finding.targetUserId,
              channelId: snap.channelId,
              messageId: finding.messageId,
              severity: finding.indefiniteBanRole ? 'high' : 'medium',
              evidenceSummary,
              initialStatus: 'awaiting_defense',
              initialVerdictReason: finding.reason,
              arrested: finding.arrestNeeded,
              arrestReason: finding.arrestReason || null,
              defenseDeadlineMs: nowMs + TRIAL_DEFENSE_WINDOW_MS,
            });
            if (finding.arrestNeeded) {
              await api.applySanction({
                guildId: snap.guildId,
                caseId: filed.caseId,
                targetUserId: finding.targetUserId,
                kind: 'role',
                sanctionTier: 'arrest',
                durationMs: TRIAL_DEFENSE_WINDOW_MS,
                reason: `通報起訴に伴う仮拘束（${formatSanctionMeasureJa({ tier: 'arrest', durationMs: TRIAL_DEFENSE_WINDOW_MS })}）: ${(finding.arrestReason || finding.reason).slice(0, 140)}`,
              });
            }
            indictedFindings.push({
              caseId: filed.caseId,
              targetUserId: finding.targetUserId,
              arrested: finding.arrestNeeded,
              reason: finding.reason,
            });
          }
          if (rawMsg && typeof rawMsg.react === 'function') await rawMsg.react('⚖️').catch(() => {});
          if (indictedFindings.length > 0) {
            const dryNote = resolvePoliceDryRun()
              ? '\n-# 🧪 現在テスト運用中（実執行停止）のため、実際のロール付与・剥奪・メッセージ削除は行われていません。'
              : '';
            const lines = [
              `⚖️ **直近の会話全体を確認し、${indictedFindings.length}件を裁判へ起訴しました（判決確定まで処罰なし）**`,
              ...indictedFindings.map(
                (f) =>
                  `・<@${f.targetUserId}>：**${f.arrested ? '逮捕（仮拘束・#裁判所のみ弁明可）' : '在宅起訴（逮捕なし・制限なし）'}**（${f.reason.slice(0, 150)} / 案件 \`${f.caseId}\`）`,
              ),
              `-# 詳細は ${courtMention} に公開されました。当事者の弁明提出で即審理、24時間無応答なら欠席裁判で判決が確定します。${dryNote}`,
            ];
            await replyReport(lines.join('\n'));
          } else if (skippedDupCount > 0) {
            await replyReport('⏳ 通報を確認しましたが、該当の発言・ユーザーはすでに直近で起訴・審査済みでした。');
          } else {
            await replyReport(
              [
                '⚖️ **直近の会話全体を確認しましたが、現行ルール上の明確な違反は確認されませんでした（不起訴・不問）**',
                `・概要: ${investigation.summary.slice(0, 260)}`,
              ].join('\n'),
            );
          }
          return;
        }

        const nowMs = ctx.now();
        const reporterKey = `${snap.guildId}:${snap.authorId}`;
        const lastReportAt = lastReportByReporter.get(reporterKey) ?? 0;
        if (nowMs - lastReportAt < REPORT_COOLDOWN_MS) {
          if (rawMsg && typeof rawMsg.react === 'function') await rawMsg.react('⏳').catch(() => {});
          await replyReport('⏳ 短時間の連続通報のため、少し時間を置いてから再度お試しください。');
          return;
        }
        const targetMsgId = reportedMessageId ?? snap.id ?? null;
        const dupMsg = targetMsgId
          ? (storage.polityDb
              .prepare(
                `SELECT case_id FROM law_cases
                 WHERE guild_id = ? AND rule_id = 'police/member-report' AND message_id = ?
                   AND status IN ('sanctioned', 'awaiting_defense', 'adjudicating')
                 LIMIT 1`,
              )
              .get(snap.guildId, targetMsgId) as { case_id?: string } | undefined)
          : undefined;
        if (dupMsg?.case_id) {
          if (rawMsg && typeof rawMsg.react === 'function') await rawMsg.react('⏳').catch(() => {});
          await replyReport(`⏳ 同一メッセージはすでに処分済み（案件 \`${dupMsg.case_id}\`）のため、二重処罰を防ぎスキップしました。`);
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

        const shouldIndict = initial.guilty === true;
        const arrestNeeded = shouldIndict && initial.arrestNeeded === true;
        const verdictReason =
          initial.guilty === null
            ? '起訴審査 AI が応答しなかったため、疑わしきは罰せずの原則により今回は不起訴（不問）としました。'
            : initial.reason;

        // Only delete message pre-trial when arrest is necessary to stop ongoing harm (and not in dry-run).
        if (arrestNeeded && !resolvePoliceDryRun() && reportedRawMsg && typeof reportedRawMsg.delete === 'function') {
          await reportedRawMsg.delete().catch(() => {});
        }
        const filedReport = await api.fileCase({
          guildId: snap.guildId,
          ruleId: 'police/member-report',
          targetUserId,
          channelId: snap.channelId,
          messageId: targetMsgId,
          severity: initial.indefiniteBanRole ? 'high' : 'medium',
          evidenceSummary,
          initialStatus: shouldIndict ? 'awaiting_defense' : 'acquitted',
          initialVerdictReason: verdictReason,
          arrested: arrestNeeded,
          arrestReason: arrestNeeded ? initial.arrestReason || null : null,
          defenseDeadlineMs: nowMs + TRIAL_DEFENSE_WINDOW_MS,
        });
        if (arrestNeeded) {
          await api.applySanction({
            guildId: snap.guildId,
            caseId: filedReport.caseId,
            targetUserId,
            kind: 'role',
            sanctionTier: 'arrest',
            durationMs: TRIAL_DEFENSE_WINDOW_MS,
            reason: `通報起訴に伴う仮拘束（${formatSanctionMeasureJa({ tier: 'arrest', durationMs: TRIAL_DEFENSE_WINDOW_MS })}）: ${(initial.arrestReason || initial.reason).slice(0, 140)}`,
          });
        }
        if (rawMsg && typeof rawMsg.react === 'function') await rawMsg.react('⚖️').catch(() => {});
        if (shouldIndict) {
          const dryNote = resolvePoliceDryRun()
            ? '\n-# 🧪 現在テスト運用中（実執行停止）のため、実際のロール付与・剥奪・メッセージ削除は行われていません。'
            : '';
          await replyReport(
            [
              `⚖️ **通報を捜査し、裁判へ起訴しました（判決確定まで処罰なし）**（案件 \`${filedReport.caseId}\`）`,
              `・対象: <@${targetUserId}> / 仮拘束: **${arrestNeeded ? '逮捕ロール（進行中の実害防止のため仮拘束）' : 'なし（在宅起訴・制限なし）'}**`,
              `・起訴理由: ${verdictReason.slice(0, 260)}`,
              `-# 詳細は ${courtMention} に公開されました。当事者が弁明を提出すると即審理、24時間無応答なら欠席裁判で判決が確定します。${dryNote}`,
            ].join('\n'),
          );
        } else {
          await replyReport(
            [
              '⚖️ **通報を審査しましたが、現行ルール上の明確な違反は確認されませんでした（不起訴・不問）**',
              `・対象: <@${targetUserId}>`,
              `・判断理由: ${verdictReason.slice(0, 260)}`,
            ].join('\n'),
          );
        }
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
