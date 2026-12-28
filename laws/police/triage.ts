import { lawAtEvent } from '../conduct/effect.js';
import { assessCharge, independentArticle, offenseField, type Offense } from '../conduct/complaints.js';
import { TRIAL_DEFENSE_WINDOW_MS, detentionReason, detentionFields, readAnchoredPublicMessageContext, readRuleFile, reviewPrompt, ruleFileParameters } from '../conduct/procedure.js';
import type { Message } from 'discord.js';
import { resolvePoliceDryRun } from '../../config.js';
import type { AiToolDefinition, LawExecutionContext } from '../../constitution/types.js';
import { wrapUntrustedData } from '../../host/physics/prompt-guard.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import { EVIDENCE_TOOLS, runPoliceReview } from './evidence.js';
import { NO_MENTIONS } from '../shared/discord.js';
import { readUserCaseHistory } from '../shared/investigate-tools.js';
import { executeJapanLawTool, isJapanLawToolName, JAPAN_LAW_TOOLS, verifiedArticleCitations } from '../shared/japan-law-tools.js';
import type { ArchiveLawApi } from '../society/archive/api.js';
import type { PoliceLawApi } from './api.js';
import type { RealtimeRiskSignal } from '../conduct/signals.js';
import { holdDurationMs, resolveStatuteForRuleId } from '../conduct/index.js';

/**
 * Real-Time Contextual AI Triage (`laws/police/triage.ts`).
 *
 * Stage 2 of the 2-stage real-time detection pipeline:
 * - Invoked ONLY when Stage 1 (`scanRealtimeRiskSignals`) flags concrete risk cues on a public message.
 * - Reads surrounding channel conversation + user history + exact internal statute definition
 *   (including `explicitExemptions` and `arrestCriteria`) BEFORE taking any action.
 * - Produces one of 3 proportionate outcomes:
 *     1. `dismiss`    — silent drop (zero noise for jokes, tech talk, news, quotes, help-seeking).
 *     2. `soft_nudge` — gentle non-punitive guidance (e.g. accidental self-token leak or `#宣伝` redirect).
 *     3. `indict`     — formal indictment to `#裁判所` (`awaiting_defense`), with `逮捕` ONLY when
 *                       ongoing harm makes pre-trial detention strictly necessary.
 */

const TRIAGE_COOLDOWN_MS = 90_000;
const SOFT_NUDGE_COOLDOWN_MS = 30 * 60_000;
const RECENT_OPEN_CASE_DEDUP_MS = 10 * 60_000;
const MAX_CONCURRENT_TRIAGE_PER_GUILD = 2;
const MAX_TRACKED_KEYS = 600;
const MAX_TRIAGE_TURNS = 8;

const lastTriageByKey = new Map<string, number>();
const lastSoftNudgeByKey = new Map<string, number>();
const inFlightByGuild = new Map<string, number>();

export function resetRealtimeTriageState(): void {
  lastTriageByKey.clear();
  lastSoftNudgeByKey.clear();
  inFlightByGuild.clear();
}

function pruneMap(map: Map<string, number>, nowMs: number, ttlMs: number): void {
  if (map.size <= MAX_TRACKED_KEYS) return;
  for (const [k, ts] of map.entries()) {
    if (nowMs - ts >= ttlMs) map.delete(k);
    if (map.size <= MAX_TRACKED_KEYS / 2) break;
  }
}

export interface RealtimeTriageOutcome {
  readonly ran: boolean;
  readonly decision: 'skipped' | 'dismiss' | 'soft_nudge' | 'indict';
  readonly caseId?: string;
  readonly arrested?: boolean;
  readonly reason: string;
}

const BASE_TRIAGE_TOOLS: readonly AiToolDefinition[] = [
  ...EVIDENCE_TOOLS,
  {
    type: 'function',
    function: {
      name: 'get_user_case_history',
      description: '対象ユーザーの直近の処分・違反履歴を確認し、初回の誤爆・悪ノリか反復違反かを把握する。',
      parameters: {
        type: 'object',
        properties: { userId: { type: 'string' } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_statute_details',
      description: '現行の条文・手続・検知コード・解説を読む。',
      parameters: ruleFileParameters,
    },
  },
  {
    type: 'function',
    function: {
      name: 'decide_realtime_triage',
      description: '検知した投稿への対応を記録する。',
      parameters: {
        type: 'object',
        properties: {
          decision: {
            type: 'string',
            enum: ['dismiss', 'soft_nudge', 'indict'],
            description: 'dismiss=不問（静かに終了）, soft_nudge=非処罰の案内・誤貼付保護のみ, indict=明白な違反として裁判へ起訴',
          },
          severity: { type: 'string', enum: ['low', 'medium', 'high'] },
          ...offenseField,
          ...detentionFields,
          nudgeMessage: {
            type: 'string',
            description: 'soft_nudge 時に本人に伝える簡潔で丁寧な1〜2文の案内（例: 秘密鍵の再発行案内や設定済みの宣伝先の案内）',
          },
          reason: {
            type: 'string',
            description: '判断理由（一般メンバーに分かる平易な日本語1〜2文・最大160文字）。法曹調の前置き禁止。',
          },
        },
        required: ['decision', 'reason', 'offense'],
      },
    },
  },
];

async function collectSurroundingContext(
  ctx: LawExecutionContext,
  guildId: string,
  channelId: string,
  messageId: string,
  rawMessage?: Message,
): Promise<string> {
  const lines: string[] = [];
  if (rawMessage?.channel && 'messages' in rawMessage.channel && typeof rawMessage.channel.messages?.fetch === 'function') {
    const fetched = await rawMessage.channel.messages.fetch({ limit: 12 }).catch(() => null);
    if (fetched) {
      const sorted = [...fetched.values()]
        .filter((m) => !m.author?.bot)
        .sort((a, b) => a.createdTimestamp - b.createdTimestamp)
        .slice(-12);
      for (const m of sorted) {
        const mark = m.id === messageId ? ' [対象発言]' : '';
        lines.push(`[msgId=${m.id} author=${m.author.id}${mark}] ${String(m.content ?? '').replace(/\s+/g, ' ').slice(0, 220)}`);
      }
    }
  }
  if (lines.length === 0) {
    const archive = ctx.services.get<ArchiveLawApi>('society/archive');
    if (archive) {
      const recent = archive
        .getRecentPublicMessages(guildId, { limit: 60, excludeBots: true })
        .filter((m) => m.channelId === channelId)
        .sort((a, b) => a.createdAtMs - b.createdAtMs)
        .slice(-12);
      for (const m of recent) {
        const mark = m.id === messageId ? ' [対象発言]' : '';
        lines.push(`[msgId=${m.id} author=${m.authorId}${mark}] ${m.content.replace(/\s+/g, ' ').slice(0, 220)}`);
      }
    }
  }
  return lines.join('\n');
}

export async function triageRealtimeSignal(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  input: {
    readonly guildId: string;
    readonly channelId: string;
    readonly messageId: string;
    readonly authorId: string;
    readonly occurredAtMs?: number;
    readonly content: string;
    readonly signal: RealtimeRiskSignal;
    readonly rawMessage?: Message;
    readonly api: Pick<PoliceLawApi, 'fileCase' | 'applySanction'>;
  },
): Promise<RealtimeTriageOutcome> {
  if (!ctx.host.canonicalAi) {
    return { ran: false, decision: 'skipped', reason: 'no_ai' };
  }
  const statute = resolveStatuteForRuleId('signal/' + input.signal.signalKind);
  if (!statute || statute.id !== input.signal.statuteId) {
    return { ran: false, decision: 'skipped', reason: 'unknown_statute' };
  }

  const now = ctx.now();
  const source = { messageId: input.messageId, occurredAtMs: input.occurredAtMs ?? input.rawMessage?.createdTimestamp };
  const timing = lawAtEvent(storage, source, statute.id, now);
  if (!timing) return { ran: false, decision: 'skipped', reason: 'law_not_in_force' };
  const cooldownKey = `${input.guildId}:${input.authorId}:${input.signal.signalKind}`;
  const lastAt = lastTriageByKey.get(cooldownKey) ?? 0;
  if (now - lastAt < TRIAGE_COOLDOWN_MS) {
    return { ran: false, decision: 'skipped', reason: 'cooldown' };
  }

  const currentInFlight = inFlightByGuild.get(input.guildId) ?? 0;
  if (currentInFlight >= MAX_CONCURRENT_TRIAGE_PER_GUILD) {
    return { ran: false, decision: 'skipped', reason: 'concurrency_cap' };
  }

  // Deduplicate against already-filed cases on this message or recent open case on same user
  const dupMsg = storage.polityDb
    .prepare(`SELECT case_id FROM law_cases WHERE guild_id = ? AND message_id = ? LIMIT 1`)
    .get(input.guildId, input.messageId) as { case_id?: string } | undefined;
  if (dupMsg?.case_id) {
    return { ran: false, decision: 'skipped', reason: 'duplicate_message' };
  }
  const dupUser = storage.polityDb
    .prepare(
      `SELECT case_id FROM law_cases
       WHERE guild_id = ? AND target_user_id = ? AND status IN ('awaiting_defense', 'adjudicating', 'sanctioned') AND created_at_ms >= ?
       LIMIT 1`,
    )
    .get(input.guildId, input.authorId, now - RECENT_OPEN_CASE_DEDUP_MS) as { case_id?: string } | undefined;
  if (dupUser?.case_id) {
    return { ran: false, decision: 'skipped', reason: 'recent_open_case' };
  }

  lastTriageByKey.set(cooldownKey, now);
  pruneMap(lastTriageByKey, now, TRIAGE_COOLDOWN_MS * 4);
  inFlightByGuild.set(input.guildId, currentInFlight + 1);

  try {
    const surrounding = await collectSurroundingContext(
      ctx,
      input.guildId,
      input.channelId,
      input.messageId,
      input.rawMessage,
    );
    const wrappedTarget = wrapUntrustedData('TARGET_MESSAGE', input.content, Infinity);
    const wrappedContext = surrounding ? wrapUntrustedData('SURROUNDING_CHANNEL_MESSAGES', surrounding, 4500) : null;
    const anchoredContext = wrapUntrustedData(
      'PUBLIC_MESSAGE_CONTEXT',
      JSON.stringify(readAnchoredPublicMessageContext(ctx, input.guildId, input.messageId, { preview: true })),
      Infinity,
    );
    if (wrappedTarget.analysis.flagged) {
      ctx.host.auditAppend?.({
        eventType: 'prompt_injection_flagged',
        guildId: input.guildId,
        payload: {
          source: 'realtime_signal_triage',
          signalKind: input.signal.signalKind,
          patterns: wrappedTarget.analysis.matchedPatterns,
        },
      });
    }

    const priorCases = readUserCaseHistory(storage, input.guildId, input.authorId, 5, timing.occurredAtMs);
    const priorNudgeKey = `${input.guildId}:${input.authorId}:${input.signal.signalKind}`;
    const lastNudgedAt = lastSoftNudgeByKey.get(priorNudgeKey) ?? 0;
    const hadRecentNudge = lastNudgedAt > 0 && lastNudgedAt < timing.occurredAtMs && timing.occurredAtMs - lastNudgedAt < 24 * 60 * 60_000;

    const tools: readonly AiToolDefinition[] = statute.sanctionGuideline.japanLawVerifyRequired
      ? [...BASE_TRIAGE_TOOLS, ...JAPAN_LAW_TOOLS]
      : BASE_TRIAGE_TOOLS;
    let verifiedJapanLawArticle = false;

    interface TriageToolDecision {
      readonly offense?: Offense;
      readonly decision: 'dismiss' | 'soft_nudge' | 'indict';
      readonly severity: 'low' | 'medium' | 'high';
      readonly arrestNeeded: boolean;
      readonly arrestCriterionIndex?: number;
      readonly arrestEvidence?: string;
      readonly nudgeMessage: string;
      readonly reason: string;
    }

    const outcome = await runPoliceReview<TriageToolDecision>({
      ctx,
      guildId: input.guildId,
      domain: 'police',
      role: 'realtime_signal_triage',
      anchor: input.messageId,
      tools,
      decisionTools: ['decide_realtime_triage'],
      maxTurns: MAX_TRIAGE_TURNS,
      maxOutputTokens: 1800,
      maxToolOutputChars: 16_000,
      systemPrompt: reviewPrompt('triage', statute),
      userPrompt: [
        `検知シグナル: ${input.signal.signalKind}（信頼度: ${input.signal.confidence} / 手掛かり: ${input.signal.matchedCues.join(', ')}）`,
        `概要: ${input.signal.summary}`,
        `直近の表示案件 ${priorCases.cases.length}件 / 投稿前30日間の有罪確定 ${priorCases.priorSanctionedLast30d}件 / 直近24時間の同種案内歴: ${hadRecentNudge ? 'あり' : 'なし'}`,
        `対象メッセージ（ch=${input.channelId} msgId=${input.messageId}）:\n${wrappedTarget.block}`,
        `対象投稿IDに固定した公開前後文脈（返信元を含む。取得不能・対象なしの場合は明示。別投稿で代用しない）:\n${anchoredContext.block}`,
        wrappedContext ? `周囲の会話:\n${wrappedContext.block}` : '',
      ]
        .filter(Boolean)
        .join('\n\n'),
      executeTool: async (name, args) => {
        switch (name) {
          case 'get_user_case_history':
            return {
              output: wrapUntrustedData(
                'USER_CASE_HISTORY',
                JSON.stringify(readUserCaseHistory(storage, input.guildId, typeof args.userId === 'string' ? args.userId : input.authorId, 10, timing.occurredAtMs)),
                3500,
              ).block,
            };
          case 'read_statute_details':
            return { output: readRuleFile(ctx.host.repoDir, args) };
          case 'decide_realtime_triage': {
            const rawDec = String(args.decision ?? '').trim();
            if (rawDec !== 'dismiss' && rawDec !== 'soft_nudge' && rawDec !== 'indict') {
              return { output: { ok: false, error: 'decision は dismiss / soft_nudge / indict のいずれかを指定してください。' } };
            }
            const charge = assessCharge(args);
            if (charge.needsComplaint) {
              return { output: { ok: true, recorded: false }, done: true,
                result: { decision: 'dismiss', severity: 'low', arrestNeeded: false, nudgeMessage: '', reason: 'complaint_required' } };
            }
            const reason = String(args.reason ?? '').trim().slice(0, 220) || '文脈確認を完了しました。';
            const severity: 'low' | 'medium' | 'high' =
              args.severity === 'high' || args.severity === 'low' ? args.severity : 'medium';
            return {
              output: { ok: true, recorded: true },
              done: true,
              result: {
                decision: rawDec, offense: charge.offense,
                severity,
                arrestNeeded: args.arrestNeeded === true,
                arrestCriterionIndex: Number.isSafeInteger(args.arrestCriterionIndex) ? Number(args.arrestCriterionIndex) : undefined,
                arrestEvidence: typeof args.arrestEvidence === 'string' ? args.arrestEvidence.trim().slice(0, 300) : undefined,
                nudgeMessage: typeof args.nudgeMessage === 'string' ? args.nudgeMessage.trim().slice(0, 260) : '',
                reason,
              },
            };
          }
          default:
            if (isJapanLawToolName(name)) {
              const result = await executeJapanLawTool(ctx, name, args);
              return { output: result, onPresented: () => {
                verifiedJapanLawArticle ||= verifiedArticleCitations(name, result).some(independentArticle);
              } };
            }
            return { output: { ok: false, error: `Unknown tool: ${name}` } };
        }
      },
    });

    if (!lawAtEvent(storage, source, statute.id, ctx.now())) {
      return { ran: true, decision: 'dismiss', reason: 'law_not_in_force' };
    }
    const decisionObj = outcome.result;
    if (!decisionObj) {
      lastTriageByKey.delete(cooldownKey);
      return { ran: false, decision: 'skipped', reason: 'triage_decision_unavailable_retry' };
    }
    if (decisionObj.decision === 'dismiss') {
      return {
        ran: true,
        decision: 'dismiss',
        reason: decisionObj?.reason ?? '明白な違反は確認されなかったため不問としました。',
      };
    }

    // Statutes that require Japanese-law verification cannot be indicted from model memory alone.
    // The official article lookup must have succeeded during this triage run.
    if (decisionObj.decision === 'indict' && statute.sanctionGuideline.japanLawVerifyRequired && !verifiedJapanLawArticle) {
      return {
        ran: true,
        decision: 'dismiss',
        reason: 'required_law_article_not_verified',
      };
    }

    // Code-level statute guardrail: `guidance_first` statutes MUST NOT arrest, and downgrade first-time indict -> soft_nudge.
    let finalDecision = decisionObj.decision;
    const arrestReason = detentionReason(decisionObj.arrestNeeded, statute.id, decisionObj.arrestCriterionIndex, decisionObj.arrestEvidence, input.content);
    const finalArrest = Boolean(arrestReason);
    if (
      statute.enforcementPosture === 'guidance_first' &&
      finalDecision === 'indict' &&
      !hadRecentNudge
    ) {
      finalDecision = 'soft_nudge';
    }

    if (finalDecision === 'soft_nudge') {
      const lastNudge = lastSoftNudgeByKey.get(priorNudgeKey) ?? 0;
      if (lastNudge > 0 && now - lastNudge < SOFT_NUDGE_COOLDOWN_MS) {
        return { ran: true, decision: 'dismiss', reason: 'soft_nudge_cooldown' };
      }
      lastSoftNudgeByKey.set(priorNudgeKey, now);
      pruneMap(lastSoftNudgeByKey, now, SOFT_NUDGE_COOLDOWN_MS * 4);

      const protection = statute.protectiveGuidance?.[input.signal.signalKind];
      const nudgeText = decisionObj.nudgeMessage || protection?.text || statute.publicLines.join(' ');

      if (resolvePoliceDryRun()) {
        ctx.host.auditAppend?.({
          eventType: 'police_dry_run_nudge_skipped',
          guildId: input.guildId,
          payload: {
            signalKind: input.signal.signalKind,
            statuteId: statute.id,
            channelId: input.channelId,
            messageId: input.messageId,
            nudgePreview: nudgeText.slice(0, 120),
          },
        });
      } else {
        // Protect accidental live token leaks by deleting the exposed secret message before notifying.
        if (
          protection?.removeExposedPost &&
          input.rawMessage &&
          typeof input.rawMessage.delete === 'function'
        ) {
          await input.rawMessage.delete().catch(() => {});
          const ch = input.rawMessage.channel;
          if (ch && 'send' in ch && typeof ch.send === 'function') {
            await ch
              .send({
                content: `<@${input.authorId}> ${nudgeText}`,
                allowedMentions: { users: [input.authorId], parse: [] },
              })
              .catch(() => {});
          }
        } else if (input.rawMessage && typeof input.rawMessage.reply === 'function') {
          await input.rawMessage
            .reply({
              content: nudgeText,
              allowedMentions: { parse: [], repliedUser: false },
            })
            .catch(() => {});
        }
        ctx.host.auditAppend?.({
          eventType: 'police_soft_nudge_sent',
          guildId: input.guildId,
          payload: {
            signalKind: input.signal.signalKind,
            statuteId: statute.id,
            channelId: input.channelId,
          },
        });
      }
      return { ran: true, decision: 'soft_nudge', reason: decisionObj.reason };
    }

    // Formal indictment (`awaiting_defense`) -> mandatory trial in `#裁判所`!
    const evidenceSummary = `${decisionObj.reason}\n検知シグナル: ${input.signal.signalKind}\n対象発言: ${input.content.trim().slice(0, 500)}`.slice(0, 950);

    const filed = await input.api.fileCase({
      guildId: input.guildId,
      ruleId: `police/${statute.id}`,
      targetUserId: input.authorId,
      channelId: input.channelId,
      messageId: input.messageId, occurredAtMs: timing.occurredAtMs,
      severity: decisionObj.severity,
      evidenceSummary,
      initialStatus: 'awaiting_defense',
      initialVerdictReason: decisionObj.reason, offense: decisionObj.offense,
      arrested: finalArrest,
      arrestReason,
      arrestCriterionIndex: decisionObj.arrestCriterionIndex,
      arrestEvidence: decisionObj.arrestEvidence,
      arrestObservedText: input.content,
      defenseDeadlineMs: now + TRIAL_DEFENSE_WINDOW_MS,
    });

    if (filed.duplicate) return { ran: false, decision: 'skipped', reason: 'duplicate_message' };
    if (finalArrest && lawAtEvent(storage, source, statute.id, ctx.now()) && !resolvePoliceDryRun() && input.rawMessage && typeof input.rawMessage.delete === 'function') {
      await input.rawMessage.delete().catch(() => {});
    }


    if (finalArrest) {
      await input.api.applySanction({
        guildId: input.guildId,
        caseId: filed.caseId,
        targetUserId: input.authorId,
        kind: 'role',
        sanctionTier: 'arrest',
        durationMs: holdDurationMs(statute.id),
        reason: arrestReason ?? `${statute.title}による仮拘束`,
      });
    }

    ctx.host.auditAppend?.({
      eventType: 'realtime_signal_triage_indicted',
      guildId: input.guildId,
      payload: {
        caseId: filed.caseId,
        signalKind: input.signal.signalKind,
        statuteId: statute.id,
        arrested: finalArrest,
      },
    });

    return {
      ran: true,
      decision: 'indict',
      caseId: filed.caseId,
      arrested: finalArrest,
      reason: decisionObj.reason,
    };
  } catch (err) {
    ctx.log('warn', 'Real-time signal triage incomplete; leaving signal eligible for retry', {
      guildId: input.guildId,
      signalKind: input.signal.signalKind,
      error: String(err),
    });
    lastTriageByKey.delete(cooldownKey);
    return { ran: false, decision: 'skipped', reason: 'triage_error_retry' };
  } finally {
    const cur = inFlightByGuild.get(input.guildId) ?? 1;
    if (cur <= 1) inFlightByGuild.delete(input.guildId);
    else inFlightByGuild.set(input.guildId, cur - 1);
  }
}
