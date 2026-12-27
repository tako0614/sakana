import { randomUUID } from 'node:crypto';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, type Client } from 'discord.js';
import { POLITY_CONFIG, resolveInternalChannelId, resolvePoliceDryRun } from '../../config.js';
import type { AiToolDefinition, LawExecutionContext } from '../../constitution/types.js';
import { UNTRUSTED_DATA_SYSTEM_RULE, wrapUntrustedData } from '../../host/physics/prompt-guard.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import { runAgentLoop } from '../shared/agent-loop.js';
import { getReadyDiscordClient, NO_MENTIONS } from '../shared/discord.js';
import {
  readPublicMessageContext,
  readUserCaseHistory,
  safeReadPublicRepoFile,
} from '../shared/investigate-tools.js';
import { executeJapanLawTool, isJapanLawToolName, JAPAN_LAW_TOOLS } from '../shared/japan-law-tools.js';
import {
  executeJapanPrecedentTool,
  formatPrecedentDigestForPrompt,
  isJapanPrecedentToolName,
  JAPAN_PRECEDENT_TOOLS,
  JAPAN_PRECEDENT_USAGE_RULE,
} from '../shared/japan-precedent-tools.js';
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
import { formatDetailedStatutesForPrompt, resolveStatuteForRuleId } from './statutes.js';

const MAX_FINITE_SANCTION_MS = 365 * 24 * 60 * 60 * 1000;
export const TRIAL_DEFENSE_WINDOW_MS = 24 * 60 * 60 * 1000;
export const APPEAL_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const STALE_ADJUDICATING_RECOVERY_MS = 5 * 60 * 1000;
const PRIOR_OFFENSE_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_DEFAULT_TRIALS_PER_TICK = 5;

export const ARREST_NECESSITY_RULE =
  '【厳守：逮捕の必要性（憲法・適正手続の原則）】処罰（刑務所・終身刑）は必ず裁判（独立司法の判決）を経た後のみ科される。捜査・起訴段階では「逮捕（裁判結果が出るまでの最大24時間の仮拘束ロール）」を行うか「在宅起訴（逮捕なし・ロール変更なし）」にするかだけを判断する。\n' +
  '- **原則は `arrestNeeded: false`（逮捕しない・在宅起訴）**。逮捕の必要性が無いのに逮捕してはならない。\n' +
  '- **`arrestNeeded: true`（逮捕）が認められる例外**：裁判の判決（最大24時間）を待っていると実害・荒らし・被害が今まさに拡大し続ける明白な緊急性がある場合に限る（例：現在進行中の連投荒らし・大規模スパム・全体メンション乱用、進行中のAI権限乗っ取り/プロンプトインジェクション連打、個人情報や私的情報の継続晒し、切迫した攻撃手配やOD/自傷の積極的扇動）。\n' +
  '- **逮捕してはならない例（必ず `arrestNeeded: false`）**：すでに会話が落ち着いている過去の単発発言、冗談か違反か議論の余地がある悪ノリ・口論、テキスト証拠がすでに保全されており今すぐ拘束しなくても実害が広がらない事案。';

export const NULLA_POENA_SINE_LEGE_RULE =
  '【厳守：罪刑法定主義（憲法第1条・第3条）】上記の【現行サーバールール】および【明文の禁止語句】に明確に定められている禁止行為に該当する場合のみ有罪とすることができる。明文規定がない行為（例：明文の暴言・侮辱禁止ルールや禁止語句が未制定の状態での単なる悪口・暴言・口論・煽り合い・不快な言葉遣い・通報の応酬など）を、AIの一般道徳や「迷惑行為」「禁止表現」への拡大解釈で勝手に有罪にしてはならない。該当する明文ルールが無い場合は必ず不問（guilty: false）とし、有罪認定時は該当する明文ルール名を理由に明記すること。\n' +
  '【厳守：冗談・悪ノリと実害・具体的手配の線引き（疑わしきは罰せず）】基本方針として、実害・具体的被害・現実の仲間募集や実行支援を伴わない単なる冗談・軽口・口先のイキリ・誇張表現・雑談ノリ・技術議論は不問（違反にしない）とすること。例外として違反に該当するのは、(a) 具体的な悪用手順・攻撃ツール／PoC の入手先を案内して他者の実行を助長している、(b) 明確な攻撃・違法行為の仲間募集・指示・手配・実在の個人/施設への具体的な加害予告を行っている、または (c) 明確な警告・処分を受けた直後に同種の具体的な犯行誇示・助長を執拗に繰り返している場合に限る。処罰する場合も、冗談口調の単発発言を切り取るのではなく、該当ルールに直接抵触する中核行為を根拠に明記し、実害の程度に比例した過度でない量刑を選ぶこと。\n' +
  '【厳守：日本国法令違反の条文確認義務】「違法行為・攻撃の手助けは禁止」（日本国法令違反を含む）の疑いを審査するときは、記憶や推測で法名・条番号を決めつけず、必ず `search_japan_laws` / `read_japan_law_article`（公式 e-Gov 法令API v2）で実在の現行条文と構成要件を確認した上で該当性を判断すること。実在の法令の構成要件に明確に該当する行為（現実の脅迫・詐欺・不正アクセス・個人情報や私的情報の悪質な晒し・違法薬物売買/譲渡・著作権侵害ファイル配布・犯罪実行の教唆/手配等）のみ有罪とし、理由に確認した法令名・条番号（例: 刑法第222条）を明記すること。単なる悪口・冗談・時事ニュース共有・法制度の議論・被害相談を日本国法令違反に拡大解釈してはならない。';

export function formatLiveServerRulesForPrompt(): string {
  return formatDetailedStatutesForPrompt(BANNED_WORDS);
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
  let defenseDeadlineMs: number | null = null;
  if (row.verdict_json) {
    try {
      const parsed = JSON.parse(String(row.verdict_json)) as { reason?: unknown; defenseDeadlineMs?: unknown };
      if (typeof parsed.reason === 'string') verdictReason = parsed.reason.slice(0, 500);
      if (typeof parsed.defenseDeadlineMs === 'number' && Number.isFinite(parsed.defenseDeadlineMs)) {
        defenseDeadlineMs = parsed.defenseDeadlineMs;
      }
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
    ? `${
        activeTier === 'ban'
          ? '終身刑（無期限）'
          : activeTier === 'arrest'
            ? '逮捕（仮拘束）'
            : '刑務所'
      }: ${String(activeSanction.reason ?? '')}`.slice(0, 300)
    : '';
  const activeSanctionExpiresAtMs =
    activeSanction !== undefined ? Number(activeSanction.expires_at_ms ?? 0) : null;
  const courtThreadRef = storage.getLawKv<{ threadId?: string }>('police', `police_court_thread:${caseId}`);
  const courtThreadUrl = courtThreadRef?.threadId
    ? `https://discord.com/channels/${encodeURIComponent(String(row.guild_id))}/${encodeURIComponent(courtThreadRef.threadId)}`
    : null;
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
      defenseDeadlineMs,
      activeSanctionSummary,
      activeSanctionExpiresAtMs,
      courtThreadUrl,
      createdAtMs: Number(row.created_at_ms ?? now),
      updatedAtMs: Math.max(Number(row.updated_at_ms ?? 0), now),
    })
    .catch(() => {});
}

export async function notifySevereSanctionToObservers(
  ctx: LawExecutionContext,
  guildId: string,
  payload: { readonly caseId: string; readonly targetUserId: string; readonly ruleId: string; readonly reason: string; readonly courtThreadUrl?: string | null },
): Promise<boolean> {
  const client = getReadyDiscordClient(ctx);
  // Route strictly to `#internal` (Observer ops), NEVER polluting `#投票`!
  const channelId = resolveInternalChannelId() || '';
  if (!client || !channelId) return false;
  const ch = await client.channels?.fetch?.(channelId).catch(() => null);
  if (!ch || !ch.isTextBased() || ch.isDMBased()) return false;
  const text = [
    '**終身刑ロールを適用しました**',
    `対象: <@${payload.targetUserId}> / ${formatRuleNameJa(payload.ruleId)} / \`${payload.caseId}\``,
    `理由: ${payload.reason.slice(0, 320)}`,
    `-# 解除するには \`/govern pardon case_id:${payload.caseId}\` を実行してください。`,
  ].join('\n');
  ctx.host.auditAppend?.({
    eventType: 'police_severe_escalation',
    guildId,
    payload: { caseId: payload.caseId, ruleId: payload.ruleId, sanctionTier: 'ban' },
  });
  const components = payload.courtThreadUrl
    ? [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('裁判スレッドを見る').setURL(payload.courtThreadUrl),
        ),
      ]
    : undefined;
  return await ch
    .send({ content: text, ...(components ? { components } : {}), allowedMentions: NO_MENTIONS })
    .then(() => true)
    .catch(() => false);
}

function strippedRolesKvKey(guildId: string, userId: string): string {
  return `stripped_roles:${guildId}:${userId}`;
}

export function clearStrippedRolesRecord(storage: PolityStorage, guildId: string, userId: string, nowMs: number): void {
  storage.setLawKv('police', strippedRolesKvKey(guildId, userId), null, nowMs);
}

function getAllSanctionRoleIdSet(extraRoleId?: string | null): Set<string> {
  const out = new Set<string>();
  const arrestId = resolveConfiguredSanctionRoleId('arrest');
  const muteId = resolveConfiguredSanctionRoleId('mute');
  const banId = resolveConfiguredSanctionRoleId('ban');
  if (arrestId) out.add(arrestId);
  if (muteId) out.add(muteId);
  if (banId) out.add(banId);
  if (extraRoleId) out.add(extraRoleId);
  return out;
}

function pickHighestPrioritySanctionRoleId(
  rows: ReadonlyArray<{ role_id?: unknown; expires_at_ms?: unknown }>,
): string | null {
  const banRoleId = resolveConfiguredSanctionRoleId('ban');
  const muteRoleId = resolveConfiguredSanctionRoleId('mute');
  const arrestRoleId = resolveConfiguredSanctionRoleId('arrest');
  if (
    rows.some(
      (r) => Number(r.expires_at_ms ?? 0) === 0 || (banRoleId && String(r.role_id ?? '') === banRoleId),
    )
  ) {
    return banRoleId || String(rows.find((r) => Number(r.expires_at_ms ?? 0) === 0 && r.role_id)?.role_id ?? '') || null;
  }
  if (muteRoleId && rows.some((r) => String(r.role_id ?? '') === muteRoleId)) {
    return muteRoleId;
  }
  if (arrestRoleId && rows.some((r) => String(r.role_id ?? '') === arrestRoleId)) {
    return arrestRoleId;
  }
  const first = rows.find((r) => Boolean(r.role_id))?.role_id;
  return first ? String(first) : null;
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
    const activeRoleId = pickHighestPrioritySanctionRoleId(remainingOther);
    if (activeRoleId && activeRoleId !== roleId && typeof member.roles?.add === 'function') {
      await member.roles.add(activeRoleId, reason).catch(() => {});
    }
    return;
  }
  await restoreStrippedMemberRolesIfClear(storage, guildId, targetUserId, guild, member, now, reason);
}

export interface InitialReportVerdict {
  readonly guilty: boolean | null;
  readonly arrestNeeded: boolean;
  readonly arrestReason: string;
  readonly durationMinutes: number;
  readonly indefiniteBanRole: boolean;
  /** Legacy alias for `durationMinutes`. */
  readonly timeoutMinutes: number;
  /** Legacy alias for `indefiniteBanRole`. */
  readonly recommendBanOrKick: boolean;
  readonly reason: string;
}

const SHARED_CASE_INVESTIGATION_TOOLS: readonly AiToolDefinition[] = [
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
      description: '現行の内部法典（laws/police/statutes.ts）、即時検知ルール（laws/police/rules.ts）、または解説（laws/police/LAW.md）を読む。',
      parameters: {
        type: 'object',
        properties: { file: { type: 'string', enum: ['statutes.ts', 'rules.ts', 'LAW.md'] } },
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
  ...JAPAN_PRECEDENT_TOOLS,
];

/** Prosecution stage ONLY decides whether to indict and whether pre-trial arrest is strictly necessary (never sentences!). */
const PROSECUTION_ADJUDICATION_TOOLS: readonly AiToolDefinition[] = [
  ...SHARED_CASE_INVESTIGATION_TOOLS,
  {
    type: 'function',
    function: {
      name: 'indict_or_dismiss',
      description: '捜査結果に基づき、裁判へ起訴するか（guilty: true）不起訴・不問にするか（guilty: false）、および起訴時に逮捕（仮拘束）の必要性があるかを決定する。量刑は裁判官が決めるためここでは指定しない。',
      parameters: {
        type: 'object',
        properties: {
          guilty: { type: 'boolean', description: '明文ルール違反の嫌疑が濃厚で裁判へ起訴すべきなら true、不問なら false' },
          arrestNeeded: {
            type: 'boolean',
            description: '裁判判決（最大24時間）を待つと実害・荒らしが拡大し続ける明白な緊急性がある場合のみ true。原則 false（在宅起訴）。',
          },
          arrestReason: {
            type: 'string',
            description: 'arrestNeeded=true の場合のみ、逮捕が必要な進行中の実害・緊急性の具体的理由（最大120文字）',
          },
          reason: { type: 'string', description: '一般メンバーが1秒で分かる平易な日本語1〜2文（120文字以内）。「精査した結果」「構成要件」「嫌疑が濃厚」等の法曹調前置き禁止。該当ルール名と事実のみ書く。' },
        },
        required: ['guilty', 'reason'],
      },
    },
  },
];

/** Independent Trial / Appeal Court ONLY decides guilt and proportional sanction (never arrests!). */
const TRIAL_ADJUDICATION_TOOLS: readonly AiToolDefinition[] = [
  ...SHARED_CASE_INVESTIGATION_TOOLS,
  {
    type: 'function',
    function: {
      name: 'deliver_trial_verdict',
      description: '証拠・弁明・前後文脈・現行ルールを公平に審理し、有罪（guilty: true）または無罪（guilty: false）と比例的な量刑を確定する。',
      parameters: {
        type: 'object',
        properties: {
          guilty: { type: 'boolean', description: '有罪なら true、無罪・処分取消なら false' },
          durationMinutes: { type: 'integer', description: '有罪時：有期制限ロール（刑務所）の適用分数（indefiniteBanRole=false 時）' },
          indefiniteBanRole: { type: 'boolean', description: '有罪時：極めて重大な違反に対し無期限の隔離ロール（終身刑）を適用する場合のみ true' },
          reason: { type: 'string', description: '#裁判所 に公開される平易な日本語1〜2文（200文字以内）。「精査した結果」「〜相当と判断した」等の法曹調前置き禁止。該当ルール名（法令適用時は法令名・条番号）と事実のみ書く。' },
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
      arrestNeeded: false,
      arrestReason: '',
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
            ? 'ルール違反の疑いがあるため裁判へ送ります。'
            : '明らかなルール違反は見つかりませんでした。';
      if (!parsed.guilty) {
        return {
          guilty: false,
          arrestNeeded: false,
          arrestReason: '',
          durationMinutes: 0,
          indefiniteBanRole: false,
          timeoutMinutes: 0,
          recommendBanOrKick: false,
          reason,
        };
      }
      const arrestNeeded = parsed.arrestNeeded === true;
      const arrestReason =
        arrestNeeded && typeof parsed.arrestReason === 'string' && parsed.arrestReason.trim()
          ? parsed.arrestReason.trim().slice(0, 160)
          : arrestNeeded
            ? '進行中の実害・荒らし拡大を防ぐため裁判確定まで仮拘束（逮捕）が必要。'
            : '';
      const escalatedFloor = computeEscalatedSanction('medium', priorSanctionedCount);
      const indefiniteBanRole = extractIndefiniteFlag(parsed) || escalatedFloor.indefinite;
      if (indefiniteBanRole) {
        return {
          guilty: true,
          arrestNeeded,
          arrestReason,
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
        arrestNeeded,
        arrestReason,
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
      tools: PROSECUTION_ADJUDICATION_TOOLS,
      maxTurns: 12,
      maxOutputTokens: 2400,
      maxToolOutputChars: 6000,
      systemPrompt: [
        UNTRUSTED_DATA_SYSTEM_RULE,
        'あなたは警察の捜査・起訴審査エージェントです。市民通報（`@通報`）の対象発言・通報メモ・直近30日の前歴を現行サーバールールに照らして捜査し、`indict_or_dismiss` で「起訴（裁判へ送致）するか、不起訴（不問）とするか」および「逮捕の必要性があるか」を判断してください。',
        `【現行サーバールール】\n${formatLiveServerRulesForPrompt()}`,
        NULLA_POENA_SINE_LEGE_RULE,
        ARREST_NECESSITY_RULE,
        formatPrecedentDigestForPrompt({ stages: ['indict', 'arrest'], limit: 6 }),
        JAPAN_PRECEDENT_USAGE_RULE,
        '捜査原則：前後文脈が不明な場合は必ず `read_message_context` や `get_user_case_history` で周囲の会話と履歴を確認すること。明文ルールに該当しない発言・誤通報・実害や具体的手配のない冗談/悪ノリ・口論・技術解説・被害相談・救助相談・証拠不十分な場合は「疑わしきは罰せず」で `guilty: false`（不起訴・不問）とします。明白な違反の嫌疑があり裁判で審理すべき事案のみ `guilty: true`（起訴）とし、原則 `arrestNeeded: false`（在宅起訴・逮捕なし）を選び、進行中の実害を今すぐ止める必要がある場合のみ `arrestNeeded: true` としてください。実際の処罰（刑務所・終身刑）は裁判の有罪判決後に行われます。',
        'reason は公開されるため簡潔で事実ベースな日本語にしてください。',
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
            return {
              output: safeReadPublicRepoFile(
                ctx.host.repoDir,
                args.file === 'LAW.md'
                  ? 'laws/police/LAW.md'
                  : args.file === 'statutes.ts'
                    ? 'laws/police/statutes.ts'
                    : 'laws/police/rules.ts',
                1,
                240,
              ),
            };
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
          case 'indict_or_dismiss':
          case 'issue_case_verdict': {
            const v = toInitialVerdict(args);
            if (!v) return { output: { ok: false, error: 'guilty (boolean) と reason (string) が必要です。' } };
            return { output: { ok: true, recorded: true }, done: true, result: v };
          }
          default:
            if (isJapanLawToolName(name)) {
              return { output: await executeJapanLawTool(ctx, name, args) };
            }
            if (isJapanPrecedentToolName(name)) {
              return { output: executeJapanPrecedentTool(name, args) };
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
        arrestNeeded: false,
        arrestReason: '',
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
      arrestNeeded: false,
      arrestReason: '',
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
  readonly arrestNeeded: boolean;
  readonly arrestReason: string;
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
      description: '現行の内部法典（laws/police/statutes.ts）・即時検知ルール（laws/police/rules.ts）・解説（laws/police/LAW.md）を読む。',
      parameters: {
        type: 'object',
        properties: { file: { type: 'string', enum: ['statutes.ts', 'rules.ts', 'LAW.md'] } },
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
      description: '直近ログ内の明白な違反発言を1件特定し、裁判所へ起訴する。処罰（刑務所・終身刑）は裁判後に確定するため、ここでは起訴と「逮捕の必要性（原則 false＝在宅起訴）」のみ指定する。通常の雑談・冗談・誤通報・証拠不十分な発言には絶対に使わない。',
      parameters: {
        type: 'object',
        properties: {
          messageId: { type: 'string', description: '直近ログに実在する違反メッセージの messageId（通報者自身のメッセージは指定不可）' },
          arrestNeeded: {
            type: 'boolean',
            description: '裁判判決（最大24時間）を待つと実害・荒らしが拡大し続ける明白な緊急性（逮捕の必要性）がある場合のみ true。原則 false（在宅起訴）。',
          },
          arrestReason: {
            type: 'string',
            description: 'arrestNeeded=true の場合、逮捕の必要性（進行中の実害・緊急性）の具体的理由（最大120文字）',
          },
          severity: {
            type: 'string',
            enum: ['low', 'medium', 'high'],
            description: '事案の重大度目安（low / medium / high）',
          },
          reason: { type: 'string', description: '一般メンバーが1秒で分かる平易な日本語1〜2文（120文字以内）。「精査した結果」「構成要件」等の法曹調前置き禁止。該当ルール名と事実のみ書く。' },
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
          summary: { type: 'string', description: '一般メンバー向けの簡潔な結果要約（平易な日本語1文・80文字以内）' },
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
        'あなたは警察の捜査・起訴審査エージェントです。対象メンションや返信を伴わない市民通報（`@通報`）を受け、チャンネルの直近会話全体を確認した上で、現行サーバールールに明白に違反し裁判へ起訴すべき発言があるか審査してください。',
        `【現行サーバールール】\n${formatLiveServerRulesForPrompt()}`,
        NULLA_POENA_SINE_LEGE_RULE,
        ARREST_NECESSITY_RULE,
        '捜査原則：会話全体の流れを確認し、必要なら `get_user_case_history` や `read_message_context` で前歴・周辺文脈を裏取りすること。上記の明文ルールに明白に違反する発言のみ `report_violation` を呼び、最後に `finish_investigation` で終了する。明文規定に当たらない口論・悪口・雑談・実害や具体的手配のない冗談/悪ノリ・技術解説・被害相談・証拠不十分な場合は `report_violation` を呼ばず `finish_investigation` で不起訴（不問）とする。',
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
            return {
              output: safeReadPublicRepoFile(
                ctx.host.repoDir,
                args.file === 'LAW.md'
                  ? 'laws/police/LAW.md'
                  : args.file === 'statutes.ts'
                    ? 'laws/police/statutes.ts'
                    : 'laws/police/rules.ts',
                1,
                240,
              ),
            };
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
                : 'ルール違反の疑いがあるため裁判へ送ります。';
            const arrestNeeded = args.arrestNeeded === true;
            const arrestReason =
              arrestNeeded && typeof args.arrestReason === 'string' && args.arrestReason.trim()
                ? args.arrestReason.trim().slice(0, 160)
                : arrestNeeded
                  ? '進行中の実害を防ぐため判決まで仮拘束'
                  : '';
            const priorSanctionedCount = (
              storage.polityDb
                .prepare(
                  `SELECT COUNT(*) AS c FROM law_cases
                   WHERE guild_id = ? AND target_user_id = ? AND status = 'sanctioned' AND created_at_ms >= ?`,
                )
                .get(input.guildId, candidate.authorId, ctx.now() - PRIOR_OFFENSE_LOOKBACK_MS) as { c?: number } | undefined
            )?.c ?? 0;
            const escalatedFloor = computeEscalatedSanction(
              args.severity === 'high' || args.severity === 'low' ? args.severity : 'medium',
              priorSanctionedCount,
            );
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
              arrestNeeded,
              arrestReason,
              durationMinutes,
              indefiniteBanRole,
              reason,
            });
            return { output: { ok: true, recorded: true, targetUserId: candidate.authorId, arrestNeeded } };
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
    readonly initialStatus?: 'awaiting_defense' | 'sanctioned' | 'acquitted';
    readonly initialVerdictReason?: string;
    readonly arrested?: boolean;
    readonly arrestReason?: string | null;
    readonly defenseDeadlineMs?: number;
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
  const arrested = Boolean(input.arrested);
  const arrestReason = input.arrestReason?.trim().slice(0, 180) || null;
  const defenseDeadlineMs =
    typeof input.defenseDeadlineMs === 'number' && input.defenseDeadlineMs > now
      ? input.defenseDeadlineMs
      : now + TRIAL_DEFENSE_WINDOW_MS;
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

  const initialVerdictMeta =
    initialReason || initialStatus === 'awaiting_defense'
      ? JSON.stringify({
          status: initialStatus,
          appealed: false,
          arrested,
          ...(arrestReason ? { arrestReason } : {}),
          ...(initialStatus === 'awaiting_defense' ? { defenseDeadlineMs } : {}),
          ...(initialReason ? { reason: initialReason } : {}),
        })
      : null;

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
      initialVerdictMeta,
      now,
      now,
    );

  const plannedDurationMs = input.plannedDurationMs ?? input.plannedTimeoutMs;
  const plannedIndefinite = Boolean(input.plannedIndefinite);

  // Open public `#裁判所` trial thread for indictments (`awaiting_defense`) and enforced sanctions.
  const courtThreadUrl =
    initialStatus === 'awaiting_defense' || initialStatus === 'sanctioned'
      ? await syncPoliceCaseCourtThread(ctx, storage, record, {
          appealed: false,
          arrested,
          arrestReason,
          defenseDeadlineMs,
          plannedDurationMs,
          plannedIndefinite,
        })
      : null;

  const isDryRun = resolvePoliceDryRun();
  let dmDelivered = false;
  if ((initialStatus === 'awaiting_defense' || initialStatus === 'sanctioned') && !input.suppressDm && !isDryRun) {
    const portal = ctx.services.get<WebPortalSyncApi>('society/web-portal');
    const courtUrl = `${
      portal?.courtUrl?.(record.guildId) ??
      `${POLITY_CONFIG.web.publicUrl.replace(/\/+$/, '')}/${encodeURIComponent(record.guildId)}/court`
    }#case-${encodeURIComponent(record.caseId)}`;
    const client = getReadyDiscordClient(ctx);
    if (client && client.users?.fetch) {
      const user = await client.users.fetch(record.targetUserId).catch(() => null);
      if (user) {
        const ruleLabel = formatRuleNameJa(record.ruleId);
        let dmLines: string[];
        if (initialStatus === 'awaiting_defense') {
          const deadlineUnix = Math.floor(defenseDeadlineMs / 1000);
          const detentionLine = arrested
            ? `状態: **逮捕（仮拘束・最大24時間）**${arrestReason ? ` — ${arrestReason}` : ''}`
            : '状態: **裁判待ち（制限なし）**';
          dmLines = [
            `**裁判のお知らせ（${ruleLabel}）**`,
            detentionLine,
            `事案: ${record.evidenceSummary.slice(0, 500)}`,
            `弁明期限: <t:${deadlineUnix}:F>（<t:${deadlineUnix}:R>）`,
            '',
            'この DM へ返信するか、下のボタンから弁明を送ると即審理します（24時間以内に提出がない場合は証拠のみで判決します）。',
          ].filter((line, idx, arr) => line !== '' || (idx > 0 && arr[idx - 1] !== ''));
        } else {
          const measureLine = plannedIndefinite
            ? `処分: ${formatSanctionMeasureJa({ tier: 'ban', indefinite: true })}`
            : typeof plannedDurationMs === 'number' && plannedDurationMs > 0
              ? `処分: ${formatSanctionMeasureJa({ tier: 'mute', durationMs: plannedDurationMs })}`
              : '';
          const appealWindowNote = plannedIndefinite
            ? '不服がある場合は、この DM へ返信するか下の Web 裁判所から異議申し立てできます。'
            : '不服がある場合は、7日以内にこの DM へ返信するか下の Web 裁判所から異議申し立てできます。';
          dmLines = [
            `**処分のお知らせ（${ruleLabel}）**`,
            measureLine,
            `事案: ${record.evidenceSummary.slice(0, 500)}`,
            '',
            `${appealWindowNote}（内容と判決は \`#裁判所\` に公開されます）`,
          ].filter((line, idx, arr) => line !== '' || (idx > 0 && arr[idx - 1] !== ''));
        }
        const dmButtons: ButtonBuilder[] = [];
        if (courtThreadUrl) {
          dmButtons.push(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('裁判スレッドを見る').setURL(courtThreadUrl));
        }
        dmButtons.push(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Web裁判所').setURL(courtUrl));
        const dmPayload = {
          content: dmLines.join('\n').slice(0, 1950),
          components: [new ActionRowBuilder<ButtonBuilder>().addComponents(...dmButtons)],
        };
        dmDelivered = await user
          .send(dmPayload)
          .then(() => true)
          .catch(() => false);
      }
    }
  }

  ctx.host.auditAppend?.({
    eventType: 'rule_case_filed',
    guildId: record.guildId,
    payload: {
      caseId: record.caseId,
      ruleId: record.ruleId,
      status: record.status,
      severity: record.severity,
      arrested,
      dmDelivered,
    },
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

  if (resolvePoliceDryRun()) {
    const dryReason = `[テスト運用・実執行停止中] ${input.reason}`.slice(0, 300);
    const record: PoliceSanction = {
      sanctionId,
      guildId: input.guildId,
      caseId: input.caseId,
      targetUserId: input.targetUserId,
      kind: 'role',
      sanctionTier: tier,
      roleId: configuredRoleId,
      reason: dryReason,
      expiresAtMs: now,
      status: 'expired',
    };
    storage.polityDb
      .prepare(
        `INSERT INTO law_sanctions (
          sanction_id, guild_id, case_id, target_user_id, kind, role_id, reason, expires_at_ms, status, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, 'role', ?, ?, ?, 'expired', ?, ?)`,
      )
      .run(
        record.sanctionId,
        record.guildId,
        record.caseId,
        record.targetUserId,
        record.roleId,
        record.reason,
        record.expiresAtMs,
        now,
        now,
      );
    ctx.host.auditAppend?.({
      eventType: 'sanction_dry_run_skipped',
      guildId: input.guildId,
      payload: {
        sanctionId: record.sanctionId,
        caseId: record.caseId,
        tier,
        plannedDurationMs: clampedDuration,
        indefinite: isIndefinite,
      },
    });
    syncPoliceCaseToWeb(ctx, storage, record.caseId);
    return record;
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
        // Security invariant: never downgrade a member already serving `刑務所` / `終身刑` to `逮捕`!
        const activeRows = storage.polityDb
          .prepare(
            `SELECT role_id, expires_at_ms FROM law_sanctions
             WHERE guild_id = ? AND target_user_id = ? AND kind = 'role' AND status = 'active'
               AND (expires_at_ms = 0 OR expires_at_ms > ?)`,
          )
          .all(input.guildId, input.targetUserId, now) as Array<{ role_id?: string | null; expires_at_ms?: number | null }>;
        const existingHighest = pickHighestPrioritySanctionRoleId(activeRows);
        const banRoleId = resolveConfiguredSanctionRoleId('ban');
        const muteRoleId = resolveConfiguredSanctionRoleId('mute');
        const alreadyHigherSentence =
          tier === 'arrest' &&
          existingHighest &&
          (existingHighest === banRoleId || existingHighest === muteRoleId);

        if (!alreadyHigherSentence) {
          await member.roles.add(resolvedRoleId, `Polity OS (${input.caseId}): ${input.reason.slice(0, 200)}`);
          await stripAndSaveOtherMemberRoles(
            storage,
            input.guildId,
            input.targetUserId,
            guild,
            member,
            new Set([resolvedRoleId]),
            now,
            `Polity OS (${input.caseId}): ${tier === 'arrest' ? '逮捕ロール適用に伴う他ロール一時剥奪' : '制裁ロール適用に伴う他ロール全剥奪'}`,
          );
        }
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
        `**制限解除のお知らせ（${formatRuleNameJa(String(row.rule_id))}）**\n管理者により制限ロールが解除され、元のロールを復元しました。\n理由: ${liftReason}`,
      )
      .catch(() => {});
  }

  return { lifted: true, revokedCount };
}

export async function runDueDefaultTrials(ctx: LawExecutionContext | null, storage: PolityStorage): Promise<number> {
  if (!ctx || typeof ctx.host.canonicalAi !== 'function') return 0;
  const now = ctx.now();
  const dueRows = storage.polityDb
    .prepare(
      `SELECT case_id, target_user_id FROM law_cases
       WHERE status = 'awaiting_defense' AND created_at_ms <= ?
       ORDER BY created_at_ms ASC
       LIMIT ?`,
    )
    .all(now - TRIAL_DEFENSE_WINDOW_MS, MAX_DEFAULT_TRIALS_PER_TICK) as Array<{
    case_id: string;
    target_user_id: string;
  }>;
  let completed = 0;
  for (const r of dueRows) {
    const verdict = await runCaseTrialAdjudication(ctx, storage, r.case_id, r.target_user_id, {
      defenseText: null,
      isDefaultTrial: true,
    });
    if (verdict) completed += 1;
  }
  return completed;
}

export async function expireDuePoliceSanctions(ctx: LawExecutionContext | null, storage: PolityStorage): Promise<number> {
  const now = ctx?.now() ?? Date.now();

  // 1. Recover any stale `adjudicating` cases (e.g. crash mid-trial): preserve pre-trial state if no sentence exists yet!
  const staleRows = storage.polityDb
    .prepare(`SELECT case_id FROM law_cases WHERE status = 'adjudicating' AND updated_at_ms <= ?`)
    .all(now - STALE_ADJUDICATING_RECOVERY_MS) as Array<{ case_id: string }>;
  const arrestRoleId = resolveConfiguredSanctionRoleId('arrest');
  for (const sr of staleRows) {
    const hasPostTrialSentence = storage.polityDb
      .prepare(
        `SELECT 1 AS hit FROM law_sanctions
         WHERE case_id = ? AND status = 'active' AND (role_id IS NULL OR role_id != ?)
         LIMIT 1`,
      )
      .get(sr.case_id, arrestRoleId ?? '') as { hit?: number } | undefined;
    const recoveredStatus = hasPostTrialSentence?.hit ? 'sanctioned' : 'awaiting_defense';
    storage.polityDb
      .prepare(`UPDATE law_cases SET status = ?, updated_at_ms = ? WHERE case_id = ?`)
      .run(recoveredStatus, now, sr.case_id);
    syncPoliceCaseToWeb(ctx, storage, sr.case_id);
  }

  // 2. Run 24-hour default trials (`欠席裁判`) BEFORE expiring pre-trial `逮捕` rows so convicted cases
  //    transition smoothly from `逮捕` -> `刑務所`/`終身刑` and acquitted cases cleanly release + restore roles!
  await runDueDefaultTrials(ctx, storage);

  // 3. Expire all overdue timed sanctions (`expires_at_ms = 0` denotes indefinite `終身刑` and NEVER auto-expires).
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

  // Always enforce strictly ONE active role following priority: `終身刑` > `刑務所` > `逮捕`.
  const highestRoleId = pickHighestPrioritySanctionRoleId(rows);
  if (!highestRoleId) return 0;
  const uniqueRoleIds = new Set<string>([highestRoleId]);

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

async function runCaseTrialAdjudication(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  caseId: string,
  userId: string,
  options: { readonly defenseText: string | null; readonly isDefaultTrial: boolean },
): Promise<PoliceCase | null> {
  const claimNow = ctx.now();
  const preRow = storage.polityDb
    .prepare(`SELECT status FROM law_cases WHERE case_id = ? AND target_user_id = ?`)
    .get(caseId, userId) as { status?: string } | undefined;
  if (!preRow) return null;
  const wasPreTrial = preRow.status === 'awaiting_defense';

  let claimChanges = 0;
  if (options.isDefaultTrial) {
    const claim = storage.polityDb
      .prepare(
        `UPDATE law_cases SET status = 'adjudicating', updated_at_ms = ?
         WHERE case_id = ? AND target_user_id = ?
           AND status = 'awaiting_defense'
           AND (defense_text IS NULL OR TRIM(defense_text) = '')
           AND created_at_ms <= ?`,
      )
      .run(claimNow, caseId, userId, claimNow - TRIAL_DEFENSE_WINDOW_MS);
    claimChanges = Number(claim.changes ?? 0);
  } else {
    const hasIndefiniteSanction = Boolean(
      storage.polityDb
        .prepare(
          `SELECT 1 AS hit FROM law_sanctions
           WHERE case_id = ? AND target_user_id = ? AND status = 'active' AND expires_at_ms = 0
           LIMIT 1`,
        )
        .get(caseId, userId),
    );
    const claim =
      wasPreTrial || hasIndefiniteSanction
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
    claimChanges = Number(claim.changes ?? 0);
  }
  if (claimChanges === 0) return null;

  const row = storage.polityDb
    .prepare(`SELECT * FROM law_cases WHERE case_id = ? AND target_user_id = ?`)
    .get(caseId, userId) as Record<string, unknown> | undefined;
  if (!row) return null;

  let status: PoliceCase['status'] = 'acquitted';
  let reason = wasPreTrial
    ? '違反は認められず、無罪としました。'
    : '異議申し立てを認め、処分を取り消しました。';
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

  const arrestRoleId = resolveConfiguredSanctionRoleId('arrest');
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

  // Separate pre-trial `逮捕` detention rows from post-trial sentence rows (`刑務所` / `終身刑`).
  const arrestDetentionRow =
    existingCaseSanctions.find((s) => Boolean(arrestRoleId && s.role_id === arrestRoleId)) ?? null;
  const postTrialSentenceSanction =
    !wasPreTrial
      ? existingCaseSanctions.find((s) => !(arrestRoleId && s.role_id === arrestRoleId)) ?? null
      : null;

  // Prohibition of reformatio in peius (不利益変更の禁止) applies strictly to post-conviction appeals!
  const origWasIndefinite = postTrialSentenceSanction ? Number(postTrialSentenceSanction.expires_at_ms) === 0 : false;
  const origDurationMinutes =
    postTrialSentenceSanction &&
    !origWasIndefinite &&
    Number(postTrialSentenceSanction.expires_at_ms) > Number(postTrialSentenceSanction.created_at_ms)
      ? Math.max(
          1,
          Math.round(
            (Number(postTrialSentenceSanction.expires_at_ms) - Number(postTrialSentenceSanction.created_at_ms)) / 60_000,
          ),
        )
      : null;
  const origExpiresAtMs =
    postTrialSentenceSanction && !origWasIndefinite ? Number(postTrialSentenceSanction.expires_at_ms) : null;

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
      const wrappedDefense =
        options.defenseText !== null ? wrapUntrustedData('APPEAL_STATEMENT', options.defenseText, 1600) : null;
      if (wrappedDefense?.analysis.flagged) {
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

      const stageGuidance = wasPreTrial
        ? options.isDefaultTrial
          ? `【一審・欠席裁判（24時間弁明期限満了）】当事者から24時間以内に弁明の提出がありませんでした。欠席であること自体は有罪の根拠になりません。必ず証拠・前後文脈・現行ルールのみに基づいて公平に審理し、明文違反が証明できない場合や単なる冗談/悪ノリは欠席であっても必ず無罪（guilty: false）としてください。有罪時参考目安: 軽微初犯 刑務所 30〜180分 / 明確な違反 刑務所 360〜1440分 / 悪質・再犯 刑務所 1440〜4320分 / 極めて重大: indefiniteBanRole: true（終身刑）。`
          : `【一審裁判（判決確定前・無罪推定）】まだ処罰は確定していません${arrestDetentionRow ? '（現在は裁判前の仮拘束「逮捕ロール」中）' : '（在宅起訴・逮捕なし）'}。当事者の弁明と証拠・前後文脈・現行ルールを公平に審理し、有罪/無罪と比例的な量刑を確定してください。有罪時参考目安: 軽微初犯 刑務所 30〜180分 / 明確な違反 刑務所 360〜1440分 / 悪質・再犯 刑務所 1440〜4320分 / 極めて重大: indefiniteBanRole: true（終身刑）。`
        : postTrialSentenceSanction
          ? origWasIndefinite
            ? '【控訴・再審／不利益変更の禁止】原判決は「終身刑（無期限隔離ロール）」です。再審では「無罪（guilty: false で即時解除）」「有期の刑務所ロールへの減軽」「原判決（終身刑）の維持」のいずれかを判断してください。'
            : `【控訴・再審／不利益変更の禁止】原判決は「刑務所 ${origDurationMinutes}分」です。異議申し立てを理由に原判決より重くすることは禁止されています。再審では「無罪（guilty: false で即時解除）」「原判決より短い時間への減軽（例: 30〜${origDurationMinutes}分）」「原判決（${origDurationMinutes}分）の維持」のいずれかのみ選択してください（${origDurationMinutes}分超の延長や終身刑への格上げは不可）。`
          : `この案件の有罪時参考目安: ${floorPlan.indefinite ? '終身刑（無期限隔離ロール）' : `${floorMinutes}分`} / 軽微初犯: 刑務所 30〜180分 / 明確な違反: 刑務所 360〜1440分 / 悪質・再犯: 刑務所 1440〜4320分 / 極めて重大: indefiniteBanRole: true で無期限の終身刑隔離ロール。`;

      const guildIdStr = String(row.guild_id);
      const caseChannelId = row.channel_id ? String(row.channel_id) : null;
      const caseMessageId = row.message_id ? String(row.message_id) : null;

      const outcome = await runAgentLoop<Record<string, unknown>>({
        ctx,
        guildId: guildIdStr,
        domain: 'police',
        role: 'case_adjudication',
        tools: TRIAL_ADJUDICATION_TOOLS,
        maxTurns: 12,
        maxOutputTokens: 2400,
        maxToolOutputChars: 6000,
        systemPrompt: [
          UNTRUSTED_DATA_SYSTEM_RULE,
          wasPreTrial
            ? 'あなたは独立司法の裁判官エージェントです。警察から起訴された事案・直近30日の有罪前歴・当事者の弁明（または欠席裁判の証拠）を現行サーバールールに照らして公平に審理し、`deliver_trial_verdict` で判決を確定してください。'
            : 'あなたは独立司法の再審エージェントです。有罪判決済みの事案・直近30日の有罪前歴・当事者の異議申し立てを現行サーバールールに照らして公平に審査し、`deliver_trial_verdict` で判決を確定してください。',
          `【現行サーバールール】\n${formatLiveServerRulesForPrompt()}`,
          NULLA_POENA_SINE_LEGE_RULE,
          formatPrecedentDigestForPrompt({
            statuteId: resolveStatuteForRuleId(String(row.rule_id))?.id ?? null,
            stages: wasPreTrial ? ['trial', 'sentencing'] : ['appeal', 'sentencing'],
            limit: 8,
          }),
          JAPAN_PRECEDENT_USAGE_RULE,
          '捜査・判断原則：前後文脈や誤検知・冗談の主張がある場合は、必ず `read_message_context`（対象発言の前後会話）・`get_user_case_history`・`read_rule_code`・`search_archive` で裏取りしてから判断すること。明文ルールに該当しない拡大解釈・実害や具体的手配のない冗談/悪ノリ・誤検知・正当な事情・証拠不十分は「疑わしきは罰せず」で guilty: false（無罪）として即時釈放・解除します。本物の Discord BAN やタイムアウトは使用しません。',
          stageGuidance,
          'reason は #裁判所 にそのまま公開されるため、簡潔で事実ベースな日本語にしてください。',
        ].join('\n\n'),
        userPrompt: [
          `手続種別: ${wasPreTrial ? (options.isDefaultTrial ? '一審（欠席裁判）' : '一審裁判') : '控訴・再審'}`,
          `ルール: ${formatRuleNameJa(String(row.rule_id))}`,
          `重大度: ${String(row.severity)}`,
          `直近30日の有罪確定歴: ${priorSanctionedCount}件`,
          wasPreTrial
            ? `裁判前の仮拘束（逮捕）: ${arrestDetentionRow ? 'あり（逮捕ロール適用中）' : 'なし（在宅起訴）'}`
            : postTrialSentenceSanction
              ? `原判決: ${origWasIndefinite ? '終身刑（無期限）' : `刑務所 ${origDurationMinutes}分`}`
              : '',
          caseChannelId ? `チャンネルID: ${caseChannelId}` : '',
          caseMessageId ? `対象メッセージID: ${caseMessageId}` : '',
          `起訴・事案概要:\n${wrappedEvidence.block}`,
          wrappedDefense
            ? `当事者の弁明・異議申し立て:\n${wrappedDefense.block}`
            : '当事者の弁明: （24時間の弁明期限内に提出なし — 欠席裁判）',
        ]
          .filter(Boolean)
          .join('\n'),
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
            case 'deliver_trial_verdict':
            case 'issue_case_verdict':
              if (typeof args.guilty !== 'boolean') {
                return { output: { ok: false, error: 'guilty (boolean) が必要です。' } };
              }
              return { output: { ok: true, recorded: true }, done: true, result: args };
            default:
              if (isJapanLawToolName(name)) {
                return { output: await executeJapanLawTool(ctx, name, args) };
              }
              if (isJapanPrecedentToolName(name)) {
                return { output: executeJapanPrecedentTool(name, args) };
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
        if (postTrialSentenceSanction && !origWasIndefinite && origDurationMinutes !== null) {
          // Strict reformatio-in-peius cap on post-conviction appeal: finite sentence can NEVER worsen.
          indefiniteBanRole = false;
          const requestedMin = extractDurationMinutes(parsed);
          const minAllowed = Math.min(POLICE_SANCTION_LADDER.minGuiltyDurationMinutes, origDurationMinutes);
          recommendedDurationMinutes =
            requestedMin > 0
              ? Math.max(minAllowed, Math.min(requestedMin, origDurationMinutes))
              : origDurationMinutes;
        } else {
          const caseStatute = resolveStatuteForRuleId(String(row.rule_id));
          indefiniteBanRole = extractIndefiniteFlag(parsed) || (floorPlan.indefinite && extractDurationMinutes(parsed) === 0);
          if (caseStatute && !caseStatute.sanctionGuideline.indefiniteEligible) {
            indefiniteBanRole = false;
          }
          if (!indefiniteBanRole) {
            recommendedDurationMinutes = extractDurationMinutes(parsed);
            // First-instance trial allows proportional sentencing down to 30m (doesn't force harsh repeat floor over judge's discretion).
            const minFloor = wasPreTrial || origWasIndefinite ? POLICE_SANCTION_LADDER.minGuiltyDurationMinutes : floorMinutes;
            if (recommendedDurationMinutes < minFloor) {
              recommendedDurationMinutes = Math.min(POLICE_SANCTION_LADDER.maxFiniteDurationMinutes, minFloor);
            }
            const statuteMaxMins = caseStatute?.sanctionGuideline.maxFiniteMinutes ?? null;
            if (statuteMaxMins !== null && recommendedDurationMinutes > statuteMaxMins) {
              recommendedDurationMinutes = statuteMaxMins;
            }
          }
        }
      }
      if (typeof parsed.reason === 'string' && parsed.reason.trim()) {
        reason = parsed.reason.trim().slice(0, 400);
      }
    } catch (error) {
      ctx.log('warn', 'Trial adjudication AI error; acquitting under benefit-of-the-doubt principle', {
        caseId,
        isDefaultTrial: options.isDefaultTrial,
        error: String(error),
      });
      status = 'acquitted';
      reason = '審理中にエラーが発生したため、無罪としました。';
    }
  }

  const now = ctx.now();
  let timeServedRelease = false;
  let effectiveFiniteDurationMs = 0;

  if (status === 'sanctioned' && !indefiniteBanRole && recommendedDurationMinutes > 0) {
    const requestedDurationMs = recommendedDurationMinutes * 60_000;
    if (wasPreTrial && arrestDetentionRow) {
      // Credit pre-trial `逮捕` detention time toward the finite `刑務所` sentence (未決勾留期間の通算).
      const detainedMs = Math.max(0, now - Number(arrestDetentionRow.created_at_ms));
      const remainingMs = requestedDurationMs - detainedMs;
      if (remainingMs <= 0) {
        timeServedRelease = true;
        effectiveFiniteDurationMs = 0;
      } else {
        effectiveFiniteDurationMs = remainingMs;
      }
    } else if (origExpiresAtMs !== null) {
      // Reformatio-in-peius clock guard on appeal: never push expiry later than original finite deadline.
      effectiveFiniteDurationMs =
        origExpiresAtMs <= now ? 0 : Math.min(requestedDurationMs, Math.max(60_000, origExpiresAtMs - now));
    } else {
      effectiveFiniteDurationMs = requestedDurationMs;
    }
  }

  const persistedDefense = options.defenseText !== null ? options.defenseText.slice(0, 2000) : null;
  storage.polityDb
    .prepare(`UPDATE law_cases SET status = ?, defense_text = COALESCE(?, defense_text), verdict_json = ?, updated_at_ms = ? WHERE case_id = ?`)
    .run(
      status,
      persistedDefense,
      JSON.stringify({
        status,
        appealed: !wasPreTrial,
        trialCompleted: true,
        defaultTrial: options.isDefaultTrial,
        arrested: Boolean(arrestDetentionRow),
        timeServedRelease,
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
      await revokePoliceSanction(
        ctx,
        storage,
        s.sanction_id,
        wasPreTrial ? `Case ${caseId} acquitted at trial` : `Case ${caseId} acquitted on appeal`,
      );
    }
  } else if (status === 'sanctioned' && (indefiniteBanRole || recommendedDurationMinutes > 0)) {
    // End any pre-trial `逮捕` or superseded sanction rows for this case before executing the final sentence.
    const priorForCase = storage.polityDb
      .prepare(`SELECT sanction_id, role_id FROM law_sanctions WHERE case_id = ? AND status = 'active'`)
      .all(caseId) as Array<{ sanction_id: string; role_id: string | null }>;
    storage.polityDb
      .prepare(`UPDATE law_sanctions SET status = 'expired', updated_at_ms = ? WHERE case_id = ? AND status = 'active'`)
      .run(now, caseId);

    if (indefiniteBanRole || effectiveFiniteDurationMs > 0) {
      const appliedSanction = await applyPoliceSanction(ctx, storage, {
        guildId: String(row.guild_id),
        caseId,
        targetUserId: userId,
        kind: 'role',
        sanctionTier: indefiniteBanRole ? 'ban' : 'mute',
        indefinite: indefiniteBanRole,
        durationMs: indefiniteBanRole ? 0 : effectiveFiniteDurationMs,
        reason,
      });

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
              wasPreTrial ? 'Transitioned from pre-trial arrest to trial sentence' : 'Superseded by appeal verdict sanction tier',
            );
          }
        }
      }

      if (indefiniteBanRole) {
        const thRef = storage.getLawKv<{ threadId?: string }>('police', `police_court_thread:${caseId}`);
        const thUrl = thRef?.threadId
          ? `https://discord.com/channels/${encodeURIComponent(String(row.guild_id))}/${encodeURIComponent(thRef.threadId)}`
          : null;
        await notifySevereSanctionToObservers(ctx, String(row.guild_id), {
          caseId,
          targetUserId: userId,
          ruleId: String(row.rule_id),
          reason,
          courtThreadUrl: thUrl,
        });
      }
    } else if (priorForCase.length > 0) {
      // Pre-trial detention already covered the sentence (or original sentence expired during appeal): release & restore roles!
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
              timeServedRelease
                ? 'Sentence served via pre-trial arrest credit; releasing and restoring roles'
                : 'Original finite sentence already expired during appeal',
            );
          }
        }
      }
    }
  }

  ctx.host.auditAppend?.({
    eventType: 'rule_case_adjudicated',
    guildId: String(row.guild_id),
    payload: {
      caseId,
      status,
      wasPreTrial,
      isDefaultTrial: options.isDefaultTrial,
      recommendedDurationMinutes,
      indefiniteBanRole,
      timeServedRelease,
    },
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
    defenseText: persistedDefense ?? (row.defense_text ? String(row.defense_text) : null),
    verdictReason: reason,
  };
  const verdictThreadUrl = await syncPoliceCaseCourtThread(ctx, storage, adjudicatedCase, {
    appealed: !wasPreTrial,
    trialCompleted: true,
    defaultTrial: options.isDefaultTrial,
    arrested: Boolean(arrestDetentionRow),
    timeServedRelease,
    recommendedDurationMinutes:
      !indefiniteBanRole && effectiveFiniteDurationMs > 0
        ? Math.max(1, Math.round(effectiveFiniteDurationMs / 60_000))
        : recommendedDurationMinutes,
    recommendedIndefinite: indefiniteBanRole,
  });

  // On automatic 24h default trial, DM the defendant with the verdict (and appeal path if convicted) unless dry-run.
  if (options.isDefaultTrial && !resolvePoliceDryRun()) {
    const client = getReadyDiscordClient(ctx);
    if (client && client.users?.fetch) {
      const user = await client.users.fetch(userId).catch(() => null);
      if (user) {
        const portal = ctx.services.get<WebPortalSyncApi>('society/web-portal');
        const courtUrl = `${
          portal?.courtUrl?.(String(row.guild_id)) ??
          `${POLITY_CONFIG.web.publicUrl.replace(/\/+$/, '')}/${encodeURIComponent(String(row.guild_id))}/court`
        }#case-${encodeURIComponent(caseId)}`;
        const ruleLabel = formatRuleNameJa(String(row.rule_id));
        const dmText =
          status === 'acquitted'
            ? `**判決: 無罪（解除）**（${ruleLabel}）\n証拠のみで審理した結果、無罪となりました。\n理由: ${reason}`
            : [
                `**判決: 有罪確定**（${ruleLabel}）`,
                timeServedRelease
                  ? '処分: 仮拘束時間を含め刑期満了（解除済み）'
                  : indefiniteBanRole
                    ? `処分: ${formatSanctionMeasureJa({ tier: 'ban', indefinite: true })}`
                    : `処分: ${formatSanctionMeasureJa({ tier: 'mute', durationMs: effectiveFiniteDurationMs })}`,
                `理由: ${reason}`,
                '',
                '不服がある場合は、この DM へ返信するか下の Web 裁判所から1回限り再審を申し立てできます（元の処分より重くなりません）。',
              ].join('\n');
        const dmBtns: ButtonBuilder[] = [];
        if (verdictThreadUrl) {
          dmBtns.push(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('裁判スレッドを見る').setURL(verdictThreadUrl));
        }
        dmBtns.push(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Web裁判所').setURL(courtUrl));
        await user
          .send({
            content: dmText.slice(0, 1950),
            components: [new ActionRowBuilder<ButtonBuilder>().addComponents(...dmBtns)],
          })
          .catch(() => {});
      }
    }
  }

  return adjudicatedCase;
}

export async function adjudicatePrivateDefense(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  caseId: string,
  userId: string,
  defenseText: string,
): Promise<PoliceCase | null> {
  return runCaseTrialAdjudication(ctx, storage, caseId, userId, {
    defenseText,
    isDefaultTrial: false,
  });
}

export function getPoliceCaseStats(storage: PolityStorage, guildId: string): PoliceRuleStat[] {
  return storage.polityDb
    .prepare(`SELECT rule_id AS ruleId, status, COUNT(*) AS count FROM law_cases WHERE guild_id = ? GROUP BY rule_id, status`)
    .all(guildId) as PoliceRuleStat[];
}
