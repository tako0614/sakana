import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { ArticleConversation, ArticleDraft, ArticlePage, ArticlePageHeader, ArticlePublication, ArticleSource } from './types.js';
import type { ArticleLinkEdit } from './link-review.js';
import { ArticleOrganization, articleRedirect } from './organization-store.js';
import { readArticleOverview } from './root-overview.js';

import { excerptId, excerptPrefix, excerptTitle } from './excerpt.js';

type Row = Record<string, unknown>;
type ArticleValidationOptions = { scopedPages?: boolean };
const fail = (message: string): never => { throw new Error(`ArticleTree: ${message}`); };
const record = (v: unknown, at: string): Row => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return fail(`${at} must be an object`);
  return v as Row;
};
const fields = (v: Row, allowed: readonly string[], at: string): void => {
  for (const key of Object.keys(v)) if (!allowed.includes(key)) fail(`${at}.${key} is unknown`);
};
const str = (v: unknown, at: string, max = 10000, empty = false): string => {
  if (typeof v !== 'string' || v.length > max || (!empty && !v.trim())) fail(`${at} must be a string${empty ? '' : ' with content'}`);
  return v as string;
};
const array = (v: unknown, at: string, max = 1000): unknown[] => {
  if (!Array.isArray(v) || v.length > max) return fail(`${at} must be an array of at most ${max} items`);
  return v;
};
const pathOf = (v: unknown, at: string, allowRoot = false): string => {
  const path = str(v, at, 240, allowRoot).replace(/^\/+|\/+$/gu, '').normalize('NFC');
  if ((!allowRoot && !path) || path.includes('//') ||
      path.split('/').some((part) => part === '.' || part === '..' || /[\[\]\\|#?\p{Cc}]/u.test(part) || part !== part.trim())) fail(`${at} is not an article path`);
  return path;
};
const strings = (v: unknown, at: string, max = 100): string[] => {
  const out = array(v, at, max).map((item, i) => str(item, `${at}[${i}]`, 240));
  if (new Set(out).size !== out.length) fail(`${at} has duplicates`);
  return out;
};
const linksOf = (text: string): string[] => {
  const links: string[] = [];
  const marker = /\[\[([^\[\]]+)\]\]/gu;
  let match: RegExpExecArray | null;
  while ((match = marker.exec(text))) {
    const [raw, inside] = match;
    if (!inside) fail('empty article link');
    const pieces = inside!.split('|');
    if (pieces.length > 2 || (pieces.length === 2 && !pieces[1]?.trim())) fail(`invalid article link ${raw}`);
    links.push(pathOf(pieces[0], `link ${raw}`));
  }
  const stripped = text.replace(marker, '');
  if (stripped.includes('[[') || stripped.includes(']]')) fail('malformed article link');
  return links;
};
export { pathOf as articlePath };
const digest = (v: unknown): string => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const header = (row: Row): ArticlePageHeader => ({
  path: String(row.path), title: String(row.title), summary: String(row.summary),
  aliases: JSON.parse(String(row.aliases)) as string[]
});

export function articleParagraphOrder(db: Database.Database, prefix = ''): string {
  const ordered = db.prepare<[], { name: string }>('PRAGMA table_info(article_paragraphs)').all()
    .some(column => column.name === 'lead_order');
  return ordered ? `${prefix}lead_order IS NULL,${prefix}lead_order,${prefix}id` : `${prefix}id`;
}

/** Canonical, append and edit only article tree. The supplied database is owned by the caller. */
export class ArticleTree {
  readonly organization: ArticleOrganization;
  private readonly paragraphOrder: string;

  constructor(private readonly db: Database.Database, private readonly canReadSource?: (source: {
    id: string; channelId: string; authorId: string; createdAt: number; editedAt: number | null; digest: string;
  }) => boolean, private readonly repairablePaths: ReadonlySet<string> = new Set()) {
    if (repairablePaths.size && !canReadSource) fail('Repair paths require a source validator');
    this.organization = new ArticleOrganization(db, this);
    if (db.readonly) {
      this.paragraphOrder = articleParagraphOrder(db);
      return;
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS article_pages (
        path TEXT PRIMARY KEY, title TEXT NOT NULL, summary TEXT NOT NULL, aliases TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS article_hierarchy (
        path TEXT PRIMARY KEY REFERENCES article_pages(path) ON DELETE CASCADE,
        parent_path TEXT
      );
      CREATE TABLE IF NOT EXISTS article_paragraphs (
        id INTEGER PRIMARY KEY, path TEXT NOT NULL REFERENCES article_pages(path),
        text TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_article_paragraphs_path ON article_paragraphs(path, id);
      CREATE TABLE IF NOT EXISTS article_sources (
        paragraph_id INTEGER NOT NULL REFERENCES article_paragraphs(id), message_id TEXT NOT NULL,
        channel_id TEXT NOT NULL, author_id TEXT NOT NULL, author_name TEXT NOT NULL,
        created_at INTEGER NOT NULL, edited_at INTEGER, digest TEXT NOT NULL,
        PRIMARY KEY (paragraph_id, message_id)
      );
      CREATE INDEX IF NOT EXISTS idx_article_sources_message ON article_sources(message_id);
      CREATE TABLE IF NOT EXISTS article_subjects (
        paragraph_id INTEGER NOT NULL REFERENCES article_paragraphs(id), user_id TEXT NOT NULL,
        PRIMARY KEY(paragraph_id,user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_article_subject_user ON article_subjects(user_id, paragraph_id);
      CREATE TABLE IF NOT EXISTS article_links (
        from_path TEXT NOT NULL REFERENCES article_pages(path), to_path TEXT NOT NULL REFERENCES article_pages(path),
        paragraph_id INTEGER NOT NULL REFERENCES article_paragraphs(id),
        PRIMARY KEY (paragraph_id, to_path)
      );
      CREATE INDEX IF NOT EXISTS idx_article_links_to ON article_links(to_path, from_path);
      CREATE INDEX IF NOT EXISTS idx_article_links_from ON article_links(from_path, to_path);
      CREATE TABLE IF NOT EXISTS article_windows (
        id TEXT PRIMARY KEY, conversations INTEGER NOT NULL, covered INTEGER NOT NULL,
        skipped INTEGER NOT NULL, coverage_json TEXT NOT NULL, input_digest TEXT NOT NULL, receipt TEXT NOT NULL,
        published_at INTEGER NOT NULL
      );
    `);
    const windowColumns = db.prepare<[], { name: string }>('PRAGMA table_info(article_windows)').all();
    if (!windowColumns.some(column => column.name === 'coverage_json')) {
      db.exec("ALTER TABLE article_windows ADD COLUMN coverage_json TEXT NOT NULL DEFAULT '{}'");
    }
    if (articleParagraphOrder(db) === 'id') db.exec('ALTER TABLE article_paragraphs ADD COLUMN lead_order INTEGER');
    this.paragraphOrder = 'lead_order IS NULL,lead_order,id';
  }

  read(path: string): ArticlePage | null {
    const canonical = this.resolvePath(path);
    if (this.repairablePaths.has(canonical)) return this.readForRevision(canonical);
    const row = this.db.prepare('SELECT path,title,summary,aliases FROM article_pages WHERE path=?').get(canonical) as Row | undefined;
    if (!row) return null;
    const complete = this.visiblePage(canonical);
    if (!complete && !this.db.readonly) return null;
    const requestedExcerpt = excerptId(path);
    if (requestedExcerpt !== undefined && !this.visibleParagraph(requestedExcerpt)) return null;
    const hasSubjects = this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='article_subjects'").get();
    const subjects = hasSubjects ? this.db.prepare<[number], { user_id: string }>('SELECT user_id FROM article_subjects WHERE paragraph_id=? ORDER BY user_id') : null;
    const paragraphs = (this.db.prepare(`SELECT id,text FROM article_paragraphs WHERE path=? ORDER BY ${this.paragraphOrder}`).all(canonical) as Row[]).filter(p => complete || this.visibleParagraph(Number(p.id))).map((p) => ({
      id: Number(p.id), text: this.db.readonly ? String(p.text).replace(/\[\[([^\[\]|]+)(?:\|([^\[\]]+))?\]\]/gu,
        (match, link: string, label?: string) => this.visiblePage(this.resolvePath(link)) ? match : label || '関連ページ') : String(p.text),
      ...(subjects ? { subjectIds: subjects.all(Number(p.id)).map(s => s.user_id) } : {}),
      sourceIds: (this.db.prepare('SELECT message_id FROM article_sources WHERE paragraph_id=? ORDER BY message_id').all(p.id) as Row[]).map((s) => String(s.message_id))
    }));
    if (!paragraphs.length) return null;
    if (!complete) return { path: excerptPrefix + Math.min(...paragraphs.map(p => p.id)), title: excerptTitle, summary: '', aliases: [], paragraphs };
    return { ...header(row), paragraphs };
  }

  /** Original messages supporting the article body, excluding sources reused in its generated introduction. */
  bodySourceIds(path: string): string[] {
    const page = this.readHeader(path);
    if (!page) return [];
    return this.db.prepare<[string], { id: string }>(`SELECT DISTINCT source.message_id AS id
      FROM article_paragraphs part JOIN article_sources source ON source.paragraph_id=part.id
      WHERE part.path=? AND part.lead_order IS NULL`).all(page.path).map(row => row.id);
  }

  /** Editorial view for an explicitly approved repair path. Invalid paragraphs and derived metadata stay hidden. */
  readForRevision(path: string): ArticlePage | null {
    const canonical = this.resolvePath(path);
    if (!this.repairablePaths.has(canonical)) return null;
    const row = this.db.prepare('SELECT path,title,summary,aliases FROM article_pages WHERE path=?').get(canonical) as Row | undefined;
    if (!row) return null;
    const valid = this.visiblePage(canonical);
    const hasSubjects = this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='article_subjects'").get();
    const subjects = hasSubjects ? this.db.prepare<[number], { user_id: string }>(
      'SELECT user_id FROM article_subjects WHERE paragraph_id=? ORDER BY user_id') : null;
    const paragraphs = (this.db.prepare(`SELECT id,text FROM article_paragraphs WHERE path=? ORDER BY ${this.paragraphOrder}`)
      .all(canonical) as Row[]).filter(p => this.visibleParagraph(Number(p.id))).map(p => ({
        id: Number(p.id), text: String(p.text).replace(/\[\[([^\[\]|]+)(?:\|([^\[\]]+))?\]\]/gu,
          (match, link: string, label?: string) => this.visiblePage(this.resolvePath(link)) ? match : label || '関連ページ'),
        ...(subjects ? { subjectIds: subjects.all(Number(p.id)).map(s => s.user_id) } : {}),
        sourceIds: (this.db.prepare('SELECT message_id FROM article_sources WHERE paragraph_id=? ORDER BY message_id')
          .all(p.id) as Row[]).map(s => String(s.message_id))
      }));
    return { ...(valid ? header(row) : { path: canonical, title: '既存の記事', summary: '', aliases: [] }), paragraphs };
  }

  readHeader(path: string): ArticlePageHeader | null {
    if (excerptId(path) !== undefined) return null;
    const canonical = this.resolvePath(path);
    if (this.repairablePaths.has(canonical)) {
      const page = this.readForRevision(canonical);
      return page && { path: page.path, title: page.title, summary: page.summary, aliases: page.aliases };
    }
    const row = this.db.prepare('SELECT path,title,summary,aliases FROM article_pages WHERE path=?').get(canonical) as Row | undefined;
    return row && this.visiblePage(canonical) ? header(row) : null;
  }

  /** Delete only derivative paragraphs tied to a confirmed changed archive version. Keep page identity and raw history. */
  pruneRevisionParagraphs(refs: readonly { paragraphId: number; messageId: string; storedDigest: string }[]): number {
    if (this.db.readonly) fail('Revision pruning requires writable scoped articles');
    if (!this.canReadSource) fail('Revision pruning requires writable scoped articles');
    const canReadSource = this.canReadSource!;
    return this.db.transaction(() => {
      const source = this.db.prepare<[number, string, string], { id: string; channelId: string; authorId: string;
        createdAt: number; editedAt: number | null; digest: string; path: string }>(`SELECT s.message_id AS id,s.channel_id AS channelId,
        s.author_id AS authorId,s.created_at AS createdAt,s.edited_at AS editedAt,s.digest,p.path
        FROM article_sources s JOIN article_paragraphs p ON p.id=s.paragraph_id
        WHERE s.paragraph_id=? AND s.message_id=? AND s.digest=?`);
      const removeLinks = this.db.prepare('DELETE FROM article_links WHERE paragraph_id=?');
      const removeSubjects = this.db.prepare('DELETE FROM article_subjects WHERE paragraph_id=?');
      const removeSources = this.db.prepare('DELETE FROM article_sources WHERE paragraph_id=?');
      const removeParagraph = this.db.prepare('DELETE FROM article_paragraphs WHERE id=?');
      const invalidateHeader = this.db.prepare(`UPDATE article_pages SET title='既存の記事',summary='',aliases='[]',updated_at=? WHERE path=?`);
      let removed = 0;
      for (const ref of refs) {
        if (!Number.isSafeInteger(ref.paragraphId) || ref.paragraphId < 1 || !ref.messageId || !/^[a-f0-9]{64}$/u.test(ref.storedDigest)) {
          fail('Invalid revision paragraph reference');
        }
        const row = source.get(ref.paragraphId, ref.messageId, ref.storedDigest);
        if (!row || canReadSource(row)) continue;
        removeLinks.run(ref.paragraphId);
        removeSubjects.run(ref.paragraphId);
        removeSources.run(ref.paragraphId);
        removed += removeParagraph.run(ref.paragraphId).changes;
        invalidateHeader.run(Date.now(), row.path);
      }
      return removed;
    }).immediate();
  }

  resolvePath(path: string): string {
    const id = excerptId(path);
    if (id !== undefined && this.db.readonly && this.visibleParagraph(id)) {
      const row = this.db.prepare<[number], { path: string }>('SELECT path FROM article_paragraphs WHERE id=?').get(id);
      if (row) return row.path;
    }
    return articleRedirect(this.db, pathOf(path, 'path', true));
  }

  /** Current outline parent. A missing row falls back to the legacy path hierarchy. */
  parentOf(path: string): string | null {
    const canonical = this.resolvePath(path);
    if (this.hasHierarchyTable()) {
      const placement = this.db.prepare<[string], { parent_path: string | null }>(
        'SELECT parent_path FROM article_hierarchy WHERE path=?').get(canonical);
      if (placement) return placement.parent_path;
    }
    if (canonical.startsWith('~articles/')) return null;
    const slash = canonical.lastIndexOf('/');
    return slash < 0 ? '' : canonical.slice(0, slash);
  }

  /** Place an existing page under another page, at the outline root, or explicitly unplaced. */
  setParent(path: string, parent: string | null): void {
    const canonical = this.resolvePath(pathOf(path, 'path'));
    if (canonical !== pathOf(path, 'path')) fail('Cannot change placement through an article redirect');
    const parentPath = parent === null ? null : this.resolvePath(pathOf(parent, 'parent', true));
    if (parentPath === canonical) fail('An article cannot be its own parent');
    if (this.db.readonly) fail('Cannot change placement in a read-only article tree');
    this.db.transaction(() => {
      if (!this.db.prepare('SELECT 1 FROM article_pages WHERE path=?').get(canonical) || !this.visiblePage(canonical)) {
        fail('Article is unavailable for placement');
      }
      if (parentPath !== null && parentPath !== '') {
        if (!this.db.prepare('SELECT 1 FROM article_pages WHERE path=?').get(parentPath) || !this.visiblePage(parentPath)) {
          fail('Parent article is unavailable for placement');
        }
        const seen = new Set<string>();
        let cursor: string | null = parentPath;
        while (cursor !== null && cursor !== '') {
          if (cursor === canonical) fail('Article placement would create a cycle');
          if (seen.has(cursor)) fail('Existing article hierarchy contains a cycle');
          seen.add(cursor);
          cursor = this.parentOf(cursor);
        }
      }
      this.db.prepare(`INSERT INTO article_hierarchy(path,parent_path) VALUES(?,?)
        ON CONFLICT(path) DO UPDATE SET parent_path=excluded.parent_path`).run(canonical, parentPath);
    }).immediate();
  }

  /** Whether candidate is the requested branch or one of its descendants. Empty branch means all pages. */
  inBranch(candidate: string, branch: string): boolean {
    const root = this.resolvePath(pathOf(branch, 'branch', true));
    if (!root) return true;
    const target = this.resolvePath(pathOf(candidate, 'candidate'));
    const seen = new Set<string>();
    let cursor: string | null = target;
    while (cursor !== null && cursor !== '') {
      if (cursor === root) return true;
      if (seen.has(cursor)) return false;
      seen.add(cursor);
      cursor = this.parentOf(cursor);
    }
    return false;
  }

  private hasHierarchyTable(): boolean {
    return !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='article_hierarchy'").get();
  }

  private visibleParagraph(id: number): boolean {
    const rows = this.db.prepare(`SELECT message_id,channel_id,author_id,created_at,edited_at,digest
      FROM article_sources WHERE paragraph_id=?`).all(id) as Row[];
    return rows.length > 0 && (!this.canReadSource || rows.every((r) => this.canReadSource!({
      id: String(r.message_id), channelId: String(r.channel_id), authorId: String(r.author_id),
      createdAt: Number(r.created_at), editedAt: r.edited_at === null ? null : Number(r.edited_at), digest: String(r.digest)
    })));
  }

  private visiblePage(path: string): boolean {
    const ids = this.db.prepare('SELECT id FROM article_paragraphs WHERE path=?').all(path) as Row[];
    return ids.length > 0 && ids.every((r) => this.visibleParagraph(Number(r.id)));
  }

  search(query: string, limit = 20, branch = ''): ArticlePageHeader[] {
    return this.searchPages(query, limit, branch, new Set());
  }

  searchRelated(query: string, limit = 20, center = ''): ArticlePageHeader[] {
    const path = this.resolvePath(center);
    const preferred = path && this.readHeader(path)
      ? new Set([path, ...this.related(path, 100).map(page => page.path)]) : new Set<string>();
    return this.searchPages(query, limit, '', preferred);
  }

  private searchPages(query: string, limit: number, branch: string, preferred: ReadonlySet<string>): ArticlePageHeader[] {
    const q = query.normalize('NFC').trim().toLocaleLowerCase();
    if (!q) return [];
    const cap = Math.max(0, Math.min(100, Number.isSafeInteger(limit) ? limit : 20));
    if (!cap) return [];
    const words = [...new Set(q.split(/\s+/u))].slice(0, 10);
    const patterns = words.map(word => `%${word.replace(/[\\%_]/g, '\\$&')}%`);
    const scope = this.resolvePath(pathOf(branch, 'branch', true));
    if (scope && this.db.prepare('SELECT 1 FROM article_pages WHERE path=?').get(scope) && !this.visiblePage(scope)) return [];
    const searchable = "(p.path||' '||p.title||' '||p.aliases||' '||p.summary||' '||COALESCE(a.text,''))";
    const hierarchy = scope && this.hasHierarchyTable();
    const branchFilter = scope
      ? hierarchy
        ? `AND (p.path IN (WITH RECURSIVE branch_paths(path) AS (
             SELECT ? UNION SELECT h.path FROM article_hierarchy h JOIN branch_paths b ON h.parent_path=b.path
           ) SELECT path FROM branch_paths)
           OR (p.path>=? AND p.path<? AND NOT EXISTS (SELECT 1 FROM article_hierarchy h WHERE h.path=p.path)))`
        : 'AND (p.path=? OR (p.path>=? AND p.path<?))'
      : '';
    const branchArgs = scope ? [scope, scope + '/', scope + '0'] : [];
    const rows = this.db.prepare(`SELECT DISTINCT p.path,p.title,p.summary,p.aliases FROM article_pages p
      LEFT JOIN article_paragraphs a ON a.path=p.path
      WHERE (${patterns.map(() => `${searchable} LIKE ? ESCAPE '\\'`).join(' OR ')})
      ${branchFilter}
      ORDER BY CASE WHEN p.path IN (SELECT value FROM json_each(?)) THEN 0 ELSE 1 END,
        CASE WHEN p.path=? THEN 0 WHEN p.title=? THEN 1 ELSE 2 END,p.path LIMIT 500`)
      .all(...patterns, ...branchArgs, JSON.stringify([...preferred]), q, q) as Row[];
    const candidates = rows.flatMap(row => {
      const page = this.read(String(row.path));
      if (!page) return [];
      const names = [page.path, page.title, ...page.aliases].map(value => value.toLocaleLowerCase());
      const text = [page.summary, ...page.paragraphs.map(paragraph => paragraph.text)].join(' ').normalize('NFC').toLocaleLowerCase();
      const score = (names.includes(q) ? 60 : 0) + words.reduce((total, word) => total +
        (names.some(name => name === word) ? 12 : names.some(name => name.includes(word)) ? 5 : text.includes(word) ? 1 : 0), 0);
      const { paragraphs, ...safeHeader } = page;
      if (excerptId(page.path) !== undefined) {
        const matching = paragraphs.find(paragraph => words.some(word =>
          paragraph.text.normalize('NFC').toLocaleLowerCase().includes(word)));
        if (matching) safeHeader.summary = matching.text.replace(/\s+/gu, ' ').slice(0, 100);
      }
      return score ? [{ page: safeHeader, score, preferred: preferred.has(page.path) }] : [];
    });
    return candidates.sort((a, b) => Number(b.preferred) - Number(a.preferred) ||
      b.score - a.score || a.page.path.localeCompare(b.page.path)).slice(0, cap).map(item => item.page);
  }

  /** The root recommends sourced overview links. An article relates to its direct Wiki links and referrers. */
  related(path: string, limit = 20): ArticlePageHeader[] {
    const canonical = this.resolvePath(path);
    const cap = Math.max(0, Math.min(100, Number.isSafeInteger(limit) ? limit : 20));
    if (!cap || (canonical && !this.readHeader(canonical))) return [];
    const found = new Map<string, ArticlePageHeader>();
    const add = (destination: string) => {
      const page = this.readHeader(destination);
      if (page && page.path !== canonical && !found.has(page.path)) found.set(page.path, page);
    };
    if (!canonical) {
      const overview = readArticleOverview(this.db, this.canReadSource ?? (() => true));
      for (const section of overview.sections) {
        for (const destination of new Set([...(section.paths ?? []), ...(section.links ?? []).map(link => link.path)])) {
          add(destination);
          if (found.size >= cap) return [...found.values()];
        }
      }
      if (found.size === 0) {
        const recent = this.db.prepare<[], { path: string }>('SELECT path FROM article_pages ORDER BY updated_at DESC,path');
        for (const row of recent.iterate()) {
          add(row.path);
          if (found.size >= cap) break;
        }
      }
      return [...found.values()];
    }
    const cited = this.db.prepare<[string], { path: string }>(`SELECT link.to_path AS path
      FROM article_paragraphs part JOIN article_links link ON part.id=link.paragraph_id
      WHERE part.path=? GROUP BY link.to_path ORDER BY min(part.id),link.to_path`).iterate(canonical);
    for (const row of cited) {
      add(row.path);
      if (found.size >= cap) return [...found.values()];
    }
    for (const page of this.backlinks(canonical)) {
      if (page.path !== canonical && !found.has(page.path)) found.set(page.path, page);
      if (found.size >= cap) break;
    }
    return [...found.values()];
  }

  listChildren(path: string): ArticlePageHeader[] {
    const root = this.resolvePath(path);
    if (root && this.db.prepare('SELECT 1 FROM article_pages WHERE path=?').get(root) && !this.visiblePage(root)) return [];
    const hierarchy = this.hasHierarchyTable();
    // A branch can contain structural children and explicitly placed pages with unrelated paths.
    const rows = (root ? this.db.prepare(`SELECT path,title,summary,aliases FROM article_pages
      WHERE (path>=? AND path<?)${hierarchy ? ' OR path IN (SELECT path FROM article_hierarchy WHERE parent_path=?)' : ''}
      ORDER BY path`).all(root + '/', root + '0', ...(hierarchy ? [root] : []))
      : this.db.prepare('SELECT path,title,summary,aliases FROM article_pages ORDER BY path').all()) as Row[];
    const out = new Map<string, ArticlePageHeader>();
    const branches = new Set<string>();
    const placements = hierarchy
      ? new Map(this.db.prepare<[], { path: string; parent_path: string | null }>(
        'SELECT path,parent_path FROM article_hierarchy').all().map(row => [row.path, row.parent_path]))
      : null;
    for (const row of rows) {
      const full = String(row.path);
      if (!this.visiblePage(full)) continue;
      if (placements?.has(full)) {
        if (placements.get(full) === root) out.set(full, header(row));
        continue;
      }
      // Preserve the old virtual-path navigation for rows that have never been explicitly placed.
      if (full.startsWith('~articles/')) continue;
      const prefix = root ? `${root}/` : '';
      if (root && !full.startsWith(prefix)) continue;
      const remainder = full.slice(prefix.length);
      const part = remainder.split('/')[0];
      if (!part) continue;
      const child = `${prefix}${part}`;
      if (!out.has(child)) out.set(child, { path: child, title: part, summary: '', aliases: [] });
      if (child === full) out.set(child, header(row));
      else branches.add(child);
    }
    return [...out.values()].sort((a, b) => Number(branches.has(b.path)) - Number(branches.has(a.path)));
  }

  backlinks(path: string): ArticlePageHeader[] {
    const canonical = this.resolvePath(path);
    return (this.db.prepare(`SELECT DISTINCT p.path,p.title,p.summary,p.aliases FROM article_links l
      JOIN article_pages p ON p.path=l.from_path WHERE l.to_path=? ORDER BY p.path`).all(canonical) as Row[])
      .filter((r) => this.visiblePage(String(r.path)) &&
        (this.db.prepare('SELECT paragraph_id FROM article_links WHERE to_path=? AND from_path=?').all(canonical, r.path) as Row[])
          .some((link) => this.visibleParagraph(Number(link.paragraph_id)))).map(header);
  }

  citingPassages(path: string, limit: number): { path: string; title: string; paragraph: number; text: string }[] {
    const target = this.readHeader(path);
    if (!target) return [];
    const rows = this.db.prepare<[string, number], { path: string; title: string; paragraph: number; text: string }>(`
      SELECT l.from_path AS path, page.title, part.id AS paragraph, part.text
      FROM (SELECT from_path, max(paragraph_id) AS paragraph_id FROM article_links
        WHERE to_path=? GROUP BY from_path ORDER BY paragraph_id DESC LIMIT ?) l
      JOIN article_pages page ON page.path=l.from_path
      JOIN article_paragraphs part ON part.id=l.paragraph_id
      ORDER BY part.id DESC
    `).all(target.path, limit * 4);
    const passages = [];
    const marker = /\[\[([^\[\]|]+)(?:\|([^\[\]]+))?\]\]/gu;
    const display = (text: string) => text.replace(marker, (_, _path, label) => label ?? '関連ページ');
    for (const { text, ...row } of rows) {
      if (!this.visiblePage(row.path)) continue;
      const anchor = [...text.matchAll(marker)].find(match => this.resolvePath(match[1]!) === target.path);
      if (!anchor) continue;
      const before = display(text.slice(0, anchor.index));
      const after = display(text.slice(anchor.index + anchor[0].length));
      passages.push({ ...row, text: before.slice(-85) + (anchor[2] ?? target.title).slice(0, 70) + after.slice(0, 85) });
      if (passages.length >= limit) break;
    }
    return passages;
  }

  hasWindow(id: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM article_windows WHERE id=?').get(id);
  }

  hasPage(path: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM article_pages WHERE path=?').get(this.resolvePath(path));
  }

  applyReviewedLinks(edits: readonly ArticleLinkEdit[]): number {
    const contentOf = (text: string) => text.replace(/\[\[([^\[\]|]+)(?:\|([^\[\]]+))?\]\]/gu,
      (_, path: string, label?: string) => label ?? path);
    return this.db.transaction(() => {
      const load = this.db.prepare<[number], { path: string; text: string }>('SELECT path,text FROM article_paragraphs WHERE id=?');
      const write = this.db.prepare('UPDATE article_paragraphs SET text=?,updated_at=? WHERE id=?');
      const add = this.db.prepare('INSERT OR IGNORE INTO article_links(from_path,to_path,paragraph_id) VALUES(?,?,?)');
      let added = 0;
      const seen = new Set<number>();
      for (const edit of edits) {
        const row = load.get(edit.paragraphId);
        if (seen.has(edit.paragraphId) || row?.path !== edit.path || row.text !== edit.before || !this.visiblePage(edit.path)) {
          fail('The paragraph changed before link review was saved');
        }
        if (contentOf(edit.before) !== contentOf(edit.after)) fail('Link review cannot change article prose');
        const prior = new Set(linksOf(edit.before));
        const targets = new Set(linksOf(edit.after));
        if ([...prior].some(path => !targets.has(path))) fail('Link review cannot remove existing links');
        for (const target of targets) if (!prior.has(target)) {
          if (target === edit.path || !this.visiblePage(target)) fail('Link target is unavailable at publication');
          added += add.run(edit.path, target, edit.paragraphId).changes;
        }
        seen.add(edit.paragraphId);
        write.run(edit.after, Date.now(), edit.paragraphId);
      }
      return added;
    }).immediate();
  }

  validate(raw: unknown, observed: ReadonlyMap<string, ArticleSource>, conversations: readonly ArticleConversation[],
    { scopedPages = false }: ArticleValidationOptions = {}): ArticleDraft {
    const input = record(raw, 'draft');
    fields(input, ['pages', 'skipped'], 'draft');
    const ids = new Set<string>();
    for (const [i, c] of conversations.entries()) {
      if (!c || typeof c.id !== 'string' || !c.id || ids.has(c.id) || !Array.isArray(c.sources)) fail(`conversation[${i}] is invalid or duplicated`);
      ids.add(c.id);
      for (const source of c.sources) if (!source || typeof source.id !== 'string' || !observed.has(source.id)) fail(`conversation[${i}] has an unobserved source`);
    }
    const { pages, cited } = this.validatePages(input.pages, observed, scopedPages);
    const skipped = array(input.skipped, 'skipped', 1000).map((item, i) => {
      const s = record(item, `skipped[${i}]`);
      fields(s, ['id', 'reason'], `skipped[${i}]`);
      const id = str(s.id, `skipped[${i}].id`, 240);
      const reason = str(s.reason, `skipped[${i}].reason`, 2000);
      if (!ids.has(id)) fail(`skipped conversation ${id} is not in this window`);
      return { id, reason };
    });
    const skipIds = new Set(skipped.map((s) => s.id));
    if (skipIds.size !== skipped.length) fail('duplicate skipped conversation');
    const missing: string[] = [];
    const duplicate: string[] = [];
    for (const c of conversations) {
      const covered = c.sources.some((s) => cited.has(s.id));
      if (!covered && !skipIds.has(c.id)) missing.push(c.id);
      if (covered && skipIds.has(c.id)) duplicate.push(c.id);
    }
    if (missing.length || duplicate.length) fail(`conversation coverage must be recorded exactly once. ${[
      missing.length ? `Missing ${missing.join(', ')}: cite an original from each or add its specific reason to skipped.` : '',
      duplicate.length ? `Already cited ${duplicate.join(', ')}: remove these IDs from skipped.` : ''
    ].filter(Boolean).join(' ')}`);
    this.validateLinks(pages, scopedPages, false);
    return { pages, skipped };
  }

  /** Validate draft pages before conversation coverage and forward references are complete. */
  validateStagedPages(raw: unknown, observed: ReadonlyMap<string, ArticleSource>): {
    pages: ArticleDraft['pages']; pendingLinks: string[];
  } {
    const { pages } = this.validatePages(raw, observed, true);
    return { pages, pendingLinks: this.validateLinks(pages, true, true) };
  }

  private validatePages(raw: unknown, observed: ReadonlyMap<string, ArticleSource>, scopedPages: boolean): {
    pages: ArticleDraft['pages']; cited: Set<string>;
  } {
    const paths = new Set<string>();
    const paragraphIds = new Set<number>();
    const cited = new Set<string>();
    const pages = array(raw, 'pages', 100).map((item, i) => {
      const p = record(item, `pages[${i}]`);
      fields(p, ['path', 'title', 'summary', 'aliases', 'paragraphs'], `pages[${i}]`);
      const path = this.resolvePath(pathOf(p.path, `pages[${i}].path`));
      if (path === '~excerpt' || path.startsWith(excerptPrefix)) fail('reserved excerpt path');
      if (paths.has(path)) fail(`duplicate page ${path}`);
      paths.add(path);
      if (scopedPages && this.hasPage(path) && !this.visiblePage(path) && !this.repairablePaths.has(path)) fail(`article page is unavailable ${path}`);
      const title = str(p.title, `pages[${i}].title`, 240);
      if (this.repairablePaths.has(path) && title === '既存の記事') fail(`article ${path} needs a fresh title after source repair`);
      const summary = str(p.summary, `pages[${i}].summary`, 2000, true);
      const aliases = strings(p.aliases, `pages[${i}].aliases`);
      const paragraphs = array(p.paragraphs, `pages[${i}].paragraphs`, 100).map((item, j) => {
        const at = `pages[${i}].paragraphs[${j}]`;
        const para = record(item, at);
        fields(para, ['id', 'text', 'sourceIds', 'subjectIds'], at);
        const text = str(para.text, `${at}.text`, 10000)
          .replace(/\[\[([^\[\]|]+)(?:\|([^\[\]]+))?\]\]/gu, (marker, rawPath: string, label?: string) => {
            const canonical = pathOf(rawPath, 'article link');
            const target = this.resolvePath(canonical);
            return target === canonical ? marker : `[[${target}|${label ?? rawPath}]]`;
          });
        const sourceIds = strings(para.sourceIds, `${at}.sourceIds`, 100);
        if (!sourceIds.length) fail(`${at} needs a source`);
        for (const id of sourceIds) {
          const source = observed.get(id);
          if (!source || source.id !== id || !source.channelId || !source.authorId || !Number.isSafeInteger(source.createdAt) ||
              (source.editedAt !== null && !Number.isSafeInteger(source.editedAt)) || typeof source.authorName !== 'string' ||
              typeof source.content !== 'string') return fail(`${at} has an invalid or unobserved source ${id}`);
          if (scopedPages && this.canReadSource && !cited.has(id) && !this.canReadSource({ ...source,
            digest: createHash('sha256').update(source.content, 'utf8').digest('hex')
          })) fail(`${at} has an invalid or unobserved source ${id}`);
          cited.add(id);
        }
        const subjectIds = para.subjectIds === undefined ? [] : strings(para.subjectIds, `${at}.subjectIds`);
        for (const subject of subjectIds) {
          if (!/^\d{1,20}$/u.test(subject) || !sourceIds.some(id => {
            const original = observed.get(id)!;
            return original.authorId === subject || original.content.includes(`<@${subject}>`) || original.content.includes(`<@!${subject}>`);
          })) fail(`${at}: cite a message by or explicitly mentioning subject ${subject}`);
        }
        const owner = /^people\/(\d{1,20})(?:\/|$)/u.exec(path)?.[1];
        if (owner && !subjectIds.includes(owner)) fail(`${at}: identify the person in this article using subjectIds`);
        let id: number | undefined;
        if (para.id !== undefined) {
          if (!Number.isSafeInteger(para.id) || Number(para.id) < 1 || paragraphIds.has(Number(para.id))) fail(`${at}.id is invalid or duplicated`);
          id = Number(para.id);
          paragraphIds.add(id);
          const current = this.db.prepare('SELECT path FROM article_paragraphs WHERE id=?').get(id) as Row | undefined;
          if (!current || current.path !== path) fail(`${at}.id does not belong to ${path}`);
        }
        return { ...(id === undefined ? {} : { id }), text, sourceIds, ...(subjectIds.length ? { subjectIds } : {}) };
      });
      if (!paragraphs.length && !this.db.prepare('SELECT 1 FROM article_paragraphs WHERE path=?').get(path)) fail(`new page ${path} needs a sourced paragraph`);
      return { path, title, summary, aliases, paragraphs };
    });
    return { pages, cited };
  }

  private validateLinks(pages: ArticleDraft['pages'], scopedPages: boolean, allowPending: boolean): string[] {
    const paths = new Set(pages.map(page => page.path));
    const checked = new Set<string>();
    const pending = new Set<string>();
    for (const page of pages) for (const para of page.paragraphs) for (const link of linksOf(para.text)) {
      if (scopedPages && link === page.path) fail(`article link cannot target its own page ${link}`);
      if (paths.has(link) || checked.has(link)) continue;
      checked.add(link);
      if (this.hasPage(link)) {
        if (scopedPages && !this.visiblePage(link)) fail(`article link is unavailable ${link}`);
      } else if (allowPending) pending.add(link);
      else fail(`unknown article link ${link}`);
    }
    return [...pending];
  }

  publish(windowId: string, raw: unknown, observed: ReadonlyMap<string, ArticleSource>, conversations: readonly ArticleConversation[],
    options?: ArticleValidationOptions): ArticlePublication {
    str(windowId, 'windowId', 240);
    return this.db.transaction(() => {
      const draft = this.validate(raw, observed, conversations, options);
      const inputDigest = digest([draft, conversations.map((c) => [c.id, c.sources.map((s) => s.id)]),
        [...new Set(draft.pages.flatMap((p) => p.paragraphs.flatMap((x) => x.sourceIds)))].sort().map((id) => {
          const s = observed.get(id)!;
          return [s.id, s.channelId, s.authorId, s.authorName, s.createdAt, s.editedAt, s.replyTo, s.content];
        })]);
      const old = this.db.prepare('SELECT input_digest,receipt FROM article_windows WHERE id=?').get(windowId) as Row | undefined;
      if (old) {
        if (old.input_digest !== inputDigest) fail(`window ${windowId} was already published with different input`);
        return JSON.parse(String(old.receipt)) as ArticlePublication;
      }
      const { paragraphs: paragraphCount, links: linkCount } = this.writePages(draft.pages, observed);
      const skipped = draft.skipped.length;
      const receipt: ArticlePublication = { conversations: conversations.length, covered: conversations.length - skipped,
        skipped, pages: draft.pages.length, paragraphs: paragraphCount, links: linkCount };
      const skipIds = new Set(draft.skipped.map((s) => s.id));
      const coverage = { covered: conversations.filter((c) => !skipIds.has(c.id)).map((c) => c.id), skipped: draft.skipped };
      this.db.prepare(`INSERT INTO article_windows(id,conversations,covered,skipped,coverage_json,input_digest,receipt,published_at)
        VALUES(?,?,?,?,?,?,?,?)`).run(windowId, receipt.conversations, receipt.covered, skipped, JSON.stringify(coverage), inputDigest, JSON.stringify(receipt), Date.now());
      return receipt;
    })();
  }

  private writePages(pages: ArticleDraft['pages'], observed: ReadonlyMap<string, ArticleSource>, leading = false) {
    const now = Date.now();
    for (const page of pages) {
      const owner = /^people\/(\d+)$/u.exec(page.path)?.[1];
      // Window-local speaker handles have no meaning in a published title.
      const hasHandle = /(?:^u[1-9]\d*$|[（(]u[1-9]\d*[)）]$)/u.test(page.title);
      const titleSource = owner && hasHandle && page.paragraphs.flatMap(part => part.sourceIds)
        .map(id => observed.get(id)).filter((s): s is ArticleSource => s?.authorId === owner && Boolean(s.authorName.trim()))
        .sort((a, b) => b.createdAt - a.createdAt)[0];
      const title = titleSource ? titleSource.authorName.trim().slice(0, 240) : page.title;
      this.db.prepare(`INSERT INTO article_pages(path,title,summary,aliases,updated_at) VALUES(?,?,?,?,?)
        ON CONFLICT(path) DO UPDATE SET title=excluded.title,summary=excluded.summary,aliases=excluded.aliases,updated_at=excluded.updated_at`)
        .run(page.path, title, page.summary, JSON.stringify(page.aliases), now);
    }
    let paragraphCount = 0;
    const setOrder = leading ? this.db.prepare('UPDATE article_paragraphs SET lead_order=? WHERE id=?') : undefined;
    for (const page of pages) {
      for (const [order, para] of page.paragraphs.entries()) {
        let id = para.id;
        if (id === undefined) id = Number(this.db.prepare('INSERT INTO article_paragraphs(path,text,created_at,updated_at) VALUES(?,?,?,?)')
          .run(page.path, para.text, now, now).lastInsertRowid);
        else this.db.prepare('UPDATE article_paragraphs SET text=?,updated_at=? WHERE id=? AND path=?').run(para.text, now, id, page.path);
        setOrder?.run(order + 1, id);
        this.db.prepare('DELETE FROM article_sources WHERE paragraph_id=?').run(id);
        for (const sourceId of para.sourceIds) {
          const source = observed.get(sourceId)!;
          this.db.prepare(`INSERT INTO article_sources(paragraph_id,message_id,channel_id,author_id,author_name,created_at,edited_at,digest)
            VALUES(?,?,?,?,?,?,?,?)`).run(id, source.id, source.channelId, source.authorId, source.authorName,
            source.createdAt, source.editedAt, createHash('sha256').update(source.content, 'utf8').digest('hex'));
        }
        this.db.prepare('DELETE FROM article_subjects WHERE paragraph_id=?').run(id);
        for (const subject of para.subjectIds ?? []) this.db.prepare('INSERT INTO article_subjects VALUES (?,?)').run(id, subject);
        paragraphCount++;
      }
    }
    let linkCount = 0;
    for (const page of pages) {
      this.db.prepare('DELETE FROM article_links WHERE from_path=?').run(page.path);
      const rows = this.db.prepare('SELECT id,text FROM article_paragraphs WHERE path=?').all(page.path) as Row[];
      for (const row of rows) for (const link of new Set(linksOf(String(row.text)))) {
        this.db.prepare('INSERT INTO article_links(from_path,to_path,paragraph_id) VALUES(?,?,?)').run(page.path, link, row.id);
        linkCount++;
      }
    }
    return { paragraphs: paragraphCount, links: linkCount };
  }

  replaceArticleLead(path: string, title: string, paragraphs: ArticleDraft['pages'][number]['paragraphs'],
    observed: ReadonlyMap<string, ArticleSource>): void {
    this.db.transaction(() => {
      if (this.resolvePath(path) !== path || !paragraphs.length) fail('Invalid parent article');
      const saved = this.db.prepare('SELECT path,title,summary,aliases FROM article_pages WHERE path=?').get(path) as Row | undefined;
      const old = this.db.prepare<[string], number>(`SELECT id FROM article_paragraphs
        WHERE path=? AND lead_order IS NOT NULL ORDER BY lead_order,id`).pluck().all(path);
      const owner = /^people\/(\d{1,20})(?:\/|$)/u.exec(path)?.[1];
      const page = { ...(saved ? header(saved) : { path, title, summary: '', aliases: [] }),
        paragraphs: paragraphs.map((part, i) => ({ ...part, ...(old[i] === undefined ? {} : { id: old[i] }),
          ...(owner ? { subjectIds: [owner] } : {}) })) };
      // Only the new lead is written. Existing article text may have a different source scope.
      for (const paragraph of page.paragraphs) for (const id of paragraph.sourceIds) {
        const source = observed.get(id);
        if (!source || (this.canReadSource && !this.canReadSource({ ...source,
          digest: createHash('sha256').update(source.content).digest('hex') }))) fail('Parent article source is unavailable');
      }
      const { pages } = this.validatePages([page], observed, false);
      this.validateLinks(pages, true, false);
      for (const id of old.slice(paragraphs.length)) {
        this.db.prepare('DELETE FROM article_links WHERE paragraph_id=?').run(id);
        this.db.prepare('DELETE FROM article_subjects WHERE paragraph_id=?').run(id);
        this.db.prepare('DELETE FROM article_sources WHERE paragraph_id=?').run(id);
        this.db.prepare('DELETE FROM article_paragraphs WHERE id=?').run(id);
      }
      this.writePages(pages, observed, true);
    }).immediate();
  }
}
