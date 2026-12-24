import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { articlePath, type ArticleTree } from './store.js';
import type { ArticlePage } from './types.js';

export type ArticleOrganizationOperation = {
  kind: 'move' | 'merge' | 'introduce' | 'rename';
  from: string;
  to: string;
  fromRevision: string;
  toRevision?: string;
  title?: string;
  /** Short introduction composed from the single original article paragraph. */
  opening?: string;
};

export type OrganizationArticle = {
  page: ArticlePage;
  revision: string;
  related: string[];
  hasChildren: boolean;
};

export const stablePersonPage = (path: string): boolean => /^people\/\d+(?:\/|$)/u.test(path);

export function articleRedirect(db: Database.Database, path: string): string {
  if (!path || !db.prepare("SELECT 1 FROM sqlite_master WHERE name='article_path_redirects'").get()) return path;
  return db.prepare<[string], { target: string }>('SELECT target FROM article_path_redirects WHERE path=?')
    .get(path)?.target ?? path;
}

const linkMarker = /\[\[([^\[\]|]+)(?:\|([^\[\]]+))?\]\]/gu;
const revisionOf = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Organization changes paths and link markup while preserving paragraph IDs and sources. */
export class ArticleOrganization {
  constructor(private readonly db: Database.Database, private readonly tree: ArticleTree) {}

  private scope(path: string): string[] {
    return this.db.prepare<[string], { channel_id: string }>(`SELECT DISTINCT s.channel_id FROM article_sources s
      JOIN article_paragraphs p ON p.id=s.paragraph_id WHERE p.path=? ORDER BY s.channel_id`)
      .all(path).map(row => row.channel_id);
  }

  inspect(path: string): OrganizationArticle | null {
    const page = this.tree.read(path);
    if (!page || page.path !== path) return null;
    const evidence = this.db.prepare(`SELECT s.* FROM article_sources s JOIN article_paragraphs p ON p.id=s.paragraph_id
      WHERE p.path=? ORDER BY s.paragraph_id,s.message_id`).all(path);
    const related = this.db.prepare<[string, string], { path: string }>(`SELECT to_path AS path FROM article_links WHERE from_path=?
      UNION SELECT from_path AS path FROM article_links WHERE to_path=? ORDER BY path`).all(path, path).map(row => row.path);
    return { page, revision: revisionOf([page, evidence]), related,
      hasChildren: this.tree.listChildren(path).length > 0 };
  }

  snapshot(): OrganizationArticle[] {
    return this.db.transaction(() => this.db.prepare<[], { path: string }>('SELECT path FROM article_pages ORDER BY path')
      .all().flatMap(({ path }) => this.inspect(path) ?? []))();
  }

  apply(operation: ArticleOrganizationOperation): boolean {
    const from = articlePath(operation.from, 'from');
    const to = articlePath(operation.to, 'to');
    if ((from === to && operation.kind !== 'rename') || (from !== to && operation.kind === 'rename') ||
        to.startsWith(from + '/') || from.startsWith(to + '/')) return false;
    if (operation.title !== undefined && (!['move', 'rename'].includes(operation.kind) || !operation.title.trim() ||
        operation.title.length > 240 || /[\r\n]/u.test(operation.title))) return false;
    return this.db.transaction(() => {
      const source = this.inspect(from);
      if (!source || source.revision !== operation.fromRevision || source.hasChildren) return false;
      // A title-only repair leaves the article's path, evidence, and link graph untouched.
      if (operation.kind === 'rename') {
        if (operation.title === undefined || stablePersonPage(from) || !this.tree.readHeader(from)) return false;
        const aliases = [...new Set([source.page.title, ...source.page.aliases])]
          .filter(alias => alias !== operation.title).slice(0, 100);
        this.db.prepare('UPDATE article_pages SET title=?,aliases=?,updated_at=? WHERE path=?')
          .run(operation.title, JSON.stringify(aliases), Date.now(), from);
        return true;
      }
      this.db.exec(`CREATE TABLE IF NOT EXISTS article_path_redirects (
        path TEXT PRIMARY KEY, target TEXT NOT NULL REFERENCES article_pages(path)
      )`);
      if (articleRedirect(this.db, to) !== to) return false;
      const target = this.inspect(to);
      // Person articles are addressed by immutable Discord identity in the editor and recall.
      if (stablePersonPage(from) || stablePersonPage(to)) return false;
      if (operation.kind === 'merge') {
        if (!target || target.revision !== operation.toRevision ||
            JSON.stringify(this.scope(from)) !== JSON.stringify(this.scope(to))) return false;
      } else if (this.tree.hasPage(to) || operation.kind !== 'move') {
        return false;
      }
      if (target) {
        const aliases = [...new Set([...target.page.aliases, source.page.title, ...source.page.aliases])]
          .filter(alias => alias !== target.page.title).slice(0, 100);
        this.db.prepare('UPDATE article_pages SET aliases=?,updated_at=? WHERE path=?')
          .run(JSON.stringify(aliases), Date.now(), to);
      } else {
        this.db.prepare(`INSERT INTO article_pages(path,title,summary,aliases,updated_at)
          VALUES (?,?,?,?,?)`).run(to, operation.title ?? source.page.title, source.page.summary,
            JSON.stringify(operation.title ? [...new Set([source.page.title, ...source.page.aliases])]
              .filter(alias => alias !== operation.title).slice(0, 100) : source.page.aliases), Date.now());
      }
      const affected = this.db.prepare<[string, string], { id: number; path: string; text: string }>(`SELECT id,path,text FROM article_paragraphs
        WHERE path=? OR id IN (SELECT paragraph_id FROM article_links WHERE to_path=?)`).all(from, from);
      const update = this.db.prepare(`UPDATE article_paragraphs SET path=?,text=?,updated_at=?,
        lead_order=CASE WHEN ? THEN NULL ELSE lead_order END WHERE id=?`);
      const clear = this.db.prepare('DELETE FROM article_links WHERE paragraph_id=?');
      const add = this.db.prepare('INSERT INTO article_links(from_path,to_path,paragraph_id) VALUES(?,?,?)');
      for (const row of affected) {
        const path = row.path === from ? to : row.path;
        const targets = new Set<string>();
        const text = row.text.replace(linkMarker, (marker, targetPath: string, label?: string) => {
          const oldTarget = articlePath(targetPath, 'link');
          const next = oldTarget === from ? to : oldTarget;
          // Preserve the rendered words when a merge removes a self-link.
          if (next === path) return label ?? targetPath;
          targets.add(next);
          return next === oldTarget ? marker : `[[${next}|${label ?? targetPath}]]`;
        });
        clear.run(row.id);
        update.run(path, text, Date.now(), operation.kind === 'merge' && row.path === from ? 1 : 0, row.id);
        for (const targetPath of targets) add.run(path, targetPath, row.id);
      }
      if (operation.kind === 'move') {
        this.db.prepare(`INSERT OR IGNORE INTO article_hierarchy(path,parent_path)
          SELECT ?,parent_path FROM article_hierarchy WHERE path=?`).run(to, from);
      }
      this.db.prepare('UPDATE article_hierarchy SET parent_path=? WHERE parent_path=?').run(to, from);
      this.db.prepare('UPDATE article_path_redirects SET target=? WHERE target=?').run(to, from);
      this.db.prepare('INSERT INTO article_path_redirects(path,target) VALUES(?,?)').run(from, to);
      this.db.prepare('DELETE FROM article_pages WHERE path=?').run(from);
      return true;
    }).immediate();
  }
}
