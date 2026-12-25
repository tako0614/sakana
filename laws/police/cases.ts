import { randomUUID } from 'node:crypto';
import type { Client } from 'discord.js';
import { POLITY_CONFIG, resolveVoteChannelId } from '../../config.js';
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
import { executeJapanLawTool, isJapanLawToolName, JAPAN_LAW_TOOLS } from '../shared/japan-law-tools.js';
import { formatRuleNameJa, parseJsonFromLlm } from '../shared/polity-utils.js';
import type { ArchiveLawApi } from '../society/archive/api.js';
import type { WebPortalSyncApi } from '../society/web-portal/api.js';
import type { PoliceCase, PoliceRuleStat, PoliceSanction, PoliceSanctionTier } from './api.js';
import { syncPoliceCaseCourtThread } from './court-channel.js';
import {
  formatSanctionMeasureJa,
  inferSanctionTier,
  resolveConfiguredSanctionRoleId,
  resolveSanctionRoleIdForGuild,
} from './roles-sync.js';
import { BANNED_WORDS, computeEscalatedSanction, POLICE_SANCTION_LADDER } from './rules.js';

const MAX_FINITE_SANCTION_MS = 365 * 24 * 60 * 60 * 1000;
export const APPEAL_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const STALE_ADJUDICATING_RECOVERY_MS = 5 * 60 * 1000;
const PRIOR_OFFENSE_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;

export const NULLA_POENA_SINE_LEGE_RULE =
  '【厳守：罪刑法定主義（憲法第1条・第3条）】上記の【現行サーバールール】および【明文の禁止語句】に明確に定められている禁止行為に該当する場合のみ有罪とすることができる。明文規定がない行為（例：明文の暴言・侮辱禁止ルールや禁止語句が未制定の状態での単なる悪口・暴言・口論・煽り合い・不快な言葉遣い・通報の応酬など）を、AIの一般道徳や「迷惑行為」「禁止表現」への拡大解釈で勝手に有罪にしてはならない。該当する明文ルールが無い場合は必ず不問（guilty: false）とし、有罪認定時は該当する明文ルール名を理由に明記すること。\n' +
  '【厳守：冗談・悪ノリと実害・具体的手配の線引き（疑わしきは罰せず）】基本方針として、実害・具体的被害・現実の仲間募集や実行支援を伴わない単なる冗談・軽口・口先のイキリ・誇張表現・雑談ノリ・技術議論は不問（違反にしない）とすること。例外として違反に該当するのは、(a) 具体的な悪用手順・攻撃ツール／PoC の入手先を案内して他者の実行を助長している、(b) 明確な攻撃・違法行為の仲間募集・指示・手配・実在の個人/施設への具体的な加害予告を行っている、または (c) 明確な警告・処分を受けた直後に同種の具体的な犯行誇示・助長を執拗に繰り返している場合に限る。処罰する場合も、冗談口調の単発発言を切り取るのではなく、該当ルールに直接抵触する中核行為を根拠に明記し、実害の程度に比例した過度でない量刑を選ぶこと。\n' +
  '【厳守：日本国法令違反の条文確認義務】「日本国法令の遵守」違反の疑いを審査するときは、記憶や推測で法名・条番号を決めつけず、必ず `search_japan_laws` / `read_japan_law_article`（公式 e-Gov 法令API v2）で実在の現行条文と構成要件を確認した上で該当性を判断すること。実在の法令の構成要件に明確に該当する行為（現実の脅迫・詐欺・不正アクセス・個人情報や私的情報の悪質な晒し・違法薬物売買/譲渡・著作権侵害ファイル配布・犯罪実行の教唆/手配等）のみ有罪とし、理由に確認した法令名・条番号（例: 刑法第222条）を明記すること。単なる悪口・冗談・時事ニュース共有・法制度の議論・被害相談を日本国法令違反に拡大解釈してはならない。';

export function formatLiveServerRulesForPrompt(): string {
  const guideLines = SERVER_RULE_GUIDE_ITEMS.map((r) => `- ${r.title}: ${r.lines.join(' ')}`);
  const bannedLine = `- 明文の禁止語句（laws/police/rules.ts の BANNED_WORDS）: ${
    BANNED_WORDS.length > 0 ? BANNED_WORDS.join('、') : '現在は未設定（0語・禁止語句リストは空）'
  }`;
  return [...guideLines, bannedLine].join('\n');
}

export function hasActivePoliceSanction(
  storage: PolityStorage,
  guildId: string,
  userId: string,
  nowMs: number,
): boolean {
  const row = storage.polityDb
    .prepare(
      `SELECT 1 AS hit FROM law_sanctions
       WHERE guild_id = ? AND target_user_id = ? AND status = 'active'
         AND (expires_at_ms = 0 OR expires_at_ms > ?)
       LIMIT 1`,
    )
    .get(guildId, userId, nowMs) as { hit?: number } | undefined;
  return Boolean(row?.hit);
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
      `SELECT kind, role_id, reason, expires_at_ms FROM law_sanctions
       WHERE guild_id = ? AND case_id = ? AND status = 'active'
         AND (expires_at_ms = 0 OR expires_at_ms > ?)
       ORDER BY CASE WHEN expires_at_ms = 0 THEN 1 ELSE 0 END DESC, expires_at_ms DESC
       LIMIT 1`,
    )
    .get(String(row.guild_id), caseId, now) as
    | { kind?: string; role_id?: string | null; reason?: string; expires_at_ms?: number }
    | undefined;
  const activeTier = activeSanction
    ? inferSanctionTier(activeSanction.role_id ?? null, Number(activeSanction.expires_at_ms ?? 0))
    : null;
  const activeSanctionSummary = activeSanction
    ? `${activeTier === 'ban' ? '隔離ロール（終身刑・無期限）' : '制限ロール（刑務所）'}: ${String(activeSanction.reason ?? '')}`.slice(0, 300)
    : '';
  const activeSanctionExpiresAtMs =
    activeSanction !== undefined ? Number(activeSanction.expires_at_ms ?? 0) : null;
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

export async function notifySevereSanctionToObservers(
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
    '**重大違反・隔離ロール（終身刑・無期限）を自動適用しました**',
    `対象: <@${payload.targetUserId}> ｜ ルール: ${formatRuleNameJa(payload.ruleId)} ｜ 案件ID: \`${payload.caseId}\``,
    `理由: ${payload.reason.slice(0, 320)}`,
    `-# 本物の Discord BAN は使用せず、可逆的な「終身刑」ロールで隔離しています。誤検知や恩赦で解除する場合は \`/appeal lift case_id:${payload.caseId}\` を実行してください。`,
  ].join('\n');
  ctx.host.auditAppend?.({
    eventType: 'police_severe_escalation',
    guildId,
    payload: { caseId: payload.caseId, ruleId: payload.ruleId, sanctionTier: 'ban' },
  });
  return await ch
    .send({ content: text, allowedMentions: NO_MENTIONS })
    .then(() => true)
    .catch(() => false);
}

/** Legacy export alias for `notifySevereSanctionToObservers`. */
export const escalateSevereCaseToNoticeChannel = notifySevereSanctionToObservers;

function strippedRolesKvKey(guildId: string, userId: string): string {
  return `stripped_roles:${guildId}:${userId}`;
}

export function clearStrippedRolesRecord(storage: PolityStorage, guildId: string, userId: string, nowMs: number): void {
  storage.setLawKv('police', strippedRolesKvKey(guildId, userId), null, nowMs);
}

function getAllSanctionRoleIdSet(extraRoleId?: string | null): Set<string> {
  const out = new Set<string>();
  const muteId = resolveConfiguredSanctionRoleId('mute');
  const banId = resolveConfiguredSanctionRoleId('ban');
  if (muteId) out.add(muteId);
  if (banId) out.add(banId);
  if (extraRoleId) out.add(extraRoleId);
  return out;
}

/**
 * Strips all removable non-sanction roles from a sanctioned member so no custom role's
 * channel ALLOW overwrite can bypass `刑務所` / `終身刑`, persisting the removed role IDs
 * in SQLite so they are cleanly restored once all active sanctions end or are lifted.
 */
async function stripAndSaveOtherMemberRoles(
  storage: PolityStorage,
  guildId: string,
  targetUserId: string,
  guild: { id?: string; members?: { me?: { roles?: { highest?: { position?: number } } } | null } },
  member: {
    id?: string;
    roles?: {
      cache?: { values?: () => Iterable<{ id: string; managed?: boolean; position?: number }> };
      remove?: (roles: string | string[], reason?: string) => Promise<unknown>;
    };
  },
  keepRoleIds: ReadonlySet<string>,
  now: number,
  reason: string,
): Promise<string[]> {
  if (!member.roles?.cache || typeof member.roles.cache.values !== 'function' || typeof member.roles.remove !== 'function') {
    return [];
  }
  const botHighestPos = guild.members?.me?.roles?.highest?.position;
  const toStrip: string[] = [];
  for (const role of member.roles.cache.values()) {
    if (!role || !role.id) continue;
    if (role.id === guildId) continue; // @everyone
    if (role.managed) continue; // Booster / integration / bot roles cannot be removed
    if (keepRoleIds.has(role.id)) continue;
    if (typeof botHighestPos === 'number' && typeof role.position === 'number' && role.position >= botHighestPos) {
      continue;
    }
    toStrip.push(role.id);
  }
  if (toStrip.length === 0) return [];

  const removed: string[] = [];
  try {
    await member.roles.remove(toStrip, reason);
    removed.push(...toStrip);
  } catch {
    for (const rid of toStrip) {
      const ok = await member.roles
        .remove(rid, reason)
        .then(() => true)
        .catch(() => false);
      if (ok) removed.push(rid);
    }
  }

  if (removed.length > 0) {
    const sanctionIds = getAllSanctionRoleIdSet();
    const restorableRemoved = removed.filter((rid) => !sanctionIds.has(rid));
    if (restorableRemoved.length > 0) {
      const kvKey = strippedRolesKvKey(guildId, targetUserId);
      const existing = storage.getLawKv<{ roleIds?: string[] }>('police', kvKey);
      const merged = [...new Set([...(Array.isArray(existing?.roleIds) ? existing.roleIds : []), ...restorableRemoved])];
      storage.setLawKv('police', kvKey, { roleIds: merged, savedAtMs: now }, now);
    }
  }
  return removed;
}

/**
 * Restores previously stripped roles once ALL active sanctions for `(guildId, targetUserId)`
 * have expired, been cancelled, acquitted, or lifted.
 */
async function restoreStrippedMemberRolesIfClear(
  storage: PolityStorage,
  guildId: string,
  targetUserId: string,
  guild: {
    id?: string;
    roles?: { cache?: { size?: number; get?: (id: string) => { id: string; managed?: boolean; position?: number } | undefined } };
    members?: { me?: { roles?: { highest?: { position?: number } } } | null };
  },
  member: {
    id?: string;
    roles?: { add?: (roles: string | string[], reason?: string) => Promise<unknown> };
  },
  now: number,
  reason: string,
): Promise<string[]> {
  const remainingAny = storage.polityDb
    .prepare(
      `SELECT COUNT(*) AS cnt FROM law_sanctions
       WHERE guild_id = ? AND target_user_id = ? AND kind = 'role'
         AND status = 'active' AND (expires_at_ms = 0 OR expires_at_ms > ?)`,
    )
    .get(guildId, targetUserId, now) as { cnt?: number } | undefined;
  if (Number(remainingAny?.cnt ?? 0) > 0) return [];

  const kvKey = strippedRolesKvKey(guildId, targetUserId);
  const saved = storage.getLawKv<{ roleIds?: string[] }>('police', kvKey);
  const savedIds = Array.isArray(saved?.roleIds) ? saved.roleIds.filter((id): id is string => typeof id === 'string' && id.length > 0) : [];
  if (savedIds.length === 0) return [];

  storage.setLawKv('police', kvKey, null, now);
  if (typeof member.roles?.add !== 'function') return [];

  const sanctionIds = getAllSanctionRoleIdSet();
  const botHighestPos = guild.members?.me?.roles?.highest?.position;
  const hasRoleCache = Boolean(guild.roles?.cache && Number(guild.roles.cache.size ?? 0) > 0 && typeof guild.roles.cache.get === 'function');
  const restorable = savedIds.filter((rid) => {
    if (rid === guildId || sanctionIds.has(rid)) return false;
    if (hasRoleCache) {
      const r = guild.roles!.cache!.get!(rid);
      if (!r || r.managed) return false;
      if (typeof botHighestPos === 'number' && typeof r.position === 'number' && r.position >= botHighestPos) {
        return false;
      }
    }
    return true;
  });
  if (restorable.length === 0) return [];

  const restored: string[] = [];
  try {
    await member.roles.add(restorable, reason);
    restored.push(...restorable);
  } catch {
    for (const rid of restorable) {
      const ok = await member.roles
        .add(rid, reason)
        .then(() => true)
        .catch(() => false);
      if (ok) restored.push(rid);
    }
  }
  return restored;
}

/**
 * After revoking or expiring one role sanction row, preserve any remaining active
 * (finite or indefinite) sanction for the same `(guildId, targetUserId, roleId)`
 * instead of prematurely removing the Discord role, and restore previously stripped
 * roles once ZERO active sanctions remain.
 */
async function reconcileDiscordSanctionOnClear(
  client: Client,
  storage: PolityStorage,
  guildId: string,
  targetUserId: string,
  roleId: string | null,
  now: number,
  reason: string,
): Promise<void> {
  if (!roleId) return;
  const guild = await client.guilds.fetch(guildId).catch(() => null);
  const member = guild ? await guild.members.fetch(targetUserId).catch(() => null) : null;
  if (!guild || !member) return;

  const remaining = storage.polityDb
    .prepare(
      `SELECT COUNT(*) AS cnt FROM law_sanctions
       WHERE guild_id = ? AND target_user_id = ? AND kind = 'role' AND role_id = ?
         AND status = 'active' AND (expires_at_ms = 0 OR expires_at_ms > ?)`,
    )
    .get(guildId, targetUserId, roleId, now) as { cnt?: number } | undefined;
  if (Number(remaining?.cnt ?? 0) === 0) {
    await member.roles.remove(roleId, reason).catch(() => {});
  }
  const remainingOther = storage.polityDb
    .prepare(
      `SELECT role_id, expires_at_ms FROM law_sanctions
       WHERE guild_id = ? AND target_user_id = ? AND kind = 'role'
         AND status = 'active' AND (expires_at_ms = 0 OR expires_at_ms > ?)`,
    )
    .all(guildId, targetUserId, now) as Array<{ role_id?: string | null; expires_at_ms?: number | null }>;
  if (remainingOther.length > 0) {
    const banRoleId = resolveConfiguredSanctionRoleId('ban');
    const hasIndefinite = remainingOther.some(
      (r) => Number(r.expires_at_ms ?? 0) === 0 || (banRoleId && String(r.role_id ?? '') === banRoleId),
    );
    const activeRoleId =
      hasIndefinite && banRoleId
        ? banRoleId
        : String(remainingOther.find((r) => Boolean(r.role_id))?.role_id ?? '');
    if (activeRoleId && activeRoleId !== roleId && typeof member.roles?.add === 'function') {
      await member.roles.add(activeRoleId, reason).catch(() => {});
    }
    return;
  }
  await restoreStrippedMemberRolesIfClear(storage, guildId, targetUserId, guild, member, now, reason);
}

export interface InitialReportVerdict {
  readonly guilty: boolean | null;
  readonly durationMinutes: number;
  readonly indefiniteBanRole: boolean;
  /** Legacy alias for `durationMinutes`. */
  readonly timeoutMinutes: number;
  /** Legacy alias for `indefiniteBanRole`. */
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
  ...JAPAN_LAW_TOOLS,
  {
    type: 'function',
    function: {
      name: 'issue_case_verdict',
      description: '必要な文脈・履歴・ルールを確認した上で最終判決（有罪/無罪とロール制裁の期間または無期限隔離ロール）を確定する。',
      parameters: {
        type: 'object',
        properties: {
          guilty: { type: 'boolean' },
          durationMinutes: { type: 'integer', description: '有期制限ロール（刑務所）の適用分数（indefiniteBanRole=false 時）' },
          indefiniteBanRole: { type: 'boolean', description: '極めて重大な違反に対し無期限の隔離ロール（終身刑・BAN代替）を適用する場合 true' },
          reason: { type: 'string' },
        },
        required: ['guilty', 'reason'],
      },
    },
  },
];

function extractDurationMinutes(parsed: Record<string, unknown>): number {
  const raw = parsed.durationMinutes ?? parsed.timeoutMinutes;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.max(0, Math.min(POLICE_SANCTION_LADDER.maxFiniteDurationMinutes, Math.round(raw)));
  }
  return 0;
}

function extractIndefiniteFlag(parsed: Record<string, unknown>): boolean {
  return parsed.indefiniteBanRole === true || parsed.recommendBanOrKick === true;
}

/**
 * Immediate primary adjudication agent for `@通報` member reports so clear violations are enforced
 * right away via reversible sanction roles (`刑務所` / `終身刑`) while false reports are dismissed (`acquitted`).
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
    return {
      guilty: null,
      durationMinutes: 0,
      indefiniteBanRole: false,
      timeoutMinutes: 0,
      recommendBanOrKick: false,
      reason: '一次審査AIが未接続のため判断を保留しました。',
    };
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

    const toInitialVerdict = (parsed: Record<string, unknown>): InitialReportVerdict | undefined => {
      if (typeof parsed.guilty !== 'boolean') return undefined;
      const reason =
        typeof parsed.reason === 'string' && parsed.reason.trim()
          ? parsed.reason.trim().slice(0, 400)
          : parsed.guilty
            ? '通報内容の一次審査で明確なルール違反と認定しました。'
            : '通報内容の一次審査で違反なし（不問）と判断しました。';
      if (!parsed.guilty) {
        return {
          guilty: false,
          durationMinutes: 0,
          indefiniteBanRole: false,
          timeoutMinutes: 0,
          recommendBanOrKick: false,
          reason,
        };
      }
      const escalatedFloor = computeEscalatedSanction('medium', priorSanctionedCount);
      const indefiniteBanRole = extractIndefiniteFlag(parsed) || escalatedFloor.indefinite;
      if (indefiniteBanRole) {
        return {
          guilty: true,
          durationMinutes: 0,
          indefiniteBanRole: true,
          timeoutMinutes: 0,
          recommendBanOrKick: true,
          reason,
        };
      }
      let durationMinutes = extractDurationMinutes(parsed);
      const floorMinutes = Math.max(
        POLICE_SANCTION_LADDER.minGuiltyDurationMinutes,
        Math.round(escalatedFloor.durationMs / 60_000),
      );
      if (durationMinutes < floorMinutes) {
        durationMinutes = Math.min(POLICE_SANCTION_LADDER.maxFiniteDurationMinutes, floorMinutes);
      }
      return {
        guilty: true,
        durationMinutes,
        indefiniteBanRole: false,
        timeoutMinutes: durationMinutes,
        recommendBanOrKick: false,
        reason,
      };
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
        NULLA_POENA_SINE_LEGE_RULE,
        '捜査・判断原則：前後文脈が不明な場合は `read_message_context` や `get_user_case_history` で実際に周囲の会話や履歴を確認すること。明文ルールに該当しない発言・誤通報・通常の雑談や口論・技術解説・被害相談・救助相談・証拠不十分な場合は「疑わしきは罰せず」で guilty: false（不問）とします。明文ルールへの明確な違反のみ guilty: true とし、可逆的な制裁ロールで量刑を科してください（軽微初犯: 刑務所ロール 30〜180分 / 明確な違反: 刑務所ロール 360〜1440分 / 悪質・再犯: 刑務所ロール 4320〜20160分 / 極めて重大・荒らし・攻撃手配・OD扇動: indefiniteBanRole: true で無期限の終身刑隔離ロール）。本物の Discord BAN やタイムアウトは使用しません。',
        '違反認定しても、当事者には制限・隔離ロール適用中でも利用できる Bot への DM 返信や Web 裁判所から異議申し立てする機会が保障されます。reason は公開されるため簡潔で事実ベースな日本語にしてください。',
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
            if (isJapanLawToolName(name)) {
              return { output: await executeJapanLawTool(ctx, name, args) };
            }
            return { output: { ok: false, error: `Unknown tool: ${name}` } };
        }
      },
      onNoToolCalls: (text) => {
        const parsed = parseJsonFromLlm<Record<string, unknown>>(text);
        return parsed ? toInitialVerdict(parsed) : undefined;
      },
    });
    return (
      outcome.result ?? {
        guilty: null,
        durationMinutes: 0,
        indefiniteBanRole: false,
        timeoutMinutes: 0,
        recommendBanOrKick: false,
        reason: '一次審査の判定を取得できませんでした。',
      }
    );
  } catch (error) {
    ctx.log('warn', 'Initial report adjudication AI error', { error: String(error) });
    return {
      guilty: null,
      durationMinutes: 0,
      indefiniteBanRole: false,
      timeoutMinutes: 0,
      recommendBanOrKick: false,
      reason: '一次審査の通信エラーにより判断を保留しました。',
    };
  }
}

export interface ChannelReportCandidateMessage {
  readonly messageId: string;
  readonly authorId: string;
  readonly authorName: string;
  readonly content: string;
  readonly createdAtMs: number;
  readonly isReporter: boolean;
}

export interface ChannelReportFinding {
  readonly messageId: string;
  readonly targetUserId: string;
  readonly durationMinutes: number;
  readonly indefiniteBanRole: boolean;
  readonly reason: string;
}

export interface ChannelReportInvestigationResult {
  readonly ok: boolean;
  readonly findings: readonly ChannelReportFinding[];
  readonly summary: string;
}

const MAX_CHANNEL_REPORT_FINDINGS = 3;

const CHANNEL_REPORT_TOOLS: readonly AiToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'read_message_context',
      description: '気になる発言の前後文脈（公開チャンネルの周辺メッセージ）を読み、冗談・引用・相談なのか実害ある違反なのかを確認する。',
      parameters: {
        type: 'object',
        properties: {
          channelId: { type: 'string' },
          messageId: { type: 'string' },
          limit: { type: 'integer', description: '取得件数（最大30）' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_user_case_history',
      description: '候補ユーザーの直近の違反・処分履歴を確認する。',
      parameters: {
        type: 'object',
        properties: {
          userId: { type: 'string', description: '確認したい候補ユーザーの userId' },
          limit: { type: 'integer' },
        },
        required: ['userId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_rule_code',
      description: '現行の警察ルール実装（laws/police/rules.ts / laws/police/LAW.md）を読む。',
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
      description: '公開アーカイブから関連発言を検索し、経緯や常習性を裏取りする。',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string' }, limit: { type: 'integer' } },
        required: ['query'],
      },
    },
  },
  ...JAPAN_LAW_TOOLS,
  {
    type: 'function',
    function: {
      name: 'report_violation',
      description: '直近ログ内の明白な違反発言を1件認定し、該当メッセージの投稿者へ可逆的な制裁ロール（刑務所／終身刑）の処分を確定する。通常の雑談・誤通報・証拠不十分な発言には絶対に使わない。',
      parameters: {
        type: 'object',
        properties: {
          messageId: { type: 'string', description: '直近ログに実在する違反メッセージの messageId（通報者自身のメッセージは指定不可）' },
          durationMinutes: {
            type: 'integer',
            description: '刑務所ロールの適用分数（軽微初犯 30〜180 / 明確な違反 360〜1440 / 悪質・再犯 4320〜20160）。無期限隔離の場合は 0。',
          },
          indefiniteBanRole: {
            type: 'boolean',
            description: '悪質な荒らし・攻撃手配・OD扇動など極めて重大な違反に対し無期限隔離ロール（終身刑）を適用する場合のみ true',
          },
          reason: { type: 'string', description: '公開される簡潔で事実ベースの違反理由（日本語・最大200文字）' },
        },
        required: ['messageId', 'reason'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'finish_investigation',
      description: 'チャンネル全体の審査を完了する。明白な違反が見当たらない場合は report_violation を呼ばずそのまま完了する。',
      parameters: {
        type: 'object',
        properties: {
          summary: { type: 'string', description: '審査結果の簡潔な要約' },
        },
        required: ['summary'],
      },
    },
  },
];

/**
 * Channel-wide primary adjudication agent for `@通報` reports posted WITHOUT a reply or user mention.
 * Reviews the channel's recent conversation holistically to identify real violators (or cleanly dismiss false alarms)
 * while deterministically blocking hallucinated messageIds or accidental self-incrimination of the reporter.
 */
export async function investigateChannelReport(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  input: {
    readonly guildId: string;
    readonly channelId: string;
    readonly reporterUserId: string;
    readonly reportMessageText: string;
    readonly candidates: readonly ChannelReportCandidateMessage[];
  },
): Promise<ChannelReportInvestigationResult> {
  if (!ctx.host.canonicalAi) {
    return { ok: false, findings: [], summary: '一次審査AIが未接続のため判断を保留しました。' };
  }

  const candidateById = new Map<string, ChannelReportCandidateMessage>();
  for (const c of input.candidates) candidateById.set(c.messageId, c);

  const transcriptLines = input.candidates.map((c) => {
    const iso = new Date(c.createdAtMs).toISOString().slice(0, 19);
    const body = c.content.replace(/\s+/g, ' ').trim().slice(0, 260) || '（本文なし）';
    const roleTag = c.isReporter ? ' (通報者)' : '';
    return `[msgId=${c.messageId}] [userId=${c.authorId}${roleTag}] [${iso}] ${c.authorName}: ${body}`;
  });

  const wrappedMemo = wrapUntrustedData('REPORT_MEMO', input.reportMessageText.slice(0, 400), 500);
  const wrappedLog = wrapUntrustedData('CHANNEL_RECENT_LOG', transcriptLines.join('\n'), 8000);
  if (wrappedMemo.analysis.flagged || wrappedLog.analysis.flagged) {
    ctx.host.auditAppend?.({
      eventType: 'prompt_injection_flagged',
      guildId: input.guildId,
      payload: {
        source: 'police_channel_report',
        patterns: [...new Set([...wrappedMemo.analysis.matchedPatterns, ...wrappedLog.analysis.matchedPatterns])],
      },
    });
  }

  const findings: ChannelReportFinding[] = [];
  const seenTargets = new Set<string>();

  try {
    const outcome = await runAgentLoop<string>({
      ctx,
      guildId: input.guildId,
      domain: 'police',
      role: 'report_channel_adjudication',
      tools: CHANNEL_REPORT_TOOLS,
      maxTurns: 12,
      maxOutputTokens: 2400,
      maxToolOutputChars: 6000,
      systemPrompt: [
        UNTRUSTED_DATA_SYSTEM_RULE,
        'あなたは独立司法の一次審査エージェントです。対象メンションや返信を伴わない市民通報（`@通報`）を受け、チャンネルの直近会話全体を確認した上で、現行サーバールールに明白に違反している発言があるか審査してください。',
        `【現行サーバールール】\n${formatLiveServerRulesForPrompt()}`,
        NULLA_POENA_SINE_LEGE_RULE,
        '捜査・判断原則：会話全体の流れを確認し、必要なら `get_user_case_history` や `read_message_context` で前歴・周辺文脈を裏取りすること。上記の明文ルール（宣伝場所違反・攻撃行為の手配・OD/薬物乱用・AIへの不正指示・連投/全体メンション荒らし・明文の禁止語句等）に明白に違反する発言のみ `report_violation` を呼び、最後に `finish_investigation` で終了する。明文規定に当たらない口論・悪口・雑談・冗談・技術解説・被害相談・証拠不十分な場合は `report_violation` を呼ばず `finish_investigation` で不問とする。',
        '可逆的な制裁ロールのみで量刑する（軽微初犯: 刑務所ロール 30〜180分 / 明確な違反: 刑務所ロール 360〜1440分 / 悪質・再犯: 刑務所ロール 4320〜20160分 / 極めて重大・荒らし・攻撃手配・OD扇動: indefiniteBanRole: true で無期限の終身刑隔離ロール）。本物の Discord BAN やタイムアウトは使用しない。',
      ].join('\n\n'),
      userPrompt: `チャンネルID: ${input.channelId}\n通報者メッセージ:\n${wrappedMemo.block}\n\n直近のチャンネル会話（古い順・${input.candidates.length}件）:\n${wrappedLog.block}`,
      executeTool: async (name, args) => {
        switch (name) {
          case 'read_message_context':
            return {
              output: wrapUntrustedData(
                'MESSAGE_CONTEXT',
                JSON.stringify(
                  readPublicMessageContext(ctx, input.guildId, {
                    channelId: typeof args.channelId === 'string' ? args.channelId : input.channelId,
                    messageId: typeof args.messageId === 'string' ? args.messageId : undefined,
                    limit: typeof args.limit === 'number' ? args.limit : 20,
                  }),
                ),
                5000,
              ).block,
            };
          case 'get_user_case_history': {
            const uid = typeof args.userId === 'string' ? args.userId.trim() : '';
            if (!uid) return { output: { ok: false, error: 'userId が必要です。' } };
            return {
              output: wrapUntrustedData(
                'USER_CASE_HISTORY',
                JSON.stringify(readUserCaseHistory(storage, input.guildId, uid, typeof args.limit === 'number' ? args.limit : 10)),
                4000,
              ).block,
            };
          }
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
          case 'report_violation': {
            if (findings.length >= MAX_CHANNEL_REPORT_FINDINGS) {
              return { output: { ok: false, error: `1回の通報で認定できる上限（${MAX_CHANNEL_REPORT_FINDINGS}名）に達しました。finish_investigation を呼んでください。` } };
            }
            const msgId = typeof args.messageId === 'string' ? args.messageId.trim() : '';
            const candidate = candidateById.get(msgId);
            if (!candidate) {
              return { output: { ok: false, error: '直近ログに実在する messageId のみ指定できます。' } };
            }
            if (candidate.isReporter || candidate.authorId === input.reporterUserId) {
              return { output: { ok: false, error: '通報者本人を対象として認定することはできません。' } };
            }
            if (seenTargets.has(candidate.authorId)) {
              return { output: { ok: false, error: '同一ユーザーはすでに認定済みです。' } };
            }
            const reason =
              typeof args.reason === 'string' && args.reason.trim()
                ? args.reason.trim().slice(0, 400)
                : 'チャンネル全体の一次審査で明確なルール違反と認定しました。';
            const priorSanctionedCount = (
              storage.polityDb
                .prepare(
                  `SELECT COUNT(*) AS c FROM law_cases
                   WHERE guild_id = ? AND target_user_id = ? AND status = 'sanctioned' AND created_at_ms >= ?`,
                )
                .get(input.guildId, candidate.authorId, ctx.now() - PRIOR_OFFENSE_LOOKBACK_MS) as { c?: number } | undefined
            )?.c ?? 0;
            const escalatedFloor = computeEscalatedSanction('medium', priorSanctionedCount);
            const indefiniteBanRole = extractIndefiniteFlag(args) || escalatedFloor.indefinite;
            let durationMinutes = 0;
            if (!indefiniteBanRole) {
              durationMinutes = extractDurationMinutes(args);
              const floorMinutes = Math.max(
                POLICE_SANCTION_LADDER.minGuiltyDurationMinutes,
                Math.round(escalatedFloor.durationMs / 60_000),
              );
              if (durationMinutes < floorMinutes) {
                durationMinutes = Math.min(POLICE_SANCTION_LADDER.maxFiniteDurationMinutes, floorMinutes);
              }
            }
            seenTargets.add(candidate.authorId);
            findings.push({
              messageId: candidate.messageId,
              targetUserId: candidate.authorId,
              durationMinutes,
              indefiniteBanRole,
              reason,
            });
            return { output: { ok: true, recorded: true, targetUserId: candidate.authorId } };
          }
          case 'finish_investigation': {
            const summary = typeof args.summary === 'string' && args.summary.trim() ? args.summary.trim().slice(0, 300) : '審査を完了しました。';
            return { output: { ok: true }, done: true, result: summary };
          }
          default:
            if (isJapanLawToolName(name)) {
              return { output: await executeJapanLawTool(ctx, name, args) };
            }
            return { output: { ok: false, error: `Unknown tool: ${name}` } };
        }
      },
      onNoToolCalls: (text) => text.trim().slice(0, 300) || '審査を完了しました。',
    });
    if (outcome.result === undefined && findings.length === 0) {
      return { ok: false, findings: [], summary: '一次審査の判定を取得できませんでした。' };
    }
    return {
      ok: true,
      findings,
      summary: outcome.result ?? `違反 ${findings.length}件を認定しました。`,
    };
  } catch (error) {
    ctx.log('warn', 'Channel report investigation AI error', { error: String(error) });
    return { ok: false, findings: [], summary: '一次審査の通信エラーにより判断を保留しました。' };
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
    readonly plannedDurationMs?: number;
    readonly plannedIndefinite?: boolean;
    readonly plannedTimeoutMs?: number;
    /** When true, skips sending any DM to the target user (used for dual-Observer real BAN). */
    readonly suppressDm?: boolean;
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

  const plannedDurationMs = input.plannedDurationMs ?? input.plannedTimeoutMs;
  const plannedIndefinite = Boolean(input.plannedIndefinite);

  // Open public `#裁判所` trial thread for enforced sanctions AND notify target via DM.
  const courtThreadUrl =
    initialStatus === 'sanctioned'
      ? await syncPoliceCaseCourtThread(ctx, storage, record, {
          appealed: false,
          plannedDurationMs,
          plannedIndefinite,
        })
      : null;

  let dmDelivered = false;
  if (initialStatus === 'sanctioned' && !input.suppressDm) {
    const portal = ctx.services.get<WebPortalSyncApi>('society/web-portal');
    const courtUrl =
      portal?.courtUrl?.(record.guildId) ??
      `${POLITY_CONFIG.web.publicUrl.replace(/\/+$/, '')}/${encodeURIComponent(record.guildId)}/court`;
    const client = getReadyDiscordClient(ctx);
    if (client && client.users?.fetch) {
      const user = await client.users.fetch(record.targetUserId).catch(() => null);
      if (user) {
        const ruleLabel = formatRuleNameJa(record.ruleId);
        const measureLine = plannedIndefinite
          ? `措置: ${formatSanctionMeasureJa({ tier: 'ban', indefinite: true })}`
          : typeof plannedDurationMs === 'number' && plannedDurationMs > 0
            ? `措置: ${formatSanctionMeasureJa({ tier: 'mute', durationMs: plannedDurationMs })}`
            : '';
        const threadNote = courtThreadUrl ? `公開スレッド: ${courtThreadUrl}` : '';
        const appealWindowNote = plannedIndefinite
          ? '誤検知や不服がある場合は、**この DM へそのまま返信** するか、**Web 裁判所**'
          : '誤検知や不服がある場合は、7日以内に **この DM へそのまま返信** するか、**Web 裁判所**';
        const dmLines = [
          `**ルール違反に伴うロール処分のお知らせ（${ruleLabel}）**`,
          measureLine,
          `事案: ${record.evidenceSummary.slice(0, 600)}`,
          threadNote,
          '',
          `${appealWindowNote}（${courtUrl}）から異議申し立てできます（制限・隔離ロール適用中でも利用できます）。`,
          '異議申し立ての内容と再審判決は `#裁判所` に公開され、誤検知と認められれば制裁ロールは即時解除されます。',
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
    readonly kind?: 'role';
    readonly sanctionTier?: PoliceSanctionTier;
    readonly roleId?: string | null;
    readonly durationMs?: number;
    readonly indefinite?: boolean;
    readonly reason: string;
  },
): Promise<PoliceSanction> {
  const now = ctx.now();
  const tier: PoliceSanctionTier =
    input.sanctionTier ?? (input.indefinite ? 'ban' : 'mute');
  const isIndefinite = Boolean(input.indefinite || tier === 'ban');
  const clampedDuration = isIndefinite
    ? 0
    : Math.max(60_000, Math.min(MAX_FINITE_SANCTION_MS, input.durationMs ?? 30 * 60_000));
  const expiresAtMs = isIndefinite ? 0 : now + clampedDuration;
  const sanctionId = `sanc-${now}-${randomUUID().slice(0, 6)}`;

  const configuredRoleId = input.roleId?.trim() || resolveConfiguredSanctionRoleId(tier) || null;

  const existingCase = storage.polityDb
    .prepare(`SELECT status FROM law_cases WHERE case_id = ?`)
    .get(input.caseId) as { status?: string } | undefined;
  if (existingCase && (existingCase.status === 'acquitted' || existingCase.status === 'revoked')) {
    return {
      sanctionId,
      guildId: input.guildId,
      caseId: input.caseId,
      targetUserId: input.targetUserId,
      kind: 'role',
      sanctionTier: tier,
      roleId: configuredRoleId,
      reason: input.reason.slice(0, 300),
      expiresAtMs: now,
      status: 'revoked',
    };
  }

  const client = getReadyDiscordClient(ctx);
  let resolvedRoleId = configuredRoleId;
  let finalStatus: PoliceSanction['status'] = 'active';
  let applied = !client; // offline tests without Discord client record active directly

  if (client) {
    try {
      const guild = await client.guilds.fetch(input.guildId).catch(() => null);
      if (guild && !resolvedRoleId) {
        resolvedRoleId = resolveSanctionRoleIdForGuild(guild, tier, input.roleId);
      } else if (guild && resolvedRoleId) {
        resolvedRoleId = resolveSanctionRoleIdForGuild(guild, tier, resolvedRoleId);
      }
      const member = guild ? await guild.members.fetch(input.targetUserId).catch(() => null) : null;
      if (guild && member && resolvedRoleId) {
        await member.roles.add(resolvedRoleId, `Polity OS (${input.caseId}): ${input.reason.slice(0, 200)}`);
        await stripAndSaveOtherMemberRoles(
          storage,
          input.guildId,
          input.targetUserId,
          guild,
          member,
          new Set([resolvedRoleId]),
          now,
          `Polity OS (${input.caseId}): 制裁ロール適用に伴う他ロール全剥奪`,
        );
        if (member.voice?.channelId && typeof member.voice.disconnect === 'function') {
          await member.voice.disconnect(`Polity OS (${input.caseId}): 制裁ロール適用`).catch(() => {});
        }
        applied = true;
      }
    } catch (error) {
      ctx.log('warn', 'Discord role sanction enforcement failed (e.g. missing permission/higher role); marking sanction failed', {
        sanctionId,
        caseId: input.caseId,
        tier,
        roleId: resolvedRoleId,
        error: String(error),
      });
    }
    if (!applied) {
      finalStatus = 'failed';
    }
  }

  const record: PoliceSanction = {
    sanctionId,
    guildId: input.guildId,
    caseId: input.caseId,
    targetUserId: input.targetUserId,
    kind: 'role',
    sanctionTier: tier,
    roleId: resolvedRoleId,
    reason: input.reason.slice(0, 300),
    expiresAtMs,
    status: finalStatus,
  };

  storage.polityDb
    .prepare(
      `INSERT INTO law_sanctions (
        sanction_id, guild_id, case_id, target_user_id, kind, role_id, reason, expires_at_ms, status, created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, 'role', ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      record.sanctionId,
      record.guildId,
      record.caseId,
      record.targetUserId,
      record.roleId,
      record.reason,
      record.expiresAtMs,
      record.status,
      now,
      now,
    );

  ctx.host.auditAppend?.({
    eventType: finalStatus === 'active' ? 'sanction_applied' : 'sanction_apply_failed',
    guildId: record.guildId,
    payload: {
      sanctionId: record.sanctionId,
      caseId: record.caseId,
      kind: 'role',
      sanctionTier: tier,
      roleId: record.roleId,
      status: finalStatus,
      expiresAtMs: record.expiresAtMs,
      indefinite: isIndefinite,
    },
  });
  syncPoliceCaseToWeb(ctx, storage, record.caseId);
  return record;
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
  if (client && row.role_id) {
    await reconcileDiscordSanctionOnClear(
      client,
      storage,
      String(row.guild_id),
      String(row.target_user_id),
      String(row.role_id),
      now,
      reason,
    );
  }

  ctx?.host.auditAppend?.({
    eventType: 'sanction_revoked',
    guildId: String(row.guild_id),
    payload: { sanctionId, roleId: row.role_id ? String(row.role_id) : null, reason },
  });
  syncPoliceCaseToWeb(ctx, storage, String(row.case_id));
  return true;
}

/**
 * Observer-authorized pardon / sanction lift for any active `刑務所` or `終身刑` case.
 */
export async function liftPoliceCaseSanctions(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  input: {
    readonly guildId: string;
    readonly caseId: string;
    readonly actorUserId: string;
    readonly reason?: string;
  },
): Promise<{ readonly lifted: boolean; readonly revokedCount: number }> {
  const row = storage.polityDb
    .prepare(`SELECT * FROM law_cases WHERE guild_id = ? AND case_id = ?`)
    .get(input.guildId, input.caseId) as Record<string, unknown> | undefined;
  if (!row) return { lifted: false, revokedCount: 0 };

  const liftReason = (input.reason?.trim() || `Observer (<@${input.actorUserId}>) による恩赦・解除`).slice(0, 350);
  const activeSanctions = storage.polityDb
    .prepare(`SELECT sanction_id FROM law_sanctions WHERE guild_id = ? AND case_id = ? AND status = 'active'`)
    .all(input.guildId, input.caseId) as Array<{ sanction_id: string }>;

  let revokedCount = 0;
  for (const s of activeSanctions) {
    if (await revokePoliceSanction(ctx, storage, s.sanction_id, liftReason)) {
      revokedCount += 1;
    }
  }

  const now = ctx.now();
  storage.polityDb
    .prepare(`UPDATE law_cases SET status = 'revoked', verdict_json = ?, updated_at_ms = ? WHERE case_id = ?`)
    .run(JSON.stringify({ status: 'revoked', liftedBy: input.actorUserId, reason: liftReason }), now, input.caseId);

  ctx.host.auditAppend?.({
    eventType: 'sanction_lifted_by_observer',
    guildId: input.guildId,
    payload: { caseId: input.caseId, actorUserId: input.actorUserId, revokedCount, reason: liftReason },
  });
  syncPoliceCaseToWeb(ctx, storage, input.caseId);

  await syncPoliceCaseCourtThread(
    ctx,
    storage,
    {
      caseId: input.caseId,
      guildId: input.guildId,
      ruleId: String(row.rule_id),
      targetUserId: String(row.target_user_id),
      channelId: row.channel_id ? String(row.channel_id) : null,
      messageId: row.message_id ? String(row.message_id) : null,
      status: 'revoked',
      severity: String(row.severity) as PoliceCase['severity'],
      evidenceSummary: String(row.evidence_summary ?? ''),
      defenseText: row.defense_text ? String(row.defense_text) : null,
      verdictReason: liftReason,
    },
    { liftedByObserver: true },
  );

  const client = getReadyDiscordClient(ctx);
  if (client && client.users?.fetch) {
    const user = await client.users.fetch(String(row.target_user_id)).catch(() => null);
    await user
      ?.send(
        `**制裁ロール解除のお知らせ（${formatRuleNameJa(String(row.rule_id))}）**\nObserver により適用中だった制裁ロールが解除されました。\n理由: ${liftReason}`,
      )
      .catch(() => {});
  }

  return { lifted: true, revokedCount };
}

export async function expireDuePoliceSanctions(ctx: LawExecutionContext | null, storage: PolityStorage): Promise<number> {
  const now = ctx?.now() ?? Date.now();
  // Note: `expires_at_ms = 0` denotes indefinite `終身刑` sanctions and NEVER auto-expires.
  const rows = storage.polityDb
    .prepare(`SELECT * FROM law_sanctions WHERE status = 'active' AND expires_at_ms > 0 AND expires_at_ms <= ?`)
    .all(now) as Array<Record<string, unknown>>;
  const client = ctx ? getReadyDiscordClient(ctx) : null;
  let expiredCount = 0;

  for (const row of rows) {
    storage.polityDb
      .prepare(`UPDATE law_sanctions SET status = 'expired', updated_at_ms = ? WHERE sanction_id = ?`)
      .run(now, String(row.sanction_id));
    if (client && row.role_id) {
      await reconcileDiscordSanctionOnClear(
        client,
        storage,
        String(row.guild_id),
        String(row.target_user_id),
        String(row.role_id),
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
    .prepare(
      `SELECT * FROM law_sanctions
       WHERE guild_id = ? AND target_user_id = ? AND kind = 'role' AND status = 'active'
         AND (expires_at_ms = 0 OR expires_at_ms > ?)`,
    )
    .all(guildId, userId, now) as Array<Record<string, unknown>>;
  if (rows.length === 0) {
    // If the member left while sanctioned and rejoined AFTER their sentence expired, restore their saved original roles!
    const client = ctx ? getReadyDiscordClient(ctx) : null;
    if (client) {
      const guild = await client.guilds.fetch(guildId).catch(() => null);
      const member = guild ? await guild.members.fetch(userId).catch(() => null) : null;
      if (guild && member) {
        await restoreStrippedMemberRolesIfClear(
          storage,
          guildId,
          userId,
          guild,
          member,
          now,
          'Restore original roles on rejoin after sentence expired',
        );
      }
    }
    return 0;
  }

  // If the member has an active indefinite `終身刑` sanction, apply ONLY `終身刑` (supersedes `刑務所`).
  const banRoleId = resolveConfiguredSanctionRoleId('ban');
  const hasIndefiniteBan = rows.some((r) => Number(r.expires_at_ms ?? 0) === 0 || (banRoleId && String(r.role_id ?? '') === banRoleId));
  const uniqueRoleIds = new Set<string>();
  for (const row of rows) {
    if (!row.role_id) continue;
    const rid = String(row.role_id);
    if (hasIndefiniteBan && banRoleId && rid !== banRoleId) continue;
    uniqueRoleIds.add(rid);
  }
  if (uniqueRoleIds.size === 0) return 0;

  const client = ctx ? getReadyDiscordClient(ctx) : null;
  if (!client) {
    return uniqueRoleIds.size;
  }

  const guild = await client.guilds.fetch(guildId).catch(() => null);
  const member = guild ? await guild.members.fetch(userId).catch(() => null) : null;
  if (!guild || !member) return 0;

  let restored = 0;
  for (const roleId of uniqueRoleIds) {
    const ok = await member.roles
      .add(roleId, 'Restore active sanction role on rejoin')
      .then(() => true)
      .catch(() => false);
    if (ok) restored += 1;
  }
  if (restored > 0) {
    await stripAndSaveOtherMemberRoles(
      storage,
      guildId,
      userId,
      guild,
      member,
      uniqueRoleIds,
      now,
      'Strip other roles on rejoin while sanction role is active',
    );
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
  const hasIndefiniteSanction = Boolean(
    storage.polityDb
      .prepare(
        `SELECT 1 AS hit FROM law_sanctions
         WHERE case_id = ? AND target_user_id = ? AND status = 'active' AND expires_at_ms = 0
         LIMIT 1`,
      )
      .get(caseId, userId),
  );
  const claim = hasIndefiniteSanction
    ? storage.polityDb
        .prepare(
          `UPDATE law_cases SET status = 'adjudicating', updated_at_ms = ?
           WHERE case_id = ? AND target_user_id = ?
             AND status IN ('sanctioned', 'awaiting_defense')
             AND (defense_text IS NULL OR TRIM(defense_text) = '')`,
        )
        .run(claimNow, caseId, userId)
    : storage.polityDb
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
  let reason = '異議申し立てを受理し、最小制約原則により制裁ロールを取り消しました。';
  let recommendedDurationMinutes = 0;
  let indefiniteBanRole = false;

  const priorSanctionedCount = (
    storage.polityDb
      .prepare(
        `SELECT COUNT(*) AS c FROM law_cases
         WHERE guild_id = ? AND target_user_id = ? AND case_id != ? AND status = 'sanctioned' AND created_at_ms >= ?`,
      )
      .get(String(row.guild_id), userId, caseId, ctx.now() - PRIOR_OFFENSE_LOOKBACK_MS) as { c?: number } | undefined
  )?.c ?? 0;

  // Prohibition of reformatio in peius (不利益変更の禁止):
  // Record the original sanction for this case so an appeal can ONLY acquit, reduce, or uphold — NEVER worsen it.
  const existingCaseSanctions = storage.polityDb
    .prepare(
      `SELECT sanction_id, role_id, expires_at_ms, created_at_ms, status
       FROM law_sanctions
       WHERE case_id = ? AND status IN ('active', 'expired')
       ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END ASC, created_at_ms DESC`,
    )
    .all(caseId) as Array<{
    sanction_id: string;
    role_id: string | null;
    expires_at_ms: number;
    created_at_ms: number;
    status: string;
  }>;
  const origSanction = existingCaseSanctions[0] ?? null;
  const origWasIndefinite = origSanction ? Number(origSanction.expires_at_ms) === 0 : false;
  const origDurationMinutes =
    origSanction && !origWasIndefinite && Number(origSanction.expires_at_ms) > Number(origSanction.created_at_ms)
      ? Math.max(1, Math.round((Number(origSanction.expires_at_ms) - Number(origSanction.created_at_ms)) / 60_000))
      : null;
  const origExpiresAtMs = origSanction && !origWasIndefinite ? Number(origSanction.expires_at_ms) : null;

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
      const floorPlan = computeEscalatedSanction(String(row.severity) as 'low' | 'medium' | 'high', priorSanctionedCount);
      const rawFloorMinutes = Math.max(
        POLICE_SANCTION_LADDER.minGuiltyDurationMinutes,
        Math.round((floorPlan.durationMs || POLICE_SANCTION_LADDER.thirdOffenseMs) / 60_000),
      );
      const floorMinutes = origDurationMinutes !== null ? Math.min(rawFloorMinutes, origDurationMinutes) : rawFloorMinutes;

      const originalCapGuidance = origSanction
        ? origWasIndefinite
          ? '【不利益変更の禁止】原処分は「終身刑（無期限隔離ロール）」です。再審では「無罪（guilty: false で即時解除）」「有期の刑務所ロールへの減軽」「原処分（終身刑）の維持」のいずれかを判断してください。'
          : `【不利益変更の禁止】原処分は「刑務所 ${origDurationMinutes}分」です。異議申し立てを理由に原処分より重くすることは禁止されています。再審では「無罪（guilty: false で即時解除）」「原処分より短い時間への減軽（例: 30〜${origDurationMinutes}分）」「原処分（${origDurationMinutes}分）の維持」のいずれかのみ選択してください（${origDurationMinutes}分超の延長や終身刑への格上げは不可）。`
        : `この案件の有罪時参考目安: ${floorPlan.indefinite ? '終身刑（無期限隔離ロール）' : `${floorMinutes}分`} / 軽微初犯: 刑務所 30〜180分 / 明確な違反: 刑務所 360〜1440分 / 悪質・再犯: 刑務所 1440〜4320分 / 極めて重大: indefiniteBanRole: true で無期限の終身刑隔離ロール。`;

      const guildIdStr = String(row.guild_id);
      const caseChannelId = row.channel_id ? String(row.channel_id) : null;
      const caseMessageId = row.message_id ? String(row.message_id) : null;

      const outcome = await runAgentLoop<Record<string, unknown>>({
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
          NULLA_POENA_SINE_LEGE_RULE,
          '捜査・判断原則：当事者の弁明に文脈・冗談・誤検知の主張がある場合は、必要に応じて `read_message_context`（対象発言の前後会話）・`get_user_case_history`・`read_rule_code`・`search_archive` で裏取りしてから判断すること。明文ルールに該当しない拡大解釈の処分・実害や具体的手配のない冗談/悪ノリ・誤検知・正当な事情・証拠不十分は「疑わしきは罰せず」で guilty: false として制裁ロールを即時解除します。違反は認められるが初動処分が重すぎる場合は、原処分より短い時間へ減軽できます。本物の Discord BAN やタイムアウトは使用しません。',
          originalCapGuidance,
          'reason は #裁判所 にそのまま公開されるため、簡潔で事実ベースな日本語にしてください。',
        ].join('\n\n'),
        userPrompt: `ルール: ${formatRuleNameJa(String(row.rule_id))}\n重大度: ${String(row.severity)}\n直近30日の違反認定歴: ${priorSanctionedCount}件${origSanction ? `\n原処分: ${origWasIndefinite ? '終身刑（無期限）' : `刑務所 ${origDurationMinutes}分`}` : ''}${caseChannelId ? `\nチャンネルID: ${caseChannelId}` : ''}${caseMessageId ? `\n対象メッセージID: ${caseMessageId}` : ''}\n事案概要:\n${wrappedEvidence.block}\n当事者の異議申し立て:\n${wrappedDefense.block}`,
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
              if (isJapanLawToolName(name)) {
                return { output: await executeJapanLawTool(ctx, name, args) };
              }
              return { output: { ok: false, error: `Unknown tool: ${name}` } };
          }
        },
        onNoToolCalls: (text) => parseJsonFromLlm<Record<string, unknown>>(text) ?? undefined,
      });

      const parsed = outcome.result;
      if (!parsed) throw new Error('Invalid verdict from adjudication agent');
      status = parsed.guilty === true ? 'sanctioned' : 'acquitted';
      if (status === 'sanctioned') {
        if (origSanction && !origWasIndefinite && origDurationMinutes !== null) {
          // Strict reformatio-in-peius cap: finite original sanction can NEVER become 終身刑 or longer than original.
          indefiniteBanRole = false;
          const requestedMin = extractDurationMinutes(parsed);
          const minAllowed = Math.min(POLICE_SANCTION_LADDER.minGuiltyDurationMinutes, origDurationMinutes);
          recommendedDurationMinutes =
            requestedMin > 0
              ? Math.max(minAllowed, Math.min(requestedMin, origDurationMinutes))
              : origDurationMinutes;
        } else {
          indefiniteBanRole = extractIndefiniteFlag(parsed) || (floorPlan.indefinite && extractDurationMinutes(parsed) === 0);
          if (!indefiniteBanRole) {
            recommendedDurationMinutes = extractDurationMinutes(parsed);
            const minFloor = origWasIndefinite ? POLICE_SANCTION_LADDER.minGuiltyDurationMinutes : floorMinutes;
            if (recommendedDurationMinutes < minFloor) {
              recommendedDurationMinutes = Math.min(POLICE_SANCTION_LADDER.maxFiniteDurationMinutes, minFloor);
            }
          }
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
      reason = '再審中にAI通信エラーが発生したため、疑わしきは罰せずの原則により制裁ロールを取り消しました。';
    }
  }

  const now = ctx.now();
  storage.polityDb
    .prepare(`UPDATE law_cases SET status = ?, defense_text = ?, verdict_json = ?, updated_at_ms = ? WHERE case_id = ?`)
    .run(
      status,
      defenseText.slice(0, 2000),
      JSON.stringify({
        status,
        appealed: true,
        reason,
        recommendedDurationMinutes,
        indefiniteBanRole,
      }),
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
  } else if (status === 'sanctioned' && (indefiniteBanRole || recommendedDurationMinutes > 0)) {
    // Supersede any prior sanction rows for this specific case before applying final verdict sanction
    const priorForCase = storage.polityDb
      .prepare(`SELECT sanction_id, role_id FROM law_sanctions WHERE case_id = ? AND status = 'active'`)
      .all(caseId) as Array<{ sanction_id: string; role_id: string | null }>;
    storage.polityDb
      .prepare(`UPDATE law_sanctions SET status = 'expired', updated_at_ms = ? WHERE case_id = ? AND status = 'active'`)
      .run(now, caseId);

    // Reformatio-in-peius clock guard: never push expiry later than the original finite deadline.
    const requestedDurationMs = indefiniteBanRole ? 0 : recommendedDurationMinutes * 60_000;
    const cappedDurationMs =
      !indefiniteBanRole && origExpiresAtMs !== null
        ? origExpiresAtMs <= now
          ? 0
          : Math.min(requestedDurationMs, Math.max(60_000, origExpiresAtMs - now))
        : requestedDurationMs;

    if (indefiniteBanRole || cappedDurationMs > 0) {
      const appliedSanction = await applyPoliceSanction(ctx, storage, {
        guildId: String(row.guild_id),
        caseId,
        targetUserId: userId,
        kind: 'role',
        sanctionTier: indefiniteBanRole ? 'ban' : 'mute',
        indefinite: indefiniteBanRole,
        durationMs: cappedDurationMs,
        reason,
      });

      // If tier switched (e.g. 終身刑 -> 有期刑務所, or 刑務所 -> 終身刑), clean up the old role if no other case holds it
      const client = getReadyDiscordClient(ctx);
      if (client) {
        for (const old of priorForCase) {
          if (old.role_id && old.role_id !== appliedSanction.roleId) {
            await reconcileDiscordSanctionOnClear(
              client,
              storage,
              String(row.guild_id),
              userId,
              old.role_id,
              now,
              'Superseded by appeal verdict sanction tier',
            );
          }
        }
      }

      if (indefiniteBanRole) {
        await notifySevereSanctionToObservers(ctx, String(row.guild_id), {
          caseId,
          targetUserId: userId,
          ruleId: String(row.rule_id),
          reason,
        });
      }
    } else if (priorForCase.length > 0) {
      // Original finite sentence already expired before appeal completed: reconcile Discord roles cleanly.
      const client = getReadyDiscordClient(ctx);
      if (client) {
        for (const old of priorForCase) {
          if (old.role_id) {
            await reconcileDiscordSanctionOnClear(
              client,
              storage,
              String(row.guild_id),
              userId,
              old.role_id,
              now,
              'Original finite sentence already expired during appeal',
            );
          }
        }
      }
    }
  }

  ctx.host.auditAppend?.({
    eventType: 'rule_case_adjudicated',
    guildId: String(row.guild_id),
    payload: { caseId, status, recommendedDurationMinutes, indefiniteBanRole },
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
  await syncPoliceCaseCourtThread(ctx, storage, adjudicatedCase, {
    appealed: true,
    recommendedDurationMinutes,
    recommendedIndefinite: indefiniteBanRole,
  });
  return adjudicatedCase;
}

export function getPoliceCaseStats(storage: PolityStorage, guildId: string): PoliceRuleStat[] {
  return storage.polityDb
    .prepare(`SELECT rule_id AS ruleId, status, COUNT(*) AS count FROM law_cases WHERE guild_id = ? GROUP BY rule_id, status`)
    .all(guildId) as PoliceRuleStat[];
}
