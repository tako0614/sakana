import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { ArticleSourceScope, ArticleStoredSource } from './recall-index.js';
import { articleBranchTitle, formatOverviewLinks, type ArticleOverviewSection } from './root-overview.js';
import type { ArticleTree } from './store.js';
import type { ArticleSource } from './types.js';

const wikiLink = /\[\[([^\[\]|]+)(?:\|([^\[\]|]+))?\]\]/gu;
type GetSource = (id: string) => ArticleSource | undefined;

export function readArticleLead(db: Database.Database, path: string, canRead: ArticleSourceScope) {
  const rows = db.prepare<[string], { id: number; text: string }>(`SELECT id,text FROM article_paragraphs
    WHERE path=? AND lead_order IS NOT NULL ORDER BY lead_order,id`).all(path);
  const evidence = db.prepare<[number], ArticleStoredSource>(`SELECT message_id AS id,channel_id AS channelId,
    author_id AS authorId,created_at AS createdAt,edited_at AS editedAt,digest FROM article_sources
    WHERE paragraph_id=? ORDER BY message_id`);
  let heading: string | undefined;
  const sections = rows.flatMap(({ id, text }): ArticleOverviewSection[] => {
    const headingLine = /^## ([^\n]+)\n/u.exec(text);
    if (headingLine) { heading = headingLine[1]; text = text.slice(headingLine[0].length); }
    if (text.startsWith('- ')) text = text.slice(2); // Legacy list-style parent paragraphs.
    const withoutFooter = text.replace(/\n(?:\[\[[^\n]+?\]\](?: · )?)+$/u, '');
    const paths = [...new Set([...text.matchAll(wikiLink)].map(match => match[1]!))];
    const links = [...withoutFooter.matchAll(wikiLink)].flatMap(match => match[2]
      ? [{ path: match[1]!, text: match[2] }] : []);
    const prose = withoutFooter
      .replace(wikiLink, (_, path: string, label?: string) => label ?? path.split('/').at(-1)!);
    const sources = evidence.all(id);
    return sources.length && sources.every(canRead) ? [{ text: prose, sources, paths, links,
      ...(heading ? { heading } : {}) }] : [];
  });
  return { sections, revision: createHash('sha256').update(JSON.stringify(rows)).update(JSON.stringify(sections)).digest('hex') };
}

export function writeArticleLead(tree: ArticleTree, path: string, title: string, sections: readonly ArticleOverviewSection[],
  canRead: ArticleSourceScope, getSource: GetSource): void {
  const observed = new Map<string, ArticleSource>();
  let heading: string | undefined;
  const paragraphs = sections.map(section => {
    const group = section.heading;
    const header = group && group !== heading ? `## ${group}\n` : '';
    heading = group;
    const prose = formatOverviewLinks(section, link => {
      const child = tree.resolvePath(link);
      return child !== path && Boolean(tree.readHeader(child));
    }, link => tree.readHeader(link)?.title ?? link.split('/').at(-1) ?? link);
    const sourceIds = section.sources.map(source => {
      const original = getSource(source.id);
      if (!original || !canRead(source)) throw new Error('A parent article source changed');
      observed.set(source.id, original);
      return source.id;
    });
    return { text: header + prose, sourceIds };
  });
  tree.replaceArticleLead(path, title, paragraphs, observed);
}

export function migrateArticleBranchLeads(db: Database.Database, tree: ArticleTree, canRead: ArticleSourceScope, getSource: GetSource): number {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='article_branch_overview'").get()) return 0;
  return db.transaction(() => {
    const rows = db.prepare<[], { path: string; body: string }>('SELECT path,body FROM article_branch_overview ORDER BY length(path) DESC,path').all();
    let migrated = 0;
    for (const { path: previous, body } of rows) {
      const path = tree.resolvePath(previous);
      if (readArticleLead(db, path, canRead).sections.length) continue;
      const sections = (JSON.parse(body) as ArticleOverviewSection[])
        .filter(section => section.sources.length > 0 && section.sources.every(canRead));
      if (!sections.some(section => section.paths?.some(link => tree.resolvePath(link).startsWith(path + '/') && tree.readHeader(link)))) continue;
      writeArticleLead(tree, path, articleBranchTitle(path, path.split('/').at(-1)!), sections, canRead, getSource);
      migrated++;
    }
    db.exec('ALTER TABLE article_branch_overview RENAME TO article_branch_overview_before_native');
    return migrated;
  }).immediate();
}
