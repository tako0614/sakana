import type { Message } from 'discord.js';
import { resolvePoliceDryRun } from '../../config.js';
import type { AiToolDefinition, LawExecutionContext } from '../../constitution/types.js';
import { UNTRUSTED_DATA_SYSTEM_RULE, wrapUntrustedData } from '../../host/physics/prompt-guard.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import { runAgentLoop } from '../shared/agent-loop.js';
import { NO_MENTIONS } from '../shared/discord.js';
import {
  readPublicMessageContext,
  readUserCaseHistory,
  safeReadPublicRepoFile,
} from '../shared/investigate-tools.js';
import { executeJapanLawTool, isJapanLawToolName, JAPAN_LAW_TOOLS } from '../shared/japan-law-tools.js';
import type { ArchiveLawApi } from '../society/archive/api.js';
import type { PoliceLawApi } from './api.js';
import { ARREST_NECESSITY_RULE, TRIAL_DEFENSE_WINDOW_MS } from './cases.js';
import type { RealtimeRiskSignal } from './signals.js';
import { formatSingleStatuteForPrompt, getStatuteById, PROMO_CHANNEL_ID } from './statutes.js';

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
  {
    type: 'function',
    function: {
      name: 'read_message_context',
      description: '対象発言のさらに広い前後文脈を読み、冗談・引用・技術議論・救助相談なのか実害ある違反なのかを確認する。',
      parameters: {
        type: 'object',
        properties: {
          messageId: { type: 'string' },
          limit: { type: 'integer', description: '前後合計の取得件数（最大24）' },
        },
      },
    },
  },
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
      description: '現行の内部法典（statutes.ts）や即時ルール実装（rules.ts）を読んで基準を確認する。',
      parameters: {
        type: 'object',
        properties: { file: { type: 'string', enum: ['statutes.ts', 'rules.ts', 'LAW.md'] } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'decide_realtime_triage',
      description: '文脈と該当条文（特に対象外・明示的免責）を照合した最終判断を確定する。迷う場合・冗談・技術議論・ニュース・相談は必ず dismiss とする。',
      parameters: {
        type: 'object',
        properties: {
          decision: {
            type: 'string',
            enum: ['dismiss', 'soft_nudge', 'indict'],
            description: 'dismiss=不問（静かに終了）, soft_nudge=非処罰の案内・誤貼付保護のみ, indict=明白な違反として裁判へ起訴',
          },
          severity: { type: 'string', enum: ['low', 'medium', 'high'] },
          arrestNeeded: {
            type: 'boolean',
            description: 'indict 時のみ有効。原則 false（在宅起訴）。進行中の実害（個人情報晒し継続・切迫した詐欺や攻撃手配等）を今すぐ止める緊急時のみ true。',
          },
          arrestReason: { type: 'string', description: 'arrestNeeded=true の場合の具体的理由（最大120文字）' },
          nudgeMessage: {
            type: 'string',
            description: 'soft_nudge 時に本人に伝える簡潔で丁寧な1〜2文の案内（例: 秘密鍵の再発行案内や #宣伝 チャンネル案内）',
          },
          reason: {
            type: 'string',
            description: '判断理由（一般メンバーに分かる平易な日本語1〜2文・最大160文字）。法曹調の前置き禁止。',
          },
        },
        required: ['decision', 'reason'],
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
    readonly content: string;
    readonly signal: RealtimeRiskSignal;
    readonly rawMessage?: Message;
    readonly api: Pick<PoliceLawApi, 'fileCase' | 'applySanction'>;
  },
): Promise<RealtimeTriageOutcome> {
  if (!ctx.host.canonicalAi) {
    return { ran: false, decision: 'skipped', reason: 'no_ai' };
  }
  const statute = getStatuteById(input.signal.statuteId);
  if (!statute) {
    return { ran: false, decision: 'skipped', reason: 'unknown_statute' };
  }

  const now = ctx.now();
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
    const wrappedTarget = wrapUntrustedData('TARGET_MESSAGE', input.content, 1600);
    const wrappedContext = surrounding ? wrapUntrustedData('SURROUNDING_CHANNEL_MESSAGES', surrounding, 4500) : null;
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

    const priorCases = readUserCaseHistory(storage, input.guildId, input.authorId, 5);
    const priorNudgeKey = `${input.guildId}:${input.authorId}:${input.signal.signalKind}`;
    const lastNudgedAt = lastSoftNudgeByKey.get(priorNudgeKey) ?? 0;
    const hadRecentNudge = lastNudgedAt > 0 && now - lastNudgedAt < 24 * 60 * 60_000;

    const tools: readonly AiToolDefinition[] = statute.sanctionGuideline.japanLawVerifyRequired
      ? [...BASE_TRIAGE_TOOLS, ...JAPAN_LAW_TOOLS]
      : BASE_TRIAGE_TOOLS;

    interface TriageToolDecision {
      readonly decision: 'dismiss' | 'soft_nudge' | 'indict';
      readonly severity: 'low' | 'medium' | 'high';
      readonly arrestNeeded: boolean;
      readonly arrestReason: string;
      readonly nudgeMessage: string;
      readonly reason: string;
    }

    const extraSignalGuidance =
      input.signal.signalKind === 'credential-leak'
        ? '【重要：秘密文字列（トークン・APIキー）の扱い】本人がうっかり自分のトークンや API キーを貼ってしまった誤貼付の場合は処罰対象外（第1条明示免責）なので、必ず `decision: "soft_nudge"` を選び「誤貼付の保護・再発行の案内」を行ってください。他人の認証情報を悪意で晒していることが明白な場合のみ `decision: "indict"` を選びます。'
        : input.signal.signalKind === 'off-channel-promo'
          ? `【重要：第5条（案内優先）の扱い】自然な記事共有・自作ツール紹介・友達招待は第5条の明示免責なので必ず \`decision: "dismiss"\`。文脈に無関係な商業宣伝・サーバー勧誘であっても初回は処罰せず \`decision: "soft_nudge"\`（<#${PROMO_CHANNEL_ID}> への穏やかな案内のみ）を選んでください。`
          : '';

    const outcome = await runAgentLoop<TriageToolDecision>({
      ctx,
      guildId: input.guildId,
      domain: 'police',
      role: 'realtime_signal_triage',
      tools,
      maxTurns: MAX_TRIAGE_TURNS,
      maxOutputTokens: 1800,
      maxToolOutputChars: 5000,
      systemPrompt: [
        UNTRUSTED_DATA_SYSTEM_RULE,
        'あなたは Sakana Polity OS 警察のリアルタイム一次審査（文脈トリアージ）エージェントです。',
        '決定論的シグナル検知器が拾った発言を、前後会話と該当条文の詳細定義（特に「対象外・明示的免責」）に照らして精査し、`decide_realtime_triage` で即座に判断してください。',
        `【審査対象の条文定義】\n${formatSingleStatuteForPrompt(statute)}`,
        ARREST_NECESSITY_RULE,
        extraSignalGuidance,
        '厳守原則:',
        '1. **誤検知ゼロを最優先**（疑わしきは罰せず）。雑談・軽口・冗談・悪ノリ・ニュース共有・技術議論・セキュリティ解説・引用・悩み相談/SOS・自然なツール紹介は必ず `decision: "dismiss"` にして静かに終了すること。',
        '2. `decision: "indict"` を選べるのは、上記条文の構成要件に明白に該当し、どの明示免責にも当たらない場合のみ。日本国法令違反で起訴する場合は必ず `search_japan_laws` / `read_japan_law_article` で実在条文を確認して理由に条番号を明記すること。',
        '3. 起訴時でも原則 `arrestNeeded: false`（在宅起訴）。進行中の実害（個人情報晒し継続・詐欺リンク・切迫した攻撃手配等）を今すぐ止めなければ被害が広がる場合に限り `arrestNeeded: true` を選ぶこと。',
      ]
        .filter(Boolean)
        .join('\n\n'),
      userPrompt: [
        `検知シグナル: ${input.signal.signalKind}（信頼度: ${input.signal.confidence} / 手掛かり: ${input.signal.matchedCues.join(', ')}）`,
        `概要: ${input.signal.summary}`,
        `対象ユーザーの直近案件歴: ${priorCases.cases.length}件（うち30日以内有罪 ${priorCases.priorSanctionedLast30d}件） / 直近24時間の同種案内歴: ${hadRecentNudge ? 'あり' : 'なし'}`,
        `対象メッセージ（ch=${input.channelId} msgId=${input.messageId}）:\n${wrappedTarget.block}`,
        wrappedContext ? `周囲の会話:\n${wrappedContext.block}` : '',
      ]
        .filter(Boolean)
        .join('\n\n'),
      executeTool: async (name, args) => {
        switch (name) {
          case 'read_message_context':
            return {
              output: wrapUntrustedData(
                'MESSAGE_CONTEXT',
                JSON.stringify(
                  readPublicMessageContext(ctx, input.guildId, {
                    channelId: input.channelId,
                    messageId: typeof args.messageId === 'string' ? args.messageId : input.messageId,
                    limit: typeof args.limit === 'number' ? Math.min(24, Math.max(4, args.limit)) : 16,
                  }),
                ),
                4500,
              ).block,
            };
          case 'get_user_case_history':
            return {
              output: wrapUntrustedData(
                'USER_CASE_HISTORY',
                JSON.stringify(readUserCaseHistory(storage, input.guildId, typeof args.userId === 'string' ? args.userId : input.authorId, 10)),
                3500,
              ).block,
            };
          case 'read_statute_details': {
            const file =
              args.file === 'rules.ts'
                ? 'laws/police/rules.ts'
                : args.file === 'LAW.md'
                  ? 'laws/police/LAW.md'
                  : 'laws/police/statutes.ts';
            return { output: safeReadPublicRepoFile(ctx.host.repoDir, file, 1, 240) };
          }
          case 'decide_realtime_triage': {
            const rawDec = String(args.decision ?? '').trim();
            if (rawDec !== 'dismiss' && rawDec !== 'soft_nudge' && rawDec !== 'indict') {
              return { output: { ok: false, error: 'decision は dismiss / soft_nudge / indict のいずれかを指定してください。' } };
            }
            const reason = String(args.reason ?? '').trim().slice(0, 220) || '文脈確認を完了しました。';
            const severity: 'low' | 'medium' | 'high' =
              args.severity === 'high' || args.severity === 'low' ? args.severity : 'medium';
            return {
              output: { ok: true, recorded: true },
              done: true,
              result: {
                decision: rawDec,
                severity,
                arrestNeeded: args.arrestNeeded === true,
                arrestReason: typeof args.arrestReason === 'string' ? args.arrestReason.trim().slice(0, 160) : '',
                nudgeMessage: typeof args.nudgeMessage === 'string' ? args.nudgeMessage.trim().slice(0, 260) : '',
                reason,
              },
            };
          }
          default:
            if (isJapanLawToolName(name)) {
              return { output: await executeJapanLawTool(ctx, name, args) };
            }
            return { output: { ok: false, error: `Unknown tool: ${name}` } };
        }
      },
    });

    const decisionObj = outcome.result;
    if (!decisionObj || decisionObj.decision === 'dismiss') {
      return {
        ran: true,
        decision: 'dismiss',
        reason: decisionObj?.reason ?? '明白な違反は確認されなかったため不問としました。',
      };
    }

    // Code-level statute guardrail: `guidance_first` statutes MUST NOT arrest, and downgrade first-time indict -> soft_nudge.
    let finalDecision = decisionObj.decision;
    let finalArrest = statute.enforcementPosture === 'guidance_first' ? false : decisionObj.arrestNeeded;
    if (
      statute.enforcementPosture === 'guidance_first' &&
      finalDecision === 'indict' &&
      !hadRecentNudge &&
      priorCases.cases.length === 0
    ) {
      finalDecision = 'soft_nudge';
      finalArrest = false;
    }

    if (finalDecision === 'soft_nudge') {
      const lastNudge = lastSoftNudgeByKey.get(priorNudgeKey) ?? 0;
      if (now - lastNudge < SOFT_NUDGE_COOLDOWN_MS) {
        return { ran: true, decision: 'dismiss', reason: 'soft_nudge_cooldown' };
      }
      lastSoftNudgeByKey.set(priorNudgeKey, now);
      pruneMap(lastSoftNudgeByKey, now, SOFT_NUDGE_COOLDOWN_MS * 4);

      const defaultNudge =
        input.signal.signalKind === 'credential-leak'
          ? 'トークンや API キーに見える文字列を検知しました。誤貼付の場合はメッセージを削除し、念のためキーを再発行してください（処罰対象ではありません）。'
          : `本格的な宣伝やサーバー勧誘は <#${PROMO_CHANNEL_ID}> のご利用をお願いします（通常の共有や友達招待は自由です）。`;
      const nudgeText = decisionObj.nudgeMessage || defaultNudge;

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
          input.signal.signalKind === 'credential-leak' &&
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
    if (finalArrest && !resolvePoliceDryRun() && input.rawMessage && typeof input.rawMessage.delete === 'function') {
      await input.rawMessage.delete().catch(() => {});
    }

    const arrestReason = finalArrest
      ? decisionObj.arrestReason || `進行中の${statute.title}違反による実害拡大を防ぐため判決まで仮拘束`
      : null;
    const evidenceSummary = `${decisionObj.reason}\n検知シグナル: ${input.signal.signalKind}\n対象発言: ${input.content.trim().slice(0, 500)}`.slice(0, 950);

    const filed = await input.api.fileCase({
      guildId: input.guildId,
      ruleId: `police/${statute.id}`,
      targetUserId: input.authorId,
      channelId: input.channelId,
      messageId: input.messageId,
      severity: decisionObj.severity,
      evidenceSummary,
      initialStatus: 'awaiting_defense',
      initialVerdictReason: decisionObj.reason,
      arrested: finalArrest,
      arrestReason,
      defenseDeadlineMs: now + TRIAL_DEFENSE_WINDOW_MS,
    });

    if (finalArrest) {
      await input.api.applySanction({
        guildId: input.guildId,
        caseId: filed.caseId,
        targetUserId: input.authorId,
        kind: 'role',
        sanctionTier: 'arrest',
        durationMs: TRIAL_DEFENSE_WINDOW_MS,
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
    ctx.log('warn', 'Real-time signal triage failed (fail-closed dismiss)', {
      guildId: input.guildId,
      signalKind: input.signal.signalKind,
      error: String(err),
    });
    return { ran: true, decision: 'dismiss', reason: 'triage_error_fail_closed' };
  } finally {
    const cur = inFlightByGuild.get(input.guildId) ?? 1;
    if (cur <= 1) inFlightByGuild.delete(input.guildId);
    else inFlightByGuild.set(input.guildId, cur - 1);
  }
}
