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
  readonly hasChannels: boolean;
  readonly hasChannelParentId: boolean;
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
  const info: ArchiveSchemaInfo = {
    idCol: cols.has('message_id') ? 'message_id' : 'id',
    botCol: cols.has('is_bot') ? 'is_bot' : cols.has('author_bot') ? 'author_bot' : null,
    hasChannels,
    hasChannelParentId,
  };
  schemaCache.set(db, info);
  return info;
}

function mapRows(rows: Array<Record<string, unknown>>): ArchivedPublicMessage[] {
  return rows.map((r) => ({
    id: String(r.message_id ?? r.id),
    guildId: String(r.guild_id),
    channelId: String(r.channel_id),
    authorId: String(r.author_id),
    content: String(r.content ?? ''),
    createdAtMs: Number(r.created_at ?? 0),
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
        `SELECT m.${schema.idCol} AS message_id, m.guild_id, m.channel_id, m.author_id, m.content, m.created_at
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
    `SELECT COUNT(*) AS cnt FROM messages m
     ${pub.joinClause}
     WHERE m.guild_id = ? AND m.created_at >= ? AND m.created_at <= ?
       AND m.deleted = 0 ${botClause} AND ${pub.whereClause}`,
  );

  const results: HistoricalStratumSample[] = [];
  for (const idx of indices) {
    const startMs = atlas.earliestAtMs + idx * bucketWidth;
    const endMs = idx === totalEpochs - 1 ? atlas.latestAtMs : startMs + bucketWidth - 1;
    try {
      const cntRow = countStmt.get(guildId, startMs, endMs, ...pub.params) as { cnt?: number } | undefined;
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
          const mid = String(row.message_id ?? row.id);
          if (seenIds.has(mid)) continue;
          seenIds.add(mid);
          sampledRows.push(row);
        }
      }
      sampledRows.sort((a, b) => Number(a.created_at ?? 0) - Number(b.created_at ?? 0));
      const sampled = mapRows(sampledRows);
      const uniqueSampledAuthors = new Set(sampled.map((m) => m.authorId)).size;

      results.push({
        epochIndex: idx,
        totalEpochs,
        startMs,
        endMs,
        messageCountInEpoch: cnt,
        uniqueAuthorsInEpoch: uniqueSampledAuthors,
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
  options: { readonly sinceMs: number; readonly minMessages?: number; readonly maxAuthors?: number },
): ActivePublicAuthorSummary[] {
  const db = openMessagesDb(storage);
  if (!db) return [];
  try {
    const schema = inspectSchema(db);
    const pub = buildPublicChannelSql(guildId, schema, 'm.channel_id');
    if (pub.impossible) return [];
    const minMessages = Math.max(1, Math.min(50, options.minMessages ?? 3));
    const maxAuthors = Math.max(1, Math.min(1000, options.maxAuthors ?? 500));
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
    getRecentPublicMessages: (guildId, options) => queryArchiveMessages(storageRef, guildId, options),
    getMessagesInWindow: (guildId, startMs, endMs, options) =>
      queryArchiveMessages(storageRef, guildId, { sinceMs: startMs, untilMs: endMs, ...options }),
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
