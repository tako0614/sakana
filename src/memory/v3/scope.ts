import type Database from 'better-sqlite3';
import { memoryDb } from '../store.js';
import type { Meaning } from '../vectors.js';
import { v3SourceInvalidationKey, type V3Evidence } from './store.js';

export function isV3Memory(db: Database.Database, guildId: string): boolean {
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'v3_meta'").get();
  return !!table && db.prepare<[string], { version: number }>('SELECT version FROM v3_meta WHERE guild_id = ?').get(guildId)?.version === 3;
}

export interface V3ReadScope {
  allowPage(path: string): boolean;
  allowEpisode(id: number): boolean;
  allowClaim(id: number): boolean;
  allowChunk(chunk: Meaning['chunks'][number]): boolean;
  filterMeaning(result: Meaning): Meaning;
  /** Current paragraph order and source IDs, only for an allowed article. */
  pageSources(path: string): Array<{ paragraphOrd: number; messageIds: string[] }>;
}

/** Every cited raw message must still match the saved original and be in the caller's channel set. */
export function v3ReadScope(archive: Database.Database, guildId: string, channelIds: readonly string[],
  options: { untilMs?: number; memory?: Database.Database } = {}): V3ReadScope {
  const db = options.memory ?? memoryDb();
  const allowed = new Set(channelIds);
  const untilMs = options.untilMs ?? Number.POSITIVE_INFINITY;
  const byMessage = archive.prepare<[string, string], V3Evidence>(`SELECT message_id, channel_id, author_id, created_at, edited_at, content
    FROM messages WHERE guild_id = ? AND message_id = ? AND deleted = 0 AND is_bot = 0`);
  const hasInvalidations = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'v3_invalidations'").get();
  const withdrawn = hasInvalidations ? db.prepare<[string, string], { active: number }>(`SELECT active FROM v3_invalidations
    WHERE guild_id = ? AND target_kind = 'source' AND target_id = ?`) : null;
  const projected = (rows: readonly V3Evidence[]): boolean => rows.length > 0 && rows.every((row) => {
    if (!allowed.has(row.channel_id) || row.created_at > untilMs) return false;
    if (withdrawn?.get(guildId, v3SourceInvalidationKey(row))?.active === 1) return false;
    const current = byMessage.get(guildId, row.message_id);
    return !!current && current.channel_id === row.channel_id && current.author_id === row.author_id &&
      current.created_at === row.created_at && current.edited_at === row.edited_at && current.content === row.content;
  });

  const episodeSources = db.prepare<[string, number], V3Evidence>('SELECT * FROM v3_event_sources WHERE guild_id = ? AND episode_id = ?');
  const claimSources = db.prepare<[string, number], V3Evidence>('SELECT * FROM v3_claim_sources WHERE guild_id = ? AND claim_id = ?');
  const articleEvidence = db.prepare<[string, string], V3Evidence & { paragraph_ord: number }>(`SELECT e.* FROM v3_article_evidence e WHERE e.guild_id = ? AND e.path = ?
    AND e.revision = (SELECT MAX(v.revision) FROM v3_article_sources v WHERE v.guild_id = e.guild_id AND v.path = e.path)`);
  const articleLedger = db.prepare<[string, string, string, string], { paragraph_ord: number; message_ids: string }>(`SELECT paragraph_ord, message_ids FROM v3_article_sources
    WHERE guild_id = ? AND path = ? AND revision = (SELECT MAX(revision) FROM v3_article_sources WHERE guild_id = ? AND path = ?)
    ORDER BY paragraph_ord`);
  const node = db.prepare<[string, string], { body: string; summary: string; pending: string }>(
    'SELECT body, summary, pending FROM nodes WHERE guild_id = ? AND path = ?');
  const allowPage = (path: string): boolean => {
    if (path === '') return true; // Root contains navigation only; callers filter its links.
    const current = node.get(guildId, path);
    if (!current) return false;
    const ledger = articleLedger.all(guildId, path, guildId, path);
    const evidence = articleEvidence.all(guildId, path);
    const complete = ledger.length > 0 && ledger.every((part) => {
      let ids: unknown;
      try { ids = JSON.parse(part.message_ids); } catch { return false; }
      if (!Array.isArray(ids) || !ids.length || ids.some((id) => typeof id !== 'string')) return false;
      const rows = evidence.filter((row) => row.paragraph_ord === part.paragraph_ord);
      return rows.length === ids.length && ids.every((id) => rows.some((row) => row.message_id === id));
    });
    // Empty structural ancestors have no source. Any prose needs complete paragraph evidence.
    const result = complete ? projected(evidence) : !current.body && !current.summary && !current.pending;
    return result;
  };
  const allowEpisode = (id: number): boolean => projected(episodeSources.all(guildId, id));
  const allowClaim = (id: number): boolean => projected(claimSources.all(guildId, id));
  const allowChunk = (chunk: Meaning['chunks'][number]): boolean =>
    (chunk.claim ? allowClaim(chunk.claim.id) : !!chunk.path) &&
    (!chunk.path || allowPage(chunk.path)) && chunk.episodeIds.every(allowEpisode);
  const filterMeaning = (result: Meaning): Meaning => ({
    nodes: result.nodes.filter(({ path }) => !!path && allowPage(path)),
    episodes: result.episodes.filter(({ id }) => allowEpisode(id)),
    chunks: result.chunks.filter(allowChunk)
  });
  const pageSources = (path: string): Array<{ paragraphOrd: number; messageIds: string[] }> => {
    if (!allowPage(path)) return [];
    return articleLedger.all(guildId, path, guildId, path).map((part) => ({
      paragraphOrd: part.paragraph_ord, messageIds: JSON.parse(part.message_ids) as string[]
    }));
  };
  return { allowPage, allowEpisode, allowClaim, allowChunk, filterMeaning, pageSources };
}

/** Editor's historical boundary uses the same proof as normal reading. */
export function v3ResearchScope(archive: Database.Database, guildId: string, channelIds: readonly string[], untilMs: number): V3ReadScope {
  return v3ReadScope(archive, guildId, channelIds, { untilMs });
}
