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
 * - 1 citizen = 1 intact C(u) slot (max `maxCitizenContextChars`, never split), equal ballot weight 1.0.
 * - Hybrid Auto + Manual Mode (`auto_update_enabled = 1`, default):
 *   - Public messages automatically generate/refresh each active citizen's C(u).
 *   - Citizens can edit their context directly while keeping auto-update ON: subsequent periodic or
 *     on-demand auto-updates merge new public speech while preserving their explicit human edits.
 * - Manual-Lock Mode (`auto_update_enabled = 0`):
 *   - Citizens can turn off auto-update so their manually written text is never modified automatically.
 * - Opt-Out / Abstention (`deleted_at_ms IS NOT NULL`):
 *   - Deleting immediately purges the slot and disables auto-generation (`source = 'unknown'`, abstention).
 */

export function rowToCitizenSlot(
  guildId: string,
  userId: string,
  row: Record<string, unknown> | undefined,
): CitizenContextSlot {
  const maxChars = INITIAL_CONSTITUTION.maxCitizenContextChars;
  if (!row) {
    return {
      guildId,
      userId,
      humanText: '',
      autoDraft: '',
      effectiveText: '',
      source: 'unknown',
      autoUpdateEnabled: true,
      maxChars,
      updatedAtMs: null,
    };
  }
  const humanText = String(row.human_text ?? '').slice(0, maxChars);
  const autoDraft = String(row.auto_draft ?? '').slice(0, maxChars);
  const deletedAt = row.deleted_at_ms != null ? Number(row.deleted_at_ms) : null;
  const humanUpdated = row.human_updated_at_ms != null ? Number(row.human_updated_at_ms) : null;
  const autoUpdated = row.auto_updated_at_ms != null ? Number(row.auto_updated_at_ms) : null;

  if (deletedAt !== null) {
    return {
      guildId,
      userId,
      humanText: '',
      autoDraft: '',
      effectiveText: '',
      source: 'unknown',
      autoUpdateEnabled: false,
      maxChars,
      updatedAtMs: deletedAt,
    };
  }

  const autoUpdateEnabled = row.auto_update_enabled === 0 ? false : true;
  const hasHuman = humanText.trim().length > 0;
  const hasAuto = autoDraft.trim().length > 0;

  if (!autoUpdateEnabled) {
    if (hasHuman) {
      return {
        guildId,
        userId,
        humanText,
        autoDraft,
        effectiveText: humanText,
        source: 'human',
        autoUpdateEnabled: false,
        maxChars,
        updatedAtMs: humanUpdated,
      };
    }
    if (hasAuto) {
      return {
        guildId,
        userId,
        humanText: '',
        autoDraft,
        effectiveText: autoDraft,
        source: 'auto_draft',
        autoUpdateEnabled: false,
        maxChars,
        updatedAtMs: autoUpdated,
      };
    }
    return {
      guildId,
      userId,
      humanText: '',
      autoDraft: '',
      effectiveText: '',
      source: 'unknown',
      autoUpdateEnabled: false,
      maxChars,
      updatedAtMs: humanUpdated ?? autoUpdated,
    };
  }

  if (hasHuman && hasAuto) {
    if ((autoUpdated ?? 0) > (humanUpdated ?? 0)) {
      return {
        guildId,
        userId,
        humanText,
        autoDraft,
        effectiveText: autoDraft,
        source: 'auto_draft',
        autoUpdateEnabled: true,
        maxChars,
        updatedAtMs: autoUpdated,
      };
    }
    return {
      guildId,
      userId,
      humanText,
      autoDraft,
      effectiveText: humanText,
      source: 'human',
      autoUpdateEnabled: true,
      maxChars,
      updatedAtMs: humanUpdated,
    };
  }

  if (hasHuman) {
    return {
      guildId,
      userId,
      humanText,
      autoDraft,
      effectiveText: humanText,
      source: 'human',
      autoUpdateEnabled: true,
      maxChars,
      updatedAtMs: humanUpdated,
    };
  }
  if (hasAuto) {
    return {
      guildId,
      userId,
      humanText: '',
      autoDraft,
      effectiveText: autoDraft,
      source: 'auto_draft',
      autoUpdateEnabled: true,
      maxChars,
      updatedAtMs: autoUpdated,
    };
  }
  return {
    guildId,
    userId,
    humanText: '',
    autoDraft: '',
    effectiveText: '',
    source: 'unknown',
    autoUpdateEnabled: true,
    maxChars,
    updatedAtMs: humanUpdated ?? autoUpdated,
  };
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
      effectiveText: slot.effectiveText,
      autoUpdateEnabled: slot.autoUpdateEnabled,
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
  options?: { readonly autoUpdateEnabled?: boolean },
): CitizenContextSlot {
  const { cleaned } = stripInvisibleAndBidi(text);
  const bounded = cleaned.trim().slice(0, INITIAL_CONSTITUTION.maxCitizenContextChars);
  // Empty or invisible/bidi-only edits cleanly delete instead of resurrecting an older auto_draft.
  if (bounded.length === 0) {
    return deleteHumanContext(ctx, storage, guildId, userId);
  }
  const existingRow = storage.polityDb
    .prepare(`SELECT auto_updated_at_ms FROM citizen_contexts WHERE guild_id = ? AND user_id = ?`)
    .get(guildId, userId) as { auto_updated_at_ms?: number | null } | undefined;
  const baseNow = ctx?.now() ?? Date.now();
  const prevAutoTs = Number(existingRow?.auto_updated_at_ms ?? 0);
  const effectiveNow = Math.max(baseNow, prevAutoTs + 1);
  const autoUpdateFlag = options?.autoUpdateEnabled === false ? 0 : 1;

  storage.polityDb
    .prepare(
      `INSERT INTO citizen_contexts (guild_id, user_id, human_text, human_updated_at_ms, deleted_at_ms, auto_update_enabled)
       VALUES (?, ?, ?, ?, NULL, ?)
       ON CONFLICT(guild_id, user_id) DO UPDATE SET
         human_text = excluded.human_text,
         human_updated_at_ms = excluded.human_updated_at_ms,
         deleted_at_ms = NULL,
         auto_update_enabled = excluded.auto_update_enabled`,
    )
    .run(guildId, userId, bounded, effectiveNow, autoUpdateFlag);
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
      `INSERT INTO citizen_contexts (guild_id, user_id, human_text, auto_draft, human_updated_at_ms, deleted_at_ms, auto_update_enabled)
       VALUES (?, ?, '', '', ?, ?, 0)
       ON CONFLICT(guild_id, user_id) DO UPDATE SET
         human_text = '',
         auto_draft = '',
         human_updated_at_ms = excluded.human_updated_at_ms,
         deleted_at_ms = excluded.deleted_at_ms,
         auto_update_enabled = 0`,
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
  const row = storage.polityDb
    .prepare(
      `SELECT deleted_at_ms, auto_update_enabled, human_updated_at_ms FROM citizen_contexts WHERE guild_id = ? AND user_id = ?`,
    )
    .get(guildId, userId) as
    | { deleted_at_ms?: number | null; auto_update_enabled?: number | null; human_updated_at_ms?: number | null }
    | undefined;
  if (row?.deleted_at_ms != null) return;
  if (row && row.auto_update_enabled === 0) return;

  const { cleaned } = stripInvisibleAndBidi(draft);
  const bounded = cleaned.trim().slice(0, INITIAL_CONSTITUTION.maxCitizenContextChars);
  const baseNow = ctx?.now() ?? Date.now();
  const prevHumanTs = Number(row?.human_updated_at_ms ?? 0);
  const effectiveNow = bounded.length > 0 ? Math.max(baseNow, prevHumanTs + 1) : baseNow;

  storage.polityDb
    .prepare(
      `INSERT INTO citizen_contexts (guild_id, user_id, auto_draft, auto_updated_at_ms, auto_update_enabled)
       VALUES (?, ?, ?, ?, 1)
       ON CONFLICT(guild_id, user_id) DO UPDATE SET
         auto_draft = excluded.auto_draft,
         auto_updated_at_ms = excluded.auto_updated_at_ms`,
    )
    .run(guildId, userId, bounded, effectiveNow);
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
 * Lists ONLY currently active citizens U_active (all with equal weight 1.0):
 * 1. Excludes departed Discord members (when `currentMemberIds` is known) and opted-out slots (`deleted_at_ms != null`).
 * 2. Active speakers (public speech within `activeCitizenWindowMs` [30d]) ALWAYS qualify.
 * 3. Citizens who manually edited within `activeManualContextWindowMs` (90d) ALSO qualify even if quiet ROM.
 * 4. When archive has no messages yet (minimal/genesis), falls back to recent update timestamps.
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
         AND deleted_at_ms IS NULL
         AND (LENGTH(TRIM(human_text)) > 0 OR LENGTH(TRIM(auto_draft)) > 0)
       ORDER BY user_id ASC`,
    )
    .all(guildId) as Array<Record<string, unknown>>;

  const active: CitizenContextSlot[] = [];
  for (const r of rows) {
    const slot = rowToCitizenSlot(guildId, String(r.user_id), r);
    if (!slot.effectiveText) continue;
    if (memberIds && !memberIds.has(slot.userId)) continue;

    const isRecentSpeaker = speakerIds.has(slot.userId);
    const humanUpdatedMs = r.human_updated_at_ms != null ? Number(r.human_updated_at_ms) : null;
    const withinManualWindow =
      slot.humanText.trim().length > 0 &&
      (humanUpdatedMs === null || nowMs - humanUpdatedMs <= INITIAL_CONSTITUTION.activeManualContextWindowMs);

    if (isRecentSpeaker || withinManualWindow) {
      active.push(slot);
    } else if (!archiveHasMessages) {
      const withinAutoWindow =
        slot.updatedAtMs === null || nowMs - slot.updatedAtMs <= INITIAL_CONSTITUTION.activeCitizenWindowMs;
      if (withinAutoWindow) active.push(slot);
    }

    if (active.length >= limit) break;
  }
  return active;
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

function buildAutoContextMessages(
  snippets: readonly string[],
  baseContext: string,
  hasHumanEdits: boolean,
): Array<{ role: 'system' | 'user'; content: string }> {
  const wrappedMsgs = wrapUntrustedData(
    'PUBLIC_USER_MESSAGES',
    snippets.slice(-24).map((s, idx) => `${idx + 1}. ${s}`).join('\n'),
    4200,
  );
  const maxLen = Math.min(900, INITIAL_CONSTITUTION.maxCitizenContextChars);
  const baseBlock = baseContext.trim()
    ? `\n【現在のコンテキスト（${hasHumanEdits ? '本人編集を含む土台。本人が明記した価値観・条件・要望は消さずに尊重し、最近の公開発言で見えた新しい関心や変化だけを自然に統合してください' : '既存の自動生成テキスト。新しい発言の傾向も踏まえて自然に更新してください'}）】\n${wrapUntrustedData('CURRENT_CITIZEN_CONTEXT', baseContext, 1600).block}`
    : '';

  const systemLines = [
    UNTRUSTED_DATA_SYSTEM_RULE,
    'あなたはコンテキスト民主主義の市民コンテキスト C(u) 自動更新エンジンです。',
    `公開チャンネルでの実際の発言サンプルから「この市民がサーバーに対して持っている具体的な関心・好み・大事にしたい自由・避けてほしい振る舞い・欲しい仕組みや条件」を中立・事実ベースで簡潔な日本語（最大${maxLen}文字）に整理してください。`,
    '厳守ルール:',
    '1. 発言に根拠のない一般論・推測・架空の賛成意見は絶対に創作しない。',
    baseContext.trim()
      ? '2. 現在のコンテキストが与えられている場合、本人が書いた方針・条件・価値観は勝手に削除・改ざんせず土台として維持し、新しい発言から読み取れる変化・追加関心だけを自然に統合する（新発言から追加すべき内容がなければ現在のコンテキストをそのまま返すか hasClearContext: false を返す）。'
      : '2. 挨拶や単発のリアクション（「w」「おはよう」等）ばかりでコミュニティに対する好み・関心・要望が読み取れない場合は {"hasClearContext": false, "context": ""} を返す（未知＝棄権を保つ）。',
    '3. 本人が後から Web や /mycontext edit でそのまま読みやすく書き直せる自然な日本語で書く。',
    '出力JSON: {"hasClearContext": boolean, "context": string}',
  ];

  return [
    { role: 'system', content: systemLines.join('\n') },
    { role: 'user', content: `【公開チャンネル発言サンプル】\n${wrappedMsgs.block}${baseBlock}` },
  ];
}

/**
 * Enables Auto-Update mode (preserving existing manual/effective context as the base!)
 * and immediately merges recent public speech into the citizen's C(u) when available.
 * - If the citizen previously edited their context (or passed `baseTextOverride` from the editor),
 *   their written text is preserved and merged with recent public messages rather than wiped.
 * - If the citizen previously opted out (`deleted_at_ms != null`), re-enables auto-generation from scratch.
 */
export async function enableAutoContextAndRefresh(
  ctx: LawExecutionContext | null,
  storage: PolityStorage,
  guildId: string,
  userId: string,
  options?: { readonly baseTextOverride?: string },
): Promise<CitizenContextSlot> {
  const now = ctx?.now() ?? Date.now();
  const existing = getCitizenContext(storage, guildId, userId);

  const overrideCleaned =
    typeof options?.baseTextOverride === 'string'
      ? stripInvisibleAndBidi(options.baseTextOverride).cleaned.trim().slice(0, INITIAL_CONSTITUTION.maxCitizenContextChars)
      : null;

  let baseText = existing.effectiveText.trim();
  let hasHumanEdits = existing.humanText.trim().length > 0;

  if (overrideCleaned !== null) {
    baseText = overrideCleaned;
    if (overrideCleaned.length > 0) {
      hasHumanEdits = true;
      setHumanContext(ctx, storage, guildId, userId, overrideCleaned, { autoUpdateEnabled: true });
    } else {
      // User explicitly cleared the textarea before clicking refresh -> generate cleanly from public speech.
      hasHumanEdits = false;
      storage.polityDb
        .prepare(
          `INSERT INTO citizen_contexts (guild_id, user_id, human_text, auto_draft, human_updated_at_ms, auto_updated_at_ms, deleted_at_ms, auto_update_enabled)
           VALUES (?, ?, '', '', ?, ?, NULL, 1)
           ON CONFLICT(guild_id, user_id) DO UPDATE SET
             human_text = '',
             auto_draft = '',
             deleted_at_ms = NULL,
             auto_update_enabled = 1,
             human_updated_at_ms = excluded.human_updated_at_ms,
             auto_updated_at_ms = excluded.auto_updated_at_ms`,
        )
        .run(guildId, userId, now, now);
    }
  } else {
    // Re-enable auto_update_enabled & clear opt-out while preserving existing human_text/auto_draft!
    storage.polityDb
      .prepare(
        `INSERT INTO citizen_contexts (guild_id, user_id, human_text, auto_draft, deleted_at_ms, auto_update_enabled)
         VALUES (?, ?, '', '', NULL, 1)
         ON CONFLICT(guild_id, user_id) DO UPDATE SET
           deleted_at_ms = NULL,
           auto_update_enabled = 1`,
      )
      .run(guildId, userId);
  }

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
          const res = await ctx.host.canonicalAi({
            spec: INITIAL_CONSTITUTION.canonicalLawModel,
            jsonOnly: true,
            strictCanonical: true,
            guildId,
            domain: 'democracy',
            role: 'optional_auto_draft',
            maxOutputTokens: 2000,
            messages: buildAutoContextMessages(snippets, baseText, hasHumanEdits),
          });
          const parsed = parseAutoContextOutput(String(res.text ?? ''));
          if (parsed.hasClearContext && parsed.context) {
            updateAutoDraftHelper(ctx, storage, guildId, userId, parsed.context);
          } else if (!baseText) {
            updateAutoDraftHelper(ctx, storage, guildId, userId, '');
          }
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
 * Automatic Citizen Context Generation & Hybrid Refresh (`runOptionalAutoDraftBatch`).
 * - Strictly restricted to currently ACTIVE users (public speech within `activeCitizenWindowMs` [30d]
 *   with >= `activeCitizenMinMessages`, excluding departed members).
 * - Respects user choices:
 *   - NEVER touches citizens who opted out (`deleted_at_ms IS NOT NULL`) or disabled auto-update (`auto_update_enabled = 0`).
 *   - Citizens with `auto_update_enabled = 1` (including those who manually edited their context!) are refreshed ONLY
 *     when BOTH `autoContextRefreshIntervalMs` (7d) elapsed since `max(human_updated_at_ms, auto_updated_at_ms)` AND
 *     >= `autoContextRefreshMinNewMessages` (10) new substantive public messages arrived ($0 skip otherwise).
 *   - When refreshing a citizen who has manual edits, merges new public speech onto their existing context without
 *     erasing their explicitly written values/conditions.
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
    .prepare(
      `SELECT user_id, human_text, auto_draft, deleted_at_ms, human_updated_at_ms, auto_updated_at_ms, auto_update_enabled
       FROM citizen_contexts WHERE guild_id = ?`,
    )
    .all(guildId) as Array<{
      user_id: string;
      human_text?: string;
      auto_draft?: string;
      deleted_at_ms?: number | null;
      human_updated_at_ms?: number | null;
      auto_updated_at_ms?: number | null;
      auto_update_enabled?: number | null;
    }>;

  const refreshIntervalMs = INITIAL_CONSTITUTION.autoContextRefreshIntervalMs;
  const existingByUser = new Map<string, (typeof existingRows)[number]>();
  const skipAuthorIds: string[] = [];

  const getLastTouchedMs = (r: (typeof existingRows)[number] | undefined): number => {
    if (!r) return 0;
    return Math.max(Number(r.human_updated_at_ms ?? 0), Number(r.auto_updated_at_ms ?? 0));
  };

  for (const r of existingRows) {
    existingByUser.set(r.user_id, r);
    const isOptedOut = r.deleted_at_ms != null || r.auto_update_enabled === 0;
    const lastTouchedMs = getLastTouchedMs(r);
    const isFresh = lastTouchedMs > 0 && now - lastTouchedMs < refreshIntervalMs;
    if (isOptedOut || isFresh) {
      skipAuthorIds.push(r.user_id);
    }
  }

  interface CandidateAuthor {
    readonly userId: string;
    readonly snippets: readonly string[];
    readonly latestAtMs: number;
    readonly lastTouchedMs: number;
    readonly baseContext: string;
    readonly hasHumanEdits: boolean;
    readonly currentSource: 'human' | 'auto_draft' | 'unknown';
  }

  const candidates: CandidateAuthor[] = [];
  const sinceMs = Math.max(0, now - INITIAL_CONSTITUTION.activeCitizenWindowMs);
  const minMsgs = INITIAL_CONSTITUTION.activeCitizenMinMessages;
  const refreshMinNewMsgs = INITIAL_CONSTITUTION.autoContextRefreshMinNewMessages;

  const shouldRefreshExisting = (
    userId: string,
    latestAtMs: number,
    lastTouchedMs: number,
    fallbackNewCount?: number,
  ): boolean => {
    if (lastTouchedMs <= 0) return true;
    if (latestAtMs <= lastTouchedMs) return false;
    if (now - lastTouchedMs < refreshIntervalMs) return false;
    const newCount =
      typeof archive.countAuthorPublicMessagesSince === 'function'
        ? archive.countAuthorPublicMessagesSince(guildId, userId, lastTouchedMs)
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
      if (row?.deleted_at_ms != null || row?.auto_update_enabled === 0) continue;
      const lastTouchedMs = getLastTouchedMs(row);
      if (!shouldRefreshExisting(s.authorId, s.latestAtMs, lastTouchedMs)) continue;
      const snippets = s.messages.map((m) => m.content.trim().slice(0, 200)).filter(Boolean);
      if (snippets.length < minMsgs) continue;
      const slot = rowToCitizenSlot(guildId, s.authorId, row);
      candidates.push({
        userId: s.authorId,
        snippets,
        latestAtMs: s.latestAtMs,
        lastTouchedMs,
        baseContext: slot.effectiveText.trim(),
        hasHumanEdits: slot.humanText.trim().length > 0,
        currentSource: slot.source,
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
      if (row?.deleted_at_ms != null || row?.auto_update_enabled === 0) continue;
      const lastTouchedMs = getLastTouchedMs(row);
      const newCount = info.timestamps.filter((ts) => ts > lastTouchedMs).length;
      if (!shouldRefreshExisting(userId, info.latestAtMs, lastTouchedMs, newCount)) continue;
      const slot = rowToCitizenSlot(guildId, userId, row);
      candidates.push({
        userId,
        snippets: info.snippets,
        latestAtMs: info.latestAtMs,
        lastTouchedMs,
        baseContext: slot.effectiveText.trim(),
        hasHumanEdits: slot.humanText.trim().length > 0,
        currentSource: slot.source,
      });
    }
  }

  // Prioritize never-generated citizens first, then most recently active citizens
  candidates.sort((a, b) => {
    if ((a.lastTouchedMs === 0) !== (b.lastTouchedMs === 0)) return a.lastTouchedMs === 0 ? -1 : 1;
    return b.latestAtMs - a.latestAtMs || b.snippets.length - a.snippets.length;
  });

  const batchList = candidates.slice(0, Math.max(1, maxUsers));
  let updated = 0;

  for (let i = 0; i < batchList.length; i += AUTO_DRAFT_CONCURRENCY) {
    const wave = batchList.slice(i, i + AUTO_DRAFT_CONCURRENCY);
    await Promise.all(
      wave.map(async (cand) => {
        try {
          const res = await ctx.host.canonicalAi({
            spec: INITIAL_CONSTITUTION.canonicalLawModel,
            jsonOnly: true,
            strictCanonical: true,
            guildId,
            domain: 'democracy',
            role: 'optional_auto_draft',
            maxOutputTokens: 2000,
            messages: buildAutoContextMessages(cand.snippets, cand.baseContext, cand.hasHumanEdits),
          });
          const parsed = parseAutoContextOutput(String(res.text ?? ''));
          if (parsed.hasClearContext && parsed.context) {
            updateAutoDraftHelper(ctx, storage, guildId, cand.userId, parsed.context);
            updated += 1;
          } else if (cand.currentSource === 'human') {
            // Preserve human text as effectiveText while advancing auto_updated_at_ms cooldown (empty auto_draft avoids resurrecting stale auto text).
            updateAutoDraftHelper(ctx, storage, guildId, cand.userId, '');
          } else {
            // Stamp auto_updated_at_ms with existing/empty draft so no-opinion users aren't re-scanned endlessly.
            updateAutoDraftHelper(ctx, storage, guildId, cand.userId, cand.baseContext);
          }
        } catch (error) {
          ctx.log('warn', 'Auto citizen context generation skipped user', { userId: cand.userId, error: String(error) });
        }
      }),
    );
  }
  return updated;
}
