import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';
import type { ArchiveLawApi, ArchivedPublicMessage as Post } from '../society/archive/api.js';
import type { CitizenContextSlot } from './api.js';

/** Quoted text and pasted AI output are context, not the author's own position. */
export function personalText(content: string): string {
  let fenced = false;
  return content.split('\n').filter((raw) => {
    const line = raw.trim();
    if (/^```|^~~~/.test(line)) { fenced = !fenced; return false; }
    return !fenced && !/^>|^「[^」]+」$|^\[?(?:AI|ChatGPT|Lexernel|Sakana|bot)\]?\s*[:：]|^【(?:AI|自動|Lexernel|Sakana)[^】]*】|^引用\s*[:：]/i.test(line);
  }).join('\n').trim();
}

const limit = INITIAL_CONSTITUTION.maxCitizenContextChars;
const chronological = (a: Post, b: Post) => a.createdAtMs - b.createdAtMs || a.id.localeCompare(b.id);
const line = (m: Post) => JSON.stringify([new Date(m.createdAtMs).toISOString(), '本人', personalText(m.content)]);

/** Bounded selection over a chronological stream. No generated profile. */
export class ConversationMemory {
  private count = 0;
  private latest = 0;
  private recent: Post[] = [];
  private recentChars = 0;
  private stride = 1;
  private spread: Post[] = [];

  add(m: Post) {
    const index = this.count++;
    this.latest = m.createdAtMs;
    this.recent.push(m);
    this.recentChars += line(m).length + 1;
    while (this.recent.length > 1 && this.recentChars > limit + 1) {
      this.recentChars -= line(this.recent.shift()!).length + 1;
    }
    if (index % this.stride === 0) {
      this.spread.push(m);
      if (this.spread.length > 96) {
        this.spread = this.spread.filter((_, i) => i % 2 === 0);
        this.stride *= 2;
      }
    }
  }

  read(guildId: string, userId: string, archive: ArchiveLawApi | null, stopped: ReadonlySet<string>): CitizenContextSlot {
    if (!this.count) throw new Error('Public history changed during ballot preparation');
    const selected = new Map<string, { post: Post; body: string }>();
    let remaining = limit;
    const take = (post?: Post) => {
      if (!post || selected.has(post.id)) return;
      const body = line(post);
      const size = body.length + (selected.size ? 1 : 0);
      if (size > remaining) return;
      selected.set(post.id, { post, body });
      remaining -= size;
    };
    if (this.recent.length === this.count) {
      this.recent.forEach(take);
    } else {
      const recent = this.recent.slice().reverse();
      // Visit widely spaced points first, then fill gaps between them.
      const spread = [this.spread[0]];
      for (let n = 2; n < this.spread.length * 2; n *= 2) {
        for (let i = 1; i < n; i += 2) spread.push(this.spread[Math.floor(i * this.spread.length / n)]);
      }
      for (let i = 0; i < Math.max(recent.length, spread.length); i++) {
        take(recent[i]);
        take(spread[i]);
      }
    }
    const rows = [...selected.values()].sort((a, b) => chronological(a.post, b.post));
    if (!rows.length) throw new Error('Public post exceeds the citizen evidence budget');
    // Parent words provide context, never additional statements by this citizen.
    let lookups = 0;
    for (const row of [...rows].reverse()) {
      const m = row.post;
      if (!m.replyToMessageId || remaining < 50 || !archive?.getPublicMessagesAround) continue;
      if (++lookups > 8) break;
      const conversation = archive.getPublicMessagesAround(guildId, m.id,
        { before: 0, after: 0, includeReplyParent: true, excludeBots: true });
      const parent = conversation.find(p => p.id === m.replyToMessageId && p.guildId === guildId &&
        p.channelId === m.channelId && p.createdAtMs <= m.createdAtMs && !stopped.has(p.authorId));
      if (!parent || !conversation.some(p => p.id === m.id && p.authorId === userId && p.guildId === guildId)) continue;
      const parentText = personalText(parent.content);
      if (!parentText) continue;
      const prefix = JSON.stringify([new Date(parent.createdAtMs).toISOString(),
        parent.authorId === userId ? '返信先・本人' : '返信先・他者', parentText]) + '\n';
      if (prefix.length > remaining) continue;
      row.body = prefix + row.body;
      remaining -= prefix.length;
    }
    const originalBlocks = rows.map(r => r.body);
    return {
      guildId, userId, source: 'public', updatedAtMs: this.latest,
      effectiveText: originalBlocks.join('\n'), ...(archive ? { originalBlocks } : {}),
      memory: { totalMessages: this.count, selectedIds: rows.map(r => r.post.id) },
    };
  }
}
