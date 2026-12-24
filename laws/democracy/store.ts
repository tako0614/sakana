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
 * - Human edits and human deletes ALWAYS strictly override optional auto-drafts.
 * - Unwritten or deleted slots remain `unknown` (abstention), NEVER inferred as consent.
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
  // Auto-draft is strictly an opt-in reference helper (NEVER votes on the citizen's behalf until adopted & saved by the human).
  return { guildId, userId, humanText: '', autoDraft, effectiveText: '', source: 'unknown', maxChars, updatedAtMs: humanUpdated ?? autoUpdated };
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

  const bounded = draft.trim().slice(0, INITIAL_CONSTITUTION.maxCitizenContextChars);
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

export function listActiveContexts(storage: PolityStorage, guildId: string, limit = 2000): CitizenContextSlot[] {
  const rows = storage.polityDb
    .prepare(
      `SELECT * FROM citizen_contexts
       WHERE guild_id = ? AND LENGTH(TRIM(human_text)) > 0
       ORDER BY user_id ASC
       LIMIT ?`,
    )
    .all(guildId, limit) as Array<Record<string, unknown>>;
  return rows.map((r) => rowToCitizenSlot(guildId, String(r.user_id), r)).filter((s) => s.effectiveText.length > 0);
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

/** Optional auto-draft refresh (invoked ONCE per periodic governance cycle — never on duplicate timers). */
export async function runOptionalAutoDraftBatch(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  guildId: string,
  maxUsers = 25,
): Promise<number> {
  if (!ctx.host.canonicalAi) return 0;
  const archive = ctx.services.get<ArchiveLawApi>('society/archive');
  if (!archive) return 0;

  const now = ctx.now();
  const recent = archive.getRecentPublicMessages(guildId, {
    sinceMs: Math.max(0, now - 30 * 24 * 60 * 60 * 1000),
    limit: 800,
    excludeBots: true,
  });

  const byAuthor = new Map<string, string[]>();
  for (const msg of recent) {
    if (!msg.content.trim()) continue;
    const list = byAuthor.get(msg.authorId) ?? [];
    list.push(msg.content.trim().slice(0, 180));
    byAuthor.set(msg.authorId, list);
  }

  const staleCutoff = now - 7 * 24 * 60 * 60 * 1000;
  const candidates: Array<{ userId: string; snippets: string[]; lastAutoMs: number }> = [];

  for (const [userId, snippets] of byAuthor.entries()) {
    if (snippets.length < 3) continue;
    const row = storage.polityDb
      .prepare(`SELECT human_text, deleted_at_ms, auto_updated_at_ms FROM citizen_contexts WHERE guild_id = ? AND user_id = ?`)
      .get(guildId, userId) as { human_text?: string; deleted_at_ms?: number | null; auto_updated_at_ms?: number | null } | undefined;
    if ((row?.human_text && row.human_text.trim().length > 0) || row?.deleted_at_ms != null) continue;
    const lastAutoMs = Number(row?.auto_updated_at_ms ?? 0);
    if (lastAutoMs > staleCutoff) continue;
    candidates.push({ userId, snippets, lastAutoMs });
  }

  candidates.sort((a, b) => a.lastAutoMs - b.lastAutoMs || b.snippets.length - a.snippets.length);

  let updated = 0;
  for (const cand of candidates.slice(0, maxUsers)) {
    try {
      const wrapped = wrapUntrustedData(
        'PUBLIC_USER_MESSAGES',
        cand.snippets.slice(-18).map((s, i) => `${i + 1}. ${s}`).join('\n'),
        3400,
      );
      const res = await ctx.host.canonicalAi({
        spec: INITIAL_CONSTITUTION.canonicalLawModel,
        strictCanonical: true,
        guildId,
        domain: 'democracy',
        role: 'optional_auto_draft',
        maxOutputTokens: 280,
        messages: [
          {
            role: 'system',
            content: [
              UNTRUSTED_DATA_SYSTEM_RULE,
              'これは本人が未記入の市民に対する任意の下書き補助（おまけ機能）です。発言サンプルから「この市民がコミュニティに対して持っている具体的な好み・関心・困りごと」を中立かつ事実ベースで250文字以内に要約してください。発言から読み取れない一般論や推測は書かないでください。',
            ].join('\n\n'),
          },
          { role: 'user', content: wrapped.block },
        ],
      });
      const draft = String(res.text ?? '').trim();
      if (draft) {
        updateAutoDraftHelper(ctx, storage, guildId, cand.userId, draft);
        updated += 1;
      }
    } catch (error) {
      ctx.log('warn', 'Optional auto-draft helper skipped user', { userId: cand.userId, error: String(error) });
    }
  }
  return updated;
}
