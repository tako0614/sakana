import type { ArticlePage, ArticlePageHeader } from './types.js';
import type { ArticleTree } from './store.js';

const wikiMarkdownModulePath = '../../../../../worker/src/wiki/markdown.ts';
const { renderMarkdown, scanReferences, wikiTarget } = await import(wikiMarkdownModulePath);

export interface ArticleParagraphHit {
  path: string;
  title: string;
  paragraphId: number;
  text: string;
  sourceIds: string[];
  score: number;
}

export interface ArticleReadView {
  page: ArticlePage;
  paragraphs: { id: number; text: string; sourceIds: string[]; html: string }[];
  backlinks: ArticlePageHeader[];
  html: string;
}

const MAX_QUERY_TERMS = 12;
const MAX_CANDIDATE_PAGES = 60;
const MAX_RECALL_RESULTS = 100;
const JA_SEGMENTER = new Intl.Segmenter('ja', { granularity: 'word' });
const JAPANESE_STOP_WORDS = new Set([
  'の', 'は', 'が', 'を', 'に', 'へ', 'と', 'で', 'も', 'や', 'ね', 'よ', 'って',
  'など', 'する', 'した', 'して', 'どう', 'な', 'っ', 'た', 'です', 'ます', 'という'
]);

function esc(value: unknown): string {
  const escapes: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return String(value ?? '').replace(/[&<>"']/g, (character) => escapes[character] ?? character);
}

function tokensOf(query: string): string[] {
  const normalized = query.normalize('NFC').toLocaleLowerCase();
  const segments = [...JA_SEGMENTER.segment(normalized)]
    .filter((part) => part.isWordLike)
    .map((part) => part.segment)
    .filter((token) => !JAPANESE_STOP_WORDS.has(token)
      && (token.length > 1 || /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(token)));
  const tokens = segments.length ? segments : normalized.match(/[\p{L}\p{N}]+/gu) ?? [];
  return [...new Set(tokens)].slice(0, MAX_QUERY_TERMS);
}

function scoreText(text: string, query: string, tokens: readonly string[]): number {
  const normalized = text.normalize('NFC').toLocaleLowerCase();
  let score = 0;
  if (normalized.includes(query)) score += 4;
  const matches = tokens.filter((token) => normalized.includes(token)).length;
  if (tokens.length) score += 2 * matches / tokens.length;
  if (matches === tokens.length && tokens.length > 1) score += 2;
  return score;
}

function candidatePages(tree: ArticleTree, query: string, tokens: readonly string[], cap: number): ArticlePageHeader[] {
  const byPath = new Map<string, ArticlePageHeader>();
  const add = (pages: ArticlePageHeader[]) => {
    for (const page of pages) {
      if (!byPath.has(page.path) && byPath.size < cap) byPath.set(page.path, page);
    }
  };
  add(tree.search(query, Math.min(100, cap)));
  for (const token of tokens) {
    if (byPath.size >= cap) break;
    add(tree.search(token, Math.min(100, cap - byPath.size)));
  }
  return [...byPath.values()];
}

/**
 * Bounded lexical recall over the canonical, currently readable article tree.
 * Results are paragraph evidence (exact text and original source IDs), scored
 * above title-only matches and never persisted as a secondary index.
 */
export function recallArticleParagraphs(tree: ArticleTree, query: string, options: {
  limit?: number;
  candidatePages?: number;
} = {}): ArticleParagraphHit[] {
  const normalizedQuery = query.normalize('NFC').trim().toLocaleLowerCase();
  const tokens = tokensOf(normalizedQuery);
  if (!normalizedQuery || !tokens.length) return [];
  const resultLimit = Math.max(0, Math.min(MAX_RECALL_RESULTS, Number.isSafeInteger(options.limit) ? options.limit! : 12));
  if (!resultLimit) return [];
  const candidates = Math.max(1, Math.min(MAX_CANDIDATE_PAGES,
    Number.isSafeInteger(options.candidatePages) ? options.candidatePages! : 40));
  const hits: ArticleParagraphHit[] = [];
  for (const header of candidatePages(tree, normalizedQuery, tokens, candidates)) {
    const page = tree.read(header.path);
    if (!page) continue;
    const titleScore = scoreText([page.title, ...page.aliases].join(' '), normalizedQuery, tokens) * 0.35;
    const matching = page.paragraphs.map((paragraph) => ({
      paragraph, score: scoreText(paragraph.text, normalizedQuery, tokens)
    })).filter((item) => item.score > 0);
    if (matching.length) {
      for (const { paragraph, score } of matching) hits.push({
        path: page.path, title: page.title, paragraphId: paragraph.id,
        text: paragraph.text, sourceIds: [...paragraph.sourceIds], score: score + titleScore
      });
    } else if (titleScore > 0 && page.paragraphs[0]) {
      const paragraph = page.paragraphs[0];
      hits.push({ path: page.path, title: page.title, paragraphId: paragraph.id,
        text: paragraph.text, sourceIds: [...paragraph.sourceIds], score: titleScore });
    }
  }
  return hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path) || a.paragraphId - b.paragraphId)
    .slice(0, resultLimit);
}

/** Render a currently readable article page with wiki links resolved only to readable targets. */
export function readArticleView(tree: ArticleTree, path: string): ArticleReadView | null {
  const page = tree.read(path);
  if (!page) return null;
  const references = new Set(page.paragraphs.flatMap((paragraph) => scanReferences(paragraph.text).paths));
  const resolved = new Map<string, ArticlePage>();
  for (const rawPath of references) {
    const target = wikiTarget(rawPath).path;
    if (!target) continue;
    const targetPage = tree.read(target);
    if (targetPage) resolved.set(target, targetPage);
  }
  const renderContext = {
    resolvePath: (targetPath: string) => {
      const target = resolved.get(targetPath);
      return target ? { path: target.path, name: target.title } : null;
    },
    citeNumber: () => null,
    wikiHref: (targetPath: string) => '/wiki/' + targetPath.split('/').map(encodeURIComponent).join('/')
  };
  const paragraphs = page.paragraphs.map((paragraph) => ({
    id: paragraph.id,
    text: paragraph.text,
    sourceIds: [...paragraph.sourceIds],
    html: renderMarkdown(paragraph.text.replace(/\[\[([^\]\n]+?)\]\]/gu, (whole, inside: string) => {
      const target = wikiTarget(inside);
      if (resolved.has(target.path)) return whole;
      return target.label ?? target.path.split('/').at(-1) ?? target.path;
    }), { ...renderContext, idPrefix: 'p' + paragraph.id + '-' }).html.value
  }));
  const backlinks = tree.backlinks(page.path).filter((candidate) => tree.read(candidate.path) !== null);
  const links = [...resolved.values()].map((target) =>
    '<li><a class="wl" href="/wiki/' + target.path.split('/').map(encodeURIComponent).join('/') +
    '">' + esc(target.title) + '</a></li>').join('');
  const backLinksHtml = backlinks.map((source) => '<li><a class="wl" href="/wiki/' +
    source.path.split('/').map(encodeURIComponent).join('/') + '">' + esc(source.title) + '</a></li>').join('');
  const html = '<article data-path="' + esc(page.path) + '"><h1>' + esc(page.title) + '</h1>' +
    (page.summary ? '<p class="summary">' + esc(page.summary) + '</p>' : '') +
    paragraphs.map((paragraph) => '<section data-paragraph-id="' + paragraph.id + '">' + paragraph.html + '</section>').join('') +
    (links ? '<nav class="article-links"><h2>関連ページ</h2><ul>' + links + '</ul></nav>' : '') +
    (backLinksHtml ? '<nav class="article-backlinks"><h2>この記事へのリンク</h2><ul>' + backLinksHtml + '</ul></nav>' : '') +
    '</article>';
  return { page, paragraphs, backlinks, html };
}
