import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { articleRedirect } from './organization-store.js';
import type { ArticleSourceScope, ArticleStoredSource } from './recall-index.js';
import type { ArticleSource } from './types.js';

export type ArticleOverviewSection = { text: string; sources: ArticleStoredSource[]; paths?: string[];
  links?: { text: string; path: string }[]; heading?: string };
export const ARTICLE_OVERVIEW_FORMAT = 6;

export function articleOverviewSource({ id, channelId, authorId, createdAt, editedAt, content }: ArticleSource): ArticleStoredSource {
  return { id, channelId, authorId, createdAt, editedAt, digest: createHash('sha256').update(content).digest('hex') };
}

function cleanOverview(text: string): string {
  return text.trim().replace(/\s*[（(]\d+(?:\s*[,、，]\s*\d+)+[）)]\s*$/u, '');
}

export function readArticleOverview(db: Database.Database, canRead: ArticleSourceScope) {
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE name='article_root_overview'").get();
  const hasFormat = table && db.prepare<[], { name: string }>('PRAGMA table_info(article_root_overview)').all()
    .some(column => column.name === 'format');
  const row = table ? db.prepare<[], { body: string; format?: number }>(
    `SELECT body${hasFormat ? ',format' : ''} FROM article_root_overview WHERE id=1`).get() : undefined;
  const stored = row ? JSON.parse(row.body) as ArticleOverviewSection[] : [];
  const readable = (section: ArticleOverviewSection) => section.sources.length > 0 && section.sources.every(canRead);
  const sections = stored.filter(readable).map(section => ({ ...section, text: cleanOverview(section.text) }));
  const paragraphIds = db.prepare<[string], { id: number }>('SELECT id FROM article_paragraphs WHERE path=?');
  const paragraphSources = db.prepare<[number], ArticleStoredSource>(`SELECT message_id AS id,channel_id AS channelId,
    author_id AS authorId,created_at AS createdAt,edited_at AS editedAt,digest
    FROM article_sources WHERE paragraph_id=?`);
  const canLink = (path: string) => {
    const paragraphs = paragraphIds.all(articleRedirect(db, path));
    return paragraphs.length > 0 && paragraphs.every(({ id }) => {
      const sources = paragraphSources.all(id);
      return sources.length > 0 && sources.every(canRead);
    });
  };
  const text = renderArticleOverview(sections, canLink);
  // The full article belongs on the Wiki. Only its sourced opening is injected
  // into the always-on conversation context.
  const lead = row && (row.format ?? 0) >= ARTICLE_OVERVIEW_FORMAT && !stored[0]?.heading
    ? stored[0] && readable(stored[0]) ? cleanOverview(stored[0].text) : ''
    : sections[0]?.text ?? '';
  return { text, lead, sections, revision: createHash('sha256').update(JSON.stringify([sections, text, lead])).digest('hex') };
}

export function formatOverviewLinks(section: Pick<ArticleOverviewSection, 'text' | 'paths' | 'links'>,
  canLink: (path: string) => boolean = () => true,
  labelFor: (path: string) => string = path => path.split('/').at(-1) || path): string {
  const spans = (section.links ?? []).flatMap(link => {
    if (!link.text || !link.path || !canLink(link.path) || /[\[\]|\p{Cc}]/u.test(link.text) ||
      /[\[\]|#?\p{Cc}]/u.test(link.path)) return [];
    const start = section.text.indexOf(link.text);
    return start < 0 ? [] : [{ start, end: start + link.text.length,
      markup: `[[${link.path}|${link.text}]]`, path: link.path }];
  }).sort((a, b) => a.start - b.start || a.end - b.end);
  let text = '';
  let cursor = 0;
  const linked = new Set<string>();
  for (const span of spans) {
    if (span.start < cursor) continue;
    text += section.text.slice(cursor, span.start) + span.markup;
    cursor = span.end;
    linked.add(span.path);
  }
  text += section.text.slice(cursor);
  const legacy = [...new Set(section.paths ?? [])].filter(path => !linked.has(path) && canLink(path))
    .map(path => `[[${path}|${labelFor(path).replace(/[\[\]|\p{Cc}]/gu, ' ').trim()}]]`);
  return text + (legacy.length ? '\n' + legacy.join(' · ') : '');
}

export function renderArticleOverview(sections: readonly Pick<ArticleOverviewSection, 'heading' | 'text' | 'paths' | 'links'>[],
  canLink: (path: string) => boolean = () => true): string {
  let heading: string | undefined;
  return sections.map((section, i) => {
    const group = section.heading;
    const title = group !== heading && group ? `## ${group}\n\n` : '';
    const separator = i === 0 ? '' : '\n\n';
    heading = group;
    return separator + title + formatOverviewLinks(section, canLink);
  }).join('');
}

const branchLabels = new Map(Object.entries({
  people: '人物', projects: 'プロジェクト', technology: '技術',
  culture: '文化・内輪ネタ', conversations: '会話', programming: 'プログラミング',
  security: 'セキュリティ', communities: 'コミュニティ', life: '日常', games: 'ゲーム',
  topics: '話題', creative: '創作', discussions: '議論', events: 'イベント'
}));

export function articleBranchTitle(path: string, fallback: string): string {
  return branchLabels.get(path) ?? fallback;
}

export function writeArticleOverview(db: Database.Database, sections: readonly ArticleOverviewSection[]): void {
  db.exec('CREATE TABLE IF NOT EXISTS article_root_overview (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL, updated_at INTEGER NOT NULL)');
  const columns = db.prepare<[], { name: string }>('PRAGMA table_info(article_root_overview)').all();
  if (!columns.some(column => column.name === 'format')) {
    db.exec('ALTER TABLE article_root_overview ADD COLUMN format INTEGER NOT NULL DEFAULT 1');
  }
  db.prepare(`INSERT INTO article_root_overview(id,body,updated_at,format) VALUES (1,?,?,?)
    ON CONFLICT(id) DO UPDATE SET body=excluded.body,updated_at=excluded.updated_at,format=excluded.format`)
    .run(JSON.stringify(sections), Date.now(), ARTICLE_OVERVIEW_FORMAT);
}
