import { excerptId, excerptPrefix, excerptTitle } from './excerpt.js';
import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { articleRedirect } from './organization-store.js';
import { articleParagraphOrder } from './store.js';
import { readArticleOverview } from './root-overview.js';
import { ArticleTree } from './store.js';
import { embedConfig } from '../../../shared/embed/config.js';
import { memoryWorker, type EmbedKind } from '../../../shared/embed/worker.js';

export interface ArticleStoredSource {
  id: string;
  channelId: string;
  authorId: string;
  createdAt: number;
  editedAt: number | null;
  digest: string;
}

export type ArticleSourceScope = (source: ArticleStoredSource) => boolean;

export interface ArticleRecallRef {
  path: string;
  paragraphId: number;
  revision: string;
}

export interface ArticleRecallParagraph extends ArticleRecallRef {
  title: string;
  text: string;
  sourceIds: string[];
  links: { path: string; label: string }[];
  via?: ArticleRecallRef & { edge?: { sourceId: string; targetId: string; kind: 'shared' | 'parent' | 'reply' } };
  participantEvidence?: { authorIds: readonly string[]; mentionedIds: readonly string[]; subjectIds?: readonly string[] };
}

interface RecallParticipants {
  ids: readonly string[];
  /** Resolve mentions in the same source snapshot used by the scope. */
  mentionsOf?: (sourceId: string) => readonly string[];
}

type Embed = (texts: readonly string[], kind: EmbedKind) => Promise<{ dim: number; vectors: string[] }>;

interface RecallIndexOptions {
  embed?: Embed;
  modelKey?: string;
  batchSize?: number;
  indexPath?: string;
  queryTimeoutMs?: number;
}

export type ArticleRecallStrategy = 'current' | 'rrf' | 'rrf-links' | 'rrf-history-links';

interface CanonicalParagraph {
  paragraphId: number;
  path: string;
  title: string;
  text: string;
}

type SourceRow = { paragraphId: number } & (
  ArticleStoredSource | { id: null }
);

interface IndexedVector {
  revision: string;
  dim: number;
  vector: Buffer;
}

const PARAGRAPH = `SELECT a.id AS paragraphId,a.path,p.title,a.text FROM article_paragraphs a
  JOIN article_pages p ON p.path=a.path`;
const SOURCES = `SELECT a.id AS paragraphId,s.message_id AS id,s.channel_id AS channelId,
  s.author_id AS authorId,s.created_at AS createdAt,s.edited_at AS editedAt,s.digest
  FROM article_paragraphs a LEFT JOIN article_sources s ON s.paragraph_id=a.id`;
const WIKI_MARKER = /\[\[([^\[\]|]+)(?:\|([^\[\]]+))?\]\]/gu;
const WIKI_PLACEHOLDER = '関連ページ';
const FLOAT_BYTES = Float32Array.BYTES_PER_ELEMENT;
const SCAN_PAGE = 128;
const MAX_LIMIT = 255;
const RETRY_MS = 15_000;
const QUERY_TIMEOUT_MS = 800;
const WORDS = new Intl.Segmenter('ja', { granularity: 'word' });
const STOP_WORDS = new Set(['の', 'は', 'が', 'を', 'に', 'へ', 'と', 'で', 'も', 'って', 'どう', 'です', 'ます']);

function fingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function fileIdentity(path: string): string {
  const stat = statSync(path, { bigint: true });
  if (!stat.isFile()) throw new Error('Article recall needs a SQLite file');
  return `${stat.dev}:${stat.ino}`;
}

function canonicalPath(path: string): string {
  return path.replace(/^\/+|\/+$/gu, '').normalize('NFC');
}

function normalizedText(text: string): string {
  return text.normalize('NFKC').toLocaleLowerCase().replace(/\s+/gu, ' ').trim();
}

function lexicalScore(query: string, words: readonly string[], paragraph: ArticleRecallParagraph): number {
  const text = normalizedText(paragraph.text);
  const title = normalizedText(paragraph.title);
  const matches = words.filter(word => text.includes(word)).length;
  const branch = paragraph.path.split('/').slice(0, -1).filter(part => !part.startsWith('~'))
    .map(part => normalizedText(part.replace(/[-_]/gu, ' ')));
  return (text.includes(query) ? 4 : 0) + (title.includes(query) ? 2 : 0) +
    (matches * 2 + words.filter(word => title.includes(word)).length +
     0.5 * words.filter(word => branch.includes(word)).length) / Math.max(1, words.length);
}

function normalizeVector(bytes: Buffer, dim: number): Float32Array | null {
  if (bytes.length !== dim * FLOAT_BYTES || dim < 1) return null;
  const vector = new Float32Array(dim);
  new Uint8Array(vector.buffer).set(bytes);
  let norm = 0;
  for (const value of vector) norm += value * value;
  if (!Number.isFinite(norm) || norm <= 0) return null;
  const scale = 1 / Math.sqrt(norm);
  for (let i = 0; i < dim; i++) vector[i] = vector[i]! * scale;
  return vector;
}

function dot(a: Float32Array, b: Float32Array): number {
  let score = 0;
  for (let i = 0; i < a.length; i++) score += a[i]! * b[i]!;
  return score;
}

function baseRevision(paragraph: CanonicalParagraph, sources: readonly ArticleStoredSource[]): string {
  return fingerprint([paragraph.path, paragraph.paragraphId, paragraph.title, paragraph.text, sources]);
}

/** A scope and all canonical rows are evaluated within one synchronous SQLite read transaction. */
class ScopedArticles {
  private readonly grants = new Map<string, boolean>();
  private readonly pageSources = new Map<string, Map<number, ArticleStoredSource[]> | null>();
  private readonly canRead: ArticleSourceScope;
  private readonly partial = new Set<string>();
  private readonly byId;
  private readonly hasSubjects: boolean;
  private readonly sourceRows;
  private readonly pageParagraphs;
  private readonly pageTitle;
  private readonly hierarchy: boolean;
  private readonly parentLookup;

  constructor(private readonly db: Database.Database, scope: ArticleSourceScope) {
    this.canRead = scope;
    this.byId = db.prepare<[number], { path: string }>('SELECT path FROM article_paragraphs WHERE id=?');
    this.hasSubjects = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE name='article_subjects'").get());
    this.hierarchy = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='article_hierarchy'").get());
    this.parentLookup = this.hierarchy
      ? db.prepare<[string], { parent_path: string | null }>('SELECT parent_path FROM article_hierarchy WHERE path=?')
      : undefined;
    this.sourceRows = db.prepare<[string], SourceRow>(`${SOURCES} WHERE a.path=? ORDER BY a.id,s.message_id`);
    this.pageParagraphs = db.prepare<[string], CanonicalParagraph>(`${PARAGRAPH} WHERE a.path=? ORDER BY ${articleParagraphOrder(db, 'a.')}`);
    this.pageTitle = db.prepare<[string], { title: string }>('SELECT title FROM article_pages WHERE path=?');
  }

  resolvePath(path: string): string {
    const id = excerptId(path);
    if (id !== undefined) {
      const row = this.byId.get(id);
      return row && this.sources(row.path)?.has(id) ? row.path : path;
    }
    return articleRedirect(this.db, path);
  }

  private sources(path: string): Map<number, ArticleStoredSource[]> | null {
    const cached = this.pageSources.get(path);
    if (cached !== undefined) return cached;
    const sources = new Map<number, ArticleStoredSource[]>();
    const hidden = new Set<number>();
    for (const { paragraphId, ...row } of this.sourceRows.iterate(path)) {
      if (row.id === null || !this.allowed(row)) {
        hidden.add(paragraphId);
        sources.delete(paragraphId);
        this.partial.add(path);
        continue;
      }
      if (hidden.has(paragraphId)) continue;
      const previous = sources.get(paragraphId);
      if (previous) previous.push(row);
      else sources.set(paragraphId, [row]);
    }
    const result = sources.size ? sources : null;
    this.pageSources.set(path, result);
    return result;
  }

  private allowed(source: ArticleStoredSource): boolean {
    const key = JSON.stringify(source);
    let grant = this.grants.get(key);
    if (grant === undefined) {
      grant = this.canRead(source) === true;
      this.grants.set(key, grant);
    }
    return grant;
  }

  *paths(prefix = ''): Generator<string> {
    const rows = prefix
      ? this.db.prepare<[string, string], { path: string }>(`SELECT path FROM article_pages
          WHERE path>=? AND path<? ORDER BY path`).iterate(prefix, prefix.slice(0, -1) + '0')
      : this.db.prepare<[], { path: string }>('SELECT path FROM article_pages ORDER BY path').iterate();
    for (const { path } of rows) if (this.sources(path)) yield path;
  }

  parent(path: string): string | null {
    const row = this.parentLookup?.get(path);
    if (row) return row.parent_path;
    const slash = path.lastIndexOf('/');
    return slash < 0 ? '' : path.slice(0, slash);
  }

  inBranch(path: string, branch: string): boolean {
    if (!branch) return true;
    let current: string | null = path;
    const visited = new Set<string>();
    while (current && !visited.has(current)) {
      if (current === branch) return true;
      visited.add(current);
      current = this.parent(current);
    }
    return false;
  }

  explicitlyPlaced(path: string): boolean {
    return Boolean(this.parentLookup?.get(path));
  }

  displayPath(path: string): string {
    const visible = this.sources(path);
    return visible && this.partial.has(path) ? excerptPrefix + visible.keys().next().value : path;
  }

  participantSubjects(ids: ReadonlySet<string>): Map<number, string[]> {
    const result = new Map<number, string[]>();
    if (!ids.size || !this.hasSubjects) return result;
    const rows = this.db.prepare<string[], { paragraph_id: number; user_id: string }>(
      `SELECT paragraph_id,user_id FROM article_subjects WHERE user_id IN (${[...ids].map(() => '?').join(',')}) ORDER BY user_id`);
    for (const { paragraph_id, user_id } of rows.iterate(...ids)) {
      const list = result.get(paragraph_id);
      if (list) list.push(user_id);
      else result.set(paragraph_id, [user_id]);
    }
    return result;
  }

  title(path: string): string | undefined {
    return this.sources(path) && !this.partial.has(path) ? this.pageTitle.get(path)?.title : undefined;
  }

  *paragraphs(path: string): Generator<{
    row: CanonicalParagraph;
    sources: ArticleStoredSource[];
    revision: string;
  }> {
    const sources = this.sources(path);
    if (!sources) return;
    for (const row of this.pageParagraphs.iterate(path)) {
      const evidence = sources.get(row.paragraphId);
      if (!evidence) continue;
      const safe = this.partial.has(path) ? { ...row, title: excerptTitle, path: this.displayPath(path) } : row;
      yield { row: safe, sources: evidence, revision: baseRevision(safe, evidence) };
    }
  }

  display(row: CanonicalParagraph, sources: readonly ArticleStoredSource[], revision: string): ArticleRecallParagraph {
    const labels = new Map<string, string>();
    const destinationTitles = new Map<string, string>();
    const text = row.text.replace(WIKI_MARKER, (_, rawPath: string, rawLabel?: string) => {
      const path = canonicalPath(rawPath);
      const title = this.title(path);
      const label = rawLabel?.trim() || title || WIKI_PLACEHOLDER;
      if (title !== undefined && !labels.has(path)) {
        labels.set(path, label);
        destinationTitles.set(path, title);
      }
      return label;
    }).replace(/\[e\d+\]/gu, '');
    const links = [...labels].map(([path, label]) => ({ path, label }));
    return { ...row, text, links, revision: fingerprint([revision, [...destinationTitles]]),
      sourceIds: sources.map(source => source.id) };
  }
}

interface RankedParagraph {
  paragraph: ArticleRecallParagraph;
  score: number;
  semantic: boolean;
}

function byRank(a: RankedParagraph, b: RankedParagraph): number {
  return Number(b.semantic) - Number(a.semantic) || b.score - a.score ||
    a.paragraph.path.localeCompare(b.paragraph.path) || a.paragraph.paragraphId - b.paragraph.paragraphId;
}

function takeBest(candidates: Iterable<RankedParagraph>, limit: number): ArticleRecallParagraph[] {
  // Keep at most limit entries, with the lowest-ranked entry at the root.
  const heap: RankedParagraph[] = [];
  for (const item of candidates) {
    if (heap.length < limit) {
      let i = heap.length;
      while (i > 0) {
        const parent = (i - 1) >> 1;
        if (byRank(item, heap[parent]!) <= 0) break;
        heap[i] = heap[parent]!;
        i = parent;
      }
      heap[i] = item;
    } else if (byRank(item, heap[0]!) < 0) {
      let i = 0;
      while (2 * i + 1 < heap.length) {
        const left = 2 * i + 1;
        const right = left + 1;
        const lowest = right < heap.length && byRank(heap[right]!, heap[left]!) > 0 ? right : left;
        if (byRank(item, heap[lowest]!) >= 0) break;
        heap[i] = heap[lowest]!;
        i = lowest;
      }
      heap[i] = item;
    }
  }
  return heap.sort(byRank).map(item => item.paragraph);
}

function selectRanked(candidates: ReadonlyMap<string, RankedParagraph>, participantIds: ReadonlySet<string>,
    limit: number): ArticleRecallParagraph[] {
  const global = takeBest(candidates.values(), limit);
  const reserved = Math.floor(limit / 4);
  if (!reserved || !participantIds.size) return global;

  const byParticipant = new Map([...participantIds].map(id => [id, [] as RankedParagraph[]]));
  for (const item of candidates.values()) {
    const evidence = item.paragraph.participantEvidence;
    if (!evidence) continue;
    for (const id of new Set([...(evidence.subjectIds ?? []), ...evidence.authorIds, ...evidence.mentionedIds])) {
      byParticipant.get(id)!.push(item);
    }
  }
  const buckets = [...byParticipant.values()].map(bucket => takeBest(bucket, limit));
  const selected = new Set(global.slice(0, limit - reserved));
  while (selected.size < limit) {
    const previousSize = selected.size;
    for (const bucket of buckets) {
      const paragraph = bucket.find(item => !selected.has(item));
      if (paragraph) selected.add(paragraph);
      if (selected.size === limit) break;
    }
    if (selected.size === previousSize) break;
  }
  for (const paragraph of global) {
    if (selected.size === limit) break;
    selected.add(paragraph);
  }
  return [...selected];
}

function selectWithRelated(candidates: ReadonlyMap<string, RankedParagraph>,
    participantIds: ReadonlySet<string>, limit: number, preferredPaths?: ReadonlySet<string>): ArticleRecallParagraph[] {
  const global = selectRanked(candidates, participantIds, limit);
  if (!preferredPaths?.size) return global;
  const preferred = new Map([...candidates].filter(([, item]) => preferredPaths.has(item.paragraph.path)));
  if (!preferred.size) return global;
  const local = selectRanked(preferred, participantIds, Math.min(limit, 85));
  const seen = new Set<number>();
  return [...local, ...global].filter(hit => !seen.has(hit.paragraphId) && (seen.add(hit.paragraphId), true))
    .slice(0, limit);
}

export class ArticleRecallIndex {
  private readonly path: string;
  private readonly indexPath: string;
  private readonly embed: Embed;
  private readonly modelKey: string;
  private readonly batchSize: number;
  private readonly queryTimeoutMs: number;
  private readonly embeddingsEnabled: boolean;
  private canonicalDb: Database.Database;
  private canonicalIdentity: string;
  private indexDb: Database.Database | undefined;
  private dimension: number | undefined;
  private scannedVersion: string | undefined;
  private warming = false;
  private retryAt = 0;
  private closed = false;

  constructor(path: string, options: RecallIndexOptions = {}) {
    this.path = resolve(path);
    this.indexPath = resolve(options.indexPath ?? `${this.path}.recall.sqlite`);
    if (this.path === this.indexPath) throw new Error('Canonical article and recall index files must be separate');
    this.canonicalIdentity = fileIdentity(this.path);
    this.canonicalDb = this.openCanonical();
    const worker = memoryWorker();
    const settings = worker.settings;
    this.embeddingsEnabled = options.embed !== undefined || embedConfig.enabled;
    this.embed = options.embed ?? ((texts, kind) => worker.embedTexts(texts, { kind, encode: 'float32' }));
    this.modelKey = options.modelKey ?? fingerprint(['passage-v1', settings.modelName, settings.modelRevision,
      settings.maxLength, settings.prefixQuery, settings.prefixPassage]);
    this.batchSize = Math.max(1, Math.min(SCAN_PAGE, Math.floor(options.batchSize ?? settings.microBatch) || 1));
    this.queryTimeoutMs = options.queryTimeoutMs ?? QUERY_TIMEOUT_MS;
  }

  private openCanonical(): Database.Database {
    const db = new Database(this.path, { readonly: true, fileMustExist: true, timeout: 100 });
    try {
      db.prepare(`${PARAGRAPH} LIMIT 0`);
      db.prepare(`${SOURCES} LIMIT 0`);
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  private canonical(): Database.Database {
    if (this.closed) throw new Error('Article recall index is closed');
    const identity = fileIdentity(this.path);
    if (identity !== this.canonicalIdentity) {
      const current = this.openCanonical();
      this.canonicalDb.close();
      this.canonicalDb = current;
      this.canonicalIdentity = identity;
      this.scannedVersion = undefined;
    }
    return this.canonicalDb;
  }

  private index(): Database.Database {
    if (!this.indexDb) {
      const exists = statSync(this.indexPath, { throwIfNoEntry: false });
      if (exists && fileIdentity(this.indexPath) === this.canonicalIdentity) {
        throw new Error('Canonical article and recall index files must be separate');
      }
      const db = new Database(this.indexPath, { timeout: 100 });
      try {
        const tables = db.prepare<[], { name: string }>(`SELECT name FROM sqlite_master
          WHERE type='table' AND name NOT LIKE 'sqlite_%'`).all();
        if (tables.length && !tables.some(table => table.name === 'article_recall_vectors')) {
          throw new Error('Article recall sidecar has an incompatible schema');
        }
        db.pragma('journal_mode = WAL');
        db.exec(`CREATE TABLE IF NOT EXISTS article_recall_vectors (
          model_key TEXT NOT NULL, paragraph_id INTEGER NOT NULL, revision TEXT NOT NULL,
          dim INTEGER NOT NULL, vector BLOB NOT NULL, PRIMARY KEY(model_key,paragraph_id)
        ) WITHOUT ROWID`);
        this.indexDb = db;
      } catch (error) {
        db.close();
        throw error;
      }
    }
    return this.indexDb;
  }

  private withScope<T>(scope: ArticleSourceScope, fn: (articles: ScopedArticles) => T): T {
    const db = this.canonical();
    return db.transaction(() => fn(new ScopedArticles(db, scope)))();
  }

  read(path: string, scope: ArticleSourceScope): ArticleRecallParagraph[] {
    return this.withScope(scope, articles => [...articles.paragraphs(articles.resolvePath(canonicalPath(path)))]
      .map(({ row, sources, revision }) => articles.display(row, sources, revision)));
  }

  /** Find paragraphs citing a bounded set of live message IDs. The source index
   * supplies only candidate IDs; ScopedArticles still checks every stored source. */
  bySources(sourceIds: readonly string[], limit: number, scope: ArticleSourceScope,
      branch = ''): ArticleRecallParagraph[] {
    const ids = [...new Set(sourceIds.filter(Boolean))].slice(0, 64);
    const size = Math.min(85, Math.max(0, Math.floor(limit)));
    if (!ids.length || !size) return [];
    return this.withScope(scope, articles => {
      const rows = this.canonicalDb.prepare<string[], { paragraphId: number; path: string }>(
        `SELECT DISTINCT a.id AS paragraphId,a.path FROM article_sources s
         JOIN article_paragraphs a ON a.id=s.paragraph_id
         WHERE s.message_id IN (${ids.map(() => '?').join(',')}) ORDER BY a.id LIMIT ${size * 4}`
      ).all(...ids);
      const wanted = new Map<string, Set<number>>();
      for (const row of rows) {
        if (branch && !articles.inBranch(row.path, articles.resolvePath(canonicalPath(branch)))) continue;
        const group = wanted.get(row.path) ?? new Set<number>();
        group.add(row.paragraphId);
        wanted.set(row.path, group);
      }
      const hits: ArticleRecallParagraph[] = [];
      for (const [path, paragraphIds] of wanted) {
        for (const { row, sources, revision } of articles.paragraphs(path)) {
          if (!paragraphIds.has(row.paragraphId) || !sources.some(source => ids.includes(source.id))) continue;
          hits.push(articles.display(row, sources, revision));
          if (hits.length >= size) return hits;
        }
      }
      return hits;
    });
  }

  overview(scope: ArticleSourceScope): { text: string; revision: string } {
    return readArticleOverview(this.canonical(), scope);
  }

  /** Direct, readable article links in both directions; the root uses its featured links. */
  related(path: string, scope: ArticleSourceScope, limit = 20): { path: string; title: string }[] {
    return this.withScope(scope, articles => {
      const tree = new ArticleTree(this.canonicalDb, scope);
      const canonical = articles.resolvePath(canonicalPath(path));
      return tree.related(canonical, limit).filter(item => articles.title(item.path) !== undefined)
        .map(item => ({ path: item.path, title: item.title }));
    });
  }

  /** Prefer an article and its direct links while retaining globally ranked fallback. */
  async rankedRelated(query: string, limit: number, scope: ArticleSourceScope,
      onEmbedMs?: (durationMs: number) => void, participants?: RecallParticipants,
      path = '', strategy: ArticleRecallStrategy = 'current'): Promise<ArticleRecallParagraph[]> {
    const cap = Math.min(MAX_LIMIT, Math.max(0, Math.floor(limit)));
    if (!cap || !path) return this.ranked(query, limit, scope, onEmbedMs, participants, '', strategy);
    const seed = this.read(canonicalPath(path), scope);
    const canonical = seed[0]?.path;
    if (!canonical || canonical.startsWith(excerptPrefix)) {
      return this.ranked(query, cap, scope, onEmbedMs, participants, '', strategy);
    }
    const neighbors = this.related(canonical, scope, 20).map(item => item.path);
    return this.ranked(query, cap, scope, onEmbedMs, participants, '', strategy, new Set([canonical, ...neighbors]));
  }

  children(path: string, scope: ArticleSourceScope): { path: string; title: string }[] {
    return this.withScope(scope, articles => {
      const root = articles.resolvePath(canonicalPath(path));
      const prefix = root ? root + '/' : '';
      const paths = new Map<string, { path: string; title: string }>();
      const branches = new Set<string>();
      for (const real of articles.paths()) {
        const visible = articles.displayPath(real);
        if (visible !== real) continue;
        if (articles.explicitlyPlaced(real)) {
          if (articles.parent(real) === root) paths.set(real, { path: real, title: articles.title(real) ?? real });
          continue;
        }
        if (!visible.startsWith(prefix)) continue;
        const part = visible.slice(prefix.length).split('/')[0]!;
        const child = prefix + part;
        if (!paths.has(child)) paths.set(child, { path: child, title: articles.title(child) ?? part });
        if (child !== visible) branches.add(child);
      }
      return [...paths.values()].sort((a, b) => Number(branches.has(b.path)) - Number(branches.has(a.path)));
    });
  }

  current(refs: readonly ArticleRecallRef[], scope: ArticleSourceScope): boolean {
    return this.withScope(scope, articles => {
      const pages = new Map<string, Map<number, string>>();
      return refs.every(ref => {
        let revisions = pages.get(ref.path);
        if (!revisions) {
          revisions = new Map();
          for (const { row, sources, revision } of articles.paragraphs(articles.resolvePath(ref.path))) {
            revisions.set(row.paragraphId, articles.display(row, sources, revision).revision);
          }
          pages.set(ref.path, revisions);
        }
        const revision = revisions.get(ref.paragraphId);
        return revision !== undefined && revision === ref.revision;
      });
    });
  }

  within(path: string, branch: string, scope: ArticleSourceScope): boolean {
    return this.withScope(scope, articles => {
      const candidate = articles.resolvePath(canonicalPath(path));
      const root = articles.resolvePath(canonicalPath(branch));
      return Boolean(articles.title(candidate)) && articles.inBranch(candidate, root);
    });
  }

  async ranked(query: string, limit: number, scope: ArticleSourceScope,
      onEmbedMs?: (durationMs: number) => void, participants?: RecallParticipants, branch = '',
      strategy: ArticleRecallStrategy = 'current', preferredPaths?: ReadonlySet<string>): Promise<ArticleRecallParagraph[]> {
    query = query.trim().slice(0, 1600);
    const size = Math.min(MAX_LIMIT, Math.floor(limit));
    if (!query || !Number.isFinite(size) || size < 1) return [];
    this.warm();
    let vector: Float32Array | null = null;
    let find: ((paragraphId: number) => IndexedVector | undefined) | undefined;
    if (this.embeddingsEnabled) {
      try {
        const index = this.indexDb ?? (statSync(this.indexPath, { throwIfNoEntry: false }) ? this.index() : undefined);
        const row = index?.prepare('SELECT 1 FROM article_recall_vectors WHERE model_key=? LIMIT 1').get(this.modelKey);
        if (row && index) {
          const started = performance.now();
          vector = await this.embedQuery(query);
          try { onEmbedMs?.(performance.now() - started); } catch { /* telemetry is optional */ }
          if (vector && !this.closed) {
            const statement = index.prepare<[string, number], IndexedVector>(`SELECT revision,dim,vector
              FROM article_recall_vectors WHERE model_key=? AND paragraph_id=?`);
            find = paragraphId => statement.get(this.modelKey, paragraphId);
          }
        }
      } catch {
        vector = null;
      }
    }
    if (vector && this.dimension !== vector.length) {
      if (this.dimension !== undefined) this.scannedVersion = undefined;
      this.dimension = vector.length;
    }
    const queryText = normalizedText(query);
    const words = [...new Set([...WORDS.segment(queryText)]
      .filter(word => word.isWordLike && !STOP_WORDS.has(word.segment))
      .map(word => word.segment))].slice(0, 12);
    return this.withScope(scope, articles => {
      const participantIds = new Set(participants?.ids);
      const subjects = articles.participantSubjects(participantIds);
      const mentions = new Map<string, readonly string[]>();
      const mentionsFrom = (sourceId: string): readonly string[] => {
        let ids = mentions.get(sourceId);
        if (!ids) {
          ids = (participants?.mentionsOf?.(sourceId) ?? []).filter(id => participantIds.has(id));
          mentions.set(sourceId, ids);
        }
        return ids;
      };
      const unique = new Map<string, RankedParagraph>();
      const root = articles.resolvePath(canonicalPath(branch));
      const paths = [...articles.paths()].filter(path => articles.inBranch(path, root));
      const dense: RankedParagraph[] = [];
      const lexical: RankedParagraph[] = [];
      for (const path of paths) {
        for (const { row, sources, revision } of articles.paragraphs(path)) {
          let cached: IndexedVector | undefined;
          try {
            if (vector) cached = find?.(row.paragraphId);
          } catch {
            find = undefined;
          }
          const passage = cached && cached.revision === revision && cached.dim === vector?.length
            ? normalizeVector(cached.vector, cached.dim) : null;
          const paragraph = articles.display(row, sources, revision);
          const denseScore = vector && passage ? dot(vector, passage) : 0;
          const lexicalValue = lexicalScore(queryText, words, paragraph);
          const score = strategy === 'current' ? (vector && passage ? denseScore : lexicalValue) : 0;
          const semantic = Boolean(vector && passage);
          const subjectIds = subjects.get(row.paragraphId) ?? [];
          if (strategy === 'current' && !semantic && score <= 0 && !subjectIds.length) continue;
          let key = normalizedText(paragraph.text);
          if (participantIds.size) {
            const authorIds = [...new Set(sources.map(source => source.authorId).filter(id => participantIds.has(id)))].sort();
            const mentionedIds = [...new Set(sources.flatMap(source => mentionsFrom(source.id)))].sort();
            if (authorIds.length || mentionedIds.length || subjectIds.length) paragraph.participantEvidence = { authorIds, mentionedIds, ...(subjectIds.length ? { subjectIds } : {}) };
            key = JSON.stringify([key, authorIds, mentionedIds, subjectIds]);
          }
          const item = { paragraph, score, semantic };
          const prior = unique.get(key);
          const local = preferredPaths?.has(paragraph.path) ?? false;
          const priorLocal = preferredPaths?.has(prior?.paragraph.path ?? '') ?? false;
          if (!prior || (local && !priorLocal) || (local === priorLocal && byRank(item, prior) < 0)) unique.set(key, item);
          if (strategy !== 'current') {
            if (semantic) dense.push({ paragraph, score: denseScore, semantic: true });
            if (lexicalValue > 0 || subjectIds.length) lexical.push({ paragraph, score: lexicalValue, semantic: false });
          }
        }
      }
      if (strategy !== 'current') {
        const dedupe = (items: RankedParagraph[]) => {
          const best = new Map<number, RankedParagraph>();
          for (const item of items) {
            const prior = best.get(item.paragraph.paragraphId);
            if (!prior || byRank(item, prior) < 0) best.set(item.paragraph.paragraphId, item);
          }
          return [...best.values()].sort(byRank);
        };
        const denseRank = new Map(dedupe(dense).map((item, rank) => [item.paragraph.paragraphId, rank + 1]));
        const lexicalRank = new Map(dedupe(lexical).map((item, rank) => [item.paragraph.paragraphId, rank + 1]));
        const fused: RankedParagraph[] = [];
        for (const item of unique.values()) {
          const d = denseRank.get(item.paragraph.paragraphId);
          const l = lexicalRank.get(item.paragraph.paragraphId);
          if (d === undefined && l === undefined) continue;
          const score = (d === undefined ? 0 : 1 / (60 + d)) + (l === undefined ? 0 : 1 / (60 + l));
          fused.push({ paragraph: item.paragraph, score, semantic: false });
        }
        return selectWithRelated(new Map(fused.map(item => [String(item.paragraph.paragraphId), item])),
          participantIds, size, preferredPaths);
      }
      return selectWithRelated(unique, participantIds, size, preferredPaths);
    });
  }

  private async embedQuery(query: string): Promise<Float32Array | null> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const response = await Promise.race([
        this.embed([query], 'query'),
        new Promise<null>(resolve => { timer = setTimeout(resolve, this.queryTimeoutMs, null); })
      ]);
      if (!response || response.vectors.length !== 1 || !Number.isSafeInteger(response.dim)) return null;
      return normalizeVector(Buffer.from(response.vectors[0]!, 'base64'), response.dim);
    } catch {
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Backfill in small batches. Canonical publications and queries proceed during embedding. */
  warm(): void {
    if (this.closed || !this.embeddingsEnabled || this.warming || Date.now() < this.retryAt) return;
    this.warming = true;
    void yieldToEventLoop().then(async () => {
      if (!this.closed) await this.refresh();
    }).catch(() => {
      this.retryAt = Date.now() + RETRY_MS;
    }).finally(() => {
      this.warming = false;
    });
  }

  private async refresh(): Promise<void> {
    const db = this.canonical();
    const version = `${this.canonicalIdentity}:${db.pragma('data_version', { simple: true })}`;
    if (version === this.scannedVersion) return;
    const index = this.index();
    const known = index.prepare<[string, number], { revision: string; dim: number }>(`SELECT revision,dim
      FROM article_recall_vectors WHERE model_key=? AND paragraph_id=? AND length(vector)=dim*4`);
    const upsert = index.prepare(`INSERT INTO article_recall_vectors(model_key,paragraph_id,revision,dim,vector)
      VALUES(?,?,?,?,?) ON CONFLICT(model_key,paragraph_id) DO UPDATE SET
      revision=excluded.revision,dim=excluded.dim,vector=excluded.vector`);
    const rowsAfter = db.prepare<[number, number], CanonicalParagraph>(`${PARAGRAPH} WHERE a.id>? ORDER BY a.id LIMIT ?`);
    const sourceRows = db.prepare<[number], SourceRow>(`${SOURCES} WHERE a.id=? ORDER BY s.message_id`);
    let cursor = 0;
    for (;;) {
      if (this.closed || this.canonical() !== db) return;
      const { rows, pending } = db.transaction(() => {
        const rows = rowsAfter.all(cursor, SCAN_PAGE);
        const pending = rows.flatMap(row => {
          const sources: ArticleStoredSource[] = [];
          for (const { paragraphId: _, ...source } of sourceRows.iterate(row.paragraphId)) {
            if (source.id !== null) sources.push(source);
          }
          if (!sources.length) return [];
          const revision = baseRevision(row, sources);
          const existing = known.get(this.modelKey, row.paragraphId);
          if (existing?.revision === revision && existing.dim > 0 &&
              (this.dimension === undefined || existing.dim === this.dimension)) return [];
          const text = row.text.replace(WIKI_MARKER, (_, _path, label?: string) => label?.trim() || WIKI_PLACEHOLDER)
            .replace(/\[e\d+\]/gu, '');
          return [{ id: row.paragraphId, revision, passage: `${row.title}\n${text}` }];
        });
        return { rows, pending };
      })();
      if (!rows.length) break;
      cursor = rows.at(-1)!.paragraphId;
      for (let start = 0; start < pending.length; start += this.batchSize) {
        const batch = pending.slice(start, start + this.batchSize);
        const result = await this.embed(batch.map(item => item.passage), 'passage');
        if (this.closed || this.canonical() !== db) return;
        if (!Number.isSafeInteger(result.dim) || result.vectors.length !== batch.length) {
          throw new Error('Invalid article passage embedding response');
        }
        const vectorBytes = result.vectors.map(vector => Buffer.from(vector, 'base64'));
        if (vectorBytes.some(vector => !normalizeVector(vector, result.dim))) {
          throw new Error('Invalid article passage vector');
        }
        const changedDim = this.dimension !== undefined && this.dimension !== result.dim;
        this.dimension = result.dim;
        index.transaction(() => {
          for (const [i, item] of batch.entries()) {
            upsert.run(this.modelKey, item.id, item.revision, result.dim, vectorBytes[i]);
          }
        })();
        // Restart the scan so rows skipped before a dimension change are rebuilt too.
        if (changedDim) {
          this.scannedVersion = undefined;
          return;
        }
        await yieldToEventLoop();
      }
      await yieldToEventLoop();
    }
    this.scannedVersion = version;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.indexDb?.close();
    this.canonicalDb.close();
  }
}
