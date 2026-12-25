import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';
import type { LawExecutionContext } from '../../constitution/types.js';
import {
  detectPromptInjection,
  stripInvisibleAndBidi,
  UNTRUSTED_DATA_SYSTEM_RULE,
  wrapUntrustedData,
} from '../../host/physics/prompt-guard.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import { stripJsonCodeFence } from '../shared/polity-utils.js';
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
  const injAnalysis = detectPromptInjection(bounded);
  if (injAnalysis.flagged) {
    ctx?.host.auditAppend?.({
      eventType: 'prompt_injection_flagged',
      guildId,
      payload: { source: 'citizen_context_manual_edit', userId, patterns: injAnalysis.matchedPatterns },
    });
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

export function setAutoUpdateEnabled(
  ctx: LawExecutionContext | null,
  storage: PolityStorage,
  guildId: string,
  userId: string,
  enabled: boolean,
): CitizenContextSlot {
  const existing = getCitizenContext(storage, guildId, userId);
  const now = ctx?.now() ?? Date.now();
  const flag = enabled ? 1 : 0;
  if (!existing.effectiveText && !enabled) {
    storage.polityDb
      .prepare(
        `INSERT INTO citizen_contexts (guild_id, user_id, human_text, auto_draft, human_updated_at_ms, deleted_at_ms, auto_update_enabled)
         VALUES (?, ?, '', '', ?, NULL, 0)
         ON CONFLICT(guild_id, user_id) DO UPDATE SET auto_update_enabled = 0`,
      )
      .run(guildId, userId, now);
  } else {
    // Fix data-loss bug on lock (auto_update_enabled = 0): copy current effectiveText into human_text
    // with a fresh timestamp >= auto_updated_at_ms so locking preserves any auto-merged edits!
    const prevRow = storage.polityDb
      .prepare(`SELECT auto_updated_at_ms FROM citizen_contexts WHERE guild_id = ? AND user_id = ?`)
      .get(guildId, userId) as { auto_updated_at_ms?: number | null } | undefined;
    const prevAutoTs = Number(prevRow?.auto_updated_at_ms ?? 0);
    const effectiveNow = Math.max(now, prevAutoTs + 1);
    storage.polityDb
      .prepare(
        `INSERT INTO citizen_contexts (guild_id, user_id, human_text, auto_draft, human_updated_at_ms, deleted_at_ms, auto_update_enabled)
         VALUES (?, ?, ?, '', ?, NULL, ?)
         ON CONFLICT(guild_id, user_id) DO UPDATE SET
           human_text = CASE WHEN ? = 0 AND excluded.human_text != '' THEN excluded.human_text ELSE human_text END,
           human_updated_at_ms = CASE WHEN ? = 0 AND excluded.human_text != '' THEN excluded.human_updated_at_ms ELSE human_updated_at_ms END,
           deleted_at_ms = CASE WHEN ? = 1 THEN NULL ELSE deleted_at_ms END,
           auto_update_enabled = excluded.auto_update_enabled`,
      )
      .run(guildId, userId, existing.effectiveText, effectiveNow, flag, flag, flag, flag);
  }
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

export function parseAutoContextOutput(rawText: string): { readonly hasClearContext: boolean; readonly context: string } {
  const cleaned = stripJsonCodeFence(rawText);
  if (!cleaned) return { hasClearContext: false, context: '' };
  if (cleaned.startsWith('{')) {
    try {
      const parsed = JSON.parse(cleaned) as { hasClearContext?: unknown; context?: unknown };
      const ctxStr = typeof parsed.context === 'string' ? parsed.context.trim() : '';
      const hasClear = typeof parsed.hasClearContext === 'boolean' ? parsed.hasClearContext : ctxStr.length > 0;
      return { hasClearContext: hasClear && ctxStr.length > 0, context: hasClear ? ctxStr : '' };
    } catch {
      // Fall through to plain-text handling
    }
  }
  return { hasClearContext: true, context: cleaned };
}

function formatSampledMessages(
  msgs: readonly { readonly content: string; readonly createdAtMs?: number }[],
  maxPerMsgChars: number,
  maxItems: number,
): string {
  return msgs
    .slice(-maxItems)
    .map((m, idx) => {
      const cleaned = m.content.replace(/\s+/g, ' ').trim().slice(0, maxPerMsgChars);
      if (!cleaned) return '';
      if (typeof m.createdAtMs === 'number' && m.createdAtMs > 0) {
        const d = new Date(m.createdAtMs);
        const ym = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
        return `${idx + 1}. [${ym}] ${cleaned}`;
      }
      return `${idx + 1}. ${cleaned}`;
    })
    .filter(Boolean)
    .join('\n');
}

function buildAutoContextMessages(
  snippets: readonly { readonly content: string; readonly createdAtMs?: number }[],
  baseContext: string,
  hasHumanEdits: boolean,
): Array<{ role: 'system' | 'user'; content: string }> {
  const isInitialDeep = baseContext.trim().length === 0;
  const formatted = formatSampledMessages(snippets, isInitialDeep ? 300 : 220, isInitialDeep ? 96 : 24);
  const wrappedMsgs = wrapUntrustedData('PUBLIC_USER_MESSAGES', formatted, isInitialDeep ? 14_500 : 4_800);
  const maxLen = Math.min(1600, INITIAL_CONSTITUTION.maxCitizenContextChars);

  if (isInitialDeep) {
    return [
      {
        role: 'system',
        content: [
          UNTRUSTED_DATA_SYSTEM_RULE,
          '公開発言の履歴から、その人の関心・普段の話題・好みの雰囲気・嫌がることを、本人がマイ方針エディタでそのまま手直ししやすい素直なメモにまとめる係です。',
          `目安は 150〜500 文字（最大 ${maxLen} 文字）。情報が少ない場合は 100〜250 文字の短文で十分。無理に膨らませないこと。`,
          '厳守ルール（無バイアス・事実ベース）:',
          '1. 発言に実際に現れている関心・活動・具体的な好み・不満・温度感だけを書く。',
          '2. 発言にない価値観や「〜であってほしい」という願望文・道徳的な一般論を勝手に補完・創作しない。カジュアルなノリや無関心さも美化せずそのまま書く。',
          '3. 挨拶や短いリアクション（「w」「おはよう」等）ばかりで実質的な内容がない場合は {"hasClearContext": false, "context": ""} を返す。',
          '4. 「この市民は〜」「〜の傾向が観察される」「〜と見受けられる」といった三人称の調査報告書調や定型見出し（【関心】等）は禁止。本人が /mycontext や Web でそのまま読み書きできる簡潔な日本語にする。',
          '出力JSON: {"hasClearContext": boolean, "context": string}',
        ].join('\n'),
      },
      { role: 'user', content: `【公開チャンネル発言サンプル（初回・${snippets.length}件）】\n${wrappedMsgs.block}` },
    ];
  }

  const baseDesc = hasHumanEdits
    ? '本人編集を含む土台。本人が書いた内容は削らず維持し、最近の新着公開発言で新たに確認できた事実や変化だけを追記・統合する'
    : '既存のメモ。これまでの内容を維持しつつ、最近の新着発言で新たに確認できた関心・意見・変化だけを反映する';
  const baseBlock = `\n【現在のマイ方針（${baseDesc}）】\n${wrapUntrustedData('CURRENT_CITIZEN_CONTEXT', baseContext, 2000).block}`;

  return [
    {
      role: 'system',
      content: [
        UNTRUSTED_DATA_SYSTEM_RULE,
        '現在のマイ方針を土台として、最近の新着公開発言から確認できる新しい事実・関心・意見の変化だけを反映する係です。',
        `最大 ${maxLen} 文字。`,
        '厳守ルール:',
        '1. 既存の具体内容や本人編集は削ったり薄めたりせず維持する。発言にない価値観や願望文・一般論は補完しない。',
        '2. 追記・更新すべき実質的な変化が特になければ {"hasClearContext": false, "context": ""} を返して既存内容を保つ。',
        '3. 「この市民は〜」「〜の傾向が観察される」といった三人称の報告書調や定型見出しは禁止。本人が /mycontext や Web で読み書きしやすい簡潔な日本語にする。',
        '出力JSON: {"hasClearContext": boolean, "context": string}',
      ].join('\n'),
    },
    { role: 'user', content: `【最近の新着公開発言サンプル（${snippets.length}件）】\n${wrappedMsgs.block}${baseBlock}` },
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
    const matchesUneditedAutoDraft =
      existing.humanText.trim().length === 0 &&
      existing.autoDraft.trim().length > 0 &&
      overrideCleaned === existing.autoDraft.trim();
    baseText = overrideCleaned;
    if (overrideCleaned.length > 0 && !matchesUneditedAutoDraft) {
      hasHumanEdits = true;
      setHumanContext(ctx, storage, guildId, userId, overrideCleaned, { autoUpdateEnabled: true });
    } else if (matchesUneditedAutoDraft) {
      // Textarea still holds the unmodified auto_draft -> keep human_text empty and re-enable auto_update_enabled.
      hasHumanEdits = false;
      storage.polityDb
        .prepare(
          `INSERT INTO citizen_contexts (guild_id, user_id, human_text, auto_draft, deleted_at_ms, auto_update_enabled)
           VALUES (?, ?, '', '', NULL, 1)
           ON CONFLICT(guild_id, user_id) DO UPDATE SET
             deleted_at_ms = NULL,
             auto_update_enabled = 1`,
        )
        .run(guildId, userId);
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
      const isUneditedShallowAutoDraft =
        !hasHumanEdits &&
        existing.autoDraft.trim().length > 0 &&
        existing.autoDraft.trim().length < 260 &&
        baseText === existing.autoDraft.trim();
      const isInitialDeep = baseText.trim().length === 0 || isUneditedShallowAutoDraft;
      const effectiveBaseForPrompt = isInitialDeep ? '' : baseText;
      const sinceMs = Math.max(0, now - INITIAL_CONSTITUTION.activeCitizenWindowMs);
      const msgs =
        isInitialDeep && typeof archive.sampleAuthorDeepHistory === 'function'
          ? archive.sampleAuthorDeepHistory(guildId, userId, { maxMessages: 96 })
          : typeof archive.getAuthorPublicMessages === 'function'
            ? archive.getAuthorPublicMessages(guildId, userId, 24, sinceMs)
            : archive
                .getRecentPublicMessages(guildId, { sinceMs, limit: 500, excludeBots: true })
                .filter((m) => m.authorId === userId)
                .slice(-24);
      const cleanMsgs = msgs.filter((m) => m.content.trim().length > 0);
      if (cleanMsgs.length >= 1) {
        try {
          const res = await ctx.host.canonicalAi({
            spec: INITIAL_CONSTITUTION.canonicalLawModel,
            jsonOnly: true,
            strictCanonical: true,
            guildId,
            domain: 'democracy',
            role: 'optional_auto_draft',
            maxOutputTokens: isInitialDeep ? 2800 : 2000,
            messages: buildAutoContextMessages(cleanMsgs, effectiveBaseForPrompt, hasHumanEdits),
          });
          const parsed = parseAutoContextOutput(String(res.text ?? ''));
          if (parsed.hasClearContext && parsed.context) {
            updateAutoDraftHelper(ctx, storage, guildId, userId, parsed.context);
          } else if (!effectiveBaseForPrompt) {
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
 *     when BOTH `autoContextRefreshIntervalMs` (14d) elapsed since `max(human_updated_at_ms, auto_updated_at_ms)` AND
 *     >= `autoContextRefreshMinNewMessages` (20) new substantive public messages arrived ($0 skip otherwise).
 *   - When refreshing a citizen who has manual edits, merges new public speech onto their existing context without
 *     erasing their explicitly written values/conditions.
 */
export async function runOptionalAutoDraftBatch(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  guildId: string,
  maxUsers = 120,
  currentMemberIds?: ReadonlySet<string> | null,
  options?: { readonly forceVisionUpgrade?: boolean },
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
  const deepUpgradeKey = `deep_auto_context_v2:${guildId}`;
  const unbiasedUpgradeKey = `unbiased_factual_v4:${guildId}`;
  const deepUpgradeDone = Boolean(storage.getLawKv<boolean>('democracy', deepUpgradeKey));
  const unbiasedUpgradeDone = Boolean(storage.getLawKv<boolean>('democracy', unbiasedUpgradeKey));
  const forceVisionUpgrade = Boolean(options?.forceVisionUpgrade) && !unbiasedUpgradeDone;
  const existingByUser = new Map<string, (typeof existingRows)[number]>();
  const skipAuthorIds: string[] = [];

  const getLastTouchedMs = (r: (typeof existingRows)[number] | undefined): number => {
    if (!r) return 0;
    return Math.max(Number(r.human_updated_at_ms ?? 0), Number(r.auto_updated_at_ms ?? 0));
  };

  const needsOneTimeDeepUpgrade = (r: (typeof existingRows)[number] | undefined): boolean => {
    if (!r) return false;
    if (r.deleted_at_ms != null || r.auto_update_enabled === 0) return false;
    if (r.human_text && r.human_text.trim().length > 0) return false;
    const draftLen = String(r.auto_draft ?? '').trim().length;
    if (draftLen === 0) return false;
    if (forceVisionUpgrade) return true;
    return !deepUpgradeDone && draftLen < 260;
  };

  for (const r of existingRows) {
    existingByUser.set(r.user_id, r);
    const isOptedOut = r.deleted_at_ms != null || r.auto_update_enabled === 0;
    const lastTouchedMs = getLastTouchedMs(r);
    const isFresh = lastTouchedMs > 0 && now - lastTouchedMs < refreshIntervalMs && !needsOneTimeDeepUpgrade(r);
    if (isOptedOut || isFresh) {
      skipAuthorIds.push(r.user_id);
    }
  }

  interface CandidateAuthor {
    readonly userId: string;
    readonly messages: readonly { readonly content: string; readonly createdAtMs?: number }[];
    readonly latestAtMs: number;
    readonly lastTouchedMs: number;
    readonly baseContext: string;
    readonly hasHumanEdits: boolean;
    readonly currentSource: 'human' | 'auto_draft' | 'unknown';
    readonly deepInitial: boolean;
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
    oneTimeDeepUpgrade = false,
  ): boolean => {
    if (oneTimeDeepUpgrade) return true;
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
      const oneTimeUpgrade = needsOneTimeDeepUpgrade(row);
      if (!shouldRefreshExisting(s.authorId, s.latestAtMs, lastTouchedMs, undefined, oneTimeUpgrade)) continue;
      const slot = rowToCitizenSlot(guildId, s.authorId, row);
      const isInitialDeep = lastTouchedMs <= 0 || oneTimeUpgrade || slot.effectiveText.trim().length === 0;
      const incrementalNewMsgs = !isInitialDeep && lastTouchedMs > 0
        ? s.messages.filter((m) => m.createdAtMs > lastTouchedMs)
        : s.messages;
      const rawMsgs =
        isInitialDeep && typeof archive.sampleAuthorDeepHistory === 'function'
          ? archive.sampleAuthorDeepHistory(guildId, s.authorId, { maxMessages: 96 })
          : incrementalNewMsgs.length > 0
            ? incrementalNewMsgs
            : s.messages.slice(-16);
      const cleanMsgs = rawMsgs.filter((m) => m.content.trim().length > 0);
      if (cleanMsgs.length < minMsgs) continue;
      candidates.push({
        userId: s.authorId,
        messages: cleanMsgs,
        latestAtMs: s.latestAtMs,
        lastTouchedMs,
        // On one-time deep upgrade of legacy shallow <260-char auto_draft, synthesize deeply from scratch
        baseContext: oneTimeUpgrade ? '' : slot.effectiveText.trim(),
        hasHumanEdits: slot.humanText.trim().length > 0,
        currentSource: slot.source,
        deepInitial: isInitialDeep,
      });
    }
  } else {
    // Graceful fallback for minimal test stubs implementing only `getRecentPublicMessages`.
    const recent = archive.getRecentPublicMessages(guildId, {
      sinceMs,
      limit: 800,
      excludeBots: true,
    });
    const byAuthor = new Map<string, { messages: Array<{ content: string; createdAtMs: number }>; latestAtMs: number }>();
    for (const msg of recent) {
      const text = msg.content.trim();
      if (!text) continue;
      const cur = byAuthor.get(msg.authorId) ?? { messages: [], latestAtMs: 0 };
      cur.messages.push({ content: text, createdAtMs: msg.createdAtMs });
      cur.latestAtMs = Math.max(cur.latestAtMs, msg.createdAtMs);
      byAuthor.set(msg.authorId, cur);
    }
    for (const [userId, info] of byAuthor.entries()) {
      if (memberIds && !memberIds.has(userId)) continue;
      if (info.messages.length < minMsgs) continue;
      const row = existingByUser.get(userId);
      if (row?.deleted_at_ms != null || row?.auto_update_enabled === 0) continue;
      const lastTouchedMs = getLastTouchedMs(row);
      const oneTimeUpgrade = needsOneTimeDeepUpgrade(row);
      const newCount = info.messages.filter((m) => m.createdAtMs > lastTouchedMs).length;
      if (!shouldRefreshExisting(userId, info.latestAtMs, lastTouchedMs, newCount, oneTimeUpgrade)) continue;
      const slot = rowToCitizenSlot(guildId, userId, row);
      const isInitialDeep = lastTouchedMs <= 0 || oneTimeUpgrade || slot.effectiveText.trim().length === 0;
      candidates.push({
        userId,
        messages: info.messages,
        latestAtMs: info.latestAtMs,
        lastTouchedMs,
        baseContext: oneTimeUpgrade ? '' : slot.effectiveText.trim(),
        hasHumanEdits: slot.humanText.trim().length > 0,
        currentSource: slot.source,
        deepInitial: isInitialDeep,
      });
    }
  }

  // Prioritize never-generated citizens first, then most recently active citizens
  candidates.sort((a, b) => {
    if ((a.lastTouchedMs === 0) !== (b.lastTouchedMs === 0)) return a.lastTouchedMs === 0 ? -1 : 1;
    return b.latestAtMs - a.latestAtMs || b.messages.length - a.messages.length;
  });

  const batchList = candidates.slice(0, Math.max(1, maxUsers));
  let updated = 0;
  let upgradeFailures = 0;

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
            maxOutputTokens: cand.deepInitial ? 2800 : 2000,
            messages: buildAutoContextMessages(cand.messages, cand.baseContext, cand.hasHumanEdits),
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
          upgradeFailures += 1;
          ctx.log('warn', 'Auto citizen context generation skipped user', { userId: cand.userId, error: String(error) });
        }
      }),
    );
  }
  if (!deepUpgradeDone && upgradeFailures === 0 && candidates.length <= batchList.length) {
    storage.setLawKv('democracy', deepUpgradeKey, true, now);
  }
  if (forceVisionUpgrade && upgradeFailures === 0 && candidates.length <= batchList.length) {
    storage.setLawKv('democracy', unbiasedUpgradeKey, true, now);
  }
  return updated;
}
