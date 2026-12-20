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
import type { ArchivedPublicMessage, ArchiveLawApi, ChannelActivityBucket } from './api.js';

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

function queryArchiveMessages(
  storage: PolityStorage | null,
  guildId: string,
  options: { sinceMs?: number; limit?: number; keyword?: string; excludeBots?: boolean } = {},
): ArchivedPublicMessage[] {
  if (!storage) return [];
  try {
    const db = storage.getArchiveDb(true);
    const hasMessages = db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='messages'`).get();
    if (!hasMessages) return [];
    const limit = Math.max(1, Math.min(500, options.limit ?? 100));
    const where: string[] = ['guild_id = ?', 'deleted = 0'];
    const params: unknown[] = [guildId];
    if (options.sinceMs && options.sinceMs > 0) {
      where.push('created_at > ?');
      params.push(options.sinceMs);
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

    return rows
      .map((r) => ({
        id: String(r.id),
        guildId: String(r.guild_id),
        channelId: String(r.channel_id),
        authorId: String(r.author_id),
        content: String(r.content ?? ''),
        createdAtMs: Number(r.created_at ?? 0),
      }))
      .reverse();
  } catch {
    return [];
  }
}

function queryChannelActivity(storage: PolityStorage | null, guildId: string, sinceMs: number, limit = 20): ChannelActivityBucket[] {
  if (!storage) return [];
  try {
    const db = storage.getArchiveDb(true);
    const hasMessages = db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='messages'`).get();
    if (!hasMessages) return [];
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

export function createArchiveLaw(): LawModule<ArchiveLawApi> {
  let storageRef: PolityStorage | null = null;
  let lastSweepDay = '';

  const api: ArchiveLawApi = {
    getArchiveDbPath: () => storageRef?.paths.archiveDbPath ?? (process.env.ARCHIVE_DB_PATH ?? 'archive.sqlite'),
    getRecentPublicMessages: (guildId, options) => queryArchiveMessages(storageRef, guildId, options),
    searchPublicMessages: (guildId, keyword, limit = 50) =>
      queryArchiveMessages(storageRef, guildId, { keyword, limit, excludeBots: true }),
    getChannelActivity: (guildId, sinceMs, limit = 20) => queryChannelActivity(storageRef, guildId, sinceMs, limit),
  };

  return {
    manifest: {
      domain: 'society/archive',
      category: 'society',
      title: '公開ログアーカイブ法',
      version: '1.0.0',
      statuteSummary: '公開メッセージの継続インデックス、欠損補完、削除反映、および他法への検索API提供。',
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
