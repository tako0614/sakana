import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import type { ArchiveLawApi, ArchivedPublicMessage } from '../society/archive/api.js';
import type { CitizenContextSlot } from './api.js';
import { ConversationMemory, personalText } from './memory.js';

// Respect both prior deletions and prior locks on automatic inference.
const STOPPED = '(deleted_at_ms IS NOT NULL OR auto_update_enabled = 0)';

export function isParticipating(storage: PolityStorage, guildId: string, userId: string): boolean {
  return !storage.polityDb.prepare(`SELECT 1 FROM citizen_contexts WHERE guild_id=? AND user_id=? AND ${STOPPED}`)
    .get(guildId, userId);
}

export function setParticipation(storage: PolityStorage, guildId: string, userId: string, enabled: boolean, nowMs: number) {
  const db = storage.polityDb;
  db.transaction(() => {
    db.prepare(`INSERT INTO citizen_contexts (guild_id, user_id, deleted_at_ms, auto_update_enabled)
      VALUES (?, ?, ?, ?) ON CONFLICT(guild_id, user_id) DO UPDATE SET
        deleted_at_ms=excluded.deleted_at_ms, auto_update_enabled=excluded.auto_update_enabled`)
      .run(guildId, userId, enabled ? null : nowMs, Number(enabled));
    if (!enabled) {
      db.prepare('DELETE FROM will_index_chunks WHERE guild_id=? AND user_id=?').run(guildId, userId);
      db.prepare('DELETE FROM citizen_eval_cache WHERE guild_id=? AND user_id=?').run(guildId, userId);
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='will_fts'").get()) {
        db.prepare('DELETE FROM will_fts WHERE guild_id=? AND user_id=?').run(guildId, userId);
      }
    }
  })();
}

interface ActiveCitizenFilterOptions {
  readonly nowMs?: number;
  readonly archive?: ArchiveLawApi | null;
  readonly currentMemberIds?: ReadonlySet<string> | null;
  readonly fullHistory?: boolean;
}

function* collectMemory(
  storage: PolityStorage, guildId: string, limit = Infinity, filter: ActiveCitizenFilterOptions = {},
): Generator<void, CitizenContextSlot[]> {
  const { archive, currentMemberIds: members, fullHistory: ballot = false } = filter;
  if (limit <= 0 || members?.size === 0) return [];
  if (!archive?.streamPublicMemory) {
    if (ballot) throw new Error('Public memory archive unavailable');
    return [];
  }
  const stopped = new Set((storage.polityDb.prepare(
    `SELECT user_id FROM citizen_contexts WHERE guild_id=? AND ${STOPPED}`,
  ).all(guildId) as { user_id: string }[]).map(r => r.user_id));
  const now = filter.nowMs ?? Date.now();
  const since = Math.max(0, now - INITIAL_CONSTITUTION.activeCitizenWindowMs);
  const usable = (m: ArchivedPublicMessage) => m.guildId === guildId && m.id && m.authorId && personalText(m.content) &&
    m.createdAtMs <= now && !stopped.has(m.authorId) && (!members || members.has(m.authorId));
  const memories = new Map<string, ConversationMemory>();
  let scanned = 0;
  try {
    for (const m of archive.streamPublicMemory(guildId, { sinceMs: since, untilMs: now })) {
      if (++scanned % 1024 === 0) yield;
      if (!usable(m) || m.createdAtMs < since) continue;
      let memory = memories.get(m.authorId);
      if (!memory) {
        memory = new ConversationMemory();
        memories.set(m.authorId, memory);
      }
      if (!ballot) memory.add(m);
    }
    if (ballot && memories.size) {
      for (const m of archive.streamPublicMemory(guildId, { sinceMs: 0, untilMs: now })) {
        if (++scanned % 1024 === 0) yield;
        const memory = memories.get(m.authorId);
        if (memory && usable(m)) memory.add(m);
      }
    }
  } catch (error) {
    if (ballot) throw error;
    return [];
  }
  const slots: CitizenContextSlot[] = [];
  for (const id of [...memories.keys()].sort().slice(0, limit)) {
    if (slots.length && slots.length % 32 === 0) yield;
    slots.push(memories.get(id)!.read(guildId, id, ballot ? archive : null, stopped));
  }
  return slots;
}

export function listActiveContexts(
  storage: PolityStorage, guildId: string, limit = Infinity, filter: ActiveCitizenFilterOptions = {},
): CitizenContextSlot[] {
  const scan = collectMemory(storage, guildId, limit, filter);
  let step = scan.next();
  while (!step.done) step = scan.next();
  return step.value;
}

// Yield to the Discord gateway while reading a long history. The same
// chronological selection is used regardless of how many turns it takes.
export async function readBallotContexts(
  storage: PolityStorage, guildId: string, filter: Omit<ActiveCitizenFilterOptions, 'fullHistory'>,
): Promise<CitizenContextSlot[]> {
  const scan = collectMemory(storage, guildId, Infinity, { ...filter, fullHistory: true });
  let step = scan.next();
  while (!step.done) {
    await new Promise<void>(resolve => setImmediate(resolve));
    step = scan.next();
  }
  return step.value;
}
