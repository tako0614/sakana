import { searchEvidencePage } from '../physics/public-search.js';
import { resolveCourtChannelId, resolveInternalChannelId } from '../../config.js';
import type { PolityStorage } from '../physics/storage.js';
import type { ArchiveLawApi, ArchivedPublicMessage } from '../../laws/society/archive/api.js';

type Row = Record<string, unknown>;
const mapped = (row: Row): ArchivedPublicMessage => ({
  id: String(row.message_id),
  guildId: String(row.guild_id),
  channelId: String(row.channel_id),
  authorId: String(row.author_id),
  content: String(row.content),
  createdAtMs: Number(row.created_at),
  replyToMessageId: row.reply_to == null ? null : String(row.reply_to),
});

/**
 * Archive view for the unprivileged current-law reviewer. The Watchdog supplies a
 * fresh REST-derived public scope. Every SQL read joins current archived ACL metadata
 * and the scope, including anchor, neighbors and reply parent reads.
 */
export function createReviewArchive(
  storage: PolityStorage, guildId: string, publicChannelIds: readonly string[], asOfMs?: number,
): ArchiveLawApi {
  if (!guildId || !Array.isArray(publicChannelIds) || !publicChannelIds.every(x => typeof x === 'string' && x.length)) {
    throw Error('Review public scope unavailable');
  }
  const excluded = [resolveCourtChannelId(), resolveInternalChannelId()].filter((x): x is string => Boolean(x));
  const roots = [...new Set(publicChannelIds)].filter(x => !excluded.includes(x));
  // Empty verified scope is an empty electorate evidence source; unavailable DB is an error.
  const db = storage.getArchiveDb(true);
  const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('messages','channels')").all() as { name: string }[]).map(x => x.name));
  if (!tables.has('messages') || !tables.has('channels')) throw Error('Review archive schema unavailable');
  const columns = (table: string) => new Set((db.prepare('PRAGMA table_info(' + table + ')').all() as { name: string }[]).map(x => x.name));
  const messageCols = columns('messages'), channelCols = columns('channels');
  const idCol = messageCols.has('message_id') ? 'message_id' : messageCols.has('id') ? 'id' : '';
  const botCol = messageCols.has('is_bot') ? 'is_bot' : messageCols.has('author_bot') ? 'author_bot' : '';
  if (!idCol || !botCol || !['guild_id','channel_id','author_id','content','created_at','deleted'].every(x => messageCols.has(x)) ||
      !['guild_id','channel_id','parent_id','is_private','is_thread'].every(x => channelCols.has(x))) {
    throw Error('Review archive schema or ACL unavailable');
  }
  if (asOfMs !== undefined && (!Number.isSafeInteger(asOfMs) || asOfMs < 0 || !messageCols.has('edited_at'))) {
    throw Error('Cannot verify historical message revisions');
  }
  const reply = messageCols.has('reply_to') ? 'm.reply_to' : 'NULL';
  const rootSql = 'SELECT value FROM json_each(?)';
  const excludeSql = excluded.map(() => '?').join(',');
  const from = ' FROM messages m JOIN channels c ON c.guild_id=m.guild_id AND c.channel_id=m.channel_id' +
    ' LEFT JOIN channels pc ON pc.guild_id=c.guild_id AND pc.channel_id=c.parent_id';
  const scope = 'm.guild_id=? AND m.deleted=0 AND m.' + botCol + '=0 AND c.is_private=0' +
    (asOfMs === undefined ? '' : ' AND m.created_at<=? AND (m.edited_at IS NULL OR m.edited_at<=?)') +
    (excluded.length ? ' AND c.channel_id NOT IN (' + excludeSql + ') AND COALESCE(c.parent_id, \'\') NOT IN (' + excludeSql + ')' : '') +
    ' AND c.channel_id IN (' + rootSql + ') AND (c.is_thread=0' +
    ' OR (c.is_thread=1 AND c.parent_id IN (' + rootSql + ')' +
    ' AND pc.channel_id IS NOT NULL AND pc.is_private=0 AND pc.is_thread=0))';
  const scopeArgs = [guildId, ...(asOfMs === undefined ? [] : [asOfMs, asOfMs]), ...excluded, ...excluded, JSON.stringify(roots), JSON.stringify(roots)];
  const select = 'SELECT m.' + idCol + ' AS message_id,m.guild_id,m.channel_id,m.author_id,m.content,m.created_at,' + reply + ' AS reply_to';
  const sameGuild = (requested: string) => {
    if (requested !== guildId) throw Error('Review archive guild mismatch');
  };
  const query = (extra: string, args: unknown[], ordering: string, limit?: number): ArchivedPublicMessage[] => {
    const sql = select + from + ' WHERE ' + scope + extra + ' ORDER BY m.created_at ' + ordering + ',m.' + idCol + ' ' + ordering +
      (limit === undefined ? '' : ' LIMIT ?');
    return (db.prepare(sql).all(...scopeArgs, ...args, ...(limit === undefined ? [] : [limit])) as Row[]).map(mapped);
  };
  const bounded = (value: number | undefined, fallback: number) => Math.max(0, Math.min(500, Math.floor(value ?? fallback)));
  const around: NonNullable<ArchiveLawApi['getPublicMessagesAround']> = (requested, messageId, options = {}) => {
    sameGuild(requested);
    if (!messageId) return [];
    const anchor = query(' AND m.' + idCol + '=?', [messageId], 'ASC', 1)[0];
    if (!anchor) return [];
    const before = query(' AND m.channel_id=? AND (m.created_at<? OR (m.created_at=? AND m.' + idCol + '<?))',
      [anchor.channelId, anchor.createdAtMs, anchor.createdAtMs, anchor.id], 'DESC', bounded(options.before, 5)).reverse();
    const after = query(' AND m.channel_id=? AND (m.created_at>? OR (m.created_at=? AND m.' + idCol + '> ?))',
      [anchor.channelId, anchor.createdAtMs, anchor.createdAtMs, anchor.id], 'ASC', bounded(options.after, 5));
    const result = [...before, anchor, ...after];
    if (options.includeReplyParent && anchor.replyToMessageId) {
      const parent = query(' AND m.channel_id=? AND m.' + idCol + '=?',
        [anchor.channelId, anchor.replyToMessageId], 'ASC', 1)[0];
      if (parent && !result.some(x => x.id === parent.id)) result.push(parent);
    }
    return result.sort((a,b) => a.createdAtMs - b.createdAtMs || a.id.localeCompare(b.id));
  };
  return {
    getArchiveDbPath() { throw Error('Review archive raw path unavailable'); },
    listPublicChannelIds: requested => { sameGuild(requested); return [...roots]; },
    *streamPublicMemory(requested, options) {
      sameGuild(requested);
      if (!Number.isFinite(options.sinceMs) || !Number.isFinite(options.untilMs) || options.untilMs < options.sinceMs) {
        throw Error('Review archive time range invalid');
      }
      const sql = select + from + ' WHERE ' + scope +
        ' AND m.created_at>=? AND m.created_at<=? AND length(trim(m.content))>0' +
        ' ORDER BY m.created_at ASC,m.' + idCol + ' ASC';
      for (const row of db.prepare(sql).iterate(...scopeArgs, options.sinceMs, options.untilMs) as Iterable<Row>) {
        const message = mapped(row);
        if (message.content.trim()) yield message;
      }
    },
    getPublicMessagesAround: around,
    getRecentPublicMessages(requested, options = {}) {
      sameGuild(requested);
      const since = options.sinceMs ?? 0;
      return query(' AND m.created_at>=?', [since], 'DESC', bounded(options.limit, 100)).reverse();
    },
    getPublicMessagesAfter(requested, options) {
      sameGuild(requested);
      if (!Number.isFinite(options.sinceMs)) throw Error('Review archive time range invalid');
      const cursor = options.afterId ? query(' AND m.' + idCol + '=?', [options.afterId], 'ASC', 1)[0] : undefined;
      if (options.afterId && !cursor) throw Error('Review archive cursor unavailable');
      const extra = ' AND m.created_at>=?' + (options.untilMs === undefined ? '' : ' AND m.created_at<=?') +
        (cursor ? ' AND (m.created_at>? OR (m.created_at=? AND m.' + idCol + '> ?))' : '');
      return query(extra, [options.sinceMs, ...(options.untilMs === undefined ? [] : [options.untilMs]),
        ...(cursor ? [cursor.createdAtMs, cursor.createdAtMs, cursor.id] : [])], 'ASC', bounded(options.limit, 100));
    },
    getMessagesInWindow(requested, startMs, endMs, options = {}) {
      sameGuild(requested);
      return query(' AND m.created_at>=? AND m.created_at<=?', [startMs, endMs], 'DESC', bounded(options.limit, 100)).reverse();
    },
    searchPublicEvidence(requested, options) {
      sameGuild(requested);
      return searchEvidencePage(options, idCol, messageCols.has('reply_to'),
        (where, args, limit) => query(where, args, 'DESC', limit));
    },
    searchPublicMessages(requested, keyword, limit = 50) {
      sameGuild(requested);
      if (!keyword.trim()) return [];
      return query(" AND m.content LIKE ? ESCAPE '\\'", ['%' + keyword.trim().replace(/[\\%_]/g, '\\$&') + '%'], 'DESC', bounded(limit, 50)).reverse();
    },
    getChannelActivity() { throw Error('Review archive aggregate API unavailable'); },
    getArchiveAtlas() { throw Error('Review archive aggregate API unavailable'); },
    sampleHistoricalStrata() { throw Error('Review archive aggregate API unavailable'); },
  };
}
