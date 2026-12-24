import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { articleLiveArchive } from './archive.js';
import { ArticleTree } from './store.js';
import type { ArticleSource } from './types.js';

export interface ArticleRevisionRef {
  paragraphId: number;
  path: string;
  storedDigest: string;
}

export interface ArticleRevisionEvent {
  versionId: number;
  messageId: string;
  /** Null for a deleted, bot, or out-of-scope original. Never use the historical version as evidence. */
  current: ArticleSource | null;
  affected: ArticleRevisionRef[];
}

export interface ArticleRevisionBatch {
  fromId: number;
  throughId: number;
  events: ArticleRevisionEvent[];
}

const MAX_EVENTS = 64;

/**
 * The archive history trigger is an ordered change feed. This queue reads a fixed slice of that
 * feed, then compares the current original with cited metadata. It never copies or erases raw
 * history. Call ack only after the matching editorial repair (or a justified terminal skip), in
 * the same ArticleTree SQLite transaction as publication. An unacknowledged batch replays after
 * restart. Normal ArticleTree reads already hide citations whose source digest no longer matches.
 */
export class ArticleSourceRevisionQueue {
  private readonly live;
  private readonly scopeDigest: string;
  private readonly rows;
  private readonly latest;
  private readonly refs;
  private readonly currentRaw;
  private readonly cursor;
  private readonly advance;
  private readonly channels: ReadonlySet<string>;

  constructor(private readonly archive: Database.Database, private readonly articles: Database.Database,
    private readonly guildId: string, channelIds: readonly string[]) {
    if (!archive.readonly || articles.readonly) throw new Error('Article revision queue needs a read-only archive and writable articles');
    if (!guildId || !channelIds.length || channelIds.some(id => !id)) throw new Error('Article revision queue needs a frozen source scope');
    this.channels = new Set(channelIds);
    this.scopeDigest = createHash('sha256').update(JSON.stringify([guildId, [...new Set(channelIds)].sort()])).digest('hex');
    this.live = articleLiveArchive(archive, guildId, channelIds);
    const hasHistory = archive.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='message_versions'").get();
    this.rows = hasHistory ? archive.prepare<[number, number, number], { id: number; message_id: string }>(
      'SELECT id,message_id FROM message_versions WHERE id>? AND id<=? ORDER BY id LIMIT ?') : null;
    this.latest = hasHistory ? archive.prepare<[], { id: number }>('SELECT coalesce(max(id),0) AS id FROM message_versions') : null;
    // A fresh Wiki will read the current originals for every article. Only an
    // existing cache can depend on the versions already superseded at startup.
    const initialVersion = articles.prepare('SELECT 1 FROM article_pages LIMIT 1').get() ? 0 : (this.latest?.get()?.id ?? 0);
    articles.exec(`CREATE TABLE IF NOT EXISTS article_source_revision_cursor (
      guild_id TEXT NOT NULL, scope_digest TEXT NOT NULL, version_id INTEGER NOT NULL CHECK(version_id>=0),
      PRIMARY KEY(guild_id,scope_digest)
    )`);
    articles.prepare('INSERT OR IGNORE INTO article_source_revision_cursor(guild_id,scope_digest,version_id) VALUES(?,?,?)')
      .run(guildId, this.scopeDigest, initialVersion);
    this.cursor = articles.prepare<[string, string], { version_id: number }>(
      'SELECT version_id FROM article_source_revision_cursor WHERE guild_id=? AND scope_digest=?');
    this.advance = articles.prepare<[number, string, string, number]>(`UPDATE article_source_revision_cursor
      SET version_id=? WHERE guild_id=? AND scope_digest=? AND version_id=?`);
    if (this.readCursor() < 0) throw new Error('Article revision cursor is invalid');
    this.refs = articles.prepare<[string], {
      paragraphId: number; path: string; storedDigest: string;
      channelId: string; authorId: string; createdAt: number; editedAt: number | null;
    }>(`SELECT p.id AS paragraphId,p.path,s.digest AS storedDigest,
      s.channel_id AS channelId,s.author_id AS authorId,s.created_at AS createdAt,s.edited_at AS editedAt
      FROM article_sources s JOIN article_paragraphs p ON p.id=s.paragraph_id
      WHERE s.message_id=? ORDER BY p.id`);
    this.currentRaw = archive.prepare<[string, string], { channel_id: string; deleted: number; is_bot: number }>(
      'SELECT channel_id,deleted,is_bot FROM messages WHERE guild_id=? AND message_id=?');
  }

  private readCursor(): number {
    const row = this.cursor.get(this.guildId, this.scopeDigest);
    if (!row || !Number.isSafeInteger(row.version_id)) {
      throw new Error('Article revision queue scope or cursor changed');
    }
    return row.version_id;
  }

  latestId(): number {
    const id = this.latest?.get()?.id ?? 0;
    if (id < this.readCursor()) throw new Error('Archive revision history is older than the article cursor');
    return id;
  }

  next(limit = MAX_EVENTS, throughId = this.latestId()): ArticleRevisionBatch {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_EVENTS) throw new Error('Invalid article revision batch size');
    if (!Number.isSafeInteger(throughId) || throughId < 0) throw new Error('Invalid article revision snapshot');
    const fromId = this.readCursor();
    return this.archive.transaction(() => {
      const rows = this.rows?.all(fromId, throughId, limit) ?? [];
      // A restored/replaced archive must not silently make the cursor skip its new history.
      if (!rows.length) {
        this.latestId();
      }
      const events: ArticleRevisionEvent[] = [];
      const seen = new Set<string>();
      for (const row of rows) {
        if (seen.has(row.message_id)) continue;
        seen.add(row.message_id);
        const refs = this.refs.all(row.message_id).filter(ref => this.channels.has(ref.channelId));
        if (!refs.length) continue;
        const raw = this.currentRaw.get(this.guildId, row.message_id);
        // Channel scope changes are authority changes, not source deletions. The normal reader
        // filters such paragraphs immediately, but the revision worker must preserve them.
        if (raw && !this.channels.has(raw.channel_id) && raw.deleted === 0) continue;
        if (raw?.is_bot && raw.deleted === 0) continue;
        const current = this.live.getSource(row.message_id) ?? null;
        const affected = refs.filter(ref => !current || !this.live.canReadSource({
          id: row.message_id, channelId: ref.channelId, authorId: ref.authorId,
          createdAt: ref.createdAt, editedAt: ref.editedAt, digest: ref.storedDigest
        })).map(({ paragraphId, path, storedDigest }) => ({ paragraphId, path, storedDigest }));
        if (affected.length) events.push({ versionId: row.id, messageId: row.message_id, current, affected });
      }
      return { fromId, throughId: rows.at(-1)?.id ?? fromId, events };
    })();
  }

  /** Call in the final article transaction, before publication and ack. Old content is never returned. */
  prune(batch: ArticleRevisionBatch): number {
    if (this.readCursor() !== batch.fromId) throw new Error('Article revision cursor moved before pruning');
    if (!batch.events.length) return 0;
    const version = this.archive.prepare<[number], { message_id: string }>('SELECT message_id FROM message_versions WHERE id=?');
    const refs: { paragraphId: number; messageId: string; storedDigest: string }[] = [];
    for (const event of batch.events) {
      if (event.versionId <= batch.fromId || event.versionId > batch.throughId ||
          version.get(event.versionId)?.message_id !== event.messageId) {
        throw new Error('Article revision proof changed before pruning');
      }
      for (const ref of event.affected) refs.push({ paragraphId: ref.paragraphId,
        messageId: event.messageId, storedDigest: ref.storedDigest });
    }
    return new ArticleTree(this.articles, this.live.canReadSource).pruneRevisionParagraphs(refs);
  }

  ack(batch: ArticleRevisionBatch): void {
    if (!Number.isSafeInteger(batch.fromId) || !Number.isSafeInteger(batch.throughId) ||
        batch.throughId < batch.fromId || batch.throughId - batch.fromId > Number.MAX_SAFE_INTEGER) {
      throw new Error('Invalid article revision acknowledgement');
    }
    if (batch.throughId === batch.fromId) return;
    if (this.advance.run(batch.throughId, this.guildId, this.scopeDigest, batch.fromId).changes !== 1) {
      throw new Error('Article revision cursor moved before acknowledgement');
    }
  }
}
