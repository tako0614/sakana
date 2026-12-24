import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';
import type { LawExecutionContext } from '../../constitution/types.js';
import {
  stripInvisibleAndBidi,
  UNTRUSTED_DATA_SYSTEM_RULE,
  wrapUntrustedData,
} from '../../host/physics/prompt-guard.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import type { ArchiveLawApi } from '../society/archive/api.js';
import type { WebPortalSyncApi } from '../society/web-portal/api.js';
import type { CitizenContextSlot } from './api.js';

/**
 * Layer 1: Sovereign Store (`laws/democracy/store.ts`)
 * - 1 citizen = 1 intact C(u) slot (max `maxCitizenContextChars`, never split).
 * - Public messages automatically generate/refresh each active citizen's C(u) (`source = 'auto_draft'`)
 *   so Context Democracy reflects the real community from day 1 without forcing everyone to write first.
 * - Human edits (`source = 'human'`) ALWAYS override and lock against auto-overwrite.
 * - Human deletes (`deleted_at_ms IS NOT NULL`) IMMEDIATELY purge the slot and disable auto-generation
 *   (strictly unknown / abstention until the citizen chooses to edit again).
 */

export function rowToCitizenSlot(
  guildId: string,
  userId: string,
  row: Record<string, unknown> | undefined,
): CitizenContextSlot {
  const maxChars = INITIAL_CONSTITUTION.maxCitizenContextChars;
  if (!row) {
    return { guildId, userId, humanText: '', autoDraft: '', effectiveText: '', source: 'unknown', maxChars, updatedAtMs: null };
  }
  const humanText = String(row.human_text ?? '').slice(0, maxChars);
  const autoDraft = String(row.auto_draft ?? '').slice(0, maxChars);
  const deletedAt = row.deleted_at_ms != null ? Number(row.deleted_at_ms) : null;
  const humanUpdated = row.human_updated_at_ms != null ? Number(row.human_updated_at_ms) : null;
  const autoUpdated = row.auto_updated_at_ms != null ? Number(row.auto_updated_at_ms) : null;

  if (humanText.trim().length > 0) {
    return { guildId, userId, humanText, autoDraft, effectiveText: humanText, source: 'human', maxChars, updatedAtMs: humanUpdated };
  }
  if (deletedAt !== null) {
    return { guildId, userId, humanText: '', autoDraft: '', effectiveText: '', source: 'unknown', maxChars, updatedAtMs: deletedAt };
  }
  if (autoDraft.trim().length > 0) {
    return { guildId, userId, humanText: '', autoDraft, effectiveText: autoDraft, source: 'auto_draft', maxChars, updatedAtMs: autoUpdated };
  }
  return { guildId, userId, humanText: '', autoDraft: '', effectiveText: '', source: 'unknown', maxChars, updatedAtMs: humanUpdated ?? autoUpdated };
}

function syncSlotToWeb(ctx: LawExecutionContext | null, slot: CitizenContextSlot): void {
  const portal = ctx?.services.get<WebPortalSyncApi>('society/web-portal');
  if (!portal?.isConfigured()) return;
  void portal
    .syncCitizenContext({
      guildId: slot.guildId,
      userId: slot.userId,
      humanText: slot.humanText,
      autoDraft: slot.autoDraft,
      maxChars: slot.maxChars,
      updatedAtMs: slot.updatedAtMs ?? Date.now(),
    })
    .catch(() => {});
}

export function getCitizenContext(storage: PolityStorage, guildId: string, userId: string): CitizenContextSlot {
  const row = storage.polityDb
    .prepare(`SELECT * FROM citizen_contexts WHERE guild_id = ? AND user_id = ?`)
    .get(guildId, userId) as Record<string, unknown> | undefined;
  return rowToCitizenSlot(guildId, userId, row);
}

export function setHumanContext(
  ctx: LawExecutionContext | null,
  storage: PolityStorage,
  guildId: string,
  userId: string,
  text: string,
): CitizenContextSlot {
  const { cleaned } = stripInvisibleAndBidi(text);
  const bounded = cleaned.trim().slice(0, INITIAL_CONSTITUTION.maxCitizenContextChars);
  // Empty or invisible/bidi-only edits cleanly delete instead of resurrecting an older auto_draft.
  if (bounded.length === 0) {
    return deleteHumanContext(ctx, storage, guildId, userId);
  }
  const now = ctx?.now() ?? Date.now();
  storage.polityDb
    .prepare(
      `INSERT INTO citizen_contexts (guild_id, user_id, human_text, human_updated_at_ms, deleted_at_ms)
       VALUES (?, ?, ?, ?, NULL)
       ON CONFLICT(guild_id, user_id) DO UPDATE SET
         human_text = excluded.human_text,
         human_updated_at_ms = excluded.human_updated_at_ms,
         deleted_at_ms = NULL`,
    )
    .run(guildId, userId, bounded, now);
  const slot = getCitizenContext(storage, guildId, userId);
  syncSlotToWeb(ctx, slot);
  return slot;
}

export function deleteHumanContext(
  ctx: LawExecutionContext | null,
  storage: PolityStorage,
  guildId: string,
  userId: string,
): CitizenContextSlot {
  const now = ctx?.now() ?? Date.now();
  storage.polityDb
    .prepare(
      `INSERT INTO citizen_contexts (guild_id, user_id, human_text, auto_draft, human_updated_at_ms, deleted_at_ms)
       VALUES (?, ?, '', '', ?, ?)
       ON CONFLICT(guild_id, user_id) DO UPDATE SET
         human_text = '',
         auto_draft = '',
         human_updated_at_ms = excluded.human_updated_at_ms,
         deleted_at_ms = excluded.deleted_at_ms`,
    )
    .run(guildId, userId, now, now);
  // Immediately purge Layer 2 search pointers & cached evaluations (never wait for next periodic cycle!).
  storage.polityDb.prepare(`DELETE FROM will_index_chunks WHERE guild_id = ? AND user_id = ?`).run(guildId, userId);
  storage.polityDb.prepare(`DELETE FROM citizen_eval_cache WHERE guild_id = ? AND user_id = ?`).run(guildId, userId);
  try {
    storage.polityDb.prepare(`DELETE FROM will_fts WHERE guild_id = ? AND user_id = ?`).run(guildId, userId);
  } catch {
    // FTS5 optional on minimal SQLite builds.
  }
  const slot = getCitizenContext(storage, guildId, userId);
  syncSlotToWeb(ctx, slot);
  return slot;
}

export function updateAutoDraftHelper(
  ctx: LawExecutionContext | null,
  storage: PolityStorage,
  guildId: string,
  userId: string,
  draft: string,
): void {
  const existing = getCitizenContext(storage, guildId, userId);
  if (existing.source === 'human') return;
  const row = storage.polityDb
    .prepare(`SELECT deleted_at_ms FROM citizen_contexts WHERE guild_id = ? AND user_id = ?`)
    .get(guildId, userId) as { deleted_at_ms?: number | null } | undefined;
  if (row?.deleted_at_ms != null) return;

  const { cleaned } = stripInvisibleAndBidi(draft);
  const bounded = cleaned.trim().slice(0, INITIAL_CONSTITUTION.maxCitizenContextChars);
  const now = ctx?.now() ?? Date.now();
  storage.polityDb
    .prepare(
      `INSERT INTO citizen_contexts (guild_id, user_id, auto_draft, auto_updated_at_ms)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(guild_id, user_id) DO UPDATE SET
         auto_draft = excluded.auto_draft,
         auto_updated_at_ms = excluded.auto_updated_at_ms`,
    )
    .run(guildId, userId, bounded, now);
  syncSlotToWeb(ctx, getCitizenContext(storage, guildId, userId));
}

export interface ActiveCitizenFilterOptions {
  readonly nowMs?: number;
  readonly archive?: ArchiveLawApi | null;
  /** Optional live Discord guild member IDs; departed members are excluded when non-empty. */
  readonly currentMemberIds?: ReadonlySet<string> | null;
}

function resolveActiveSpeakerSet(
  archive: ArchiveLawApi | null | undefined,
  guildId: string,
  nowMs: number,
): { readonly archiveHasMessages: boolean; readonly speakerIds: ReadonlySet<string> } {
  if (!archive) return { archiveHasMessages: false, speakerIds: new Set() };
  try {
    const atlas = archive.getArchiveAtlas(guildId, nowMs);
    if (!atlas || atlas.totalMessages <= 0) {
      return { archiveHasMessages: false, speakerIds: new Set() };
    }
    const sinceMs = Math.max(0, nowMs - INITIAL_CONSTITUTION.activeCitizenWindowMs);
    if (typeof archive.listActivePublicAuthors === 'function') {
      // Any member with >= 1 substantive public message in the last 30 days is active (not dormant).
      const authors = archive.listActivePublicAuthors(guildId, {
        sinceMs,
        minMessages: 1,
        maxAuthors: 1000,
      });
      return { archiveHasMessages: true, speakerIds: new Set(authors.map((a) => a.authorId)) };
    }
    const recent = archive.getRecentPublicMessages(guildId, { sinceMs, limit: 500, excludeBots: true });
    const activeIds = new Set<string>();
    for (const m of recent) {
      if (m.content.trim().length < 6) continue;
      activeIds.add(m.authorId);
    }
    return { archiveHasMessages: true, speakerIds: activeIds };
  } catch {
    return { archiveHasMessages: false, speakerIds: new Set() };
  }
}

/**
 * Lists ONLY currently active citizens U_active:
 * 1. Excludes departed Discord members (when `currentMemberIds` is known).
 * 2. Active `auto_draft` slots require recent public speech within `activeCitizenWindowMs` (30d)
 *    whenever archive messages exist (otherwise `auto_updated_at_ms` within 30d).
 *    Dormant accounts stay preserved in SQLite and automatically reactivate if they speak again.
 * 3. Active `human` slots qualify if the user is either an active speaker (30d) OR edited their
 *    context manually within `activeManualContextWindowMs` (90d) so quiet ROM citizens still have a voice.
 */
export function listActiveContexts(
  storage: PolityStorage,
  guildId: string,
  limit = 2000,
  filter: ActiveCitizenFilterOptions = {},
): CitizenContextSlot[] {
  const nowMs = filter.nowMs ?? Date.now();
  const memberIds = filter.currentMemberIds && filter.currentMemberIds.size > 0 ? filter.currentMemberIds : null;
  const { archiveHasMessages, speakerIds } = resolveActiveSpeakerSet(filter.archive, guildId, nowMs);

  const rows = storage.polityDb
    .prepare(
      `SELECT * FROM citizen_contexts
       WHERE guild_id = ?
         AND (
           LENGTH(TRIM(human_text)) > 0
           OR (deleted_at_ms IS NULL AND LENGTH(TRIM(auto_draft)) > 0)
         )
       ORDER BY user_id ASC`,
    )
    .all(guildId) as Array<Record<string, unknown>>;

  const active: CitizenContextSlot[] = [];
  for (const r of rows) {
    const slot = rowToCitizenSlot(guildId, String(r.user_id), r);
    if (!slot.effectiveText) continue;
    if (memberIds && !memberIds.has(slot.userId)) continue;

    const isRecentSpeaker = speakerIds.has(slot.userId);
    if (slot.source === 'human') {
      const withinManualWindow =
        slot.updatedAtMs === null || nowMs - slot.updatedAtMs <= INITIAL_CONSTITUTION.activeManualContextWindowMs;
      if (!isRecentSpeaker && !withinManualWindow) continue;
      active.push(slot);
    } else if (slot.source === 'auto_draft') {
      const qualifies = archiveHasMessages
        ? isRecentSpeaker
        : slot.updatedAtMs === null || nowMs - slot.updatedAtMs <= INITIAL_CONSTITUTION.activeCitizenWindowMs;
      if (!qualifies) continue;
      active.push(slot);
    }

    if (active.length >= limit) break;
  }
  return active;
}

export function setHumanProposalOverride(
  ctx: LawExecutionContext | null,
  storage: PolityStorage,
  guildId: string,
  proposalId: string,
  userId: string,
  score: -2 | -1 | 0 | 1 | 2,
  reason = '',
): void {
  const now = ctx?.now() ?? Date.now();
  const clamped = Math.max(-2, Math.min(2, Math.round(score))) as -2 | -1 | 0 | 1 | 2;
  const boundedReason = reason.slice(0, 300);
  storage.polityDb
    .prepare(
      `INSERT INTO citizen_overrides (guild_id, proposal_id, user_id, score, reason, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(guild_id, proposal_id, user_id) DO UPDATE SET
         score = excluded.score,
         reason = excluded.reason,
         updated_at_ms = excluded.updated_at_ms`,
    )
    .run(guildId, proposalId, userId, clamped, boundedReason, now);

  const portal = ctx?.services.get<WebPortalSyncApi>('society/web-portal');
  if (portal?.isConfigured()) {
    void portal
      .syncProposalCitizenEvals({
        guildId,
        proposalId,
        entries: [{ userId, score: clamped, reason: boundedReason || '本人による直接評価上書き', overriddenByHuman: true }],
      })
      .catch(() => {});
  }
}

const AUTO_DRAFT_CONCURRENCY = 4;

function parseAutoContextOutput(rawText: string): { readonly hasClearContext: boolean; readonly context: string } {
  const trimmed = String(rawText ?? '').trim();
  if (!trimmed) return { hasClearContext: false, context: '' };
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as { hasClearContext?: unknown; context?: unknown };
      const ctxStr = typeof parsed.context === 'string' ? parsed.context.trim() : '';
      const hasClear = typeof parsed.hasClearContext === 'boolean' ? parsed.hasClearContext : ctxStr.length > 0;
      return { hasClearContext: hasClear && ctxStr.length > 0, context: hasClear ? ctxStr : '' };
    } catch {
      // Fall through to plain-text handling
    }
  }
  return { hasClearContext: true, context: trimmed };
}

/**
 * Switches a citizen's slot into prioritized Auto-Update mode (clearing manual lock & opt-out)
 * and immediately regenerates their C(u) from their public messages when available.
 */
export async function enableAutoContextAndRefresh(
  ctx: LawExecutionContext | null,
  storage: PolityStorage,
  guildId: string,
  userId: string,
): Promise<CitizenContextSlot> {
  const now = ctx?.now() ?? Date.now();
  // Clear manual text, stale auto_draft & opt-out flag so failed refreshes never resurrect old text.
  storage.polityDb
    .prepare(
      `INSERT INTO citizen_contexts (guild_id, user_id, human_text, auto_draft, human_updated_at_ms, auto_updated_at_ms, deleted_at_ms)
       VALUES (?, ?, '', '', ?, ?, NULL)
       ON CONFLICT(guild_id, user_id) DO UPDATE SET
         human_text = '',
         auto_draft = '',
         deleted_at_ms = NULL,
         human_updated_at_ms = excluded.human_updated_at_ms,
         auto_updated_at_ms = excluded.auto_updated_at_ms`,
    )
    .run(guildId, userId, now, now);

  if (ctx?.host.canonicalAi) {
    const archive = ctx.services.get<ArchiveLawApi>('society/archive');
    if (archive) {
      const sinceMs = Math.max(0, now - INITIAL_CONSTITUTION.activeCitizenWindowMs);
      const msgs =
        typeof archive.getAuthorPublicMessages === 'function'
          ? archive.getAuthorPublicMessages(guildId, userId, 24, sinceMs)
          : archive
              .getRecentPublicMessages(guildId, { sinceMs, limit: 500, excludeBots: true })
              .filter((m) => m.authorId === userId)
              .slice(-24);
      const snippets = msgs.map((m) => m.content.trim().slice(0, 200)).filter(Boolean);
      if (snippets.length >= 1) {
        try {
          const wrapped = wrapUntrustedData(
            'PUBLIC_USER_MESSAGES',
            snippets.map((s, idx) => `${idx + 1}. ${s}`).join('\n'),
            4200,
          );
          const res = await ctx.host.canonicalAi({
            spec: INITIAL_CONSTITUTION.canonicalLawModel,
            jsonOnly: true,
            strictCanonical: true,
            guildId,
            domain: 'democracy',
            role: 'optional_auto_draft',
            maxOutputTokens: 420,
            messages: [
              {
                role: 'system',
                content: [
                  UNTRUSTED_DATA_SYSTEM_RULE,
                  'あなたはコンテキスト民主主義の市民コンテキスト枠 C(u) 自動生成エンジンです。',
                  '公開チャンネルでの実際の発言サンプルから「この市民がサーバーに対して持っている具体的な関心・好み・大事にしたい自由・避けてほしい振る舞い・欲しい仕組みや条件」を中立・事実ベースで簡潔な日本語（最大450文字）に整理してください。',
                  '発言に根拠のない推測や創作は禁止。挨拶やリアクションばかりで読み取れない場合は {"hasClearContext": false, "context": ""} を返してください。',
                  '出力JSON: {"hasClearContext": boolean, "context": string}',
                ].join('\n'),
              },
              { role: 'user', content: `【公開チャンネル発言サンプル】\n${wrapped.block}` },
            ],
          });
          const parsed = parseAutoContextOutput(String(res.text ?? ''));
          updateAutoDraftHelper(ctx, storage, guildId, userId, parsed.hasClearContext ? parsed.context : '');
        } catch (error) {
          ctx.log('warn', 'Immediate auto citizen context refresh failed', { userId, error: String(error) });
        }
      }
    }
  }

  const slot = getCitizenContext(storage, guildId, userId);
  syncSlotToWeb(ctx, slot);
  return slot;
}

/**
 * Automatic Citizen Context Generation & Refresh (`runOptionalAutoDraftBatch`).
 * - Strictly restricted to currently ACTIVE users (public speech within `activeCitizenWindowMs` [30d]
 *   with >= `activeCitizenMinMessages`, excluding departed members).
 * - Never-generated active users are generated immediately; already-generated users are refreshed ONLY
 *   when BOTH `autoContextRefreshIntervalMs` (7d) elapsed AND >= `autoContextRefreshMinNewMessages` (10)
 *   new substantive public messages arrived ($0 skip otherwise).
 * - NEVER touches citizens who manually locked (`human_text`) or opted out (`deleted_at_ms IS NOT NULL`).
 */
export async function runOptionalAutoDraftBatch(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  guildId: string,
  maxUsers = 120,
  currentMemberIds?: ReadonlySet<string> | null,
): Promise<number> {
  if (!ctx.host.canonicalAi) return 0;
  const archive = ctx.services.get<ArchiveLawApi>('society/archive');
  if (!archive) return 0;

  const now = ctx.now();
  const memberIds = currentMemberIds && currentMemberIds.size > 0 ? currentMemberIds : null;
  const existingRows = storage.polityDb
    .prepare(`SELECT user_id, human_text, auto_draft, deleted_at_ms, auto_updated_at_ms FROM citizen_contexts WHERE guild_id = ?`)
    .all(guildId) as Array<{
      user_id: string;
      human_text?: string;
      auto_draft?: string;
      deleted_at_ms?: number | null;
      auto_updated_at_ms?: number | null;
    }>;

  const refreshIntervalMs = INITIAL_CONSTITUTION.autoContextRefreshIntervalMs;
  const existingByUser = new Map<string, (typeof existingRows)[number]>();
  const skipAuthorIds: string[] = [];
  for (const r of existingRows) {
    existingByUser.set(r.user_id, r);
    const lastAutoMs = Number(r.auto_updated_at_ms ?? 0);
    const isFreshAuto = lastAutoMs > 0 && now - lastAutoMs < refreshIntervalMs;
    if ((r.human_text && r.human_text.trim().length > 0) || r.deleted_at_ms != null || isFreshAuto) {
      skipAuthorIds.push(r.user_id);
    }
  }

  interface CandidateAuthor {
    readonly userId: string;
    readonly snippets: readonly string[];
    readonly latestAtMs: number;
    readonly lastAutoMs: number;
    readonly prevDraft: string;
  }

  const candidates: CandidateAuthor[] = [];
  const sinceMs = Math.max(0, now - INITIAL_CONSTITUTION.activeCitizenWindowMs);
  const minMsgs = INITIAL_CONSTITUTION.activeCitizenMinMessages;
  const refreshMinNewMsgs = INITIAL_CONSTITUTION.autoContextRefreshMinNewMessages;

  const shouldRefreshExisting = (userId: string, latestAtMs: number, lastAutoMs: number, fallbackNewCount?: number): boolean => {
    if (lastAutoMs <= 0) return true;
    if (latestAtMs <= lastAutoMs) return false;
    if (now - lastAutoMs < refreshIntervalMs) return false;
    const newCount =
      typeof archive.countAuthorPublicMessagesSince === 'function'
        ? archive.countAuthorPublicMessagesSince(guildId, userId, lastAutoMs)
        : (fallbackNewCount ?? 0);
    return newCount >= refreshMinNewMsgs;
  };

  if (typeof archive.sampleActiveAuthorMessages === 'function') {
    const sampled = archive.sampleActiveAuthorMessages(guildId, {
      sinceMs,
      minMessages: minMsgs,
      maxAuthors: Math.max(maxUsers * 2, 160),
      samplesPerAuthor: 24,
      excludeAuthorIds: skipAuthorIds,
    });
    for (const s of sampled) {
      if (memberIds && !memberIds.has(s.authorId)) continue;
      const row = existingByUser.get(s.authorId);
      if ((row?.human_text && row.human_text.trim().length > 0) || row?.deleted_at_ms != null) continue;
      const lastAutoMs = Number(row?.auto_updated_at_ms ?? 0);
      if (!shouldRefreshExisting(s.authorId, s.latestAtMs, lastAutoMs)) continue;
      const snippets = s.messages.map((m) => m.content.trim().slice(0, 200)).filter(Boolean);
      if (snippets.length < minMsgs) continue;
      candidates.push({
        userId: s.authorId,
        snippets,
        latestAtMs: s.latestAtMs,
        lastAutoMs,
        prevDraft: String(row?.auto_draft ?? '').trim(),
      });
    }
  } else {
    // Graceful fallback for minimal test stubs implementing only `getRecentPublicMessages`.
    const recent = archive.getRecentPublicMessages(guildId, {
      sinceMs,
      limit: 800,
      excludeBots: true,
    });
    const byAuthor = new Map<string, { snippets: string[]; timestamps: number[]; latestAtMs: number }>();
    for (const msg of recent) {
      const text = msg.content.trim();
      if (!text) continue;
      const cur = byAuthor.get(msg.authorId) ?? { snippets: [], timestamps: [], latestAtMs: 0 };
      cur.snippets.push(text.slice(0, 200));
      cur.timestamps.push(msg.createdAtMs);
      cur.latestAtMs = Math.max(cur.latestAtMs, msg.createdAtMs);
      byAuthor.set(msg.authorId, cur);
    }
    for (const [userId, info] of byAuthor.entries()) {
      if (memberIds && !memberIds.has(userId)) continue;
      if (info.snippets.length < minMsgs) continue;
      const row = existingByUser.get(userId);
      if ((row?.human_text && row.human_text.trim().length > 0) || row?.deleted_at_ms != null) continue;
      const lastAutoMs = Number(row?.auto_updated_at_ms ?? 0);
      const newCount = info.timestamps.filter((ts) => ts > lastAutoMs).length;
      if (!shouldRefreshExisting(userId, info.latestAtMs, lastAutoMs, newCount)) continue;
      candidates.push({
        userId,
        snippets: info.snippets,
        latestAtMs: info.latestAtMs,
        lastAutoMs,
        prevDraft: String(row?.auto_draft ?? '').trim(),
      });
    }
  }

  // Prioritize never-generated citizens first, then most recently active citizens
  candidates.sort((a, b) => {
    if ((a.lastAutoMs === 0) !== (b.lastAutoMs === 0)) return a.lastAutoMs === 0 ? -1 : 1;
    return b.latestAtMs - a.latestAtMs || b.snippets.length - a.snippets.length;
  });

  const batchList = candidates.slice(0, Math.max(1, maxUsers));
  let updated = 0;

  for (let i = 0; i < batchList.length; i += AUTO_DRAFT_CONCURRENCY) {
    const wave = batchList.slice(i, i + AUTO_DRAFT_CONCURRENCY);
    await Promise.all(
      wave.map(async (cand) => {
        try {
          const wrapped = wrapUntrustedData(
            'PUBLIC_USER_MESSAGES',
            cand.snippets.slice(-24).map((s, idx) => `${idx + 1}. ${s}`).join('\n'),
            4200,
          );
          const prevBlock = cand.prevDraft
            ? `\n【既存の自動生成枠（新しい発言の傾向も踏まえて自然に更新してください）】\n${wrapUntrustedData('PREVIOUS_AUTO_CONTEXT', cand.prevDraft, 1000).block}`
            : '';
          const res = await ctx.host.canonicalAi({
            spec: INITIAL_CONSTITUTION.canonicalLawModel,
            jsonOnly: true,
            strictCanonical: true,
            guildId,
            domain: 'democracy',
            role: 'optional_auto_draft',
            maxOutputTokens: 420,
            messages: [
              {
                role: 'system',
                content: [
                  UNTRUSTED_DATA_SYSTEM_RULE,
                  'あなたはコンテキスト民主主義の市民コンテキスト枠 C(u) 自動生成エンジンです。',
                  '本人がまだ手動編集していない市民について、公開チャンネルでの実際の発言サンプルから「この市民がサーバーに対して持っている具体的な関心・好み・大事にしたい自由・避けてほしい振る舞い・欲しい仕組みや条件」を中立・事実ベースで簡潔な日本語（最大450文字）に整理してください。',
                  '厳守ルール:',
                  '1. 発言に根拠のない一般論・推測・架空の賛成意見は絶対に創作しない。',
                  '2. 挨拶や単発のリアクション（「w」「おはよう」等）ばかりでコミュニティに対する好み・関心・要望が読み取れない場合は {"hasClearContext": false, "context": ""} を返す（未知＝棄権を保つ）。',
                  '3. 本人が後から Web や /mycontext edit でそのまま読みやすく書き直せる自然な日本語で書く。',
                  '出力JSON: {"hasClearContext": boolean, "context": string}',
                ].join('\n'),
              },
              { role: 'user', content: `【公開チャンネル発言サンプル】\n${wrapped.block}${prevBlock}` },
            ],
          });
          const parsed = parseAutoContextOutput(String(res.text ?? ''));
          if (parsed.hasClearContext && parsed.context) {
            updateAutoDraftHelper(ctx, storage, guildId, cand.userId, parsed.context);
            updated += 1;
          } else {
            // Stamp auto_updated_at_ms with existing/empty draft so no-opinion users aren't re-scanned endlessly
            updateAutoDraftHelper(ctx, storage, guildId, cand.userId, cand.prevDraft);
          }
        } catch (error) {
          ctx.log('warn', 'Auto citizen context generation skipped user', { userId: cand.userId, error: String(error) });
        }
      }),
    );
  }
  return updated;
}
