import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { MessageRow } from '../../../archive/lib/types.js';
import type { V3Window } from './store.js';

type Cursor = { last_id: string; last_ms: number };
type WindowRow = Pick<MessageRow, 'message_id' | 'channel_id' | 'created_at' | 'edited_at' | 'author_id' | 'author_name' | 'content' | 'reply_to'>;
type Head = Pick<WindowRow, 'created_at' | 'message_id' | 'channel_id'>;
export const DEFAULT_V3_WINDOW_CHARS = 20_000;
export type V3WindowSelection = { window: V3Window; jobId: string; messages: number };

export function isV3Truncation(error: unknown): boolean {
  return error instanceof Error && error.message === 'AI output was truncated';
}

export function isV3WindowSizeFailure(error: unknown): boolean {
  // The editor has already retried the same observed window at a larger
  // output allowance before a length error escapes to the CLI.
  return isV3Truncation(error);
}

/** Advance each channel independently, publishing windows in cutoff order. */
export function nextV3Window(archive: Database.Database, {
  guildId, channelIds, cursorFor, untilMs, chars = DEFAULT_V3_WINDOW_CHARS
}: {
  guildId: string;
  channelIds: readonly string[];
  cursorFor: (channelId: string) => Cursor | null;
  untilMs: number;
  chars?: number;
}): V3WindowSelection | null {
  if (!archive.readonly) throw new Error('V3 requires a read-only archive');
  if (!Number.isSafeInteger(chars) || chars < 1) throw new Error('V3 window chars must be a positive integer');
  const where = `guild_id = ? AND channel_id = ? AND deleted = 0 AND is_bot = 0
    AND (created_at, message_id) > (?, ?) AND created_at <= ?`;
  const params = (channelId: string): [string, string, number, string, number] => {
    const cursor = cursorFor(channelId);
    return [guildId, channelId, cursor?.last_ms ?? -1, cursor?.last_id ?? '', untilMs];
  };
  const select = archive.prepare<ReturnType<typeof params>, WindowRow>(`SELECT message_id, channel_id, created_at, edited_at,
      author_id, author_name, content, reply_to FROM messages WHERE ${where} ORDER BY created_at, message_id`);
  let next: V3WindowSelection | null = null;
  for (const channelId of channelIds) {
    let first: Head | undefined;
    let last: Head | undefined;
    let messages = 0;
    let size = 0;
    const hash = createHash('sha256').update(JSON.stringify([guildId, channelId]));
    for (const row of select.iterate(...params(channelId))) {
      const nextSize = row.content.length + 100;
      if (messages && size + nextSize > chars) break;
      size += nextSize;
      first ??= row;
      last = row;
      messages++;
      if (next && row.created_at > next.window.toMs) break;
      hash.update(JSON.stringify(row)).update('\n');
    }
    if (!first || !last || (next && (next.window.toMs < last.created_at ||
      (next.window.toMs === last.created_at && next.window.toId <= last.message_id)))) continue;
    next = {
      window: { channelId, fromId: first.message_id, toId: last.message_id, fromMs: first.created_at, toMs: last.created_at },
      jobId: hash.digest('hex'), messages
    };
  }
  return next;
}

/** Retry a failed draft from its unpublished first message, using the same
 * channel cursor. A single oversized message cannot be split further. */
export function smallerV3Window(archive: Database.Database, {
  guildId, current, cursorFor, untilMs, chars
}: {
  guildId: string;
  current: V3WindowSelection;
  cursorFor: (channelId: string) => Cursor | null;
  untilMs: number;
  chars: number;
}): { selection: V3WindowSelection; chars: number } | null {
  let reduced = chars;
  while (reduced > 1) {
    reduced = Math.max(1, Math.floor(reduced / 2));
    const selection = nextV3Window(archive, {
      guildId, channelIds: [current.window.channelId], cursorFor, untilMs, chars: reduced
    });
    if (!selection || selection.window.fromId !== current.window.fromId) {
      throw new Error('V3 retry cursor or first source changed before publication');
    }
    if (selection.messages < current.messages) return { selection, chars: reduced };
  }
  return null;
}
