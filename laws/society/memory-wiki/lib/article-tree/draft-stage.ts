import { createHash } from 'node:crypto';
import { articlePath, type ArticleTree } from './store.js';
import type { ArticleConversation, ArticleDraft, ArticlePage, ArticlePageHeader, ArticleSource } from './types.js';

type ParagraphRef = { id: number; key?: never } | { key: string; id?: never };
type ViewParagraph = ParagraphRef & { text: string; sourceIds: string[]; subjectIds?: string[] };
type DraftPage = ArticlePageHeader & { paragraphs: ViewParagraph[] };
type StagedPage = DraftPage & { base: string | null };
type CandidateParagraph = ParagraphRef & { text: unknown; sourceIds: unknown; subjectIds?: unknown };
type CandidatePage = {
  path: string;
  title: unknown;
  summary: unknown;
  aliases: unknown;
  paragraphs: CandidateParagraph[];
  base: string | null;
};

const fail = (message: string): never => { throw new Error(`ArticleDraftStage: ${message}`); };

export class ArticleEditConflict extends Error {
  readonly code = 'AGENT_CONTEXT_INVALIDATED';
  readonly retryable = true;

  constructor(path: string) {
    super(`ArticleDraftStage: article page changed during editing ${path}`);
  }
}

/** Only the next window in publication order can rebuild a stale draft. */
export async function publishArticleDraft<T, R>(queued: () => Promise<T>, redraft: () => Promise<T>,
  publish: (draft: T) => R, onConflict: () => void): Promise<{ draft: T; receipt: R }> {
  try {
    const draft = await queued();
    return { draft, receipt: publish(draft) };
  } catch (error) {
    if (!(error instanceof ArticleEditConflict)) throw error;
    onConflict();
  }
  const draft = await redraft();
  return { draft, receipt: publish(draft) };
}

function record(raw: unknown, fields: readonly string[], at: string): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail(`${at} must be an object`);
  for (const key of Object.keys(raw)) if (!fields.includes(key)) fail(`${at}.${key} is unknown`);
  return raw as Record<string, unknown>;
}

function array(raw: unknown, maximum: number, at: string): unknown[] {
  if (!Array.isArray(raw) || raw.length > maximum) return fail(`${at} must be an array of at most ${maximum} items`);
  return raw;
}

function paragraphId(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1) return fail('paragraph id must be a positive integer');
  return raw;
}

function paragraphRef(paragraph: ParagraphRef): ParagraphRef {
  return paragraph.id === undefined ? { key: paragraph.key } : { id: paragraph.id };
}

function compileLinks(rawText: unknown, rawLinks: unknown): string {
  if (typeof rawText !== 'string' || !rawText.trim() || rawText.length > 10_000) return fail('paragraph text must have 1 to 10000 characters');
  if (/\[\[|\]\]/u.test(rawText)) fail('paragraph text must be plain prose; use links to add article references');
  if (rawLinks === undefined) return rawText;
  const spans = array(rawLinks, 20, 'links').map((rawLink, i) => {
    const link = record(rawLink, ['text', 'path'], `links[${i}]`);
    const label = link.text;
    if (typeof label !== 'string' || !label || label.length > 240 || label.trim() !== label || /[\[\]|\p{Cc}\u2028\u2029]/u.test(label)) {
      return fail(`links[${i}].text must be a single exact display span without brackets or pipes`);
    }
    const start = rawText.indexOf(label);
    if (start < 0) fail(`links[${i}].text is absent from the paragraph`);
    const end = start + label.length;
    if (rawText[start - 1] === '[' || rawText[end] === ']') fail(`links[${i}].text touches a wiki link delimiter`);
    const path = articlePath(link.path, `links[${i}].path`);
    return { start, end, markup: `[[${path}|${label}]]` };
  }).sort((a, b) => a.start - b.start);
  let text = '';
  let cursor = 0;
  for (const { start, end, markup } of spans) {
    if (start < cursor) fail('link spans must not overlap');
    text += rawText.slice(cursor, start) + markup;
    cursor = end;
  }
  return text + rawText.slice(cursor);
}

const WIKI_LINK = /\[\[([^\[\]|]+)\|([^\[\]|]+)\]\]/gu;

function checkpointText(text: unknown): string {
  if (typeof text !== 'string') return fail('invalid checkpoint paragraph text');
  const links: { text: string; path: string }[] = [];
  const prose = text.replace(WIKI_LINK, (_match, path: string, label: string) => {
    links.push({ text: label, path });
    return label;
  });
  if (compileLinks(prose, links) !== text) fail('invalid checkpoint paragraph links');
  return text;
}

function draftPages(pages: readonly CandidatePage[], unresolved?: ReadonlySet<string>): unknown {
  return pages.map(({ base: _base, paragraphs, ...header }) => ({ ...header,
    paragraphs: paragraphs.map(({ key: _key, ...paragraph }) => {
      if (unresolved?.size && typeof paragraph.text === 'string') {
        return { ...paragraph, text: paragraph.text.replace(WIKI_LINK,
          (markup, path: string, label: string) => unresolved.has(path) ? label : markup) };
      }
      return paragraph;
    }) }));
}

function baseOf(page: ArticlePage | null): string | null {
  return page === null ? null : createHash('sha256').update(JSON.stringify(page)).digest('hex');
}

/** Window-local editor state. Only the complete draft goes to ArticleTree.publish. */
export class ArticleDraftStage {
  private pages = new Map<string, StagedPage>();
  private pendingLinks: string[] = [];

  constructor(private readonly tree: ArticleTree, private readonly observed: ReadonlyMap<string, ArticleSource>,
    private readonly conversations: readonly ArticleConversation[], private readonly appendRebase = false) {}

  edit(raw: unknown): { path: string; paragraphs: ParagraphRef[]; pendingLinks: string[] } {
    const edit = record(raw, ['path', 'title', 'summary', 'aliases', 'paragraphs'], 'edit');
    const path = this.tree.resolvePath(articlePath(edit.path, 'edit.path'));
    const current = this.tree.read(path);
    const previous = this.pages.get(path);
    const base = baseOf(current);
    if (!current && this.tree.hasPage(path)) fail(`article page is unavailable ${path}`);
    if (previous && previous.base !== base) throw new ArticleEditConflict(path);
    const edits = edit.paragraphs === undefined ? [] : array(edit.paragraphs, 8, 'edit.paragraphs');
    if (!edits.length && edit.title === undefined && edit.summary === undefined && edit.aliases === undefined) {
      fail('edit needs metadata or paragraph changes');
    }
    const paragraphs: CandidateParagraph[] = [...(previous?.paragraphs ?? [])];
    let nextKey = paragraphs.filter(paragraph => paragraph.key !== undefined).length + 1;
    const seen = new Set<string | number>();
    const updated = edits.map((rawParagraph, i) => {
      const paragraph = record(rawParagraph, ['id', 'key', 'text', 'sourceIds', 'subjectIds', 'links'], `edit.paragraphs[${i}]`);
      let ref: ParagraphRef;
      if (paragraph.id !== undefined) {
        if (paragraph.key !== undefined) fail('use one paragraph id or key');
        ref = { id: paragraphId(paragraph.id) };
      } else if (paragraph.key === undefined) ref = { key: `p${nextKey++}` };
      else {
        if (typeof paragraph.key !== 'string' || !previous?.paragraphs.some(p => p.key === paragraph.key)) {
          return fail('paragraph key does not belong to this staged page');
        }
        ref = { key: paragraph.key };
      }
      const identifier = ref.id ?? ref.key;
      if (seen.has(identifier)) fail('duplicate paragraph in edit');
      seen.add(identifier);
      const replacement = { ...ref, text: compileLinks(paragraph.text, paragraph.links), sourceIds: paragraph.sourceIds, subjectIds: paragraph.subjectIds };
      const index = paragraphs.findIndex(item => (item.id ?? item.key) === identifier);
      if (index < 0) paragraphs.push(replacement);
      else paragraphs[index] = replacement;
      return ref;
    });
    const header = previous ?? current;
    const candidate: CandidatePage = {
      path, base, paragraphs,
      title: edit.title === undefined ? header?.title : edit.title,
      summary: edit.summary === undefined ? header?.summary ?? '' : edit.summary,
      aliases: edit.aliases === undefined ? header?.aliases ?? [] : edit.aliases
    };
    const pages = new Map<string, CandidatePage>(this.pages);
    pages.set(path, candidate);
    this.setPages([...pages.values()]);
    return { path, paragraphs: updated, pendingLinks: [...this.pendingLinks] };
  }

  read(rawPath: string): DraftPage | null {
    const path = this.tree.resolvePath(articlePath(rawPath, 'path'));
    const staged = this.pages.get(path);
    const current = this.tree.read(path);
    if (!staged) return current;
    if (!current && this.tree.hasPage(path)) return null;
    const changed = new Map(staged.paragraphs.flatMap(paragraph => paragraph.id === undefined ? [] : [[paragraph.id, paragraph] as const]));
    const paragraphs: ViewParagraph[] = (current?.paragraphs ?? []).map(paragraph => changed.get(paragraph.id) ?? paragraph);
    paragraphs.push(...staged.paragraphs.filter(paragraph => paragraph.key !== undefined));
    const { title, summary, aliases } = staged;
    return structuredClone({ path, title, summary, aliases, paragraphs });
  }

  headers(): ArticlePageHeader[] {
    return [...this.pages.values()].map(({ path, title, summary, aliases }) => ({ path, title, summary, aliases: [...aliases] }));
  }

  citedSources(): Set<string> {
    return new Set([...this.pages.values()].flatMap(page => page.paragraphs.flatMap(p => p.sourceIds)));
  }

  coverage(): { covered: string[]; missing: string[]; pendingLinks: string[] } {
    const cited = this.citedSources();
    const covered: string[] = [];
    const missing: string[] = [];
    for (const conversation of this.conversations) {
      (conversation.sources.some(source => cited.has(source.id)) ? covered : missing).push(conversation.id);
    }
    return { covered, missing, pendingLinks: [...this.pendingLinks] };
  }

  finish(skipped: unknown): ArticleDraft {
    const pages = this.currentPages([...this.pages.values()]);
    // Forward links can resolve during drafting. At completion, keep the visible words of any
    // unresolved reference and publish the sourced prose without a dangling Wiki link.
    const unresolved = new Set(this.pendingLinks.filter(path => !this.tree.hasPage(path)));
    return this.tree.validate({ pages: draftPages(pages, unresolved), skipped }, this.observed, this.conversations, { scopedPages: true });
  }

  assertCurrent(): void {
    this.currentPages([...this.pages.values()]);
  }

  checkpoint(): unknown {
    return { version: 1, pages: structuredClone([...this.pages.values()]) };
  }

  restore(raw: unknown): void {
    const checkpoint = record(raw, ['version', 'pages'], 'checkpoint');
    if (checkpoint.version !== 1) fail('invalid checkpoint version');
    const pages = array(checkpoint.pages, 100, 'checkpoint.pages').map((rawPage): CandidatePage => {
      const page = record(rawPage, ['path', 'title', 'summary', 'aliases', 'base', 'paragraphs'], 'checkpoint page');
      const path = articlePath(page.path, 'checkpoint page path');
      const base = page.base;
      if (path !== page.path || (base !== null && (typeof base !== 'string' || !/^[0-9a-f]{64}$/u.test(base)))) {
        return fail('invalid checkpoint page base');
      }
      let nextKey = 1;
      const paragraphs = array(page.paragraphs, 100, 'checkpoint paragraphs').map((rawParagraph): CandidateParagraph => {
        const paragraph = record(rawParagraph, ['id', 'key', 'text', 'sourceIds', 'subjectIds'], 'checkpoint paragraph');
        const { id, key, sourceIds, subjectIds } = paragraph;
        const text = checkpointText(paragraph.text);
        if (id !== undefined && key === undefined) return { id: paragraphId(id), text, sourceIds, subjectIds };
        if (id === undefined && typeof key === 'string' && key === `p${nextKey++}`) return { key, text, sourceIds, subjectIds };
        return fail('invalid checkpoint paragraph reference');
      });
      return { path, base, title: page.title, summary: page.summary, aliases: page.aliases, paragraphs };
    });
    this.setPages(this.currentPages(pages));
  }

  private currentPages(pages: readonly CandidatePage[]): CandidatePage[] {
    return pages.map(page => {
      const { path, base } = page;
      if (this.tree.resolvePath(path) !== path) throw new ArticleEditConflict(path);
      const current = this.tree.read(path);
      if (!current && this.tree.hasPage(path)) fail(`article page is unavailable ${path}`);
      const revision = baseOf(current);
      if (revision === base) return page;
      if (base === null || !this.appendRebase || !current || !page.paragraphs.length || page.paragraphs.some(p => p.id !== undefined)) {
        throw new ArticleEditConflict(path);
      }
      // Keep committed metadata and add aliases from the concurrent draft. Its
      // new paragraphs still carry their own original sources and subject IDs.
      const aliases = [...new Set([...current.aliases, ...array(page.aliases, 100, 'draft aliases'), page.title])]
        .filter(alias => alias !== current.title).slice(0, 100);
      return { ...page, base: revision, title: current.title, summary: current.summary || page.summary, aliases };
    });
  }

  private setPages(candidates: CandidatePage[]): void {
    const { pages, pendingLinks } = this.tree.validateStagedPages(draftPages(candidates), this.observed);
    this.pages = new Map(pages.map((page, i) => {
      const candidate = candidates[i]!;
      const paragraphs = page.paragraphs.map(({ text, sourceIds, subjectIds }, j) => ({ ...paragraphRef(candidate.paragraphs[j]!), text, sourceIds, subjectIds }));
      return [page.path, { ...page, paragraphs, base: candidate.base }];
    }));
    this.pendingLinks = pendingLinks;
  }
}
