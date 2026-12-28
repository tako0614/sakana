import { searchEvidencePage } from '../../../host/physics/public-search.js';
import { resolveCourtChannelId, resolveInternalChannelId } from '../../../config.js';
import type { ButtonInteraction, Client, GuildBasedChannel, Message, PartialMessage } from 'discord.js';
import type { LawCommandSpec, LawExecutionContext, LawModule, RuntimeEvent } from '../../../constitution/types.js';
import type { PolityStorage } from '../../../host/physics/storage.js';
import { archiveCommands, handleArchiveComponent } from '../../../engines/archive/commands.js';
import { sweepEnabledGuilds } from '../../../engines/archive/embed-job.js';
import {
  catchupAllGuilds,
  indexLiveEdit,
  indexLiveMessage,
  markLiveChannelDeleted,
  markLiveDelete,
  resetCatchup,
  syncLiveChannelUpdate,
  syncLiveReactions,
} from '../../../engines/archive/indexer.js';
import { hasVisibilityClient, publicChannels, setVisibilityClient } from '../../../engines/archive/visibility.js';
import type {
  ActivePublicAuthorSummary,
  ArchiveAtlas,
  ArchivedPublicMessage,
  ArchiveLawApi,
  AuthorPublicMessageSample,
  ChannelActivityBucket,
  HistoricalStratumSample,
  PublicHistoryCoverage,
  PublicSearch,
} from './api.js';

function toLawCommands(): LawCommandSpec[] {
  return archiveCommands.map((cmd) => {
    const ac = 'autocomplete' in cmd && typeof cmd.autocomplete === 'function' ? cmd.autocomplete : null;
    return {
      name: cmd.data.name,
      dataJson: cmd.data.toJSON() as unknown as Record<string, unknown>,
      execute: async (rawInteraction) => {
        await cmd.execute(rawInteraction as never);
      },
      ...(ac
        ? {
            autocomplete: async (rawInteraction) => {
              await ac(rawInteraction as never);
            },
          }
        : {}),
    };
  });
}

interface ArchiveSchemaInfo {
  readonly idCol: 'message_id' | 'id';
  readonly botCol: 'is_bot' | 'author_bot' | null;
  readonly hasReplyTo: boolean;
  readonly hasEditedAt: boolean;
  readonly hasChannels: boolean;
  readonly hasChannelParentId: boolean;
  readonly hasCoverageColumns: boolean;
  readonly hasPublicMemoryChannelSchema: boolean;
}

const schemaCache = new WeakMap<object, ArchiveSchemaInfo>();

function inspectSchema(db: NonNullable<ReturnType<typeof openMessagesDb>>): ArchiveSchemaInfo {
  const cached = schemaCache.get(db);
  if (cached) return cached;
  const cols = new Set(
    (db.prepare(`PRAGMA table_info(messages)`).all() as Array<{ name: string }>).map((c) => c.name),
  );
  const hasChannels = Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='channels'`).get());
  const hasChannelParentId = hasChannels
    ? (db.prepare(`PRAGMA table_info(channels)`).all() as Array<{ name: string }>).some((c) => c.name === 'parent_id')
    : false;
  const channelCols = hasChannels
    ? new Set((db.prepare(`PRAGMA table_info(channels)`).all() as Array<{ name: string }>).map((c) => c.name))
    : new Set<string>();
  const info: ArchiveSchemaInfo = {
    idCol: cols.has('message_id') ? 'message_id' : 'id',
    botCol: cols.has('is_bot') ? 'is_bot' : cols.has('author_bot') ? 'author_bot' : null,
    hasReplyTo: cols.has('reply_to'),
    hasEditedAt: cols.has('edited_at'),
    hasChannels,
    hasChannelParentId,
    hasCoverageColumns: ['guild_id', 'channel_id', 'author_id', 'created_at', 'deleted'].every((name) => cols.has(name)),
    hasPublicMemoryChannelSchema: ['guild_id', 'channel_id', 'parent_id', 'is_thread', 'is_private'].every((name) => channelCols.has(name)),
  };
  schemaCache.set(db, info);
  return info;
}

/** Return complete aggregate coverage without exposing message text, channel IDs, or message IDs. */
function queryPublicHistoryCoverage(storage: PolityStorage | null, guildId: string): PublicHistoryCoverage | null {
  const db = openMessagesDb(storage);
  if (!db || !guildId) return null;
  try {
    const schema = inspectSchema(db);
    // If the archive cannot establish bot status, fail closed instead of misreporting public-human coverage.
    if (!schema.hasCoverageColumns || !schema.botCol) return null;
    const pub = buildPublicChannelSql(guildId, schema, 'm.channel_id');
    if (pub.impossible) return null;
    const filter = `m.guild_id = ? AND m.deleted = 0 AND (m.${schema.botCol} IS NULL OR m.${schema.botCol} = 0) AND ${pub.whereClause}`;
    const params = [guildId, ...pub.params];
    const stats = db.prepare(
      `SELECT COUNT(*) AS message_count, COUNT(DISTINCT m.author_id) AS unique_authors,
              MIN(m.created_at) AS earliest_at, MAX(m.created_at) AS latest_at
       FROM messages m ${pub.joinClause} WHERE ${filter}`,
    ).get(...params) as Record<string, unknown> | undefined;
    if (!stats) return null;
    const messageCount = Number(stats.message_count ?? 0);
    const uniqueAuthors = Number(stats.unique_authors ?? 0);
    if (messageCount === 0) {
      return { messageCount: 0, uniqueAuthors: 0, earliestAtMs: null, latestAtMs: null, buckets: [] };
    }
    const earliestAtMs = Number(stats.earliest_at);
    const latestAtMs = Number(stats.latest_at);
    if (!Number.isFinite(earliestAtMs) || !Number.isFinite(latestAtMs)) return null;
    const bucketCount = 120;
    const bucketWidthMs = Math.max(1, Math.ceil((latestAtMs - earliestAtMs + 1) / bucketCount));
    const rows = db.prepare(
      `SELECT CAST((m.created_at - ?) / ? AS INTEGER) AS bucket_index,
              COUNT(*) AS message_count, COUNT(DISTINCT m.author_id) AS unique_authors
       FROM messages m ${pub.joinClause}
       WHERE ${filter}
       GROUP BY bucket_index ORDER BY bucket_index ASC`,
    ).all(earliestAtMs, bucketWidthMs, ...params) as Array<Record<string, unknown>>;
    const byIndex = new Map(rows.map((row) => [Number(row.bucket_index), row]));
    const buckets = Array.from({ length: bucketCount }, (_, index) => {
      const startMs = earliestAtMs + index * bucketWidthMs;
      const endMs = Math.min(latestAtMs, startMs + bucketWidthMs - 1);
      const row = byIndex.get(index);
      return {
        startMs,
        endMs,
        messageCount: Number(row?.message_count ?? 0),
        uniqueAuthors: Number(row?.unique_authors ?? 0),
      };
    }).filter((bucket) => bucket.startMs <= latestAtMs);
    return { messageCount, uniqueAuthors, earliestAtMs, latestAtMs, buckets };
  } catch {
    return null;
  }
}

function mapRows(rows: Array<Record<string, unknown>>): ArchivedPublicMessage[] {
  return rows.map((r) => ({
    id: String(r.message_id ?? r.id),
    guildId: String(r.guild_id),
    channelId: String(r.channel_id),
    authorId: String(r.author_id),
    content: String(r.content ?? ''),
    createdAtMs: Number(r.created_at ?? 0),
    replyToMessageId: r.reply_to == null ? null : String(r.reply_to),
  }));
}

function openMessagesDb(storage: PolityStorage | null) {
  if (!storage) return null;
  try {
    const db = storage.getArchiveDb(true);
    const hasMessages = db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='messages'`).get();
    return hasMessages ? db : null;
  } catch {
    return null;
  }
}

interface PublicChannelSqlFilter {
  readonly impossible: boolean;
  readonly joinClause: string;
  readonly whereClause: string;
  readonly params: readonly unknown[];
}

/**
 * Defense-in-depth public-channel filter for ALL Polity-facing archive queries:
 * - When a live Discord client is attached (`hasVisibilityClient()`), uses LIVE `@everyone`
 *   visibility (`publicChannels(guildId)`), failing closed if empty so role-restricted private
 *   channels can NEVER leak into Whitepapers, Context Democracy auto-drafts, or Governance queries.
 * - Offline / in unit tests without Discord client, checks BOTH the channel's `is_private = 0`
 *   AND its parent channel's `is_private = 0`.
 */
function buildPublicChannelSql(
  guildId: string,
  schema: ArchiveSchemaInfo,
  channelCol = 'm.channel_id',
): PublicChannelSqlFilter {
  if (hasVisibilityClient()) {
    const liveIds = publicChannels(guildId);
    if (liveIds.length === 0) {
      return { impossible: true, joinClause: '', whereClause: '1 = 0', params: [] };
    }
    const placeholders = liveIds.map(() => '?').join(',');
    return {
      impossible: false,
      joinClause: '',
      whereClause: `${channelCol} IN (${placeholders})`,
      params: liveIds,
    };
  }
  if (!schema.hasChannels) {
    return { impossible: false, joinClause: '', whereClause: '1 = 1', params: [] };
  }
  if (schema.hasChannelParentId) {
    return {
      impossible: false,
      joinClause: `LEFT JOIN channels c ON c.channel_id = ${channelCol} LEFT JOIN channels pc ON pc.channel_id = c.parent_id`,
      whereClause: 'COALESCE(c.is_private, 0) = 0 AND COALESCE(pc.is_private, 0) = 0',
      params: [],
    };
  }
  return {
    impossible: false,
    joinClause: `LEFT JOIN channels c ON c.channel_id = ${channelCol}`,
    whereClause: 'COALESCE(c.is_private, 0) = 0',
    params: [],
  };
}

function getArchiveKv(storage: PolityStorage | null, key: string): string | null {
  if (!storage) return null;
  try {
    const db = storage.getArchiveDb();
    db.exec(`CREATE TABLE IF NOT EXISTS archive_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at_ms INTEGER NOT NULL)`);
    const row = db.prepare(`SELECT value FROM archive_kv WHERE key = ?`).get(key) as { value?: string } | undefined;
    return typeof row?.value === 'string' ? row.value : null;
  } catch {
    return null;
  }
}

function setArchiveKv(storage: PolityStorage | null, key: string, value: string, nowMs: number): void {
  if (!storage) return;
  try {
    const db = storage.getArchiveDb();
    db.exec(`CREATE TABLE IF NOT EXISTS archive_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at_ms INTEGER NOT NULL)`);
    db.prepare(
      `INSERT INTO archive_kv (key, value, updated_at_ms) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at_ms = excluded.updated_at_ms`,
    ).run(key, value, nowMs);
  } catch {
    // Non-fatal on readonly DB
  }
}

// Every evidentiary read (including a cursor's next page) is authorized from
// current visibility and archive metadata. The court and internal channels
// are never a public source. Unknown parents cannot authorize a thread.
function evidenceScope(guildId: string, schema: ArchiveSchemaInfo): PublicChannelSqlFilter {
  const closed = { impossible: true, joinClause: '', whereClause: '0', params: [] } as const;
  if (!guildId || !schema.hasChannels || !schema.hasCoverageColumns) return closed;
  const visible = hasVisibilityClient() ? publicChannels(guildId) : undefined;
  if (visible?.length === 0) return closed;
  const excluded = [resolveCourtChannelId() ?? '', resolveInternalChannelId() ?? ''];
  let joinClause = 'JOIN channels c ON m.guild_id=c.guild_id AND m.channel_id=c.channel_id';
  let whereClause = 'c.is_private=0 AND c.channel_id NOT IN (?,?)';
  const params = [...excluded];
  if (schema.hasChannelParentId) {
    joinClause += ' LEFT JOIN channels pc ON c.guild_id=pc.guild_id AND pc.channel_id=c.parent_id';
    whereClause += " AND COALESCE(c.parent_id, '-') NOT IN (?,?)";
    params.push(...excluded);
    whereClause += schema.hasPublicMemoryChannelSchema
      ? ' AND (c.is_thread=0 OR (c.is_thread=1 AND pc.is_private=0 AND pc.is_thread=0))'
      : ' AND (c.parent_id IS NULL OR pc.is_private=0)';
  }
  if (visible) {
    whereClause += ' AND m.channel_id IN (SELECT value FROM json_each(?))';
    params.push(JSON.stringify(visible));
    if (schema.hasPublicMemoryChannelSchema) {
      whereClause += ' AND (c.is_thread=0 OR c.parent_id IN (SELECT value FROM json_each(?)))';
      params.push(JSON.stringify(visible));
    }
  }
  return { impossible: false, joinClause, whereClause, params };
}

function queryPublicEvidence(storage: PolityStorage | null, guildId: string, options: PublicSearch) {
  const db = openMessagesDb(storage);
  if (!db || !guildId) throw new Error('公開ログの保存先を確認できません。');
  const schema = inspectSchema(db);
  if (!schema.botCol || !schema.hasPublicMemoryChannelSchema || !schema.hasCoverageColumns) {
    throw new Error('公開ログの閲覧範囲を確認できません。');
  }
  const pub = evidenceScope(guildId, schema);
  const base = 'SELECT m.' + schema.idCol + ' AS message_id,m.guild_id,m.channel_id,m.author_id,m.content,m.created_at,' +
    (schema.hasReplyTo ? 'm.reply_to' : 'NULL') + ' AS reply_to FROM messages m ' + pub.joinClause +
    ' WHERE m.guild_id=? AND m.deleted=0 AND m.' + schema.botCol + '=0 AND ' + pub.whereClause;
  return searchEvidencePage(options, schema.idCol, schema.hasReplyTo, (where, args, limit) =>
    pub.impossible ? [] : mapRows(db.prepare(base + where + ' ORDER BY m.created_at DESC,m.' + schema.idCol + ' DESC LIMIT ?')
      .all(guildId, ...pub.params, ...args, limit) as Array<Record<string, unknown>>));
}

function queryArchiveMessages(
  storage: PolityStorage | null,
  guildId: string,
  options: { sinceMs?: number; untilMs?: number; limit?: number; keyword?: string; excludeBots?: boolean } = {},
): ArchivedPublicMessage[] {
  const db = openMessagesDb(storage);
  if (!db) return [];
  try {
    const schema = inspectSchema(db);
    const pub = buildPublicChannelSql(guildId, schema, 'm.channel_id');
    if (pub.impossible) return [];
    const limit = Math.max(1, Math.min(500, options.limit ?? 100));
    const where: string[] = ['m.guild_id = ?', 'm.deleted = 0', pub.whereClause];
    const params: unknown[] = [guildId, ...pub.params];
    if (options.sinceMs !== undefined && options.sinceMs > 0) {
      where.push('m.created_at >= ?');
      params.push(options.sinceMs);
    }
    if (options.untilMs !== undefined && options.untilMs > 0) {
      where.push('m.created_at <= ?');
      params.push(options.untilMs);
    }
    if (options.excludeBots && schema.botCol) {
      where.push(`(m.${schema.botCol} IS NULL OR m.${schema.botCol} = 0)`);
    }
    if (options.keyword?.trim()) {
      where.push('m.content LIKE ?');
      params.push(`%${options.keyword.trim()}%`);
    }
    params.push(limit);
    const rows = db
      .prepare(
        `SELECT m.${schema.idCol} AS message_id, m.guild_id, m.channel_id, m.author_id, m.content, m.created_at, ${schema.hasReplyTo ? 'm.reply_to' : 'NULL AS reply_to'}
         FROM messages m
         ${pub.joinClause}
         WHERE ${where.join(' AND ')}
         ORDER BY m.created_at DESC
         LIMIT ?`,
      )
      .all(...params) as Array<Record<string, unknown>>;
    return mapRows(rows).reverse();
  } catch {
    return [];
  }
}

/** Exact anchor retrieval. Every message, including the anchor and reply parent, passes the
 * same public-channel and deleted-message predicates used by other Polity archive reads. */
function queryPublicMessagesAround(
  storage: PolityStorage | null,
  guildId: string,
  messageId: string,
  options: { before?: number; after?: number; includeReplyParent?: boolean; excludeBots?: boolean } = {},
): ArchivedPublicMessage[] {
  const db = openMessagesDb(storage);
  const anchorId = String(messageId ?? '').trim();
  if (!db || !guildId || !anchorId) return [];
  try {
    const schema = inspectSchema(db);
    const pub = evidenceScope(guildId, schema);
    if (pub.impossible) return [];
    const replySelect = schema.hasReplyTo ? 'm.reply_to' : 'NULL AS reply_to';
    const botClause = options.excludeBots && schema.botCol ? `AND m.${schema.botCol} = 0` : '';
    const select = `SELECT m.${schema.idCol} AS message_id, m.guild_id, m.channel_id, m.author_id, m.content, m.created_at, ${replySelect}
      FROM messages m ${pub.joinClause}
      WHERE m.guild_id = ? AND m.${schema.idCol} = ? AND m.deleted = 0 ${botClause} AND ${pub.whereClause}`;
    const anchorRow = db.prepare(select).get(guildId, anchorId, ...pub.params) as Record<string, unknown> | undefined;
    if (!anchorRow) return [];
    const anchor = mapRows([anchorRow])[0]!;
    const before = Math.max(0, Math.min(100, Math.floor(options.before ?? 5)));
    const after = Math.max(0, Math.min(100, Math.floor(options.after ?? 5)));
    const channelPub = pub;
    const neighborSelect = (direction: 'before' | 'after', count: number) => {
      if (count === 0) return [] as ArchivedPublicMessage[];
      const op = direction === 'before' ? '<' : '>';
      const order = direction === 'before' ? 'DESC' : 'ASC';
      const rows = db.prepare(
        `SELECT m.${schema.idCol} AS message_id, m.guild_id, m.channel_id, m.author_id, m.content, m.created_at, ${schema.hasReplyTo ? 'm.reply_to' : 'NULL AS reply_to'}
         FROM messages m ${channelPub.joinClause}
         WHERE m.guild_id = ? AND m.channel_id = ? AND m.deleted = 0 ${botClause} AND ${channelPub.whereClause}
           AND (m.created_at ${op} ? OR (m.created_at = ? AND m.${schema.idCol} ${op} ?))
         ORDER BY m.created_at ${order}, m.${schema.idCol} ${order} LIMIT ?`,
      ).all(guildId, anchor.channelId, ...channelPub.params, anchor.createdAtMs, anchor.createdAtMs, anchor.id, count) as Array<Record<string, unknown>>;
      const mapped = mapRows(rows);
      return direction === 'before' ? mapped.reverse() : mapped;
    };
    const results = [...neighborSelect('before', before), anchor, ...neighborSelect('after', after)];
    if (options.includeReplyParent && anchor.replyToMessageId && schema.hasReplyTo) {
      const parentRow = db.prepare(
        `SELECT m.${schema.idCol} AS message_id, m.guild_id, m.channel_id, m.author_id, m.content, m.created_at, m.reply_to
         FROM messages m ${channelPub.joinClause}
         WHERE m.guild_id = ? AND m.${schema.idCol} = ? AND m.channel_id = ? AND m.deleted = 0 ${botClause} AND ${channelPub.whereClause} LIMIT 1`,
      ).get(guildId, anchor.replyToMessageId, anchor.channelId, ...channelPub.params) as Record<string, unknown> | undefined;
      if (parentRow) {
        const parent = mapRows([parentRow])[0]!;
        if (!results.some((message) => message.id === parent.id)) results.push(parent);
      }
    }
    return results.sort((a, b) => a.createdAtMs - b.createdAtMs || a.id.localeCompare(b.id));
  } catch {
    return [];
  }
}

/** Stable ASC page over public messages, using an exclusive (created_at,id) cursor. */
function queryPublicMessagesAfter(
  storage: PolityStorage | null,
  guildId: string,
  options: { sinceMs: number; afterId?: string; untilMs?: number; limit: number; excludeBots: boolean },
): ArchivedPublicMessage[] {
  const db = openMessagesDb(storage);
  if (!db || !guildId || !Number.isFinite(options.sinceMs)) return [];
  try {
    const schema = inspectSchema(db);
    const pub = evidenceScope(guildId, schema);
    if (pub.impossible) return [];
    const where = ['m.guild_id = ?', 'm.deleted = 0', 'm.created_at >= ?', pub.whereClause];
    const params: unknown[] = [guildId, options.sinceMs, ...pub.params];
    if (options.untilMs !== undefined) {
      where.push('m.created_at <= ?');
      params.push(options.untilMs);
    }
    const afterId = String(options.afterId ?? '').trim();
    if (afterId) {
      where.push('(m.created_at > ? OR (m.created_at = ? AND m.' + schema.idCol + ' > ?))');
      params.push(options.sinceMs, options.sinceMs, afterId);
    }
    if (options.excludeBots && schema.botCol) where.push(`m.${schema.botCol} = 0`);
    const limit = Math.max(1, Math.min(500, Math.floor(options.limit)));
    const rows = db.prepare(
      `SELECT m.${schema.idCol} AS message_id, m.guild_id, m.channel_id, m.author_id, m.content, m.created_at, ${schema.hasReplyTo ? 'm.reply_to' : 'NULL AS reply_to'}
       FROM messages m ${pub.joinClause}
       WHERE ${where.join(' AND ')}
       ORDER BY m.created_at ASC, m.${schema.idCol} ASC LIMIT ?`,
    ).all(...params, limit) as Array<Record<string, unknown>>;
    return mapRows(rows);
  } catch {
    return [];
  }
}

/**
 * Lazily stream original public messages for memory/evidence synthesis. This path is deliberately
 * stricter than the general archive search API: missing schema, bot classification, or ACL
 * evidence is an error so callers cannot confuse an outage with an empty history.
 */
function* streamPublicMemory(
  storage: PolityStorage | null,
  guildId: string,
  options: { sinceMs: number; untilMs: number },
  selection?: { authorId: string; ids: readonly string[] },
): Iterable<ArchivedPublicMessage> {
  if (!guildId || !Number.isFinite(options.sinceMs) || !Number.isFinite(options.untilMs) || options.untilMs < options.sinceMs) {
    throw new Error('Public memory archive requires a guild and a valid time range');
  }
  const db = openMessagesDb(storage);
  if (!db) throw new Error('Public memory archive database or messages table is unavailable');
  const schema = inspectSchema(db);
  if (!schema.hasCoverageColumns || !schema.botCol || !schema.hasPublicMemoryChannelSchema) {
    throw new Error('Public memory archive schema or ACL evidence is unavailable');
  }

  const liveIds = hasVisibilityClient() ? publicChannels(guildId) : null;
  // A connected visibility source that reports no public channels is a verified empty scope.
  if (liveIds && liveIds.length === 0) return;

  if (selection && (!schema.hasEditedAt || !selection.authorId || !selection.ids.length ||
      selection.ids.length > 512)) return;
  const publicScope = liveIds
    ? `m.channel_id IN (${liveIds.map(() => '?').join(',')})`
    : `c.is_private = 0 AND (c.is_thread = 0 OR (c.parent_id IS NOT NULL AND pc.channel_id IS NOT NULL AND pc.is_private = 0))`;
  // The legal boundary follows configured channel IDs, never names or keywords.
  const excluded = [resolveCourtChannelId() ?? '', resolveInternalChannelId() ?? ''];
  // Drive the lookup from the bounded ID set, not an entire guild history.
  const from = selection ? 'json_each(?) ids CROSS JOIN messages m ON m.' + schema.idCol + '=ids.value' : 'messages m';
  const selected = selection ? 'AND m.author_id = ? AND (m.edited_at IS NULL OR m.edited_at <= ?) AND c.is_private = 0' : '';
  const sql = `SELECT m.${schema.idCol} AS message_id, m.guild_id, m.channel_id, m.author_id, m.content, m.created_at,
                      ${schema.hasReplyTo ? 'm.reply_to' : 'NULL AS reply_to'}
               FROM ${from}
               INNER JOIN channels c ON c.channel_id = m.channel_id AND c.guild_id = m.guild_id
               LEFT JOIN channels pc ON pc.channel_id = c.parent_id AND pc.guild_id = c.guild_id
               WHERE m.guild_id = ? AND m.deleted = 0 AND m.${schema.botCol} = 0
                 AND m.created_at >= ? AND m.created_at <= ?
                 ${selected}
                 AND length(trim(m.content)) > 0 AND ${publicScope}
                 AND c.channel_id NOT IN (?, ?) AND COALESCE(c.parent_id, '-') NOT IN (?, ?)
               ORDER BY m.created_at ASC, m.${schema.idCol} ASC`;
  const params = [...(selection ? [JSON.stringify(selection.ids)] : []), guildId, options.sinceMs, options.untilMs,
    ...(selection ? [selection.authorId, options.untilMs] : []), ...(liveIds ?? []), ...excluded, ...excluded];
  // Keep the SQLite iterator lazy. Errors raised while advancing it intentionally propagate.
  const rows = db.prepare(sql).iterate(...params) as Iterable<Record<string, unknown>>;
  for (const row of rows) {
    const mapped = mapRows([row])[0]!;
    // SQLite trim() does not recognize every Unicode whitespace character.
    if (mapped.content.trim().length === 0) continue;
    yield mapped;
  }
}

function queryChannelActivity(storage: PolityStorage | null, guildId: string, sinceMs: number, limit = 20): ChannelActivityBucket[] {
  const db = openMessagesDb(storage);
  if (!db) return [];
  try {
    const schema = inspectSchema(db);
    const pubCh = buildPublicChannelSql(guildId, schema, 'ch.channel_id');
    if (pubCh.impossible) return [];
    // Fast path for all-time top channels using pre-aggregated public channels table
    if (sinceMs <= 0 && schema.hasChannels) {
      const chRows = db
        .prepare(
          `SELECT ch.channel_id, ch.message_count AS cnt, COALESCE(ch.updated_at, 0) AS latest
           FROM channels ch
           ${pubCh.joinClause}
           WHERE ch.guild_id = ? AND ch.message_count > 0 AND ${pubCh.whereClause}
           ORDER BY ch.message_count DESC
           LIMIT ?`,
        )
        .all(guildId, ...pubCh.params, limit) as Array<Record<string, unknown>>;
      if (chRows.length > 0) {
        return chRows.map((r) => ({
          channelId: String(r.channel_id),
          messageCount: Number(r.cnt ?? 0),
          uniqueAuthors: 0,
          latestAtMs: Number(r.latest ?? 0),
        }));
      }
    }
    const pub = buildPublicChannelSql(guildId, schema, 'm.channel_id');
    const rows = db
      .prepare(
        `SELECT m.channel_id, COUNT(*) AS cnt, COUNT(DISTINCT m.author_id) AS authors, MAX(m.created_at) AS latest
         FROM messages m
         ${pub.joinClause}
         WHERE m.guild_id = ? AND m.deleted = 0 AND m.created_at >= ? AND ${pub.whereClause}
         GROUP BY m.channel_id
         ORDER BY cnt DESC
         LIMIT ?`,
      )
      .all(guildId, sinceMs, ...pub.params, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      channelId: String(r.channel_id),
      messageCount: Number(r.cnt ?? 0),
      uniqueAuthors: Number(r.authors ?? 0),
      latestAtMs: Number(r.latest ?? 0),
    }));
  } catch {
    return [];
  }
}

function queryArchiveAtlas(storage: PolityStorage | null, guildId: string, nowMs = Date.now()): ArchiveAtlas {
  const empty: ArchiveAtlas = {
    guildId,
    totalMessages: 0,
    uniqueAuthors: 0,
    earliestAtMs: 0,
    latestAtMs: 0,
    topChannelsAllTime: [],
    topChannelsLast30d: [],
  };
  const db = openMessagesDb(storage);
  if (!db) return empty;
  try {
    const schema = inspectSchema(db);
    const pubMsg = buildPublicChannelSql(guildId, schema, 'm.channel_id');
    if (pubMsg.impossible) return empty;
    const earliestRow = db
      .prepare(`SELECT m.created_at FROM messages m ${pubMsg.joinClause} WHERE m.guild_id = ? AND m.deleted = 0 AND ${pubMsg.whereClause} ORDER BY m.created_at ASC LIMIT 1`)
      .get(guildId, ...pubMsg.params) as { created_at?: number } | undefined;
    const latestRow = db
      .prepare(`SELECT m.created_at FROM messages m ${pubMsg.joinClause} WHERE m.guild_id = ? AND m.deleted = 0 AND ${pubMsg.whereClause} ORDER BY m.created_at DESC LIMIT 1`)
      .get(guildId, ...pubMsg.params) as { created_at?: number } | undefined;

    let totalMessages = 0;
    if (schema.hasChannels) {
      const pubCh = buildPublicChannelSql(guildId, schema, 'ch.channel_id');
      const chSum = db
        .prepare(`SELECT COALESCE(SUM(ch.message_count), 0) AS total FROM channels ch ${pubCh.joinClause} WHERE ch.guild_id = ? AND ${pubCh.whereClause}`)
        .get(guildId, ...pubCh.params) as { total?: number } | undefined;
      totalMessages = Number(chSum?.total ?? 0);
    }
    if (totalMessages === 0 && earliestRow) {
      const botClause = schema.botCol ? `AND (m.${schema.botCol} IS NULL OR m.${schema.botCol} = 0)` : '';
      const cntRow = db
        .prepare(`SELECT COUNT(*) AS total FROM messages m ${pubMsg.joinClause} WHERE m.guild_id = ? AND m.deleted = 0 ${botClause} AND ${pubMsg.whereClause}`)
        .get(guildId, ...pubMsg.params) as { total?: number } | undefined;
      totalMessages = Number(cntRow?.total ?? 0);
    }

    const authorRow = db
      .prepare(`SELECT COUNT(DISTINCT m.author_id) AS authors FROM messages m ${pubMsg.joinClause} WHERE m.guild_id = ? AND m.deleted = 0 AND ${pubMsg.whereClause}`)
      .get(guildId, ...pubMsg.params) as { authors?: number } | undefined;

    return {
      guildId,
      totalMessages,
      uniqueAuthors: Number(authorRow?.authors ?? 0),
      earliestAtMs: Number(earliestRow?.created_at ?? 0),
      latestAtMs: Number(latestRow?.created_at ?? 0),
      topChannelsAllTime: queryChannelActivity(storage, guildId, 0, 12),
      topChannelsLast30d: queryChannelActivity(storage, guildId, Math.max(0, nowMs - 30 * 24 * 60 * 60 * 1000), 12),
    };
  } catch {
    return empty;
  }
}

/**
 * Stratified chronological sampling across the ENTIRE history (earliest..latest)
 * using O(samplesPerEpoch * log N) indexed timestamp point-seeks on idx_msg_guild_time
 * so 1.38M+ historical messages are evenly covered in <100ms without recency-only bias
 * and without leaking private channels.
 */
function queryHistoricalStrata(
  storage: PolityStorage | null,
  guildId: string,
  options: { readonly epochCount?: number; readonly samplesPerEpoch?: number; readonly epochIndex?: number } = {},
): HistoricalStratumSample[] {
  const db = openMessagesDb(storage);
  if (!db) return [];
  const schema = inspectSchema(db);
  const pub = buildPublicChannelSql(guildId, schema, 'm.channel_id');
  if (pub.impossible) return [];
  const atlas = queryArchiveAtlas(storage, guildId);
  if (atlas.totalMessages === 0 || atlas.latestAtMs <= 0) return [];

  const totalEpochs = Math.max(1, Math.min(24, options.epochCount ?? 8));
  const samplesPerEpoch = Math.max(5, Math.min(120, options.samplesPerEpoch ?? 40));
  const span = Math.max(1, atlas.latestAtMs - atlas.earliestAtMs);
  const bucketWidth = Math.max(1, Math.ceil(span / totalEpochs));

  const indices =
    options.epochIndex !== undefined
      ? [Math.max(0, Math.min(totalEpochs - 1, options.epochIndex))]
      : Array.from({ length: totalEpochs }, (_, i) => i);

  const botClause = schema.botCol ? `AND (m.${schema.botCol} IS NULL OR m.${schema.botCol} = 0)` : '';
  const seekStmt = db.prepare(
    `SELECT m.${schema.idCol} AS message_id, m.guild_id, m.channel_id, m.author_id, m.content, m.created_at
     FROM messages m
     ${pub.joinClause}
     WHERE m.guild_id = ? AND m.created_at >= ? AND m.created_at <= ?
       AND m.deleted = 0 ${botClause} AND ${pub.whereClause}
       AND LENGTH(TRIM(m.content)) >= 6
     ORDER BY m.created_at ASC
     LIMIT 1`,
  );
  const countStmt = db.prepare(
    `SELECT COUNT(*) AS cnt, COUNT(DISTINCT m.author_id) AS authors FROM messages m
     ${pub.joinClause}
     WHERE m.guild_id = ? AND m.created_at >= ? AND m.created_at <= ?
       AND m.deleted = 0 ${botClause} AND ${pub.whereClause}`,
  );

  const results: HistoricalStratumSample[] = [];
  for (const idx of indices) {
    const startMs = atlas.earliestAtMs + idx * bucketWidth;
    const endMs = idx === totalEpochs - 1 ? atlas.latestAtMs : startMs + bucketWidth - 1;
    try {
      const cntRow = countStmt.get(guildId, startMs, endMs, ...pub.params) as { cnt: number; authors: number };
      const cnt = Number(cntRow?.cnt ?? 0);
      if (cnt === 0) {
        results.push({ epochIndex: idx, totalEpochs, startMs, endMs, messageCountInEpoch: 0, uniqueAuthorsInEpoch: 0, sampledMessages: [] });
        continue;
      }

      const seenIds = new Set<string>();
      const sampledRows: Array<Record<string, unknown>> = [];
      const windowSpan = Math.max(1, endMs - startMs);
      for (let k = 0; k < samplesPerEpoch; k++) {
        const probeMs = startMs + Math.floor(((k + 0.5) * windowSpan) / samplesPerEpoch);
        const row = seekStmt.get(guildId, probeMs, endMs, ...pub.params) as Record<string, unknown> | undefined;
        if (!row) continue;
        const mid = String(row.message_id ?? row.id);
        if (seenIds.has(mid)) continue;
        seenIds.add(mid);
        sampledRows.push(row);
      }
      // If small dataset had fewer probe hits than samplesPerEpoch, fill evenly from the epoch start
      if (sampledRows.length < Math.min(cnt, 5)) {
        const fallbackRows = db
          .prepare(
            `SELECT m.${schema.idCol} AS message_id, m.guild_id, m.channel_id, m.author_id, m.content, m.created_at
             FROM messages m
             ${pub.joinClause}
             WHERE m.guild_id = ? AND m.created_at >= ? AND m.created_at <= ?
               AND m.deleted = 0 ${botClause} AND ${pub.whereClause}
               AND LENGTH(TRIM(m.content)) >= 6
             ORDER BY m.created_at ASC
             LIMIT ?`,
          )
          .all(guildId, startMs, endMs, ...pub.params, samplesPerEpoch) as Array<Record<string, unknown>>;
        for (const row of fallbackRows) {
          if (sampledRows.length >= samplesPerEpoch) break;
          const mid = String(row.message_id ?? row.id);
          if (seenIds.has(mid)) continue;
          seenIds.add(mid);
          sampledRows.push(row);
        }
      }
      sampledRows.sort((a, b) => Number(a.created_at ?? 0) - Number(b.created_at ?? 0));
      const sampled = mapRows(sampledRows);

      results.push({
        epochIndex: idx,
        totalEpochs,
        startMs,
        endMs,
        messageCountInEpoch: cnt,
        uniqueAuthorsInEpoch: Number(cntRow.authors),
        sampledMessages: sampled,
      });
    } catch {
      results.push({ epochIndex: idx, totalEpochs, startMs, endMs, messageCountInEpoch: 0, uniqueAuthorsInEpoch: 0, sampledMessages: [] });
    }
  }
  return results;
}

/**
 * Lists currently active non-bot human authors strictly within `[sinceMs, now]`
 * in public channels (never widening to dormant historical accounts).
 */
function queryActivePublicAuthors(
  storage: PolityStorage | null,
  guildId: string,
  options: { readonly sinceMs: number; readonly minMessages?: number; readonly maxAuthors?: number | 'all' },
): ActivePublicAuthorSummary[] {
  const db = openMessagesDb(storage);
  if (!db) return [];
  try {
    const schema = inspectSchema(db);
    const pub = buildPublicChannelSql(guildId, schema, 'm.channel_id');
    if (pub.impossible) return [];
    const minMessages = Math.max(1, Math.min(50, options.minMessages ?? 3));
    // SQLite LIMIT -1 returns the complete eligibility list, independent of recency.
    const maxAuthors = options.maxAuthors === 'all' ? -1 : Math.max(1, Math.min(1000, options.maxAuthors ?? 500));
    const sinceMs = Math.max(0, options.sinceMs);
    const botClause = schema.botCol ? `AND (m.${schema.botCol} IS NULL OR m.${schema.botCol} = 0)` : '';
    const timeClause = sinceMs > 0 ? 'AND m.created_at >= ?' : '';
    const params: unknown[] =
      sinceMs > 0
        ? [guildId, ...pub.params, sinceMs, minMessages, maxAuthors]
        : [guildId, ...pub.params, minMessages, maxAuthors];

    const rows = db
      .prepare(
        `SELECT m.author_id, COUNT(*) AS cnt, MAX(m.created_at) AS latest
         FROM messages m
         ${pub.joinClause}
         WHERE m.guild_id = ? AND m.deleted = 0 ${botClause} AND ${pub.whereClause}
           AND LENGTH(TRIM(m.content)) >= 6 ${timeClause}
         GROUP BY m.author_id
         HAVING COUNT(*) >= ?
         ORDER BY latest DESC
         LIMIT ?`,
      )
      .all(...params) as Array<{ author_id: string; cnt: number; latest: number }>;

    return rows.map((r) => ({
      authorId: String(r.author_id),
      messageCount: Number(r.cnt ?? 0),
      latestAtMs: Number(r.latest ?? 0),
    }));
  } catch {
    return [];
  }
}

function queryCountAuthorPublicMessagesSince(
  storage: PolityStorage | null,
  guildId: string,
  authorId: string,
  sinceMs: number,
): number {
  const db = openMessagesDb(storage);
  if (!db || !authorId) return 0;
  try {
    const schema = inspectSchema(db);
    const pub = buildPublicChannelSql(guildId, schema, 'm.channel_id');
    if (pub.impossible) return 0;
    const botClause = schema.botCol ? `AND (m.${schema.botCol} IS NULL OR m.${schema.botCol} = 0)` : '';
    const row = db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM messages m
         ${pub.joinClause}
         WHERE m.guild_id = ? AND m.author_id = ? AND m.deleted = 0 ${botClause} AND ${pub.whereClause}
           AND LENGTH(TRIM(m.content)) >= 6 AND m.created_at > ?`,
      )
      .get(guildId, authorId, ...pub.params, Math.max(0, sinceMs)) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  } catch {
    return 0;
  }
}

/**
 * Samples ONLY currently active non-bot human authors strictly within `sinceMs`
 * (e.g. last 30 days) in public channels — NEVER pulls dormant old accounts.
 */
function queryActiveAuthorMessageSamples(
  storage: PolityStorage | null,
  guildId: string,
  options: {
    readonly sinceMs?: number;
    readonly minMessages?: number;
    readonly maxAuthors?: number;
    readonly samplesPerAuthor?: number;
    readonly excludeAuthorIds?: readonly string[];
  } = {},
): AuthorPublicMessageSample[] {
  const db = openMessagesDb(storage);
  if (!db) return [];
  try {
    const schema = inspectSchema(db);
    const pub = buildPublicChannelSql(guildId, schema, 'm.channel_id');
    if (pub.impossible) return [];
    const minMessages = Math.max(1, Math.min(50, options.minMessages ?? 3));
    const maxAuthors = Math.max(1, Math.min(400, options.maxAuthors ?? 150));
    const samplesPerAuthor = Math.max(3, Math.min(50, options.samplesPerAuthor ?? 24));
    const excludeSet = new Set(options.excludeAuthorIds ?? []);
    const sinceMs = Math.max(0, options.sinceMs ?? 0);

    const botClause = schema.botCol ? `AND (m.${schema.botCol} IS NULL OR m.${schema.botCol} = 0)` : '';

    const activeAuthors = queryActivePublicAuthors(storage, guildId, {
      sinceMs,
      minMessages,
      maxAuthors: maxAuthors + excludeSet.size,
    });

    const msgStmt = db.prepare(
      `SELECT m.${schema.idCol} AS message_id, m.guild_id, m.channel_id, m.author_id, m.content, m.created_at
       FROM messages m
       ${pub.joinClause}
       WHERE m.guild_id = ? AND m.author_id = ? AND m.deleted = 0 ${botClause} AND ${pub.whereClause}
         AND LENGTH(TRIM(m.content)) >= 6
       ORDER BY m.created_at DESC
       LIMIT ?`,
    );

    const out: AuthorPublicMessageSample[] = [];
    for (const row of activeAuthors) {
      if (!row.authorId || excludeSet.has(row.authorId)) continue;
      const rawMsgs = msgStmt.all(guildId, row.authorId, ...pub.params, samplesPerAuthor) as Array<Record<string, unknown>>;
      if (rawMsgs.length === 0) continue;
      out.push({
        authorId: row.authorId,
        totalMessages: row.messageCount,
        latestAtMs: row.latestAtMs,
        messages: mapRows(rawMsgs).reverse(),
      });
      if (out.length >= maxAuthors) break;
    }
    return out;
  } catch {
    return [];
  }
}

function querySingleAuthorPublicMessages(
  storage: PolityStorage | null,
  guildId: string,
  authorId: string,
  limit = 24,
  sinceMs = 0,
): ArchivedPublicMessage[] {
  const db = openMessagesDb(storage);
  if (!db || !authorId) return [];
  try {
    const schema = inspectSchema(db);
    const pub = buildPublicChannelSql(guildId, schema, 'm.channel_id');
    if (pub.impossible) return [];
    const botClause = schema.botCol ? `AND (m.${schema.botCol} IS NULL OR m.${schema.botCol} = 0)` : '';
    const capped = Math.max(1, Math.min(60, limit));
    const safeSince = Math.max(0, sinceMs);
    const timeClause = safeSince > 0 ? 'AND m.created_at >= ?' : '';
    const params: unknown[] =
      safeSince > 0
        ? [guildId, authorId, ...pub.params, safeSince, capped]
        : [guildId, authorId, ...pub.params, capped];
    const rows = db
      .prepare(
        `SELECT m.${schema.idCol} AS message_id, m.guild_id, m.channel_id, m.author_id, m.content, m.created_at
         FROM messages m
         ${pub.joinClause}
         WHERE m.guild_id = ? AND m.author_id = ? AND m.deleted = 0 ${botClause} AND ${pub.whereClause}
           AND LENGTH(TRIM(m.content)) >= 6 ${timeClause}
         ORDER BY m.created_at DESC
         LIMIT ?`,
      )
      .all(...params) as Array<Record<string, unknown>>;
    return mapRows(rows).reverse();
  } catch {
    return [];
  }
}

function queryAuthorDeepHistory(
  storage: PolityStorage | null,
  guildId: string,
  authorId: string,
  options: { readonly maxMessages?: number } = {},
): ArchivedPublicMessage[] {
  const db = openMessagesDb(storage);
  if (!db || !authorId) return [];
  try {
    const schema = inspectSchema(db);
    const pub = buildPublicChannelSql(guildId, schema, 'm.channel_id');
    if (pub.impossible) return [];
    const botClause = schema.botCol ? `AND (m.${schema.botCol} IS NULL OR m.${schema.botCol} = 0)` : '';
    const maxMessages = Math.max(10, Math.min(120, options.maxMessages ?? 96));
    const recentLimit = Math.min(40, Math.floor(maxMessages * 0.42));
    const substantiveLimit = Math.min(36, Math.floor(maxMessages * 0.36));
    const strataCount = Math.max(2, maxMessages - recentLimit - substantiveLimit);

    const seen = new Map<string, Record<string, unknown>>();
    const addRows = (rows: Array<Record<string, unknown>>) => {
      for (const r of rows) {
        const mid = String(r.message_id ?? r.id ?? '');
        if (!mid || seen.has(mid)) continue;
        seen.set(mid, r);
      }
    };

    // 1. Recent substantive messages (captures current state & active themes; >=6 matches active-author threshold)
    const recentRows = db
      .prepare(
        `SELECT m.${schema.idCol} AS message_id, m.guild_id, m.channel_id, m.author_id, m.content, m.created_at
         FROM messages m
         ${pub.joinClause}
         WHERE m.guild_id = ? AND m.author_id = ? AND m.deleted = 0 ${botClause} AND ${pub.whereClause}
           AND LENGTH(TRIM(m.content)) >= 6
         ORDER BY m.created_at DESC
         LIMIT ?`,
      )
      .all(guildId, authorId, ...pub.params, recentLimit) as Array<Record<string, unknown>>;
    addRows(recentRows);

    // 2. Longest / most substantive messages across all time (where citizens articulate opinions, values & wishes!)
    const substantiveRows = db
      .prepare(
        `SELECT m.${schema.idCol} AS message_id, m.guild_id, m.channel_id, m.author_id, m.content, m.created_at
         FROM messages m
         ${pub.joinClause}
         WHERE m.guild_id = ? AND m.author_id = ? AND m.deleted = 0 ${botClause} AND ${pub.whereClause}
           AND LENGTH(TRIM(m.content)) >= 30
         ORDER BY LENGTH(TRIM(m.content)) DESC, m.created_at DESC
         LIMIT ?`,
      )
      .all(guildId, authorId, ...pub.params, substantiveLimit) as Array<Record<string, unknown>>;
    addRows(substantiveRows);

    // 3. Chronologically stratified samples across earliest..latest public history for long-term depth
    const spanRow = db
      .prepare(
        `SELECT MIN(m.created_at) AS min_ts, MAX(m.created_at) AS max_ts
         FROM messages m
         ${pub.joinClause}
         WHERE m.guild_id = ? AND m.author_id = ? AND m.deleted = 0 ${botClause} AND ${pub.whereClause}
           AND LENGTH(TRIM(m.content)) >= 12`,
      )
      .get(guildId, authorId, ...pub.params) as { min_ts?: number | null; max_ts?: number | null } | undefined;
    const minTs = Number(spanRow?.min_ts ?? 0);
    const maxTs = Number(spanRow?.max_ts ?? 0);
    if (minTs > 0 && maxTs > minTs) {
      const seekStmt = db.prepare(
        `SELECT m.${schema.idCol} AS message_id, m.guild_id, m.channel_id, m.author_id, m.content, m.created_at
         FROM messages m
         ${pub.joinClause}
         WHERE m.guild_id = ? AND m.author_id = ? AND m.deleted = 0 ${botClause} AND ${pub.whereClause}
           AND LENGTH(TRIM(m.content)) >= 12 AND m.created_at >= ?
         ORDER BY m.created_at ASC
         LIMIT 1`,
      );
      const span = maxTs - minTs;
      for (let i = 0; i < strataCount; i += 1) {
        const probe = minTs + Math.floor(((i + 0.5) * span) / strataCount);
        const hit = seekStmt.get(guildId, authorId, ...pub.params, probe) as Record<string, unknown> | undefined;
        if (hit) addRows([hit]);
      }
    }

    const combined = [...seen.values()]
      .sort((a, b) => Number(a.created_at ?? 0) - Number(b.created_at ?? 0))
      .slice(-maxMessages);
    return mapRows(combined);
  } catch {
    return [];
  }
}

export function createArchiveLaw(): LawModule<ArchiveLawApi> {
  let storageRef: PolityStorage | null = null;
  let lastSweepDay = '';

  const api: ArchiveLawApi = {
    getArchiveDbPath: () => storageRef?.paths.archiveDbPath ?? (process.env.ARCHIVE_DB_PATH ?? 'archive.sqlite'),
    streamPublicMemory: (guildId, options) => streamPublicMemory(storageRef, guildId, options),
    getAssessmentOriginals: (guildId, authorId, ids, asOfMs = Date.now()) =>
      [...streamPublicMemory(storageRef, guildId, { sinceMs: 0, untilMs: asOfMs }, { authorId, ids })],
    getPublicHistoryCoverage: (guildId) => queryPublicHistoryCoverage(storageRef, guildId),
    getRecentPublicMessages: (guildId, options) => queryArchiveMessages(storageRef, guildId, options),
    getPublicMessagesAround: (guildId, messageId, options) => queryPublicMessagesAround(storageRef, guildId, messageId, options),
    getPublicMessagesAfter: (guildId, options) => queryPublicMessagesAfter(storageRef, guildId, options),
    getMessagesInWindow: (guildId, startMs, endMs, options) =>
      queryArchiveMessages(storageRef, guildId, { sinceMs: startMs, untilMs: endMs, ...options }),
    searchPublicEvidence: (guildId, options) => queryPublicEvidence(storageRef, guildId, options),
    searchPublicMessages: (guildId, keyword, limit = 50) =>
      queryArchiveMessages(storageRef, guildId, { keyword, limit, excludeBots: true }),
    getChannelActivity: (guildId, sinceMs, limit = 20) => queryChannelActivity(storageRef, guildId, sinceMs, limit),
    getArchiveAtlas: (guildId, nowMs) => queryArchiveAtlas(storageRef, guildId, nowMs),
    sampleHistoricalStrata: (guildId, options) => queryHistoricalStrata(storageRef, guildId, options),
    listActivePublicAuthors: (guildId, options) => queryActivePublicAuthors(storageRef, guildId, options),
    countAuthorPublicMessagesSince: (guildId, authorId, sinceMs) =>
      queryCountAuthorPublicMessagesSince(storageRef, guildId, authorId, sinceMs),
    sampleActiveAuthorMessages: (guildId, options) => queryActiveAuthorMessageSamples(storageRef, guildId, options),
    getAuthorPublicMessages: (guildId, authorId, limit, sinceMs) =>
      querySingleAuthorPublicMessages(storageRef, guildId, authorId, limit, sinceMs),
    sampleAuthorDeepHistory: (guildId, authorId, options) =>
      queryAuthorDeepHistory(storageRef, guildId, authorId, options),
    listPublicChannelIds: (guildId) => (hasVisibilityClient() ? publicChannels(guildId) : []),
  };

  return {
    manifest: {
      domain: 'society/archive',
      title: '公開ログアーカイブ・検索',
      version: '1.1.0',
      summary: '公開チャンネルのログ記録、削除・権限変更の反映、全文・意味検索コマンド（/search・/around 等）を提供します。',
      capabilities: ['discord.read', 'discord.commands', 'discord.send', 'db.archive.read', 'db.archive.write'],
      schedules: [{ id: 'nightly-embed-sweep', intervalMs: 15 * 60_000, timeoutMs: 120_000 }],
      eventTimeoutMs: 10_000,
    },
    api,
    commands: toLawCommands(),
    onReconcile(ctx) {
      storageRef = ctx.host.storage as PolityStorage | null;
    },
    async onEvent(event: RuntimeEvent, ctx: LawExecutionContext) {
      storageRef = (ctx.host.storage as PolityStorage | null) ?? storageRef;

      if (event.type === 'ready') {
        const client = event.rawClient as Client<true> | undefined;
        if (client) {
          setVisibilityClient(client);
          catchupAllGuilds(client).catch((err: unknown) => ctx.log('error', 'Archive catchup failed', { err: String(err) }));
        }
        return;
      }
      if (event.type === 'disconnect') {
        resetCatchup();
        return;
      }
      if (event.type === 'messageCreate') {
        const msg = (event.message as { raw?: Message })?.raw;
        if (msg && typeof msg.inGuild === 'function') indexLiveMessage(msg);
        return;
      }
      if (event.type === 'messageUpdate') {
        const msg = (event.message as { raw?: Message })?.raw;
        if (msg && typeof msg.inGuild === 'function') indexLiveEdit(msg);
        return;
      }
      if (event.type === 'messageDelete') {
        const msg = event.raw as Message | PartialMessage | undefined;
        if (msg) markLiveDelete(msg);
        return;
      }
      if (event.type === 'messageBulkDelete') {
        const messages = event.raw as { values?: () => Iterable<Message | PartialMessage> } | undefined;
        if (messages?.values) {
          for (const m of messages.values()) markLiveDelete(m);
        }
        return;
      }
      if (event.type === 'reactionChange') {
        const reaction = event.raw as { message?: Message | PartialMessage } | undefined;
        if (reaction?.message) {
          const msg = reaction.message.partial ? await reaction.message.fetch().catch(() => null) : reaction.message;
          if (msg) await syncLiveReactions(msg);
        }
        return;
      }
      if (event.type === 'channelUpdate') {
        const ch = event.raw as GuildBasedChannel | undefined;
        if (ch && 'guildId' in ch && ch.guildId) syncLiveChannelUpdate(ch);
        return;
      }
      if (event.type === 'channelDelete') {
        const chId = String(event.channelId ?? '');
        const gId = String(event.guildId ?? '');
        if (chId && gId) markLiveChannelDeleted(chId, gId);
        return;
      }
      if (event.type === 'interaction' && event.kind === 'button') {
        const btn = event.raw as ButtonInteraction | undefined;
        if (btn && typeof btn.isButton === 'function') {
          await handleArchiveComponent(btn);
        }
      }
    },
    async onSchedule(scheduleId, ctx) {
      if (scheduleId !== 'nightly-embed-sweep') return;
      const client = (ctx.host.discord as { client?: Client<true> } | null)?.client;
      if (!client?.isReady()) return;
      // Run at 04:00..04:59 JST (explicit UTC+9) and persist sweep day in archive_kv so Watchdog restarts never double-run.
      const nowMs = ctx.now();
      const jst = new Date(nowMs + 9 * 60 * 60_000);
      if (jst.getUTCHours() !== 4) return;
      const dayKey = jst.toISOString().slice(0, 10);
      const storage = (ctx.host.storage as PolityStorage | null) ?? storageRef;
      const persisted = getArchiveKv(storage, 'last_embed_sweep_day');
      if (persisted === dayKey || dayKey === lastSweepDay) return;
      lastSweepDay = dayKey;
      setArchiveKv(storage, 'last_embed_sweep_day', dayKey, nowMs);
      await sweepEnabledGuilds(client);
    },
  };
}
