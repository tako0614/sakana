import type { ButtonInteraction, Client, Message, PartialMessage } from 'discord.js';
import type { LawCommandSpec, LawExecutionContext, LawModule, RuntimeEvent } from '../../../constitution/types.js';
import type { PolityStorage } from '../../../host/physics/storage.js';
import { archiveCommands, handleArchiveComponent } from '../../../src/archive/commands.js';
import { sweepEnabledGuilds } from '../../../src/archive/embed-job.js';
import {
  catchupAllGuilds,
  indexLiveEdit,
  indexLiveMessage,
  markLiveDelete,
  resetCatchup,
  syncLiveReactions,
} from '../../../src/archive/indexer.js';
import { setVisibilityClient } from '../../../src/archive/visibility.js';
import type {
  ArchiveAtlas,
  ArchivedPublicMessage,
  ArchiveLawApi,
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

function mapRows(rows: Array<Record<string, unknown>>): ArchivedPublicMessage[] {
  return rows.map((r) => ({
    id: String(r.id),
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

function queryArchiveMessages(
  storage: PolityStorage | null,
  guildId: string,
  options: { sinceMs?: number; untilMs?: number; limit?: number; keyword?: string; excludeBots?: boolean } = {},
): ArchivedPublicMessage[] {
  const db = openMessagesDb(storage);
  if (!db) return [];
  try {
    const limit = Math.max(1, Math.min(500, options.limit ?? 100));
    const where: string[] = ['guild_id = ?', 'deleted = 0'];
    const params: unknown[] = [guildId];
    if (options.sinceMs !== undefined && options.sinceMs > 0) {
      where.push('created_at >= ?');
      params.push(options.sinceMs);
    }
    if (options.untilMs !== undefined && options.untilMs > 0) {
      where.push('created_at <= ?');
      params.push(options.untilMs);
    }
    if (options.excludeBots) {
      where.push('(author_bot IS NULL OR author_bot = 0)');
    }
    if (options.keyword?.trim()) {
      where.push('content LIKE ?');
      params.push(`%${options.keyword.trim()}%`);
    }
    params.push(limit);
    const rows = db
      .prepare(
        `SELECT id, guild_id, channel_id, author_id, content, created_at
         FROM messages
         WHERE ${where.join(' AND ')}
         ORDER BY created_at DESC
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
    const rows = db
      .prepare(
        `SELECT channel_id, COUNT(*) AS cnt, COUNT(DISTINCT author_id) AS authors, MAX(created_at) AS latest
         FROM messages
         WHERE guild_id = ? AND deleted = 0 AND created_at >= ?
         GROUP BY channel_id
         ORDER BY cnt DESC
         LIMIT ?`,
      )
      .all(guildId, sinceMs, limit) as Array<Record<string, unknown>>;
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
    const summary = db
      .prepare(
        `SELECT COUNT(*) AS total, COUNT(DISTINCT author_id) AS authors,
                COALESCE(MIN(created_at), 0) AS earliest, COALESCE(MAX(created_at), 0) AS latest
         FROM messages
         WHERE guild_id = ? AND deleted = 0 AND (author_bot IS NULL OR author_bot = 0)`,
      )
      .get(guildId) as Record<string, unknown> | undefined;
    return {
      guildId,
      totalMessages: Number(summary?.total ?? 0),
      uniqueAuthors: Number(summary?.authors ?? 0),
      earliestAtMs: Number(summary?.earliest ?? 0),
      latestAtMs: Number(summary?.latest ?? 0),
      topChannelsAllTime: queryChannelActivity(storage, guildId, 0, 12),
      topChannelsLast30d: queryChannelActivity(storage, guildId, Math.max(0, nowMs - 30 * 24 * 60 * 60 * 1000), 12),
    };
  } catch {
    return empty;
  }
}

/**
 * Stratified chronological sampling across the ENTIRE history (earliest..latest)
 * so 1.37M+ historical messages are evenly covered without recency-only bias.
 */
function queryHistoricalStrata(
  storage: PolityStorage | null,
  guildId: string,
  options: { readonly epochCount?: number; readonly samplesPerEpoch?: number; readonly epochIndex?: number } = {},
): HistoricalStratumSample[] {
  const db = openMessagesDb(storage);
  if (!db) return [];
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

  const results: HistoricalStratumSample[] = [];
  for (const idx of indices) {
    const startMs = atlas.earliestAtMs + idx * bucketWidth;
    const endMs = idx === totalEpochs - 1 ? atlas.latestAtMs : startMs + bucketWidth - 1;
    try {
      const stats = db
        .prepare(
          `SELECT COUNT(*) AS cnt, COUNT(DISTINCT author_id) AS authors
           FROM messages
           WHERE guild_id = ? AND deleted = 0 AND (author_bot IS NULL OR author_bot = 0)
             AND created_at >= ? AND created_at <= ?`,
        )
        .get(guildId, startMs, endMs) as Record<string, unknown> | undefined;
      const cnt = Number(stats?.cnt ?? 0);
      const authors = Number(stats?.authors ?? 0);
      if (cnt === 0) {
        results.push({ epochIndex: idx, totalEpochs, startMs, endMs, messageCountInEpoch: 0, uniqueAuthorsInEpoch: 0, sampledMessages: [] });
        continue;
      }

      // Deterministic even stride sampling across the epoch (never biased toward only end or start).
      const stride = Math.max(1, Math.floor(cnt / samplesPerEpoch));
      const rows = db
        .prepare(
          `WITH ranked AS (
             SELECT id, guild_id, channel_id, author_id, content, created_at,
                    ROW_NUMBER() OVER (ORDER BY created_at ASC) AS rn
             FROM messages
             WHERE guild_id = ? AND deleted = 0 AND (author_bot IS NULL OR author_bot = 0)
               AND LENGTH(TRIM(content)) >= 6
               AND created_at >= ? AND created_at <= ?
           )
           SELECT id, guild_id, channel_id, author_id, content, created_at
           FROM ranked
           WHERE ((rn - 1) % ?) = 0
           ORDER BY created_at ASC
           LIMIT ?`,
        )
        .all(guildId, startMs, endMs, stride, samplesPerEpoch) as Array<Record<string, unknown>>;

      results.push({
        epochIndex: idx,
        totalEpochs,
        startMs,
        endMs,
        messageCountInEpoch: cnt,
        uniqueAuthorsInEpoch: authors,
        sampledMessages: mapRows(rows),
      });
    } catch {
      results.push({ epochIndex: idx, totalEpochs, startMs, endMs, messageCountInEpoch: 0, uniqueAuthorsInEpoch: 0, sampledMessages: [] });
    }
  }
  return results;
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
  };

  return {
    manifest: {
      domain: 'society/archive',
      category: 'society',
      title: '公開ログアーカイブ法',
      version: '1.1.0',
      statuteSummary: '公開メッセージの継続インデックス、欠損補完、削除反映、および全期間層化サンプリング・検索API提供。',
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
      const now = new Date(ctx.now());
      if (now.getHours() !== 4) return;
      const dayKey = now.toISOString().slice(0, 10);
      if (dayKey === lastSweepDay) return;
      lastSweepDay = dayKey;
      await sweepEnabledGuilds(client);
    },
  };
}
