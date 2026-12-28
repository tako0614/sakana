import type { LawExecutionContext } from '../../constitution/types.js';
import type { ArchiveLawApi } from '../society/archive/api.js';
import { personalText } from '../democracy/memory.js';

// A frozen 16,000-character record has fewer than 512 timestamped originals.
// A malformed record must not cause unbounded lookups or a silently shortened appeal.
export function assessmentIds(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length > 512 || raw.some(id =>
      typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id))) return [];
  return [...new Set<string>(raw)];
}

/** The private explanation and correction must use the same person's same sources.
 * Never substitute neighboring speakers, new posts or post-review edits. */
export function visibleAssessmentSources(
  ctx: LawExecutionContext, guildId: string, userId: string, ids: readonly string[], asOfMs?: number,
) {
  const archive = ctx.services.get<ArchiveLawApi>('society/archive');
  if (!archive || !ids.length || !guildId || !userId) return [];
  try {
    const rows = archive.getAssessmentOriginals
      ? archive.getAssessmentOriginals(guildId, userId, ids, asOfMs)
      : ids.flatMap(id => archive.getPublicMessagesAround?.(guildId, id, {
        before: 0, after: 0, excludeBots: true,
      })?.filter(row => row.id === id) ?? []);
    const byId = new Map(rows.map(m => [m.id, m]));
    return ids.flatMap(id => {
      const m = byId.get(id);
      if (!m || m.authorId !== userId || m.guildId !== guildId || !m.channelId ||
          (asOfMs !== undefined && (!Number.isSafeInteger(m.createdAtMs) || m.createdAtMs > asOfMs))) return [];
      const content = personalText(m.content);
      if (!content) return [];
      const at = Number.isSafeInteger(m.createdAtMs) ? new Date(m.createdAtMs).toISOString() : null;
      return [{ id, channelId: m.channelId, atMs: m.createdAtMs, text: JSON.stringify([at, '本人', content]) }];
    });
  } catch { return []; }
}
