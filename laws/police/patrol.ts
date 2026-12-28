import { applicableStatutes, effectNotice, effectRule, lawAtEvent } from '../conduct/effect.js';
import { assessCharge, complaintRule, offenseField } from '../conduct/complaints.js';
import { TRIAL_DEFENSE_WINDOW_MS, detentionReason, detentionFields, readRuleFile, reviewPrompt, ruleFileParameters } from '../conduct/procedure.js';
import { holdDurationMs, INITIAL_SERVER_STATUTES } from '../conduct/index.js';
import { resolvePoliceDryRun } from '../../config.js';
import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';
import type { AiToolDefinition, LawExecutionContext } from '../../constitution/types.js';
import { detectPromptInjection, wrapUntrustedData } from '../../host/physics/prompt-guard.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import { EVIDENCE_TOOLS, runPoliceReview } from './evidence.js';
import { getReadyDiscordClient, isPublicTextChannel } from '../shared/discord.js';
import { readUserCaseHistory } from '../shared/investigate-tools.js';
import { executeJapanLawTool, isJapanLawToolName, JAPAN_LAW_TOOLS } from '../shared/japan-law-tools.js';
import { formatRuleNameJa } from '../shared/polity-utils.js';
import type { ArchiveLawApi, ArchivedPublicMessage } from '../society/archive/api.js';
import type { PolicePatrolResult } from './api.js';
import { applyPoliceSanction, filePoliceCase } from './cases.js';
import { formatSanctionMeasureJa } from './roles-sync.js';
import { scanRealtimeRiskSignals } from '../conduct/signals.js';

/**
 * Investigative Quiet Patrol Agent (`laws/police/patrol.ts`).
 *
 * Runs as a real investigative Agent Loop (`runAgentLoop`) with read-only context tools:
 * - $0 skip when fewer than `patrolMinNewMessages` new substantive public messages arrived.
 * - Inspects surrounding channel conversation (`read_message_context`), target's prior offense history
 *   (`get_user_case_history`), and live rule code (`read_police_rules`) BEFORE deciding whether to act.
 * - Refers cases to court and can request temporary detention when needed.
 */

const MAX_PATROL_TURNS = 24;
const MAX_PATROL_CASES = 3;
const PATROL_USER_DEDUP_WINDOW_MS = 30 * 60_000;
const PATROL_MAX_MESSAGES_PER_RUN = 160;
const LEGACY_PATROL_QUERY_LIMIT = 500;
const PATROL_EXCERPT_CHARS = 180;
const PATROL_FULL_MESSAGE_CHUNK_CHARS = 4_000;

// The patrol can refer only to statutes that permit prosecution without a prior nudge.
export const PATROL_RULE_IDS = INITIAL_SERVER_STATUTES
  .filter((s) => s.enforcementPosture === 'punitive')
  .flatMap((s) => [`police/${s.id}`, ...s.detectorRuleIds.filter((id) => id.startsWith('police/patrol-'))]);

export const PATROL_TOOLS: readonly AiToolDefinition[] = [
  ...EVIDENCE_TOOLS,
  {
    type: 'function',
    function: {
      name: 'read_patrol_message',
      description: '巡回対象として一覧にある投稿の本文を指定範囲で読む。長文は offset を nextOffset に進めて続きを取得する。',
      parameters: {
        type: 'object',
        properties: {
          messageId: { type: 'string' },
          offset: { type: 'integer', minimum: 0 },
          length: { type: 'integer', minimum: 1, maximum: PATROL_FULL_MESSAGE_CHUNK_CHARS },
        },
        required: ['messageId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_user_case_history',
      description: '対象ユーザーの直近の処分・違反履歴を確認し、偶発的な発言か常習的荒らしかを把握する。',
      parameters: {
        type: 'object',
        properties: { userId: { type: 'string' } },
        required: ['userId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_police_rules',
      description: '現行の条文・手続・検知コード・解説を読む。',
      parameters: ruleFileParameters,
    },
  },
  ...JAPAN_LAW_TOOLS,
  {
    type: 'function',
    function: {
      name: 'file_patrol_violation',
      description: '巡回対象の投稿を1件、裁判へ送る。',
      parameters: {
        type: 'object',
        properties: {
          messageId: { type: 'string', description: '対象メッセージの実在する messageId（入力一覧に存在するもののみ）' },
          ruleId: {
            type: 'string',
            enum: PATROL_RULE_IDS,
          },
          severity: { type: 'string', enum: ['low', 'medium', 'high'] },
          ...offenseField,
          ...detentionFields,
          reason: { type: 'string', description: '公開用の理由（該当条文と事実、120文字以内）' },
        },
        required: ['messageId', 'ruleId', 'severity', 'reason', 'offense'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'finish_patrol',
      description: '巡回パトロールを終了する。通常の会話だけで問題がなければ、他のツールを呼ばず即座にこれを呼ぶ。',
      parameters: {
        type: 'object',
        properties: { summary: { type: 'string', description: '簡潔な結果要約（1文・80文字以内）' } },
        required: ['summary'],
      },
    },
  },
];

let patrolInFlight = false;

export async function runPolicePatrol(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  guildId: string,
  options: { readonly force?: boolean } = {},
): Promise<PolicePatrolResult> {
  if (patrolInFlight) {
    return { ran: false, skippedReason: 'in_flight', scannedMessages: 0, casesFiled: 0, actionsTaken: 0, summary: 'パトロール実行中' };
  }
  if (!ctx.host.canonicalAi) {
    return { ran: false, skippedReason: 'no_ai', scannedMessages: 0, casesFiled: 0, actionsTaken: 0, summary: 'AI未接続' };
  }
  const archive = ctx.services.get<ArchiveLawApi>('society/archive');
  if (!archive) {
    return { ran: false, skippedReason: 'no_archive', scannedMessages: 0, casesFiled: 0, actionsTaken: 0, summary: 'アーカイブ未接続' };
  }

  patrolInFlight = true;
  try {
    const now = ctx.now();
    const cursorKey = `patrol_position:${guildId}`;
    const cursor = storage.getLawKv<{ at: number; id?: string }>('police', cursorKey);
    const legacy = storage.getLawKv<number>('police', `patrol_last_cursor_ms:${guildId}`) ?? 0;
    const sinceMs = cursor?.at ?? (legacy > 0 ? legacy : Math.max(0, now - INITIAL_CONSTITUTION.patrolIntervalMs));
    // Load an extra row to detect a backlog, but never include it in the committed cursor.
    const page = archive.getPublicMessagesAfter
      ? archive.getPublicMessagesAfter(guildId, {
          sinceMs, afterId: cursor?.id, untilMs: now, limit: PATROL_MAX_MESSAGES_PER_RUN + 1, excludeBots: true,
        })
      : archive.getRecentPublicMessages(guildId, { sinceMs, limit: LEGACY_PATROL_QUERY_LIMIT, excludeBots: true });
    if (!archive.getPublicMessagesAfter && page.length >= LEGACY_PATROL_QUERY_LIMIT) {
      return { ran: false, skippedReason: 'archive_pagination_unavailable', scannedMessages: 0,
        casesFiled: 0, actionsTaken: 0, summary: '未確認の発言が残るため、巡回を保留しました。' };
    }
    const ordered = page.filter(m => m.createdAtMs <= now && (m.createdAtMs > sinceMs ||
      (m.createdAtMs === sinceMs && (!cursor?.id || m.id > cursor.id))))
      .sort((a, b) => a.createdAtMs - b.createdAtMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const hasMore = ordered.length > PATROL_MAX_MESSAGES_PER_RUN;
    const collected = ordered.slice(0, PATROL_MAX_MESSAGES_PER_RUN);
    const last = collected.at(-1);
    const advance = () => {
      if (last) storage.setLawKv('police', cursorKey, { at: last.createdAtMs, id: last.id }, now);
    };
    const recent = collected.filter(m => m.content.trim().length > 0 &&
      applicableStatutes(storage, { messageId: m.id, occurredAtMs: m.createdAtMs }, now).length > 0);
    const minNew = options.force ? 1 : INITIAL_CONSTITUTION.patrolMinNewMessages;
    if (!recent.length || (recent.length < minNew && !hasMore)) {
      // Keep a quiet channel's first few substantive messages for the next sweep.
      if (!recent.length && last) {
        advance();
        ctx.host.auditAppend?.({
          eventType: 'police_patrol_skipped', guildId,
          payload: { scannedMessages: 0, skipped: collected.length, hasMore,
            withoutText: collected.filter(m => !m.content.trim()).length },
        });
      } else if (!cursor && recent.length) storage.setLawKv('police', cursorKey, { at: sinceMs }, now);
      return {
        ran: false,
        skippedReason: 'insufficient_new_messages',
        scannedMessages: 0,
        casesFiled: 0,
        actionsTaken: 0,
        summary: `新着公開発言 ${recent.length}件（閾値 ${minNew}件未満のためスキップ）`,
      };
    }

    const msgById = new Map<string, ArchivedPublicMessage>();
    for (const m of recent) {
      msgById.set(m.id, m);
    }

    const client = getReadyDiscordClient(ctx);
    const guild = client ? await client.guilds.fetch(guildId).catch(() => null) : null;
    if (guild && typeof guild.channels?.fetch === 'function') {
      await guild.channels.fetch().catch(() => null);
    }

    const chNameById = new Map<string, string>();
    if (guild && typeof guild.channels?.cache?.values === 'function') {
      for (const ch of guild.channels.cache.values()) {
        if (isPublicTextChannel(ch, guild)) chNameById.set(ch.id, ch.name);
      }
    }

    const formattedMsgs = recent
      .map((m) => {
        const inj = detectPromptInjection(m.content);
        const sig = scanRealtimeRiskSignals({ channelId: m.channelId, content: m.content });
        const tags: string[] = [];
        if (inj.flagged) tags.push(`インジェクション候補:${inj.matchedPatterns.join(',')}`);
        if (sig && sig.signalKind !== 'ai-injection') tags.push(`シグナル:${sig.signalKind}`);
        const flagTag = tags.length > 0 ? ` [検知候補:${tags.join(' / ')}]` : '';
        const flatContent = m.content.replace(/\s+/g, ' ');
        const excerpt = flatContent.slice(0, PATROL_EXCERPT_CHARS);
        const excerptTag = flatContent.length > PATROL_EXCERPT_CHARS ? ` [excerpt ${PATROL_EXCERPT_CHARS}/${flatContent.length}; use read_patrol_message for full text]` : '';
        return `[msgId=${m.id} ch=${chNameById.get(m.channelId) ?? m.channelId} author=${m.authorId} at=${new Date(m.createdAtMs).toISOString()}${m.replyToMessageId ? ' replyTo=' + m.replyToMessageId : ''}]${flagTag} ${excerpt}${excerptTag}`;
      })
      .join('\n');
    const wrappedMsgs = wrapUntrustedData('RECENT_PUBLIC_MESSAGES', formattedMsgs, Infinity);

    let casesFiled = 0;
    let summary = 'パトロール異常なし（介入不要）。';

    const outcome = await runPoliceReview<string>({
      ctx,
      guildId,
      domain: 'police',
      role: 'periodic_patrol',
      tools: PATROL_TOOLS,
      maxTurns: MAX_PATROL_TURNS,
      maxOutputTokens: 3000,
      maxToolOutputChars: 6000,
      systemPrompt: [reviewPrompt('patrol'), effectNotice(storage)].join('\n'),
      userPrompt: `巡回対象の公開発言 ${recent.length} 件を古い順に確認してください。${hasMore ? '1回の処理上限に達したため、続きは次回確認します。' : '未処理分はここまでです。'}本文が excerpt と表示された投稿は read_patrol_message で全文を取得できます。\n【巡回対象】\n${wrappedMsgs.block}`,
      decisionTools: ['file_patrol_violation', 'finish_patrol'],
      executeTool: async (name, args) => {
        switch (name) {
          case 'read_patrol_message': {
            const messageId = String(args.messageId ?? '').trim();
            const msg = msgById.get(messageId);
            if (!msg) return { output: { ok: false, error: '指定された messageId は今回の巡回対象にありません' } };
            const offset = Number.isSafeInteger(args.offset) ? Math.max(0, Number(args.offset)) : 0;
            const requestedLength = Number.isSafeInteger(args.length) ? Number(args.length) : PATROL_FULL_MESSAGE_CHUNK_CHARS;
            const length = Math.max(1, Math.min(PATROL_FULL_MESSAGE_CHUNK_CHARS, requestedLength));
            const content = msg.content.slice(offset, offset + length);
            const nextOffset = offset + content.length;
            return { output: wrapUntrustedData('PATROL_MESSAGE', JSON.stringify({ messageId, offset, content, complete: nextOffset >= msg.content.length, nextOffset: nextOffset < msg.content.length ? nextOffset : null }), Infinity).block };
          }
          case 'get_user_case_history': {
            const userId = String(args.userId ?? '').trim();
            if (!userId) return { output: { ok: false, error: 'userId が必要です' } };
            return { output: wrapUntrustedData('USER_CASE_HISTORY', JSON.stringify(readUserCaseHistory(storage, guildId, userId, 10, recent[0]!.createdAtMs)), 4000).block };
          }
          case 'read_police_rules':
            return { output: readRuleFile(ctx.host.repoDir, args) };
          case 'file_patrol_violation': {
            if (casesFiled >= MAX_PATROL_CASES) {
              return { output: { ok: false, error: `1回のパトロール案件上限（${MAX_PATROL_CASES}件）に達しました` } };
            }
            const messageId = String(args.messageId ?? '').trim();
            const msg = msgById.get(messageId);
            if (!msg) {
              return { output: { ok: false, error: '指定された messageId が今回の巡回対象に存在しません' } };
            }
            const dupMsg = storage.polityDb
              .prepare(`SELECT case_id FROM law_cases WHERE guild_id = ? AND message_id = ? LIMIT 1`)
              .get(guildId, messageId) as { case_id?: string } | undefined;
            const dupUser = storage.polityDb
              .prepare(
                `SELECT case_id FROM law_cases
                 WHERE guild_id = ? AND target_user_id = ? AND status IN ('sanctioned', 'awaiting_defense', 'adjudicating') AND created_at_ms >= ?
                 LIMIT 1`,
              )
              .get(guildId, msg.authorId, now - PATROL_USER_DEDUP_WINDOW_MS) as { case_id?: string } | undefined;
            if (dupMsg?.case_id || dupUser?.case_id) {
              return { output: { ok: false, error: '既に案件化済みまたは審理中のため重複起票しません' } };
            }

            const ruleId = String(args.ruleId ?? '').trim();
            if (!PATROL_RULE_IDS.includes(ruleId)) {
              return { output: { ok: false, error: '巡回で起訴できる現行条文を指定してください。' } };
            }
            const source = { messageId, occurredAtMs: msg.createdAtMs };
            if (!lawAtEvent(storage, source, ruleId, ctx.now())) return { output: { ok: false, error: effectRule.declined } };
            const charge = assessCharge(args);
            if (charge.needsComplaint) return { output: { ok: false, error: complaintRule.separate } };
            const severity: 'low' | 'medium' | 'high' =
              args.severity === 'high' || args.severity === 'low' ? args.severity : 'medium';
            const reasonText = String(args.reason ?? 'パトロール検知').trim().slice(0, 220);
            const recentEnoughForDetention = msg.createdAtMs >= now - holdDurationMs(ruleId);
            const arrestReason = detentionReason(args.arrestNeeded && recentEnoughForDetention, ruleId, args.arrestCriterionIndex, args.arrestEvidence, msg.content);
            const arrestNeeded = Boolean(arrestReason);

            const filed = await filePoliceCase(ctx, storage, {
              guildId,
              ruleId,
              targetUserId: msg.authorId,
              channelId: msg.channelId,
              messageId, occurredAtMs: msg.createdAtMs,
              severity,
              evidenceSummary: `${reasonText}\n対象発言: ${msg.content.trim().slice(0, 500)}`.slice(0, 950),
              initialStatus: 'awaiting_defense',
              initialVerdictReason: reasonText, offense: charge.offense,
              arrested: arrestNeeded,
              arrestReason,
              arrestCriterionIndex: Number.isSafeInteger(args.arrestCriterionIndex) ? Number(args.arrestCriterionIndex) : undefined,
              arrestEvidence: typeof args.arrestEvidence === 'string' ? args.arrestEvidence.trim().slice(0, 300) : undefined,
              arrestObservedText: msg.content,
              defenseDeadlineMs: now + TRIAL_DEFENSE_WINDOW_MS,
            });
            if (filed.duplicate) return { output: { ok: false, error: '既に案件化済みです' } };
            // Only delete the message immediately before trial when arrest is necessary to stop ongoing harm (and not in dry-run).
            if (arrestNeeded && !resolvePoliceDryRun() && guild && guild.channels?.cache && isPublicTextChannel(guild.channels.cache.get(msg.channelId), guild)) {
              const ch = guild.channels.cache.get(msg.channelId);
              if (ch && ch.isTextBased() && 'messages' in ch) {
                const rawDiscordMsg = await ch.messages.fetch(messageId).catch(() => null);
                if (rawDiscordMsg?.id === messageId && rawDiscordMsg.author.id === msg.authorId &&
                    rawDiscordMsg.channelId === msg.channelId && rawDiscordMsg.guildId === guildId &&
                    lawAtEvent(storage, source, ruleId, ctx.now())) await rawDiscordMsg.delete().catch(() => {});
              }
            }

            if (arrestNeeded) {
              await applyPoliceSanction(ctx, storage, {
                guildId,
                caseId: filed.caseId,
                targetUserId: msg.authorId,
                kind: 'role',
                sanctionTier: 'arrest',
                durationMs: holdDurationMs(ruleId),
                reason: (arrestReason || reasonText).slice(0, 200),
              });
            }
            casesFiled += 1;
            return {
              output: {
                ok: true,
                caseId: filed.caseId,
                indicted: true,
                arrested: arrestNeeded,
                status: 'awaiting_defense',
              },
            };
          }
          case 'finish_patrol': {
            const s = String(args.summary ?? summary).slice(0, 400);
            return { output: { ok: true }, done: true, result: s };
          }
          default:
            if (isJapanLawToolName(name)) {
              return { output: await executeJapanLawTool(ctx, name, args) };
            }
            return { output: { ok: false, error: `Unknown tool: ${name}` } };
        }
      },
      onNoToolCalls: (text) => (text.trim() ? text.trim().slice(0, 400) : summary),
    });

    if (outcome.result) summary = outcome.result;
    // A written conclusion is not proof that the model completed the patrol; require the explicit finish tool.
    if (outcome.finishedByTool) advance();
    else summary = '巡回結果が確定していないため、次回に同じ範囲を確認します。';
    ctx.host.auditAppend?.({
      eventType: outcome.finishedByTool ? 'police_patrol_completed' : 'police_patrol_incomplete', guildId,
      payload: { scannedMessages: recent.length, casesFiled, hasMore, skipped: collected.length - recent.length,
        withoutText: collected.filter(m => !m.content.trim()).length },
    });
    return {
      ran: true,
      scannedMessages: recent.length,
      casesFiled,
      actionsTaken: casesFiled,
      summary,
    };
  } finally {
    patrolInFlight = false;
  }
}
