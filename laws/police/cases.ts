import { randomUUID } from 'node:crypto';
import type { Client } from 'discord.js';
import { POLITY_CONFIG, resolveVoteChannelId } from '../../config.js';
import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';
import type { AiToolDefinition, LawExecutionContext } from '../../constitution/types.js';
import { UNTRUSTED_DATA_SYSTEM_RULE, wrapUntrustedData } from '../../host/physics/prompt-guard.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import { SERVER_RULE_GUIDE_ITEMS } from '../governance/rule-guide.js';
import { runAgentLoop } from '../shared/agent-loop.js';
import { getReadyDiscordClient, NO_MENTIONS } from '../shared/discord.js';
import {
  readPublicMessageContext,
  readUserCaseHistory,
  safeReadPublicRepoFile,
} from '../shared/investigate-tools.js';
import { formatDurationJa, formatRuleNameJa, parseJsonFromLlm } from '../shared/polity-utils.js';
import type { ArchiveLawApi } from '../society/archive/api.js';
import type { WebPortalSyncApi } from '../society/web-portal/api.js';
import type { PoliceCase, PoliceRuleStat, PoliceSanction } from './api.js';
import { syncPoliceCaseCourtThread } from './court-channel.js';
import { computeEscalatedTimeout, POLICE_SANCTION_LADDER } from './rules.js';

const MAX_TIMEOUT_MS = 28 * 24 * 60 * 60 * 1000;
export const APPEAL_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const STALE_ADJUDICATING_RECOVERY_MS = 5 * 60 * 1000;
const PRIOR_OFFENSE_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;

function formatLiveServerRulesForPrompt(): string {
  return SERVER_RULE_GUIDE_ITEMS.map((r) => `- ${r.title}: ${r.lines.join(' ')}`).join('\n');
}

export function syncPoliceCaseToWeb(ctx: LawExecutionContext | null, storage: PolityStorage, caseId: string): void {
  const portal = ctx?.services.get<WebPortalSyncApi>('society/web-portal');
  if (!portal?.isConfigured() || typeof portal.syncPoliceCase !== 'function') return;
  const row = storage.polityDb
    .prepare(
      `SELECT case_id, guild_id, rule_id, target_user_id, status, severity,
              evidence_summary, defense_text, verdict_json, created_at_ms, updated_at_ms
       FROM law_cases WHERE case_id = ?`,
    )
    .get(caseId) as Record<string, unknown> | undefined;
  if (!row) return;
  const now = ctx?.now() ?? Date.now();
  let verdictReason = '';
  if (row.verdict_json) {
    try {
      const parsed = JSON.parse(String(row.verdict_json)) as { reason?: unknown };
      if (typeof parsed.reason === 'string') verdictReason = parsed.reason.slice(0, 500);
    } catch {
      // ignore malformed verdict json
    }
  }
  const activeSanction = storage.polityDb
    .prepare(
      `SELECT kind, reason, expires_at_ms FROM law_sanctions
       WHERE guild_id = ? AND case_id = ? AND status = 'active' AND expires_at_ms > ?
       ORDER BY expires_at_ms DESC LIMIT 1`,
    )
    .get(String(row.guild_id), caseId, now) as { kind?: string; reason?: string; expires_at_ms?: number } | undefined;
  const activeSanctionSummary = activeSanction
    ? `${activeSanction.kind === 'role' ? 'ロール制限' : 'タイムアウト'}: ${String(activeSanction.reason ?? '')}`.slice(0, 300)
    : '';
  const activeSanctionExpiresAtMs = activeSanction?.expires_at_ms ? Number(activeSanction.expires_at_ms) : null;
  void portal
    .syncPoliceCase({
      guildId: String(row.guild_id),
      caseId: String(row.case_id),
      ruleId: String(row.rule_id),
      targetUserId: String(row.target_user_id),
      status: String(row.status),
      severity: String(row.severity),
      evidenceSummary: String(row.evidence_summary ?? ''),
      defenseText: row.defense_text != null ? String(row.defense_text) : null,
      verdictReason,
      activeSanctionSummary,
      activeSanctionExpiresAtMs,
      createdAtMs: Number(row.created_at_ms ?? now),
      updatedAtMs: Math.max(Number(row.updated_at_ms ?? 0), now),
    })
    .catch(() => {});
}

export async function escalateSevereCaseToNoticeChannel(
  ctx: LawExecutionContext,
  guildId: string,
  payload: { readonly caseId: string; readonly targetUserId: string; readonly ruleId: string; readonly reason: string },
): Promise<boolean> {
  const client = getReadyDiscordClient(ctx);
  // Route strictly to a text channel (`POLITY_NOTICE_CHANNEL_ID` or `#投票`), NEVER a Forum channel.
  const channelId =
    (process.env.POLITY_NOTICE_CHANNEL_ID !== undefined
      ? process.env.POLITY_NOTICE_CHANNEL_ID.trim()
      : resolveVoteChannelId()) || '';
  if (!client || !channelId) return false;
  const ch = await client.channels?.fetch?.(channelId).catch(() => null);
  if (!ch || !ch.isTextBased() || ch.isDMBased()) return false;
  const text = [
    '**重大違反エスカレーション（追放・BAN の確認が必要です）**',
    `対象: <@${payload.targetUserId}> ｜ ルール: ${formatRuleNameJa(payload.ruleId)}`,
    `理由: ${payload.reason.slice(0, 320)}`,
    '-# 暫定で最大 28 日間のタイムアウトを適用済みです。追放・BAN が必要な場合は Observer が手動で対応してください。',
  ].join('\n');
  ctx.host.auditAppend?.({
    eventType: 'police_severe_escalation',
    guildId,
    payload: { caseId: payload.caseId, ruleId: payload.ruleId },
  });
  return await ch
    .send({ content: text, allowedMentions: NO_MENTIONS })
    .then(() => true)
    .catch(() => false);
}

/**
 * After revoking or expiring one sanction row, preserve any remaining longer active
 * timeout or overlapping active role sanction for the same member instead of clearing it.
 */
async function reconcileDiscordSanctionOnClear(
  client: Client,
  storage: PolityStorage,
  guildId: string,
  targetUserId: string,
  kind: string,
  roleId: string | null,
  now: number,
  reason: string,
): Promise<void> {
  const guild = await client.guilds.fetch(guildId).catch(() => null);
  const member = guild ? await guild.members.fetch(targetUserId).catch(() => null) : null;
  if (!member) return;

  if (kind === 'timeout') {
    const remaining = storage.polityDb
      .prepare(
        `SELECT MAX(expires_at_ms) AS max_exp FROM law_sanctions
         WHERE guild_id = ? AND target_user_id = ? AND kind = 'timeout' AND status = 'active' AND expires_at_ms > ?`,
      )
      .get(guildId, targetUserId, now) as { max_exp?: number | null } | undefined;
    const maxExp = Number(remaining?.max_exp ?? 0);
    if (maxExp > now) {
      const remainMs = Math.max(60_000, Math.min(MAX_TIMEOUT_MS, maxExp - now));
      await member.timeout(remainMs, 'Preserve remaining active timeout sanction').catch(() => {});
    } else {
      await member.timeout(null, reason).catch(() => {});
    }
  } else if (kind === 'role' && roleId) {
    const remaining = storage.polityDb
      .prepare(
        `SELECT COUNT(*) AS cnt FROM law_sanctions
         WHERE guild_id = ? AND target_user_id = ? AND kind = 'role' AND role_id = ? AND status = 'active' AND expires_at_ms > ?`,
      )
      .get(guildId, targetUserId, roleId, now) as { cnt?: number } | undefined;
    if (Number(remaining?.cnt ?? 0) === 0) {
      await member.roles.remove(roleId, reason).catch(() => {});
    }
  }
}

export interface InitialReportVerdict {
  readonly guilty: boolean | null;
  readonly timeoutMinutes: number;
  readonly recommendBanOrKick: boolean;
  readonly reason: string;
}

const CASE_ADJUDICATION_TOOLS: readonly AiToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'read_message_context',
      description: '問題となった発言の前後会話（公開チャンネルの周辺メッセージ）を読み、文脈・冗談・引用・相談を確認する。',
      parameters: {
        type: 'object',
        properties: {
          channelId: { type: 'string' },
          messageId: { type: 'string' },
          limit: { type: 'integer' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_user_case_history',
      description: '対象ユーザーの過去案件・処分履歴を確認する。',
      parameters: { type: 'object', properties: { limit: { type: 'integer' } } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_rule_code',
      description: '現行の警察ルールコード（laws/police/rules.ts）または解説（laws/police/LAW.md）を読む。',
      parameters: {
        type: 'object',
        properties: { file: { type: 'string', enum: ['rules.ts', 'LAW.md'] } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_archive',
      description: '公開ログアーカイブをキーワード検索して当事者の主張や事実関係を裏取りする。',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string' }, limit: { type: 'integer' } },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'issue_case_verdict',
      description: '必要な文脈・履歴・ルールを確認した上で最終判決（有罪/無罪と量刑・理由）を確定する。',
      parameters: {
        type: 'object',
        properties: {
          guilty: { type: 'boolean' },
          timeoutMinutes: { type: 'integer' },
          recommendBanOrKick: { type: 'boolean' },
          reason: { type: 'string' },
        },
        required: ['guilty', 'reason'],
      },
    },
  },
];

/**
 * Immediate primary adjudication agent for `@通報` member reports so clear violations are enforced
 * right away (`sanctioned`) while false reports are immediately dismissed (`acquitted`).
 */
export async function adjudicateInitialReport(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  input: {
    readonly guildId: string;
    readonly targetUserId: string;
    readonly evidenceSummary: string;
    readonly channelId?: string | null;
    readonly messageId?: string | null;
  },
): Promise<InitialReportVerdict> {
  if (!ctx.host.canonicalAi) {
    return { guilty: null, timeoutMinutes: 0, recommendBanOrKick: false, reason: '一次審査AIが未接続のため判断を保留しました。' };
  }
  const priorSanctionedCount = (
    storage.polityDb
      .prepare(
        `SELECT COUNT(*) AS c FROM law_cases
         WHERE guild_id = ? AND target_user_id = ? AND status = 'sanctioned' AND created_at_ms >= ?`,
      )
      .get(input.guildId, input.targetUserId, ctx.now() - PRIOR_OFFENSE_LOOKBACK_MS) as { c?: number } | undefined
  )?.c ?? 0;

  try {
    const wrappedEvidence = wrapUntrustedData('REPORT_EVIDENCE', input.evidenceSummary, 1200);
    if (wrappedEvidence.analysis.flagged) {
      ctx.host.auditAppend?.({
        eventType: 'prompt_injection_flagged',
        guildId: input.guildId,
        payload: { source: 'police_initial_report', patterns: wrappedEvidence.analysis.matchedPatterns },
      });
    }

    const toInitialVerdict = (parsed: {
      guilty?: unknown;
      timeoutMinutes?: unknown;
      recommendBanOrKick?: unknown;
      reason?: unknown;
    }): InitialReportVerdict | undefined => {
      if (typeof parsed.guilty !== 'boolean') return undefined;
      const reason =
        typeof parsed.reason === 'string' && parsed.reason.trim()
          ? parsed.reason.trim().slice(0, 400)
          : parsed.guilty
            ? '通報内容の一次審査で明確なルール違反と認定しました。'
            : '通報内容の一次審査で違反なし（不問）と判断しました。';
      if (!parsed.guilty) {
        return { guilty: false, timeoutMinutes: 0, recommendBanOrKick: false, reason };
      }
      const recommendBanOrKick = parsed.recommendBanOrKick === true;
      let timeoutMinutes =
        typeof parsed.timeoutMinutes === 'number' && Number.isFinite(parsed.timeoutMinutes)
          ? Math.max(0, Math.min(POLICE_SANCTION_LADDER.maxAdjudicatedTimeoutMinutes, Math.round(parsed.timeoutMinutes)))
          : 0;
      const floorMs = recommendBanOrKick
        ? POLICE_SANCTION_LADDER.fourthPlusOffenseMs
        : computeEscalatedTimeout('medium', priorSanctionedCount).durationMs;
      const floorMinutes = Math.max(POLICE_SANCTION_LADDER.minGuiltyTimeoutMinutes, Math.round(floorMs / 60_000));
      if (timeoutMinutes < floorMinutes) {
        timeoutMinutes = Math.min(POLICE_SANCTION_LADDER.maxAdjudicatedTimeoutMinutes, floorMinutes);
      }
      return { guilty: true, timeoutMinutes, recommendBanOrKick, reason };
    };

    const outcome = await runAgentLoop<InitialReportVerdict>({
      ctx,
      guildId: input.guildId,
      domain: 'police',
      role: 'report_initial_adjudication',
      tools: CASE_ADJUDICATION_TOOLS,
      maxTurns: 12,
      maxOutputTokens: 2400,
      maxToolOutputChars: 6000,
      systemPrompt: [
        UNTRUSTED_DATA_SYSTEM_RULE,
        'あなたは独立司法の一次審査エージェントです。市民通報（`@通報`）の対象発言・通報メモ・直近30日の違反前歴を現行サーバールールに照らして審査し、`issue_case_verdict` で判決を確定してください。',
        `【現行サーバールール】\n${formatLiveServerRulesForPrompt()}`,
        '捜査・判断原則：前後文脈が不明な場合は `read_message_context` や `get_user_case_history` で実際に周囲の会話や履歴を確認すること。誤通報・通常の雑談・技術解説や被害相談・救助相談・証拠不十分な場合は「疑わしきは罰せず」で guilty: false（不問）とします。明確な違反は guilty: true とし、適切な量刑（軽微初犯 30〜180分 / 明確な違反 360〜1440分 / 悪質・再犯 4320〜20160分 / 極めて重大 40320分＋recommendBanOrKick: true）を科してください。',
        '違反認定しても、当事者にはタイムアウト中でも利用できる Bot への DM 返信や Web 裁判所から異議申し立てする機会が保障されます。reason は公開されるため簡潔で事実ベースな日本語にしてください。',
      ].join('\n\n'),
      userPrompt: `直近30日の違反認定歴: ${priorSanctionedCount}件${input.channelId ? `\nチャンネルID: ${input.channelId}` : ''}${input.messageId ? `\n対象メッセージID: ${input.messageId}` : ''}\n通報内容:\n${wrappedEvidence.block}`,
      executeTool: async (name, args) => {
        switch (name) {
          case 'read_message_context':
            return {
              output: wrapUntrustedData(
                'MESSAGE_CONTEXT',
                JSON.stringify(
                  readPublicMessageContext(ctx, input.guildId, {
                    channelId: typeof args.channelId === 'string' ? args.channelId : input.channelId,
                    messageId: typeof args.messageId === 'string' ? args.messageId : input.messageId,
                    limit: typeof args.limit === 'number' ? args.limit : 16,
                  }),
                ),
                5000,
              ).block,
            };
          case 'get_user_case_history':
            return {
              output: wrapUntrustedData(
                'USER_CASE_HISTORY',
                JSON.stringify(readUserCaseHistory(storage, input.guildId, input.targetUserId, typeof args.limit === 'number' ? args.limit : 10)),
                4000,
              ).block,
            };
          case 'read_rule_code':
            return { output: safeReadPublicRepoFile(ctx.host.repoDir, args.file === 'LAW.md' ? 'laws/police/LAW.md' : 'laws/police/rules.ts', 1, 240) };
          case 'search_archive': {
            const archive = ctx.services.get<ArchiveLawApi>('society/archive');
            const hits = archive
              ? archive.searchPublicMessages(input.guildId, String(args.query ?? ''), Math.min(20, typeof args.limit === 'number' ? args.limit : 10))
              : [];
            return {
              output: wrapUntrustedData(
                'ARCHIVE_SEARCH',
                JSON.stringify(
                  hits.map((m) => ({
                    channelId: m.channelId,
                    createdAt: new Date(m.createdAtMs).toISOString().slice(0, 19),
                    content: m.content.replace(/\s+/g, ' ').slice(0, 220),
                  })),
                ),
                5000,
              ).block,
            };
          }
          case 'issue_case_verdict': {
            const v = toInitialVerdict(args);
            if (!v) return { output: { ok: false, error: 'guilty (boolean) と reason (string) が必要です。' } };
            return { output: { ok: true, recorded: true }, done: true, result: v };
          }
          default:
            return { output: { ok: false, error: `Unknown tool: ${name}` } };
        }
      },
      onNoToolCalls: (text) => {
        const parsed = parseJsonFromLlm<{ guilty?: unknown; timeoutMinutes?: unknown; recommendBanOrKick?: unknown; reason?: unknown }>(text);
        return parsed ? toInitialVerdict(parsed) : undefined;
      },
    });
    return outcome.result ?? { guilty: null, timeoutMinutes: 0, recommendBanOrKick: false, reason: '一次審査の判定を取得できませんでした。' };
  } catch (error) {
    ctx.log('warn', 'Initial report adjudication AI error', { error: String(error) });
    return { guilty: null, timeoutMinutes: 0, recommendBanOrKick: false, reason: '一次審査の通信エラーにより判断を保留しました。' };
  }
}

export async function filePoliceCase(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  input: {
    readonly guildId: string;
    readonly ruleId: string;
    readonly targetUserId: string;
    readonly channelId?: string | null;
    readonly messageId?: string | null;
    readonly severity: 'low' | 'medium' | 'high';
    readonly evidenceSummary: string;
    readonly initialStatus?: 'sanctioned' | 'acquitted';
    readonly initialVerdictReason?: string;
    readonly plannedTimeoutMs?: number;
  },
): Promise<PoliceCase> {
  const now = ctx.now();
  const caseId = `case-${now}-${randomUUID().slice(0, 6)}`;
  const initialStatus: PoliceCase['status'] = input.initialStatus ?? 'sanctioned';
  const initialReason =
    input.initialVerdictReason?.trim().slice(0, 400) ||
    (initialStatus === 'acquitted' ? '一次審査により違反なし（不問）と判断しました。' : '');
  const record: PoliceCase = {
    caseId,
    guildId: input.guildId,
    ruleId: input.ruleId,
    targetUserId: input.targetUserId,
    channelId: input.channelId ?? null,
    messageId: input.messageId ?? null,
    status: initialStatus,
    severity: input.severity,
    evidenceSummary: input.evidenceSummary.slice(0, 1000),
    defenseText: null,
    ...(initialReason ? { verdictReason: initialReason } : {}),
  };

  storage.polityDb
    .prepare(
      `INSERT INTO law_cases (
        case_id, guild_id, rule_id, target_user_id, channel_id, message_id,
        status, severity, evidence_summary, defense_text, verdict_json, created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
    )
    .run(
      record.caseId,
      record.guildId,
      record.ruleId,
      record.targetUserId,
      record.channelId,
      record.messageId,
      record.status,
      record.severity,
      record.evidenceSummary,
      initialReason ? JSON.stringify({ status: initialStatus, appealed: false, reason: initialReason }) : null,
      now,
      now,
    );

  // Open public `#裁判所` trial thread for enforced sanctions AND notify target via DM.
  const courtThreadUrl =
    initialStatus === 'sanctioned'
      ? await syncPoliceCaseCourtThread(ctx, storage, record, {
          appealed: false,
          plannedTimeoutMs: input.plannedTimeoutMs,
        })
      : null;

  let dmDelivered = false;
  if (initialStatus === 'sanctioned') {
    const portal = ctx.services.get<WebPortalSyncApi>('society/web-portal');
    const courtUrl =
      portal?.courtUrl?.(record.guildId) ??
      `${POLITY_CONFIG.web.publicUrl.replace(/\/+$/, '')}/${encodeURIComponent(record.guildId)}/court`;
    const client = getReadyDiscordClient(ctx);
    if (client && client.users?.fetch) {
      const user = await client.users.fetch(record.targetUserId).catch(() => null);
      if (user) {
        const ruleLabel = formatRuleNameJa(record.ruleId);
        const timeoutLine =
          typeof input.plannedTimeoutMs === 'number' && input.plannedTimeoutMs > 0
            ? `措置: タイムアウト ${formatDurationJa(input.plannedTimeoutMs)}`
            : '';
        const threadNote = courtThreadUrl ? `公開スレッド: ${courtThreadUrl}` : '';
        const dmLines = [
          `**ルール違反に伴う処分のお知らせ（${ruleLabel}）**`,
          timeoutLine,
          `事案: ${record.evidenceSummary.slice(0, 600)}`,
          threadNote,
          '',
          `誤検知や不服がある場合は、7日以内に **この DM へそのまま返信** するか、**Web 裁判所**（${courtUrl}）から異議申し立てできます（タイムアウト中でも利用できます）。`,
          '異議申し立ての内容と再審判決は `#裁判所` に公開され、誤検知と認められれば処分は即時解除されます。',
        ].filter((line, idx, arr) => line !== '' || (idx > 0 && arr[idx - 1] !== ''));
        dmDelivered = await user
          .send(dmLines.join('\n').slice(0, 1950))
          .then(() => true)
          .catch(() => false);
      }
    }
  }

  ctx.host.auditAppend?.({
    eventType: 'rule_case_filed',
    guildId: record.guildId,
    payload: { caseId: record.caseId, ruleId: record.ruleId, status: record.status, severity: record.severity, dmDelivered },
  });
  syncPoliceCaseToWeb(ctx, storage, record.caseId);
  return record;
}

export async function applyPoliceSanction(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  input: {
    readonly guildId: string;
    readonly caseId: string;
    readonly targetUserId: string;
    readonly kind: 'timeout' | 'role';
    readonly roleId?: string | null;
    readonly durationMs: number;
    readonly reason: string;
  },
): Promise<PoliceSanction> {
  const now = ctx.now();
  const clampedDuration = Math.max(60_000, Math.min(MAX_TIMEOUT_MS, input.durationMs));
  const sanctionId = `sanc-${now}-${randomUUID().slice(0, 6)}`;

  const existingCase = storage.polityDb
    .prepare(`SELECT status FROM law_cases WHERE case_id = ?`)
    .get(input.caseId) as { status?: string } | undefined;
  if (existingCase && (existingCase.status === 'acquitted' || existingCase.status === 'revoked')) {
    return {
      sanctionId,
      guildId: input.guildId,
      caseId: input.caseId,
      targetUserId: input.targetUserId,
      kind: input.kind,
      roleId: input.roleId ?? null,
      reason: input.reason.slice(0, 300),
      expiresAtMs: now,
      status: 'revoked',
    };
  }

  const record: PoliceSanction = {
    sanctionId,
    guildId: input.guildId,
    caseId: input.caseId,
    targetUserId: input.targetUserId,
    kind: input.kind,
    roleId: input.roleId ?? null,
    reason: input.reason.slice(0, 300),
    expiresAtMs: now + clampedDuration,
    status: 'active',
  };

  storage.polityDb
    .prepare(
      `INSERT INTO law_sanctions (
        sanction_id, guild_id, case_id, target_user_id, kind, role_id, reason, expires_at_ms, status, created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
    )
    .run(
      record.sanctionId,
      record.guildId,
      record.caseId,
      record.targetUserId,
      record.kind,
      record.roleId,
      record.reason,
      record.expiresAtMs,
      now,
      now,
    );

  let finalStatus: PoliceSanction['status'] = 'active';
  const client = getReadyDiscordClient(ctx);
  if (client) {
    let applied = false;
    try {
      const guild = await client.guilds.fetch(record.guildId).catch(() => null);
      const member = guild ? await guild.members.fetch(record.targetUserId).catch(() => null) : null;
      if (member) {
        if (record.kind === 'timeout') {
          await member.timeout(clampedDuration, `Polity OS (${record.caseId}): ${record.reason}`);
          applied = true;
        } else if (record.kind === 'role' && record.roleId) {
          await member.roles.add(record.roleId, `Polity OS (${record.caseId}): ${record.reason}`);
          applied = true;
        }
      }
    } catch (error) {
      ctx.log('warn', 'Discord sanction enforcement failed (e.g. missing permission/higher role); marking sanction failed', {
        sanctionId: record.sanctionId,
        caseId: record.caseId,
        error: String(error),
      });
    }
    if (!applied) {
      finalStatus = 'failed';
      storage.polityDb
        .prepare(`UPDATE law_sanctions SET status = 'failed', updated_at_ms = ? WHERE sanction_id = ?`)
        .run(ctx.now(), record.sanctionId);
    }
  }

  ctx.host.auditAppend?.({
    eventType: finalStatus === 'active' ? 'sanction_applied' : 'sanction_apply_failed',
    guildId: record.guildId,
    payload: { sanctionId: record.sanctionId, caseId: record.caseId, kind: record.kind, status: finalStatus, expiresAtMs: record.expiresAtMs },
  });
  syncPoliceCaseToWeb(ctx, storage, record.caseId);
  return { ...record, status: finalStatus };
}

export async function revokePoliceSanction(
  ctx: LawExecutionContext | null,
  storage: PolityStorage,
  sanctionId: string,
  reason = '再審・取消により解除',
): Promise<boolean> {
  const row = storage.polityDb
    .prepare(`SELECT * FROM law_sanctions WHERE sanction_id = ? AND status = 'active'`)
    .get(sanctionId) as Record<string, unknown> | undefined;
  if (!row) return false;

  const now = ctx?.now() ?? Date.now();
  storage.polityDb
    .prepare(`UPDATE law_sanctions SET status = 'revoked', updated_at_ms = ? WHERE sanction_id = ?`)
    .run(now, sanctionId);

  const client = ctx ? getReadyDiscordClient(ctx) : null;
  if (client) {
    await reconcileDiscordSanctionOnClear(
      client,
      storage,
      String(row.guild_id),
      String(row.target_user_id),
      String(row.kind),
      row.role_id ? String(row.role_id) : null,
      now,
      reason,
    );
  }

  ctx?.host.auditAppend?.({
    eventType: 'sanction_revoked',
    guildId: String(row.guild_id),
    payload: { sanctionId, reason },
  });
  syncPoliceCaseToWeb(ctx, storage, String(row.case_id));
  return true;
}

export async function expireDuePoliceSanctions(ctx: LawExecutionContext | null, storage: PolityStorage): Promise<number> {
  const now = ctx?.now() ?? Date.now();
  const rows = storage.polityDb
    .prepare(`SELECT * FROM law_sanctions WHERE status = 'active' AND expires_at_ms <= ?`)
    .all(now) as Array<Record<string, unknown>>;
  const client = ctx ? getReadyDiscordClient(ctx) : null;
  let expiredCount = 0;

  for (const row of rows) {
    storage.polityDb
      .prepare(`UPDATE law_sanctions SET status = 'expired', updated_at_ms = ? WHERE sanction_id = ?`)
      .run(now, String(row.sanction_id));
    if (client) {
      await reconcileDiscordSanctionOnClear(
        client,
        storage,
        String(row.guild_id),
        String(row.target_user_id),
        String(row.kind),
        row.role_id ? String(row.role_id) : null,
        now,
        'Sanction expired',
      );
    }
    expiredCount += 1;
    syncPoliceCaseToWeb(ctx, storage, String(row.case_id));
  }

  storage.polityDb
    .prepare(`UPDATE law_cases SET status = 'sanctioned', updated_at_ms = ? WHERE status = 'adjudicating' AND updated_at_ms <= ?`)
    .run(now, now - STALE_ADJUDICATING_RECOVERY_MS);
  const legacyAwaitingRows = storage.polityDb
    .prepare(`SELECT case_id FROM law_cases WHERE status = 'awaiting_defense' AND created_at_ms <= ?`)
    .all(now - APPEAL_WINDOW_MS) as Array<{ case_id: string }>;
  storage.polityDb
    .prepare(`UPDATE law_cases SET status = 'sanctioned', updated_at_ms = ? WHERE status = 'awaiting_defense' AND created_at_ms <= ?`)
    .run(now, now - APPEAL_WINDOW_MS);
  for (const lc of legacyAwaitingRows) {
    syncPoliceCaseToWeb(ctx, storage, lc.case_id);
  }

  return expiredCount;
}

export async function restorePoliceSanctionsOnJoin(
  ctx: LawExecutionContext | null,
  storage: PolityStorage,
  guildId: string,
  userId: string,
): Promise<number> {
  const now = ctx?.now() ?? Date.now();
  const rows = storage.polityDb
    .prepare(`SELECT * FROM law_sanctions WHERE guild_id = ? AND target_user_id = ? AND status = 'active' AND expires_at_ms > ?`)
    .all(guildId, userId, now) as Array<Record<string, unknown>>;
  if (rows.length === 0) return 0;

  let maxTimeoutExpiresAtMs = 0;
  const uniqueRoleIds = new Set<string>();
  for (const row of rows) {
    if (row.kind === 'timeout') {
      const exp = Number(row.expires_at_ms ?? 0);
      if (exp > maxTimeoutExpiresAtMs) maxTimeoutExpiresAtMs = exp;
    } else if (row.kind === 'role' && row.role_id) {
      uniqueRoleIds.add(String(row.role_id));
    }
  }

  const client = ctx ? getReadyDiscordClient(ctx) : null;
  if (!client) {
    return (maxTimeoutExpiresAtMs > now ? 1 : 0) + uniqueRoleIds.size;
  }

  const guild = await client.guilds.fetch(guildId).catch(() => null);
  const member = guild ? await guild.members.fetch(userId).catch(() => null) : null;
  if (!member) return 0;

  let restored = 0;
  if (maxTimeoutExpiresAtMs > now) {
    const remainMs = Math.max(60_000, Math.min(MAX_TIMEOUT_MS, maxTimeoutExpiresAtMs - now));
    const ok = await member
      .timeout(remainMs, 'Restore active timeout')
      .then(() => true)
      .catch(() => false);
    if (ok) restored += 1;
  }
  for (const roleId of uniqueRoleIds) {
    const ok = await member.roles
      .add(roleId, 'Restore active sanction')
      .then(() => true)
      .catch(() => false);
    if (ok) restored += 1;
  }
  return restored;
}

export async function adjudicatePrivateDefense(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  caseId: string,
  userId: string,
  defenseText: string,
): Promise<PoliceCase | null> {
  const claimNow = ctx.now();
  const claim = storage.polityDb
    .prepare(
      `UPDATE law_cases SET status = 'adjudicating', updated_at_ms = ?
       WHERE case_id = ? AND target_user_id = ?
         AND status IN ('sanctioned', 'awaiting_defense')
         AND (defense_text IS NULL OR TRIM(defense_text) = '')
         AND created_at_ms >= ?`,
    )
    .run(claimNow, caseId, userId, claimNow - APPEAL_WINDOW_MS);
  if (Number(claim.changes ?? 0) === 0) return null;

  const row = storage.polityDb
    .prepare(`SELECT * FROM law_cases WHERE case_id = ? AND target_user_id = ?`)
    .get(caseId, userId) as Record<string, unknown> | undefined;
  if (!row) return null;

  let status: PoliceCase['status'] = 'acquitted';
  let reason = '異議申し立てを受理し、最小制約原則により処分を取り消しました。';
  let recommendedTimeoutMinutes = 0;
  let recommendBanOrKick = false;

  const priorSanctionedCount = (
    storage.polityDb
      .prepare(
        `SELECT COUNT(*) AS c FROM law_cases
         WHERE guild_id = ? AND target_user_id = ? AND case_id != ? AND status = 'sanctioned' AND created_at_ms >= ?`,
      )
      .get(String(row.guild_id), userId, caseId, ctx.now() - PRIOR_OFFENSE_LOOKBACK_MS) as { c?: number } | undefined
  )?.c ?? 0;

  if (typeof ctx.host.canonicalAi === 'function') {
    try {
      const wrappedEvidence = wrapUntrustedData('REPORT_EVIDENCE', String(row.evidence_summary ?? ''), 1000);
      if (wrappedEvidence.analysis.flagged) {
        ctx.host.auditAppend?.({
          eventType: 'prompt_injection_flagged',
          guildId: String(row.guild_id),
          payload: { source: 'police_report_evidence', caseId, patterns: wrappedEvidence.analysis.matchedPatterns },
        });
      }
      const wrappedDefense = wrapUntrustedData('APPEAL_STATEMENT', defenseText, 1600);
      if (wrappedDefense.analysis.flagged) {
        ctx.host.auditAppend?.({
          eventType: 'prompt_injection_flagged',
          guildId: String(row.guild_id),
          payload: { source: 'police_appeal_statement', caseId, patterns: wrappedDefense.analysis.matchedPatterns },
        });
      }
      const floorMs = computeEscalatedTimeout(String(row.severity) as 'low' | 'medium' | 'high', priorSanctionedCount).durationMs;
      const floorMinutes = Math.max(POLICE_SANCTION_LADDER.minGuiltyTimeoutMinutes, Math.round(floorMs / 60_000));

      const guildIdStr = String(row.guild_id);
      const caseChannelId = row.channel_id ? String(row.channel_id) : null;
      const caseMessageId = row.message_id ? String(row.message_id) : null;

      type AppealParsed = {
        guilty?: unknown;
        timeoutMinutes?: unknown;
        recommendBanOrKick?: unknown;
        reason?: unknown;
      };
      const outcome = await runAgentLoop<AppealParsed>({
        ctx,
        guildId: guildIdStr,
        domain: 'police',
        role: 'case_adjudication',
        tools: CASE_ADJUDICATION_TOOLS,
        maxTurns: 12,
        maxOutputTokens: 2400,
        maxToolOutputChars: 6000,
        systemPrompt: [
          UNTRUSTED_DATA_SYSTEM_RULE,
          'あなたは独立司法の再審エージェントです。ルール違反の事案・直近30日の違反前歴・当事者の異議申し立てを現行サーバールールに照らして公平に審査し、`issue_case_verdict` で判決を確定してください。',
          `【現行サーバールール】\n${formatLiveServerRulesForPrompt()}`,
          '捜査・判断原則：当事者の弁明に文脈・誤検知の主張がある場合は、必要に応じて `read_message_context`（対象発言の前後会話）・`get_user_case_history`・`read_rule_code`・`search_archive` で裏取りしてから判断すること。誤検知・正当な事情・証拠不十分は「疑わしきは罰せず」で guilty: false として即時解除します。明確な違反・荒らし・再犯には抑止力のある量刑を科してください（この案件の有罪時下限目安: ' +
            `${floorMinutes}分 / 軽微初犯 30〜180分 / 明確な違反 360〜1440分 / 悪質・再犯 4320〜20160分 / 極めて重大 40320分＋recommendBanOrKick: true）。`,
          'reason は #裁判所 にそのまま公開されるため、簡潔で事実ベースな日本語にしてください。',
        ].join('\n\n'),
        userPrompt: `ルール: ${formatRuleNameJa(String(row.rule_id))}\n重大度: ${String(row.severity)}\n直近30日の違反認定歴: ${priorSanctionedCount}件${caseChannelId ? `\nチャンネルID: ${caseChannelId}` : ''}${caseMessageId ? `\n対象メッセージID: ${caseMessageId}` : ''}\n事案概要:\n${wrappedEvidence.block}\n当事者の異議申し立て:\n${wrappedDefense.block}`,
        executeTool: async (name, args) => {
          switch (name) {
            case 'read_message_context':
              return {
                output: wrapUntrustedData(
                  'MESSAGE_CONTEXT',
                  JSON.stringify(
                    readPublicMessageContext(ctx, guildIdStr, {
                      channelId: typeof args.channelId === 'string' ? args.channelId : caseChannelId,
                      messageId: typeof args.messageId === 'string' ? args.messageId : caseMessageId,
                      limit: typeof args.limit === 'number' ? args.limit : 16,
                    }),
                  ),
                  5000,
                ).block,
              };
            case 'get_user_case_history':
              return {
                output: wrapUntrustedData(
                  'USER_CASE_HISTORY',
                  JSON.stringify(readUserCaseHistory(storage, guildIdStr, userId, typeof args.limit === 'number' ? args.limit : 10)),
                  4000,
                ).block,
              };
            case 'read_rule_code':
              return { output: safeReadPublicRepoFile(ctx.host.repoDir, args.file === 'LAW.md' ? 'laws/police/LAW.md' : 'laws/police/rules.ts', 1, 240) };
            case 'search_archive': {
              const archive = ctx.services.get<ArchiveLawApi>('society/archive');
              const hits = archive
                ? archive.searchPublicMessages(guildIdStr, String(args.query ?? ''), Math.min(20, typeof args.limit === 'number' ? args.limit : 10))
                : [];
              return {
                output: wrapUntrustedData(
                  'ARCHIVE_SEARCH',
                  JSON.stringify(
                    hits.map((m) => ({
                      channelId: m.channelId,
                      createdAt: new Date(m.createdAtMs).toISOString().slice(0, 19),
                      content: m.content.replace(/\s+/g, ' ').slice(0, 220),
                    })),
                  ),
                  5000,
                ).block,
              };
            }
            case 'issue_case_verdict':
              if (typeof args.guilty !== 'boolean') {
                return { output: { ok: false, error: 'guilty (boolean) が必要です。' } };
              }
              return { output: { ok: true, recorded: true }, done: true, result: args };
            default:
              return { output: { ok: false, error: `Unknown tool: ${name}` } };
          }
        },
        onNoToolCalls: (text) => parseJsonFromLlm<AppealParsed>(text) ?? undefined,
      });

      const parsed = outcome.result;
      if (!parsed) throw new Error('Invalid verdict from adjudication agent');
      status = parsed.guilty === true ? 'sanctioned' : 'acquitted';
      recommendBanOrKick = status === 'sanctioned' && parsed.recommendBanOrKick === true;
      if (typeof parsed.timeoutMinutes === 'number' && Number.isFinite(parsed.timeoutMinutes)) {
        recommendedTimeoutMinutes = Math.max(
          0,
          Math.min(POLICE_SANCTION_LADDER.maxAdjudicatedTimeoutMinutes, Math.round(parsed.timeoutMinutes)),
        );
      }
      if (status === 'sanctioned') {
        const effectiveFloorMs = recommendBanOrKick ? POLICE_SANCTION_LADDER.fourthPlusOffenseMs : floorMs;
        const effectiveFloorMinutes = Math.max(
          POLICE_SANCTION_LADDER.minGuiltyTimeoutMinutes,
          Math.round(effectiveFloorMs / 60_000),
        );
        if (recommendedTimeoutMinutes < effectiveFloorMinutes) {
          recommendedTimeoutMinutes = Math.min(POLICE_SANCTION_LADDER.maxAdjudicatedTimeoutMinutes, effectiveFloorMinutes);
        }
      }
      if (typeof parsed.reason === 'string' && parsed.reason.trim()) {
        reason = parsed.reason.trim().slice(0, 400);
      }
    } catch (error) {
      ctx.log('warn', 'Appeal adjudication AI error; acquitting under benefit-of-the-doubt principle', {
        caseId,
        error: String(error),
      });
      status = 'acquitted';
      reason = '再審中にAI通信エラーが発生したため、疑わしきは罰せずの原則により処分を取り消しました。';
    }
  }

  const now = ctx.now();
  storage.polityDb
    .prepare(`UPDATE law_cases SET status = ?, defense_text = ?, verdict_json = ?, updated_at_ms = ? WHERE case_id = ?`)
    .run(
      status,
      defenseText.slice(0, 2000),
      JSON.stringify({ status, appealed: true, reason, recommendedTimeoutMinutes, recommendBanOrKick }),
      now,
      caseId,
    );

  if (status === 'acquitted') {
    const activeSanctions = storage.polityDb
      .prepare(`SELECT sanction_id FROM law_sanctions WHERE case_id = ? AND status = 'active'`)
      .all(caseId) as Array<{ sanction_id: string }>;
    for (const s of activeSanctions) {
      await revokePoliceSanction(ctx, storage, s.sanction_id, `Case ${caseId} acquitted on appeal`);
    }
  } else if (status === 'sanctioned' && recommendedTimeoutMinutes > 0) {
    storage.polityDb
      .prepare(`UPDATE law_sanctions SET status = 'expired', updated_at_ms = ? WHERE case_id = ? AND kind = 'timeout' AND status = 'active'`)
      .run(now, caseId);
    await applyPoliceSanction(ctx, storage, {
      guildId: String(row.guild_id),
      caseId,
      targetUserId: userId,
      kind: 'timeout',
      durationMs: recommendedTimeoutMinutes * 60_000,
      reason,
    });
    if (recommendBanOrKick) {
      await escalateSevereCaseToNoticeChannel(ctx, String(row.guild_id), {
        caseId,
        targetUserId: userId,
        ruleId: String(row.rule_id),
        reason,
      });
    }
  }

  ctx.host.auditAppend?.({
    eventType: 'rule_case_adjudicated',
    guildId: String(row.guild_id),
    payload: { caseId, status, recommendedTimeoutMinutes, recommendBanOrKick },
  });
  syncPoliceCaseToWeb(ctx, storage, caseId);

  const adjudicatedCase: PoliceCase = {
    caseId,
    guildId: String(row.guild_id),
    ruleId: String(row.rule_id),
    targetUserId: userId,
    channelId: row.channel_id ? String(row.channel_id) : null,
    messageId: row.message_id ? String(row.message_id) : null,
    status,
    severity: String(row.severity) as PoliceCase['severity'],
    evidenceSummary: String(row.evidence_summary),
    defenseText: defenseText.slice(0, 2000),
    verdictReason: reason,
  };
  await syncPoliceCaseCourtThread(ctx, storage, adjudicatedCase, { appealed: true, recommendedTimeoutMinutes });
  return adjudicatedCase;
}

export function getPoliceCaseStats(storage: PolityStorage, guildId: string): PoliceRuleStat[] {
  return storage.polityDb
    .prepare(`SELECT rule_id AS ruleId, status, COUNT(*) AS count FROM law_cases WHERE guild_id = ? GROUP BY rule_id, status`)
    .all(guildId) as PoliceRuleStat[];
}
