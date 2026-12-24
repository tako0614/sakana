import type { Message } from 'discord.js';
import type { LawExecutionContext, LawModule, RuntimeEvent } from '../../constitution/types.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import type { PoliceLawApi } from './api.js';
import {
  adjudicatePrivateDefense,
  applyPoliceSanction,
  expireDuePoliceSanctions,
  filePoliceCase,
  getPoliceCaseStats,
  restorePoliceSanctionsOnJoin,
  revokePoliceSanction,
} from './cases.js';
import { POLICE_THRESHOLDS, PoliceRuleEngine } from './rules.js';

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
  };

  return {
    manifest: {
      domain: 'police',
      title: 'リアルタイム警察・非公開弁明執行機関',
      version: '4.0.0',
      summary: '決定論的コード条件（連投・禁止ワード・大量メンション）によるリアルタイム保護と、非公開DM通知・弁明・最小制裁の執行を担う。',
      capabilities: ['discord.read', 'discord.send', 'discord.moderate', 'discord.roles', 'db.polity.read', 'db.polity.write', 'ai.canonical', 'audit.append'],
      schedules: [{ id: 'expire-sanctions', intervalMs: 60_000, timeoutMs: 30_000 }],
      eventTimeoutMs: 45_000,
    },
    api,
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
        const explicitMatch = content.match(/\b(case-\d+-[a-z0-9]+)\b/i);
        const normalizedExplicitCaseId = explicitMatch ? explicitMatch[1]!.toLowerCase() : null;
        const targetRow = normalizedExplicitCaseId
          ? (storage.polityDb
              .prepare(`SELECT case_id FROM law_cases WHERE case_id = ? AND target_user_id = ? AND status = 'awaiting_defense'`)
              .get(normalizedExplicitCaseId, userId) as { case_id?: string } | undefined)
          : (storage.polityDb
              .prepare(`SELECT case_id FROM law_cases WHERE target_user_id = ? AND status = 'awaiting_defense' ORDER BY created_at_ms DESC LIMIT 1`)
              .get(userId) as { case_id?: string } | undefined);
        if (!targetRow?.case_id) return;

        const verdict = await api.submitPrivateDefense(targetRow.case_id, userId, content);
        const rawMsg = event.raw as Message | undefined;
        if (verdict && rawMsg && typeof rawMsg.reply === 'function') {
          await rawMsg
            .reply(
              `【非公開審理結果】案件 \`${verdict.caseId}\`：\`${verdict.status === 'acquitted' ? '無罪・解除' : '違反認定'}\`\n理由: ${verdict.verdictReason ?? ''}`,
            )
            .catch(() => {});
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
          // Check whether the user already ignored a recent police DM case (repeat offender escalation)
          const storage = getStorage();
          const recentOpenCount = (
            storage.polityDb
              .prepare(
                `SELECT COUNT(*) AS c FROM law_cases
                 WHERE guild_id = ? AND target_user_id = ? AND status = 'awaiting_defense' AND created_at_ms >= ?`,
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

          // Apply a brief provisional timeout ONLY for high severity, explicit banned-word, or repeat spam while ignoring DM.
          // Acquittal via private DM defense immediately revokes this sanction (and `applyPoliceSanction` guards against acquitted cases).
          const needsProvisionalCooldown =
            match.severity === 'high' || match.ruleId === 'police/banned-word' || recentOpenCount > 0;
          if (needsProvisionalCooldown) {
            await api.applySanction({
              guildId: snap.guildId,
              caseId: filed.caseId,
              targetUserId: snap.authorId,
              kind: 'timeout',
              durationMs: POLICE_THRESHOLDS.provisionalTimeoutMs,
              reason: `暫定クールダウン（${match.ruleId}・DM弁明で無罪なら即時解除）`,
            });
          }
          return;
        }

        // 2. Optional citizen report (`@通報` / report role)
        const trimmed = content.trim();
        const reportRoleId = process.env.POLITY_REPORT_ROLE_ID?.trim();
        const isReport =
          trimmed.startsWith('@通報') ||
          trimmed.startsWith('通報:') ||
          (Boolean(reportRoleId) && trimmed.includes(`<@&${reportRoleId}>`));
        if (!isReport) return;

        const rawMsg = snap.raw as Message | undefined;
        let targetUserId: string | null = null;
        if (rawMsg?.reference?.messageId && 'messages' in rawMsg.channel) {
          const ref = await rawMsg.channel.messages.fetch(rawMsg.reference.messageId).catch(() => null);
          if (ref && !ref.author.bot && ref.author.id !== snap.authorId) {
            targetUserId = ref.author.id;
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
        }
        if (!targetUserId) {
          // Never file a case against the reporter themselves when target is ambiguous.
          if (rawMsg && typeof rawMsg.react === 'function') await rawMsg.react('❓').catch(() => {});
          return;
        }

        // Anti-spam: enforce per-reporter cooldown + message-level deduplication (across ALL statuses)
        // + open-case deduplication so malicious users cannot repeatedly harass citizens or burn LLM budget.
        const nowMs = ctx.now();
        const reporterKey = `${snap.guildId}:${snap.authorId}`;
        const lastReportAt = lastReportByReporter.get(reporterKey) ?? 0;
        if (nowMs - lastReportAt < REPORT_COOLDOWN_MS) {
          if (rawMsg && typeof rawMsg.react === 'function') await rawMsg.react('⏳').catch(() => {});
          return;
        }
        const storage = getStorage();
        const targetMsgId = snap.referenceMessageId ?? snap.id ?? null;
        const dupMsg = targetMsgId
          ? (storage.polityDb
              .prepare(
                `SELECT case_id FROM law_cases
                 WHERE guild_id = ? AND rule_id = 'police/member-report' AND message_id = ?
                 LIMIT 1`,
              )
              .get(snap.guildId, targetMsgId) as { case_id?: string } | undefined)
          : undefined;
        const dupOpen = storage.polityDb
          .prepare(
            `SELECT case_id FROM law_cases
             WHERE guild_id = ? AND target_user_id = ? AND status IN ('awaiting_defense', 'adjudicating')
               AND created_at_ms >= ?
             LIMIT 1`,
          )
          .get(snap.guildId, targetUserId, nowMs - REPORT_DEDUP_WINDOW_MS) as { case_id?: string } | undefined;
        if (dupMsg?.case_id || dupOpen?.case_id) {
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

        await api.fileCase({
          guildId: snap.guildId,
          ruleId: 'police/member-report',
          targetUserId,
          channelId: snap.channelId,
          messageId: targetMsgId,
          severity: 'medium',
          evidenceSummary: `市民通報を受理: ${trimmed.slice(0, 300)}`,
        });
        if (rawMsg && typeof rawMsg.react === 'function') await rawMsg.react('⚖️').catch(() => {});
      }
    },
    async onSchedule(scheduleId, ctx) {
      ctxRef = ctx;
      if (scheduleId === 'expire-sanctions') {
        await api.expireDueSanctions();
      }
    },
  };
}
