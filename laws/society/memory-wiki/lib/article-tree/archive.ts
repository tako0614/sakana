import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { relatedArchiveMessages, searchArchiveSnapshot } from '../../../archive/lib/search.js';
import type { ArticleConversation, ArticleSource, ArticleWindow } from './types.js';

// Match the V2 conversation boundary when comparing topic coverage.
const CONVERSATION_GAP_MS = 20 * 60_000;
const SOURCE_COLUMNS = `message_id AS id,channel_id AS channelId,author_id AS authorId,
  coalesce(author_name,'') AS authorName,created_at AS createdAt,edited_at AS editedAt,
  reply_to AS replyTo,coalesce(content,'') AS content`;

export class ArticleSourceChanged extends Error {
  readonly retryable = true;
  constructor() { super('An observed source changed during article editing'); this.name = 'ArticleSourceChanged'; }
}

export function articleArchive(archive: Database.Database, guildId: string,
  channelIds: readonly string[], window: ArticleWindow) {
  if (!archive.readonly) throw new Error('Article editing requires a read-only archive');
  const scope = new Set(channelIds);
  if (!scope.has(window.channelId)) throw new Error('Trial window is outside the frozen channel scope');
  const eligible = 'guild_id=? AND is_bot=0 AND deleted=0';
  const beforeCutoff = '(created_at,message_id)<=(?,?)';
  const source = archive.prepare<[string, string, number, string], ArticleSource>(`SELECT ${SOURCE_COLUMNS}
    FROM messages WHERE ${eligible} AND message_id=? AND ${beforeCutoff}`);
  const current = (id: string): ArticleSource | undefined => {
    const row = source.get(guildId, id, window.toMs, window.toId);
    return row && scope.has(row.channelId) ? row : undefined;
  };
  const rows = archive.prepare<unknown[], ArticleSource>(`SELECT ${SOURCE_COLUMNS}
    FROM messages WHERE ${eligible} AND channel_id=? AND (created_at,message_id)>=(?,?) AND ${beforeCutoff}
    ORDER BY created_at,message_id`).all(guildId, window.channelId, window.fromMs, window.fromId, window.toMs, window.toId);
  const conversations: ArticleConversation[] = [];
  let last: ArticleSource | undefined;
  let group: ArticleSource[] = [];
  for (const row of rows) {
    if (!last || row.createdAt - last.createdAt >= CONVERSATION_GAP_MS) {
      group = [];
      conversations.push({ id: `c${conversations.length + 1}`, sources: group });
    }
    group.push(row);
    last = row;
  }
  const sameOrigin = (row: ArticleSource, observed: Pick<ArticleSource, 'channelId' | 'authorId' | 'createdAt' | 'editedAt'>): boolean =>
    row.channelId === observed.channelId && row.authorId === observed.authorId && row.createdAt === observed.createdAt
      && row.editedAt === observed.editedAt;

  return {
    conversations,
    messages: rows.length,
    getSource: current,
    canReadSource(observed: Pick<ArticleSource, 'id' | 'channelId' | 'authorId' | 'createdAt' | 'editedAt'> & { digest: string }): boolean {
      const row = current(observed.id);
      return Boolean(row && sameOrigin(row, observed) && createHash('sha256').update(row.content).digest('hex') === observed.digest);
    },
    assertEvidence(observed: ReadonlyMap<string, ArticleSource>): void {
      for (const item of observed.values()) {
        const row = current(item.id);
        if (!row || !sameOrigin(row, item) || row.content !== item.content || row.replyTo !== item.replyTo) {
          throw new ArticleSourceChanged();
        }
      }
    },
    searchSources(query: string): ArticleSource[] {
      const options = { guildId, query, channelScope: { mode: 'include' as const, ids: [...scope] }, allowDeleted: false };
      const { rows } = searchArchiveSnapshot(options, archive, { untilMs: window.toMs, limit: 16 });
      const matches = rows.length ? rows : relatedArchiveMessages(options, archive, window.toMs, 16);
      return matches.flatMap(({ message_id }) => {
        const row = current(message_id);
        return row ? [row] : [];
      });
    },
    readSources(anchorId: string): ArticleSource[] {
      const anchor = current(anchorId);
      if (!anchor) return [];
      const sourceRange = `SELECT ${SOURCE_COLUMNS} FROM messages WHERE ${eligible} AND channel_id=?`;
      const before = archive.prepare<unknown[], ArticleSource>(`${sourceRange} AND ${beforeCutoff}
        ORDER BY created_at DESC,message_id DESC LIMIT 20`).all(guildId, anchor.channelId, anchor.createdAt, anchor.id);
      const after = archive.prepare<unknown[], ArticleSource>(`${sourceRange} AND (created_at,message_id)>(?,?) AND ${beforeCutoff}
        ORDER BY created_at,message_id LIMIT 20`).all(guildId, anchor.channelId, anchor.createdAt, anchor.id, window.toMs, window.toId);
      return [...before.reverse(), ...after];
    }
  };
}

/** Current eligible originals for a repair pass. Unlike a window reader, this never scans an entire historical range. */
export function articleLiveArchive(archive: Database.Database, guildId: string, channelIds: readonly string[]) {
  if (!archive.readonly) throw new Error('Article repair requires a read-only archive');
  const scope = new Set(channelIds);
  const source = archive.prepare<[string, string], ArticleSource>(`SELECT ${SOURCE_COLUMNS}
    FROM messages WHERE guild_id=? AND message_id=? AND is_bot=0 AND deleted=0`);
  const getSource = (id: string): ArticleSource | undefined => {
    const row = source.get(guildId, id);
    return row && scope.has(row.channelId) ? row : undefined;
  };
  const canReadSource = (observed: Pick<ArticleSource, 'id' | 'channelId' | 'authorId' | 'createdAt' | 'editedAt'> & { digest: string }): boolean => {
    const row = getSource(observed.id);
    return Boolean(row && row.channelId === observed.channelId && row.authorId === observed.authorId &&
      row.createdAt === observed.createdAt && row.editedAt === observed.editedAt &&
      createHash('sha256').update(row.content, 'utf8').digest('hex') === observed.digest);
  };
  return {
    getSource,
    canReadSource,
    assertEvidence(observed: ReadonlyMap<string, ArticleSource>): void {
      for (const item of observed.values()) {
        const row = getSource(item.id);
        if (!row || row.channelId !== item.channelId || row.authorId !== item.authorId ||
            row.createdAt !== item.createdAt || row.editedAt !== item.editedAt ||
            row.content !== item.content || row.replyTo !== item.replyTo) {
          throw new ArticleSourceChanged();
        }
      }
    },
    searchSources(query: string): ArticleSource[] {
      const options = { guildId, query, channelScope: { mode: 'include' as const, ids: [...scope] }, allowDeleted: false };
      const { rows } = searchArchiveSnapshot(options, archive, { untilMs: Number.MAX_SAFE_INTEGER, limit: 16 });
      const matches = rows.length ? rows : relatedArchiveMessages(options, archive, Number.MAX_SAFE_INTEGER, 16);
      return matches.flatMap(({ message_id }) => {
        const row = getSource(message_id);
        return row ? [row] : [];
      });
    },
    readSources(anchorId: string): ArticleSource[] {
      const anchor = getSource(anchorId);
      if (!anchor) return [];
      const base = `SELECT ${SOURCE_COLUMNS} FROM messages WHERE guild_id=? AND channel_id=? AND is_bot=0 AND deleted=0`;
      const before = archive.prepare<unknown[], ArticleSource>(`${base} AND (created_at,message_id)<=(?,?)
        ORDER BY created_at DESC,message_id DESC LIMIT 20`).all(guildId, anchor.channelId, anchor.createdAt, anchor.id);
      const after = archive.prepare<unknown[], ArticleSource>(`${base} AND (created_at,message_id)>(?,?)
        ORDER BY created_at,message_id LIMIT 20`).all(guildId, anchor.channelId, anchor.createdAt, anchor.id);
      return [...before.reverse(), ...after];
    }
  };
}
