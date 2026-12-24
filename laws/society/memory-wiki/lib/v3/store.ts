import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { memoryDb, setCursor, setState } from '../store.js';
import type { MessageRow } from '../../../archive/lib/types.js';

export type V3Evidence = Pick<MessageRow, 'message_id' | 'channel_id' | 'author_id' | 'created_at' | 'edited_at' | 'content'>;
export function v3SourceInvalidationKey(evidence: V3Evidence): string {
  const fingerprint = createHash('sha256').update(JSON.stringify([evidence.channel_id, evidence.author_id, evidence.created_at, evidence.edited_at, evidence.content])).digest('hex');
  return `${evidence.message_id}:${fingerprint}`;
}
export interface V3Window { channelId: string; fromId: string; toId: string; fromMs: number; toMs: number }
export const V3_CLAIM_MODALITIES = ['plain', 'self_report', 'hearsay', 'joke', 'hypothetical', 'roleplay'] as const;
export interface V3Draft {
  events: Array<{ key: string; kind: string; title: string; summary: string; sourceIds: string[]; highlights: string[]; continues?: number[]; corrects?: number[] }>;
  claims: Array<{ text: string; modality: string; sourceIds: string[]; articlePath?: string; eventKey?: string }>;
  articles: Array<{ path: string; summary: string; aliases: string[]; paragraphs: Array<{ text: string; sourceIds: string[] }>; edits: Array<{ ord: number; text: string; sourceIds: string[] }>; removals: Array<{ ord: number; reason: string }> }>;
}

const fail = (message: string): never => { throw new Error(`V3: ${message}`); };
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const string = (v: unknown, at: string, allowEmpty = false): string => {
  if (typeof v !== 'string' || (!allowEmpty && !v.trim())) return fail(`${at} must be ${allowEmpty ? 'a string' : 'a non-empty string'}`);
  return v.trim();
};
const list = (v: unknown, at: string): unknown[] => { if (!Array.isArray(v)) return fail(`${at} must be an array`); return v; };
const uniqueStrings = (v: unknown, at: string): string[] => {
  const values = list(v, at).map((item, i) => string(item, `${at}[${i}]`));
  if (new Set(values).size !== values.length) fail(`${at} contains duplicates`);
  return values;
};
const optionalNumbers = (v: unknown, at: string): number[] | undefined => {
  if (v === undefined) return undefined;
  const values = list(v, at).map((item, i) => {
    if (!Number.isSafeInteger(item) || Number(item) < 1) fail(`${at}[${i}] must be a positive existing episode ID`);
    return Number(item);
  });
  if (new Set(values).size !== values.length) fail(`${at} contains duplicates`);
  return values;
};
const validPath = (v: unknown, at: string): string => {
  const path = string(v, at);
  if (path.length > 240 || path.startsWith('/') || path.endsWith('/') || path.split('/').some((part) => !part || part === '.' || part === '..' || /[\[\]\\\n\r]/.test(part))) fail(`${at} is not a valid article path`);
  return path;
};
const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (isRecord(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
};
const hash = (value: unknown): string => createHash('sha256').update(canonical(value)).digest('hex');
const snowflakeAfter = (a: string, b: string): boolean => {
  try { return BigInt(a) > BigInt(b); } catch { return fail('window message IDs must be Discord snowflakes'); }
};

function ensureSchema(d: Database.Database): void {
  d.exec(`
    CREATE TABLE IF NOT EXISTS v3_meta (
      guild_id TEXT PRIMARY KEY, version INTEGER NOT NULL, legacy_episode_ceiling INTEGER NOT NULL,
      legacy_node_ceiling INTEGER NOT NULL, initialized_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS v3_jobs (
      guild_id TEXT NOT NULL, job_id TEXT NOT NULL, input_hash TEXT NOT NULL, channel_id TEXT NOT NULL,
      from_id TEXT NOT NULL, to_id TEXT NOT NULL, from_ms INTEGER NOT NULL, to_ms INTEGER NOT NULL,
      episodes INTEGER NOT NULL, claims INTEGER NOT NULL, articles INTEGER NOT NULL, created_at INTEGER NOT NULL,
      PRIMARY KEY (guild_id, job_id)
    );
    CREATE TABLE IF NOT EXISTS v3_event_sources (
      guild_id TEXT NOT NULL, episode_id INTEGER NOT NULL, message_id TEXT NOT NULL, channel_id TEXT NOT NULL,
      author_id TEXT NOT NULL, created_at INTEGER NOT NULL, edited_at INTEGER, content TEXT,
      PRIMARY KEY (guild_id, episode_id, message_id)
    );
    CREATE TABLE IF NOT EXISTS v3_event_relations (
      guild_id TEXT NOT NULL, from_id INTEGER NOT NULL, to_id INTEGER NOT NULL, relation TEXT NOT NULL,
      PRIMARY KEY (guild_id, from_id, to_id, relation)
    );
    CREATE TABLE IF NOT EXISTS v3_claims (
      id INTEGER PRIMARY KEY, guild_id TEXT NOT NULL, text TEXT NOT NULL, modality TEXT NOT NULL,
      as_of INTEGER NOT NULL, episode_id INTEGER, article_path TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_v3_claims_guild_time ON v3_claims(guild_id, as_of);
    CREATE TABLE IF NOT EXISTS v3_claim_sources (
      guild_id TEXT NOT NULL, claim_id INTEGER NOT NULL, message_id TEXT NOT NULL, channel_id TEXT NOT NULL,
      author_id TEXT NOT NULL, created_at INTEGER NOT NULL, edited_at INTEGER, content TEXT,
      PRIMARY KEY (guild_id, claim_id, message_id)
    );
    CREATE TABLE IF NOT EXISTS v3_article_sources (
      guild_id TEXT NOT NULL, path TEXT NOT NULL, revision INTEGER NOT NULL, paragraph_ord INTEGER NOT NULL,
      message_ids TEXT NOT NULL, episode_ids TEXT NOT NULL, PRIMARY KEY (guild_id, path, revision, paragraph_ord)
    );
    CREATE TABLE IF NOT EXISTS v3_article_paragraphs (
      id INTEGER PRIMARY KEY, guild_id TEXT NOT NULL, path TEXT NOT NULL, revision INTEGER NOT NULL,
      paragraph_ord INTEGER NOT NULL, text TEXT NOT NULL, source_ids TEXT NOT NULL,
      UNIQUE (guild_id, path, revision, paragraph_ord)
    );
    CREATE TABLE IF NOT EXISTS v3_article_evidence (
      guild_id TEXT NOT NULL, path TEXT NOT NULL, revision INTEGER NOT NULL, paragraph_ord INTEGER NOT NULL,
      message_id TEXT NOT NULL, channel_id TEXT NOT NULL, author_id TEXT NOT NULL, created_at INTEGER NOT NULL,
      edited_at INTEGER, content TEXT, PRIMARY KEY (guild_id, path, revision, paragraph_ord, message_id)
    );
    CREATE TABLE IF NOT EXISTS v3_invalidations (
      guild_id TEXT NOT NULL, target_kind TEXT NOT NULL, target_id TEXT NOT NULL, reason TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL,
      PRIMARY KEY (guild_id, target_kind, target_id)
    );
    CREATE TABLE IF NOT EXISTS v3_article_changes (
      guild_id TEXT NOT NULL, path TEXT NOT NULL, revision INTEGER NOT NULL, action TEXT NOT NULL,
      paragraph_ord INTEGER NOT NULL, reason TEXT NOT NULL, created_at INTEGER NOT NULL,
      PRIMARY KEY (guild_id, path, revision, action, paragraph_ord)
    );
    CREATE TABLE IF NOT EXISTS v3_migrations (
      guild_id TEXT NOT NULL, migration TEXT NOT NULL, completed_at INTEGER NOT NULL,
      PRIMARY KEY (guild_id, migration)
    );
  `);
}

function backfillExistingV3(d: Database.Database, guildId: string): void {
  const migration = 'claim-as-of-and-article-paragraphs-v1';
  if (d.prepare<[string, string], { migration: string }>('SELECT migration FROM v3_migrations WHERE guild_id=? AND migration=?').get(guildId, migration)) return;
  d.transaction(() => {
    d.prepare(`UPDATE v3_claims SET as_of=(SELECT MAX(s.created_at) FROM v3_claim_sources s WHERE s.guild_id=v3_claims.guild_id AND s.claim_id=v3_claims.id)
      WHERE guild_id=? AND EXISTS (SELECT 1 FROM v3_claim_sources s WHERE s.guild_id=v3_claims.guild_id AND s.claim_id=v3_claims.id)`).run(guildId);
    const paths = d.prepare<[string], { path: string; revision: number }>(`SELECT s.path,MAX(s.revision) AS revision FROM v3_article_sources s
      WHERE s.guild_id=? GROUP BY s.path`).all(guildId);
    const insert = d.prepare('INSERT OR IGNORE INTO v3_article_paragraphs (guild_id,path,revision,paragraph_ord,text,source_ids) VALUES (?,?,?,?,?,?)');
    for (const { path, revision } of paths) {
      if (d.prepare<[string, string, number], { id: number }>('SELECT id FROM v3_article_paragraphs WHERE guild_id=? AND path=? AND revision=? LIMIT 1').get(guildId, path, revision)) continue;
      const body = d.prepare<[string, string], { body: string }>('SELECT body FROM nodes WHERE guild_id=? AND path=?').get(guildId, path)?.body ?? '';
      const texts = body.split(/\n\s*\n/u).map((part) => part.replace(/\s+\[e\d+\](?:\s+\[e\d+\])*$/u, '').trim());
      const sources = d.prepare<[string, string, number], { paragraph_ord: number; message_ids: string }>(
        'SELECT paragraph_ord,message_ids FROM v3_article_sources WHERE guild_id=? AND path=? AND revision=? ORDER BY paragraph_ord').all(guildId, path, revision);
      for (const row of sources) if (texts[row.paragraph_ord]) insert.run(guildId, path, revision, row.paragraph_ord, texts[row.paragraph_ord], row.message_ids);
    }
    d.prepare('INSERT INTO v3_migrations (guild_id,migration,completed_at) VALUES (?,?,?)').run(guildId, migration, Date.now());
  })();
}

/** Initialize a clean memory DB for V3 once; refuse V2 and any populated legacy projection. */
export function initializeV3(guildId: string, options: { legacyEpisodeCeiling?: number; legacyNodeCeiling?: number } = {}): void {
  if (!guildId.trim()) fail('guildId is required');
  const ceiling = options.legacyEpisodeCeiling ?? 0;
  const nodeCeiling = options.legacyNodeCeiling ?? 0;
  if (!Number.isSafeInteger(ceiling) || ceiling < 0) fail('legacyEpisodeCeiling must be a non-negative safe integer');
  if (!Number.isSafeInteger(nodeCeiling) || nodeCeiling < 0) fail('legacyNodeCeiling must be a non-negative safe integer');
  const d = memoryDb();
  d.transaction(() => {
    const has = (name: string): boolean => Boolean(d.prepare<[string], { name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
    const existing = has('v3_meta') ? d.prepare<[string], { version: number; legacy_episode_ceiling: number; legacy_node_ceiling: number }>('SELECT version, legacy_episode_ceiling, legacy_node_ceiling FROM v3_meta WHERE guild_id = ?').get(guildId) : undefined;
    if (existing) {
      if (existing.version !== 3
        || (options.legacyEpisodeCeiling !== undefined && existing.legacy_episode_ceiling !== ceiling)
        || (options.legacyNodeCeiling !== undefined && existing.legacy_node_ceiling !== nodeCeiling)) fail('database already initialized with a different V3 identity/configuration');
      ensureSchema(d);
      backfillExistingV3(d, guildId);
      return;
    }
    if (['v2_sections', 'v2_episodes', 'v2_claims', 'v2_entities', 'v2_pages'].some(has)) fail('V2 schema is present; V3 requires a clean database');
    for (const table of ['nodes', 'episodes', 'episode_nodes', 'episode_links', 'links', 'segments', 'cursors', 'memory_chunks', 'memory_vectors']) {
      const legacy = has('v3_meta') ? 'WHERE NOT EXISTS (SELECT 1 FROM v3_meta v WHERE v.guild_id = p.guild_id)' : '';
      if (has(table) && d.prepare(`SELECT 1 FROM ${table} p ${legacy} LIMIT 1`).get()) fail(`prepopulated non-V3 table ${table}; V3 requires a clean database`);
    }
    ensureSchema(d);
    d.prepare('INSERT INTO v3_meta (guild_id, version, legacy_episode_ceiling, legacy_node_ceiling, initialized_at) VALUES (?, 3, ?, ?, ?)').run(guildId, ceiling, nodeCeiling, Date.now());
    backfillExistingV3(d, guildId);
    setState(`v3:initialized:${guildId}`, { version: 3, legacyEpisodeCeiling: ceiling, legacyNodeCeiling: nodeCeiling });
  })();
}

function requireInitialized(d: Database.Database, guildId: string): { legacy_episode_ceiling: number; legacy_node_ceiling: number } {
  const marker = d.prepare<[string], { version: number; legacy_episode_ceiling: number; legacy_node_ceiling: number }>('SELECT version, legacy_episode_ceiling, legacy_node_ceiling FROM v3_meta WHERE guild_id = ?').get(guildId);
  if (!marker || marker.version !== 3) return fail(`guild ${guildId} is not initialized for V3`);
  return marker;
}

/** Record a targeted source withdrawal without changing any channel cursor. */
export function invalidateV3Source(guildId: string, messageId: string, reason: string): void {
  if (!guildId.trim() || !/^\d{1,24}$/.test(messageId)) fail('guildId and a valid source message ID are required');
  const explanation = string(reason, 'reason');
  const d = memoryDb();
  requireInitialized(d, guildId);
  const rows = [
    ...d.prepare<[string, string], V3Evidence>(`SELECT message_id,channel_id,author_id,created_at,edited_at,content FROM v3_event_sources WHERE guild_id=? AND message_id=?`).all(guildId, messageId),
    ...d.prepare<[string, string], V3Evidence>(`SELECT message_id,channel_id,author_id,created_at,edited_at,content FROM v3_claim_sources WHERE guild_id=? AND message_id=?`).all(guildId, messageId),
    ...d.prepare<[string, string], V3Evidence>(`SELECT message_id,channel_id,author_id,created_at,edited_at,content FROM v3_article_evidence WHERE guild_id=? AND message_id=?`).all(guildId, messageId)
  ];
  const keys = [...new Set(rows.map(v3SourceInvalidationKey))];
  if (!keys.length) fail(`source ${messageId} is not present in V3 provenance`);
  const insert = d.prepare(`INSERT INTO v3_invalidations (guild_id,target_kind,target_id,reason,active,updated_at) VALUES (?,'source',?,?,1,?)
    ON CONFLICT(guild_id,target_kind,target_id) DO UPDATE SET reason=excluded.reason, active=1, updated_at=excluded.updated_at`);
  const now = Date.now();
  d.transaction(() => { for (const key of keys) insert.run(guildId, key, explanation, now); })();
}

/** Restore a withdrawn source only after the caller has verified its current archive identity. */
export function restoreV3Source(guildId: string, evidence: V3Evidence): void {
  const messageId = evidence.message_id;
  if (!guildId.trim() || !/^\d{1,24}$/.test(messageId)) fail('guildId and a valid source message ID are required');
  const d = memoryDb();
  requireInitialized(d, guildId);
  const changed = d.prepare(`UPDATE v3_invalidations SET active=0, updated_at=? WHERE guild_id=? AND target_kind='source' AND target_id=? AND active=1`)
    .run(Date.now(), guildId, v3SourceInvalidationKey(evidence)).changes;
  if (!changed) fail(`source ${messageId} has no active V3 invalidation`);
}

/** Parse and validate untrusted writer output against the exact archive evidence supplied for this window. */
export function validateV3Draft(input: { guildId: string; raw: unknown; evidence: ReadonlyMap<string, V3Evidence>; allowInvalidatedSourceIds?: readonly string[] }): V3Draft {
  if (!input.guildId.trim()) fail('guildId is required');
  requireInitialized(memoryDb(), input.guildId);
  if (!isRecord(input.raw)) return fail('draft must be an object');
  const raw = input.raw as Record<string, unknown>;
  const events = list(raw.events, 'events').map((value, i) => {
    if (!isRecord(value)) return fail(`events[${i}] must be an object`);
    return {
      key: string(value.key, `events[${i}].key`), kind: string(value.kind, `events[${i}].kind`, true),
      title: string(value.title, `events[${i}].title`), summary: string(value.summary, `events[${i}].summary`),
      sourceIds: uniqueStrings(value.sourceIds, `events[${i}].sourceIds`),
      highlights: value.highlights === undefined ? [] : uniqueStrings(value.highlights, `events[${i}].highlights`),
      continues: optionalNumbers(value.continues, `events[${i}].continues`), corrects: optionalNumbers(value.corrects, `events[${i}].corrects`)
    };
  });
  if (new Set(events.map((event) => event.key)).size !== events.length) fail('event keys must be unique');
  for (const [i, event] of events.entries()) {
    if (event.sourceIds.length === 0) fail(`events[${i}].sourceIds must not be empty`);
    for (const highlight of event.highlights) if (!event.sourceIds.includes(highlight)) fail(`events[${i}].highlights must refer to an event source message ID`);
    for (const relation of [...(event.continues ?? []), ...(event.corrects ?? [])]) {
      if (!memoryDb().prepare<[string, number], { id: number }>('SELECT id FROM episodes WHERE guild_id = ? AND id = ?').get(input.guildId, relation)) fail(`events[${i}] references unknown prior episode ID ${relation}`);
      const witnessed = memoryDb().prepare<[string, number, string], { episode_id: number }>(
        'SELECT episode_id FROM v3_event_sources WHERE guild_id = ? AND episode_id = ? AND message_id = ?'
      );
      if (!event.sourceIds.some((messageId) => witnessed.get(input.guildId, relation, messageId))) fail(`events[${i}] relation target ${relation} has no source shared with the new event`);
    }
  }
  const claims = list(raw.claims, 'claims').map((value, i) => {
    if (!isRecord(value)) return fail(`claims[${i}] must be an object`);
    const articlePath = value.articlePath === undefined ? undefined : validPath(value.articlePath, `claims[${i}].articlePath`);
    const eventKey = value.eventKey === undefined ? undefined : string(value.eventKey, `claims[${i}].eventKey`);
    const modality = string(value.modality, `claims[${i}].modality`);
    if (!V3_CLAIM_MODALITIES.some((value) => value === modality)) fail(`claims[${i}].modality must be one of ${V3_CLAIM_MODALITIES.join(', ')}`);
    return { text: string(value.text, `claims[${i}].text`), modality, sourceIds: uniqueStrings(value.sourceIds, `claims[${i}].sourceIds`), ...(articlePath ? { articlePath } : {}), ...(eventKey ? { eventKey } : {}) };
  });
  const articles = list(raw.articles, 'articles').map((value, i) => {
    if (!isRecord(value)) return fail(`articles[${i}] must be an object`);
    const path = validPath(value.path, `articles[${i}].path`);
    const aliases = uniqueStrings(value.aliases, `articles[${i}].aliases`);
    const paragraphs = list(value.paragraphs, `articles[${i}].paragraphs`).map((part, j) => {
      if (!isRecord(part)) return fail(`articles[${i}].paragraphs[${j}] must be an object`);
      return { text: string(part.text, `articles[${i}].paragraphs[${j}].text`), sourceIds: uniqueStrings(part.sourceIds, `articles[${i}].paragraphs[${j}].sourceIds`) };
    });
    const edits = value.edits === undefined ? [] : list(value.edits, `articles[${i}].edits`).map((part, j) => {
      if (!isRecord(part)) return fail(`articles[${i}].edits[${j}] must be an object`);
      const ord = part.ord;
      if (!Number.isSafeInteger(ord) || Number(ord) < 0) fail(`articles[${i}].edits[${j}].ord must be a non-negative paragraph ordinal`);
      return { ord: Number(ord), text: string(part.text, `articles[${i}].edits[${j}].text`), sourceIds: uniqueStrings(part.sourceIds, `articles[${i}].edits[${j}].sourceIds`) };
    });
    const removals = value.removals === undefined ? [] : list(value.removals, `articles[${i}].removals`).map((part, j) => {
      if (!isRecord(part)) return fail(`articles[${i}].removals[${j}] must be an object`);
      const ord = part.ord;
      if (!Number.isSafeInteger(ord) || Number(ord) < 0) fail(`articles[${i}].removals[${j}].ord must be a non-negative paragraph ordinal`);
      return { ord: Number(ord), reason: string(part.reason, `articles[${i}].removals[${j}].reason`) };
    });
    const targeted = [...edits.map((item) => item.ord), ...removals.map((item) => item.ord)];
    if (new Set(targeted).size !== targeted.length) fail(`article ${path} has duplicate edit/removal ordinals`);
    return { path, summary: string(value.summary, `articles[${i}].summary`, true), aliases, paragraphs, edits, removals };
  });
  if (new Set(articles.map((article) => article.path)).size !== articles.length) fail('article paths must be unique');
  const articlePaths = new Set(articles.map((article) => article.path));
  const existingPaths = new Set(dPaths(input.guildId));
  for (const claim of claims) if (claim.eventKey && !events.some((event) => event.key === claim.eventKey)) fail(`claim references unknown event key ${claim.eventKey}`);
  for (const [i, claim] of claims.entries()) if (claim.eventKey) {
    const event = events.find((item) => item.key === claim.eventKey)!;
    const missing = claim.sourceIds.find((id) => !event.sourceIds.includes(id));
    if (missing) fail(`claims[${i}].eventKey points to ${claim.eventKey}, which does not cite ${missing}. Omit this optional eventKey unless all of the claim's sourceIds are also sourceIds of that event.`);
  }
  for (const claim of claims) if (claim.articlePath && !articlePaths.has(claim.articlePath) && !existingPaths.has(claim.articlePath)) fail(`claim references unknown article ${claim.articlePath}`);
  const required = new Set<string>();
  for (const event of events) event.sourceIds.forEach((id) => required.add(id));
  for (const claim of claims) claim.sourceIds.forEach((id) => required.add(id));
  for (const article of articles) for (const paragraph of [...article.paragraphs, ...article.edits]) paragraph.sourceIds.forEach((id) => required.add(id));
  for (const id of required) {
    const evidence = input.evidence.get(id);
    if (!evidence || evidence.message_id !== id) return fail(`unknown source message ID ${id}`);
    if (!(input.allowInvalidatedSourceIds ?? []).includes(id)
      && memoryDb().prepare<[string, string], { active: number }>(`SELECT active FROM v3_invalidations WHERE guild_id=? AND target_kind='source' AND target_id=? AND active=1`).get(input.guildId, v3SourceInvalidationKey(evidence))) {
      fail(`source ${id} is withdrawn; rebuild or explicitly restore this exact source snapshot first`);
    }
  }
  for (const claim of claims) if (!claim.sourceIds.length) fail('claims require at least one evidence message');
  const newEventSources = new Set(events.flatMap((event) => event.sourceIds));
  const oldEventSource = memoryDb().prepare<[string, string]>(`SELECT 1 FROM v3_event_sources WHERE guild_id = ? AND message_id = ? LIMIT 1`);
  for (const article of articles) {
    if (!article.paragraphs.length && !article.edits.length && !existingPaths.has(article.path)) fail(`article ${article.path} must have a body`);
    for (const paragraph of [...article.paragraphs, ...article.edits]) {
      if (!paragraph.sourceIds.length) fail(`article ${article.path} contains an uncited paragraph`);
      if (paragraph.sourceIds.some((id) => !newEventSources.has(id) && !oldEventSource.get(input.guildId, id))) {
        fail(`article ${article.path} cites a message with no source episode`);
      }
    }
  }
  for (const article of articles) {
    for (const match of [...article.paragraphs, ...article.edits].flatMap((p) => [...p.text.matchAll(/\[\[([^\]]+)\]\]/g)])) {
      const rawTarget = match[1]!.trim();
      const [target, label, ...extra] = rawTarget.split('|').map((part) => part.trim());
      if (!target || extra.length || (label !== undefined && !label)) fail(`article ${article.path} has an unsupported label-only/invalid link`);
      if (!articlePaths.has(target!) && !existingPaths.has(target!)) fail(`article ${article.path} links to unknown target ${target}`);
    }
  }
  return { events, claims, articles };
}

function dPaths(guildId: string): string[] {
  return memoryDb().prepare<[string], { path: string }>('SELECT path FROM nodes WHERE guild_id = ?').all(guildId).map((row) => row.path);
}

type ArticleParagraph = { ord: number; text: string; sourceIds: string[]; episodeIds?: number[]; provenance?: V3Evidence[] };

function currentArticleParagraphs(d: Database.Database, guildId: string, path: string): ArticleParagraph[] {
  const revision = d.prepare<[string, string], { revision: number | null }>(
    'SELECT MAX(revision) AS revision FROM v3_article_sources WHERE guild_id = ? AND path = ?').get(guildId, path)?.revision;
  if (!revision) return [];
  const stored = d.prepare<[string, string, number], { paragraph_ord: number; text: string; source_ids: string }>(
    'SELECT paragraph_ord, text, source_ids FROM v3_article_paragraphs WHERE guild_id = ? AND path = ? AND revision = ? ORDER BY paragraph_ord').all(guildId, path, revision);
  if (stored.length) return stored.map((row) => ({
    ord: row.paragraph_ord, text: row.text, sourceIds: JSON.parse(row.source_ids) as string[],
    episodeIds: JSON.parse(d.prepare<[string, string, number, number], { episode_ids: string }>(
      'SELECT episode_ids FROM v3_article_sources WHERE guild_id=? AND path=? AND revision=? AND paragraph_ord=?').get(guildId, path, revision, row.paragraph_ord)?.episode_ids ?? '[]') as number[],
    provenance: d.prepare<[string, string, number, number], V3Evidence>(`SELECT message_id,channel_id,author_id,created_at,edited_at,content FROM v3_article_evidence
      WHERE guild_id=? AND path=? AND revision=? AND paragraph_ord=? ORDER BY message_id`).all(guildId, path, revision, row.paragraph_ord)
  }));
  const node = d.prepare<[string, string], { body: string }>('SELECT body FROM nodes WHERE guild_id = ? AND path = ?').get(guildId, path);
  const lines = (node?.body ?? '').split(/\n\s*\n/u).map((part) => part.replace(/\s+\[e\d+\](?:\s+\[e\d+\])*$/u, '').trim());
  const sourceRows = d.prepare<[string, string, number], { paragraph_ord: number; message_ids: string }>(
    'SELECT paragraph_ord, message_ids FROM v3_article_sources WHERE guild_id = ? AND path = ? AND revision = ? ORDER BY paragraph_ord').all(guildId, path, revision);
  return sourceRows.map((row) => ({ ord: row.paragraph_ord, text: lines[row.paragraph_ord] ?? '', sourceIds: JSON.parse(row.message_ids) as string[],
    episodeIds: JSON.parse(d.prepare<[string, string, number, number], { episode_ids: string }>(
      'SELECT episode_ids FROM v3_article_sources WHERE guild_id=? AND path=? AND revision=? AND paragraph_ord=?').get(guildId, path, revision, row.paragraph_ord)?.episode_ids ?? '[]') as number[],
    provenance: d.prepare<[string, string, number, number], V3Evidence>(`SELECT message_id,channel_id,author_id,created_at,edited_at,content FROM v3_article_evidence
      WHERE guild_id=? AND path=? AND revision=? AND paragraph_ord=? ORDER BY message_id`).all(guildId, path, revision, row.paragraph_ord)
  })).filter((item) => item.text);
}

function mergeArticleParagraphs(d: Database.Database, guildId: string, article: V3Draft['articles'][number]): ArticleParagraph[] {
  const paragraphs = currentArticleParagraphs(d, guildId, article.path);
  const byOrd = new Map(paragraphs.map((item) => [item.ord, item]));
  for (const edit of article.edits) {
    if (!byOrd.has(edit.ord)) fail(`article ${article.path} cannot edit missing paragraph ordinal ${edit.ord}`);
    byOrd.set(edit.ord, { ord: edit.ord, text: edit.text, sourceIds: edit.sourceIds });
  }
  for (const removal of article.removals) {
    if (!byOrd.has(removal.ord)) fail(`article ${article.path} cannot remove missing paragraph ordinal ${removal.ord}`);
    byOrd.delete(removal.ord);
  }
  let nextOrd = Math.max(-1, ...byOrd.keys()) + 1;
  for (const paragraph of article.paragraphs) {
    const normalized = paragraph.text.replace(/\s+/gu, ' ').trim();
    const duplicate = [...byOrd.values()].some((prior) => prior.text.replace(/\s+/gu, ' ').trim() === normalized
      && prior.sourceIds.length === paragraph.sourceIds.length && prior.sourceIds.every((id, i) => id === paragraph.sourceIds[i]));
    if (!duplicate) byOrd.set(nextOrd, { ord: nextOrd++, text: paragraph.text, sourceIds: paragraph.sourceIds });
  }
  return [...byOrd.values()].sort((a, b) => a.ord - b.ord);
}

/** Atomically project one writer job, provenance, and progress. Repeated job IDs are cache hits. */
export function publishV3(input: { guildId: string; jobId: string; window: V3Window; raw: unknown; evidence: ReadonlyMap<string, V3Evidence>; repair?: boolean; repairSourceId?: string }): { cached: boolean; episodes: number; claims: number; articles: number } {
  const { guildId, jobId, window, repair = false, repairSourceId } = input;
  if (!guildId.trim() || !jobId.trim()) fail('guildId and jobId are required');
  if (!window.channelId || !window.fromId || !window.toId || !Number.isFinite(window.fromMs) || !Number.isFinite(window.toMs) || window.fromMs > window.toMs || snowflakeAfter(window.fromId, window.toId)) fail('invalid or reversed window');
  const draft = validateV3Draft({ ...input, allowInvalidatedSourceIds: repairSourceId ? [repairSourceId] : [] });
  const sourceIds = new Set<string>();
  draft.events.forEach((item) => item.sourceIds.forEach((id) => sourceIds.add(id)));
  draft.claims.forEach((item) => item.sourceIds.forEach((id) => sourceIds.add(id)));
  draft.articles.forEach((item) => [...item.paragraphs, ...item.edits].forEach((paragraph) => paragraph.sourceIds.forEach((id) => sourceIds.add(id))));
  for (const id of sourceIds) {
    const evidence = input.evidence.get(id)!;
    if (evidence.message_id !== id || evidence.created_at > window.toMs) fail(`source ${id} is outside the supplied guild/time boundary`);
    if (evidence.channel_id === window.channelId && evidence.created_at >= window.fromMs
      && (evidence.created_at > window.toMs || snowflakeAfter(id, window.toId) || snowflakeAfter(window.fromId, id))) fail(`source ${id} is outside the supplied channel window`);
  }
  for (const event of draft.events) if (!event.sourceIds.some((id) => {
    const e = input.evidence.get(id)!;
    return e.channel_id === window.channelId && e.created_at >= window.fromMs && e.created_at <= window.toMs && !snowflakeAfter(id, window.toId) && !snowflakeAfter(window.fromId, id);
  })) fail(`event ${event.key} needs at least one current-window source to anchor its date`);
  const d = memoryDb();
  const inputHash = hash({ window, draft, evidence: [...sourceIds].sort().map((id) => input.evidence.get(id)) });
  return d.transaction(() => {
    const marker = requireInitialized(d, guildId);
    const previousJob = d.prepare<[string, string], { input_hash: string; episodes: number; claims: number; articles: number }>('SELECT input_hash, episodes, claims, articles FROM v3_jobs WHERE guild_id = ? AND job_id = ?').get(guildId, jobId);
    if (previousJob) {
      if (previousJob.input_hash !== inputHash) fail(`job ID ${jobId} was already used for different input`);
      return { cached: true, episodes: previousJob.episodes, claims: previousJob.claims, articles: previousJob.articles };
    }
    const cursor = d.prepare<[string, string], { last_id: string; last_ms: number }>('SELECT last_id, last_ms FROM cursors WHERE guild_id = ? AND channel_id = ?').get(guildId, window.channelId);
    if (!repair && cursor && (!snowflakeAfter(window.fromId, cursor.last_id) || window.fromMs < cursor.last_ms)) fail('window is stale, repeated, or reversed relative to the published cursor');
    const max = d.prepare<[], { id: number | null }>('SELECT MAX(id) AS id FROM episodes').get()?.id ?? 0;
    let nextEpisodeId = Math.max(marker.legacy_episode_ceiling, max) + 1;
    const episodeIds: number[] = [];
    const eventByKey = new Map<string, number>();
    const insertEpisode = d.prepare(`INSERT INTO episodes (id, guild_id, kind, title, summary, highlights, channel_id, at_ms, end_ms, sources, importance, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 2, ?)`);
    const insertEventSource = d.prepare(`INSERT INTO v3_event_sources (guild_id, episode_id, message_id, channel_id, author_id, created_at, edited_at, content) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const event of draft.events) {
      const sources = event.sourceIds.map((id) => input.evidence.get(id)!);
      const anchored = sources.filter((source) => source.channel_id === window.channelId && source.created_at >= window.fromMs && source.created_at <= window.toMs);
      const at = Math.min(...anchored.map((source) => source.created_at));
      const end = Math.max(...anchored.map((source) => source.created_at));
      const id = nextEpisodeId++;
      insertEpisode.run(id, guildId, event.kind, event.title, event.summary, JSON.stringify(event.highlights), window.channelId, at, end, JSON.stringify(event.sourceIds), Date.now());
      for (const source of sources) insertEventSource.run(guildId, id, source.message_id, source.channel_id, source.author_id, source.created_at, source.edited_at, source.content);
      episodeIds.push(id); eventByKey.set(event.key, id);
    }
    const relation = d.prepare<[string, number, number, string]>('INSERT INTO v3_event_relations (guild_id, from_id, to_id, relation) VALUES (?, ?, ?, ?)');
    const projectedRelation = d.prepare('INSERT OR IGNORE INTO episode_links (guild_id, from_id, to_id) VALUES (?, ?, ?)');
    for (const [i, event] of draft.events.entries()) {
      const fromId = episodeIds[i]!;
      for (const toId of event.continues ?? []) { relation.run(guildId, fromId, toId, 'continues'); projectedRelation.run(guildId, fromId, toId); }
      for (const toId of event.corrects ?? []) { relation.run(guildId, fromId, toId, 'corrects'); projectedRelation.run(guildId, fromId, toId); }
    }
    const articleByPath = new Map(draft.articles.map((article) => [article.path, article]));
    const existing = new Set(dPaths(guildId));
    const maxNode = d.prepare<[], { id: number | null }>('SELECT MAX(id) AS id FROM nodes').get()?.id ?? 0;
    let nextNodeId = Math.max(marker.legacy_node_ceiling, maxNode) + 1;
    const insertNode = d.prepare('INSERT OR IGNORE INTO nodes (id, guild_id, path, parent, summary, updated_at) VALUES (?, ?, ?, ?, ?, ?)');
    const newerArticle = d.prepare<[string, string, number], unknown>(`SELECT 1 FROM v3_article_evidence e WHERE e.guild_id = ? AND e.path = ? AND COALESCE(e.edited_at,e.created_at) > ?
      AND e.revision = (SELECT MAX(v.revision) FROM v3_article_evidence v WHERE v.guild_id = e.guild_id AND v.path = e.path) LIMIT 1`);
    const now = Date.now();
    insertNode.run(nextNodeId++, guildId, '', null, 'V3 memory root', now);
    for (const article of draft.articles) {
      const hasLaterEvidence = !!newerArticle.get(guildId, article.path, window.toMs);
      if (!repair && hasLaterEvidence) fail(`article ${article.path} already contains newer evidence`);
      let summary = article.summary;
      let aliases = article.aliases;
      if (repair && hasLaterEvidence) {
        const prior = d.prepare<[string, string], { summary: string; aliases: string }>('SELECT summary,aliases FROM nodes WHERE guild_id=? AND path=?').get(guildId, article.path);
        if (prior) {
          summary = prior.summary;
          let priorAliases: string[] = [];
          try { priorAliases = JSON.parse(prior.aliases) as string[]; } catch { /* older snapshots may have no valid alias JSON */ }
          aliases = [...new Set([...priorAliases, ...article.aliases])];
        }
      }
      const currentParagraphs = mergeArticleParagraphs(d, guildId, article).map((paragraph) => {
        if (paragraph.episodeIds) return paragraph;
        const linked = new Set<number>();
        for (const event of draft.events) if (event.sourceIds.some((id) => paragraph.sourceIds.includes(id))) linked.add(eventByKey.get(event.key)!);
        const prior = d.prepare<[string, string], { episode_id: number; channel_id: string; author_id: string; created_at: number; edited_at: number | null; content: string | null }>(
          'SELECT DISTINCT episode_id,channel_id,author_id,created_at,edited_at,content FROM v3_event_sources WHERE guild_id=? AND message_id=?');
        for (const sourceId of paragraph.sourceIds) for (const row of prior.all(guildId, sourceId)) {
          const current = input.evidence.get(sourceId);
          if (!current || (current.channel_id === row.channel_id && current.author_id === row.author_id && current.created_at === row.created_at
            && current.edited_at === row.edited_at && current.content === row.content)) linked.add(row.episode_id);
        }
        return { ...paragraph, episodeIds: [...linked] };
      });
      if (!currentParagraphs.length) fail(`article ${article.path} must retain or add at least one sourced paragraph`);
      const parts = article.path.split('/');
      for (let i = 1; i <= parts.length; i += 1) {
        const path = parts.slice(0, i).join('/');
        const parent = i === 1 ? '' : parts.slice(0, i - 1).join('/');
        insertNode.run(nextNodeId++, guildId, path, parent, i === parts.length ? summary : '', now);
        if (i === parts.length && summary) d.prepare("UPDATE nodes SET summary = ? WHERE guild_id = ? AND path = ? AND summary = ''").run(summary, guildId, path);
      }
      const bodyLines = currentParagraphs.map((paragraph) => {
        return `${paragraph.text}${(paragraph.episodeIds ?? []).map((id) => ` [e${id}]`).join('')}`;
      });
      const body = bodyLines.join('\n\n');
      d.prepare('UPDATE nodes SET summary = ?, body = ?, aliases = ?, updated_at = ? WHERE guild_id = ? AND path = ?')
        .run(summary, body, JSON.stringify(aliases), now, guildId, article.path);
      const revision = (d.prepare<[string, string], { revision: number | null }>('SELECT MAX(revision) AS revision FROM v3_article_sources WHERE guild_id = ? AND path = ?').get(guildId, article.path)?.revision ?? 0) + 1;
      const ledger = d.prepare('INSERT INTO v3_article_sources (guild_id, path, revision, paragraph_ord, message_ids, episode_ids) VALUES (?, ?, ?, ?, ?, ?)');
      const paragraphSnapshot = d.prepare('INSERT INTO v3_article_paragraphs (guild_id, path, revision, paragraph_ord, text, source_ids) VALUES (?, ?, ?, ?, ?, ?)');
      const paragraphChange = d.prepare('INSERT INTO v3_article_changes (guild_id,path,revision,action,paragraph_ord,reason,created_at) VALUES (?,?,?,?,?,?,?)');
      const articleEvidence = d.prepare('INSERT INTO v3_article_evidence (guild_id, path, revision, paragraph_ord, message_id, channel_id, author_id, created_at, edited_at, content) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
      currentParagraphs.forEach((paragraph) => {
        ledger.run(guildId, article.path, revision, paragraph.ord, JSON.stringify(paragraph.sourceIds), JSON.stringify(paragraph.episodeIds ?? []));
        paragraphSnapshot.run(guildId, article.path, revision, paragraph.ord, paragraph.text, JSON.stringify(paragraph.sourceIds));
        for (const id of paragraph.sourceIds) {
          const evidence = input.evidence.get(id) ?? paragraph.provenance?.find((item) => item.message_id === id);
          if (!evidence) return fail(`article ${article.path} is missing stored provenance for retained paragraph ${paragraph.ord}`);
          articleEvidence.run(guildId, article.path, revision, paragraph.ord, id, evidence.channel_id, evidence.author_id, evidence.created_at, evidence.edited_at, evidence.content);
        }
      });
      for (const edit of article.edits) paragraphChange.run(guildId, article.path, revision, 'edit', edit.ord, 'Explicit source-backed paragraph edit', now);
      for (const removal of article.removals) paragraphChange.run(guildId, article.path, revision, 'remove', removal.ord, removal.reason, now);
    }
    for (const event of draft.events) {
      const paths = draft.articles.filter((article) => [...article.paragraphs, ...article.edits].some((paragraph) => paragraph.sourceIds.some((id) => event.sourceIds.includes(id)))).map((article) => article.path);
      const insertNodeLink = d.prepare('INSERT OR IGNORE INTO episode_nodes (episode_id, guild_id, path) VALUES (?, ?, ?)');
      for (const path of paths) insertNodeLink.run(eventByKey.get(event.key)!, guildId, path);
    }
    const topLevelPaths = d.prepare<[string], { path: string }>(`SELECT path FROM nodes WHERE guild_id = ? AND path <> '' AND instr(path, '/') = 0 ORDER BY path`).all(guildId).map((row) => row.path);
    d.prepare('UPDATE nodes SET summary = ?, body = ?, updated_at = ? WHERE guild_id = ? AND path = ?')
      .run('V3 memory root', topLevelPaths.map((path) => `- [[${path}]]`).join('\n'), Date.now(), guildId, '');
    const maxClaim = d.prepare<[], { id: number | null }>('SELECT MAX(id) AS id FROM v3_claims').get()?.id ?? 0;
    const hasV2Claims = Boolean(d.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'v2_claims'").get());
    const maxV2Claim = hasV2Claims ? d.prepare<[], { id: number | null }>('SELECT MAX(id) AS id FROM v2_claims').get()?.id ?? 0 : 0;
    let nextClaimId = Math.max(maxClaim, maxV2Claim) + 1;
    const insertClaim = d.prepare('INSERT INTO v3_claims (id, guild_id, text, modality, as_of, episode_id, article_path) VALUES (?, ?, ?, ?, ?, ?, ?)');
    const insertClaimSource = d.prepare('INSERT INTO v3_claim_sources (guild_id, claim_id, message_id, channel_id, author_id, created_at, edited_at, content) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    for (const claim of draft.claims) {
      const id = nextClaimId++;
      const sources = claim.sourceIds.map((sourceId) => input.evidence.get(sourceId)!);
      const episodeId = claim.eventKey ? eventByKey.get(claim.eventKey)! : null;
      insertClaim.run(id, guildId, claim.text, claim.modality, Math.max(...sources.map((source) => source.edited_at ?? source.created_at)), episodeId, claim.articlePath ?? '');
      for (const source of sources) insertClaimSource.run(guildId, id, source.message_id, source.channel_id, source.author_id, source.created_at, source.edited_at, source.content);
    }
    if (!repair) setCursor(guildId, window.channelId, window.toId, window.toMs);
    const counts = { episodes: draft.events.length, claims: draft.claims.length, articles: draft.articles.length };
    d.prepare(`INSERT INTO v3_jobs (guild_id, job_id, input_hash, channel_id, from_id, to_id, from_ms, to_ms, episodes, claims, articles, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(guildId, jobId, inputHash, window.channelId, window.fromId, window.toId, window.fromMs, window.toMs, counts.episodes, counts.claims, counts.articles, Date.now());
    return { cached: false, ...counts };
  })();
}
