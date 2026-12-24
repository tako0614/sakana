import { createHash } from 'node:crypto';
import { db } from '../../archive/lib/db.js';
import { RefTable, stripTrailingSubtext } from './format.js';
import { isRecord } from './types.js';

interface Proof { id: string; channel: string; revision: string | null }
type Row = { content: string; edited_at: number | null; deleted: number; is_bot: number };
const lookup = db.prepare<[string, string, string], Row>(
  'SELECT content,edited_at,deleted,is_bot FROM messages WHERE guild_id=? AND channel_id=? AND message_id=?');
const revision = (row: Row) => createHash('sha256').update(JSON.stringify([row.content, row.edited_at])).digest('hex');
const invalid = () => Object.assign(new Error('Discord history changed during this reply'), { code: 'AGENT_CONTEXT_INVALIDATED' });

/** Recheck the audience and the archive revision of source messages used by search/read. */
export class HistoryGuard {
  private readonly sources = new Map<string, Proof>();
  constructor(private readonly guild: string, readonly allowed: (channel: string) => boolean) {}

  refs(shared: RefTable): RefTable {
    const refs = new RefTable();
    refs.entries = shared.entries;
    refs.byMessageId = shared.byMessageId;
    refs.add = message => {
      if (message?.messageId && message.channelId) {
        const id = message.messageId, channel = message.channelId;
        if (!this.allowed(channel)) throw invalid();
        const row = lookup.get(this.guild, channel, id);
        if (row?.deleted || (row && 'content' in message && typeof message.content === 'string' && (row.is_bot ? stripTrailingSubtext(row.content) : row.content) !== message.content)) throw invalid();
        const record = { id, channel, revision: row ? revision(row) : null };
        const prior = this.sources.get(id);
        if (prior && (prior.channel !== channel || prior.revision !== record.revision)) throw invalid();
        this.sources.set(id, record);
      }
      return shared.add(message);
    };
    return refs;
  }

  checkpoint(): Proof[] { return [...this.sources.values()]; }

  restore(value: unknown): void {
    if (!Array.isArray(value)) throw invalid();
    for (const item of value) {
      if (!isRecord(item) || typeof item.id !== 'string' || typeof item.channel !== 'string' ||
          (item.revision !== null && typeof item.revision !== 'string')) throw invalid();
      this.sources.set(item.id, { id: item.id, channel: item.channel, revision: item.revision });
    }
    this.assertCurrent();
  }

  assertCurrent(): void {
    for (const { id, channel, revision: expected } of this.sources.values()) {
      if (!this.allowed(channel)) throw invalid();
      const row = lookup.get(this.guild, channel, id);
      if (row?.deleted || (expected !== null && (!row || revision(row) !== expected))) throw invalid();
    }
  }
}
