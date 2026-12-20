import { createHash } from 'node:crypto';
import type { ArticlePage } from './types.js';

export interface ArticleLinkCandidate {
  id: number;
  path: string;
  paragraphId: number;
  text: string;
  targetPath: string;
  label: string;
  start: number;
  match: 'name' | 'term';
  sharedSources: number;
  contextMatches: number;
}

export interface ArticleLinkEdit {
  path: string;
  paragraphId: number;
  before: string;
  after: string;
}

type Span = { start: number; end: number };
const MARKUP = /\[\[[^\]\n]+\]\]|\[[^\]\n]*\]\(https?:\/\/[^)]+\)|\x60\x60\x60[\s\S]*?\x60\x60\x60|\x60[^\x60\n]*\x60|(?:https?:\/\/|www\.)[^\s<>()]+/gu;
const WIKI_TARGET = /\[\[([^\]\n]+)\]\]/gu;
const ASCII_WORD = /[A-Za-z0-9_]/;
const words = new Intl.Segmenter('ja', { granularity: 'word' });
const compare = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
type NameEntry = { exact: Set<string>; terms: Set<string> };
type TrieNode = { next: Map<string, TrieNode>; entry?: NameEntry };
const CONTEXT_STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'then', 'than', 'about',
  'into', 'over', 'under', 'have', 'has', 'was', 'were', 'are', 'but', 'not', 'you', 'your',
  'の', 'は', 'が', 'を', 'に', 'へ', 'と', 'で', 'も', 'や', 'する', 'した', 'という']);

function addName(root: TrieNode, name: string, path: string, kind: 'exact' | 'terms'): void {
  let node = root;
  for (let i = 0; i < name.length; i++) {
    const unit = name[i]!;
    let child = node.next.get(unit);
    if (!child) { child = { next: new Map() }; node.next.set(unit, child); }
    node = child;
  }
  node.entry ??= { exact: new Set(), terms: new Set() };
  node.entry[kind].add(path);
}

function distinctiveTerms(text: string): Set<string> {
  return new Set([...words.segment(text)]
    .filter(word => word.isWordLike && word.segment.length >= 2 && /[\p{L}\p{N}]/u.test(word.segment)
      && !CONTEXT_STOP_WORDS.has(word.segment.toLocaleLowerCase()))
    .map(word => word.segment.normalize('NFC').toLocaleLowerCase()));
}

function winningTarget(entry: NameEntry): { path: string; match: 'name' | 'term' } | null {
  if (entry.exact.size) return entry.exact.size === 1 ? { path: [...entry.exact][0]!, match: 'name' } : null;
  return entry.terms.size === 1 ? { path: [...entry.terms][0]!, match: 'term' } : null;
}

function betterMention(a: { start: number; label: string; match: 'name' | 'term' },
  b: { start: number; label: string; match: 'name' | 'term' }): boolean {
  return (a.match === 'name' && b.match !== 'name') ||
    (a.match === b.match && (a.label.length > b.label.length ||
      (a.label.length === b.label.length && a.start < b.start)));
}

function betterCandidate(a: ArticleLinkCandidate, b: ArticleLinkCandidate): boolean {
  if (a.match !== b.match) return a.match === 'name';
  if (a.sharedSources !== b.sharedSources) return a.sharedSources > b.sharedSources;
  if (a.contextMatches !== b.contextMatches) return a.contextMatches > b.contextMatches;
  if (a.label.length !== b.label.length) return a.label.length > b.label.length;
  if (a.path !== b.path) return compare(a.path, b.path) < 0;
  if (a.paragraphId !== b.paragraphId) return a.paragraphId < b.paragraphId;
  return a.start < b.start;
}

function targetOf(value: string): string {
  return (value.split('|', 1)[0] ?? '').trim().replace(/^\/+|\/+$/gu, '').normalize('NFC');
}

function protectedSpans(text: string): Span[] {
  return [...text.matchAll(MARKUP)].map((match) => ({ start: match.index ?? 0, end: (match.index ?? 0) + match[0].length }));
}

function overlaps(span: Span, ranges: readonly Span[]): boolean {
  return ranges.some((range) => span.start < range.end && range.start < span.end);
}

function asciiBoundary(text: string, start: number, end: number, phrase: string): boolean {
  if (!/[A-Za-z0-9]/.test(phrase)) return true;
  return !(start > 0 && ASCII_WORD.test(text[start - 1] ?? ''))
    && !(end < text.length && ASCII_WORD.test(text[end] ?? ''));
}

function candidateId(seed: string, used: Set<number>): number {
  let id = Number.parseInt(createHash('sha256').update(seed).digest('hex').slice(0, 12), 16);
  while (used.has(id)) id = id === 0xFFFFFFFFFFFF ? 1 : id + 1;
  used.add(id);
  return id;
}

/** Propose at most one useful literal anchor for each readable page pair. */
export function proposeArticleLinks(pages: readonly ArticlePage[]): ArticleLinkCandidate[] {
  const root: TrieNode = { next: new Map() };
  const pageSources = new Map<string, Set<string>>();
  const pageTerms = new Map<string, Set<string>>();
  for (const page of pages) {
    pageSources.set(page.path, new Set(page.paragraphs.flatMap(paragraph => paragraph.sourceIds)));
    pageTerms.set(page.path, distinctiveTerms([page.title, page.summary, ...page.aliases,
      ...page.paragraphs.slice(0, 10).map(paragraph => paragraph.text)].join(' ')));
    const labels = new Set([page.title, ...page.aliases].map(value => value.normalize('NFC').trim())
      .filter(value => value.length >= 2));
    const terms = new Set([...words.segment(page.title)]
      .filter(word => word.isWordLike && word.segment.length >= 2 && /[\p{L}\p{N}]/u.test(word.segment)
        && !CONTEXT_STOP_WORDS.has(word.segment.toLocaleLowerCase()))
      .map(word => word.segment.normalize('NFC')));
    for (const [values, kind] of [[labels, 'exact'], [terms, 'terms']] as const) {
      for (const name of values) {
        addName(root, name, page.path, kind);
      }
    }
  }

  const usedIds = new Set<number>();
  const bestPairs = new Map<string, ArticleLinkCandidate>();
  for (const page of pages) {
    const existingTargets = new Set(page.paragraphs.flatMap(item =>
      [...item.text.matchAll(WIKI_TARGET)].map(match => targetOf(match[1] ?? ''))));
    for (const paragraph of page.paragraphs) {
    const text = paragraph.text;
    const protectedRanges = protectedSpans(text);
    const selected = new Map<string, { start: number; label: string; match: 'name' | 'term' }>();
    for (let start = 0; start < text.length; start++) {
      let node = root;
      for (let end = start; end < text.length; end++) {
        const child = node.next.get(text[end]!);
        if (!child) break;
        node = child;
        if (!node.entry) continue;
        const label = text.slice(start, end + 1);
        if (!asciiBoundary(text, start, end + 1, label) || overlaps({ start, end: end + 1 }, protectedRanges)) continue;
        const winner = winningTarget(node.entry);
        if (!winner || winner.path === page.path || existingTargets.has(winner.path)) continue;
        const mention = { start, label, match: winner.match };
        const previous = selected.get(winner.path);
        if (!previous || betterMention(mention, previous)) selected.set(winner.path, mention);
      }
    }
    const sourceTerms = distinctiveTerms(text);
    for (const [targetPath, mention] of selected) {
      const targetTerms = pageTerms.get(targetPath) ?? new Set<string>();
      const anchorTerms = distinctiveTerms(mention.label);
      const contextMatches = [...targetTerms].filter(term => sourceTerms.has(term) && !anchorTerms.has(term)).length;
      const targetSources = pageSources.get(targetPath) ?? new Set<string>();
      const sourceIds = new Set(paragraph.sourceIds);
      const sharedSources = [...sourceIds].filter(id => targetSources.has(id)).length;
      const candidate: ArticleLinkCandidate = { id: 0, path: page.path, paragraphId: paragraph.id, text,
        targetPath, label: mention.label, start: mention.start, match: mention.match, sharedSources, contextMatches };
      const key = JSON.stringify([page.path, targetPath]);
      const current = bestPairs.get(key);
      if (!current || betterCandidate(candidate, current)) bestPairs.set(key, candidate);
    }
  }
  }
  const output = [...bestPairs.values()].sort((a, b) => Number(b.match === 'name') - Number(a.match === 'name')
    || b.sharedSources - a.sharedSources || b.contextMatches - a.contextMatches
    || compare(a.path, b.path) || compare(a.targetPath, b.targetPath) || a.paragraphId - b.paragraphId || a.start - b.start);
  for (const candidate of output) {
    candidate.id = candidateId(JSON.stringify([candidate.path, candidate.paragraphId, candidate.targetPath,
      candidate.start, candidate.label, candidate.match]), usedIds);
  }
  return output;
}

/** Apply only accepted candidate IDs. Replacements are simultaneous by descending span order. */
export function reviewedLinkEdits(candidates: readonly ArticleLinkCandidate[], accepted: readonly number[]): ArticleLinkEdit[] {
  const approved = new Set(accepted);
  const groups = new Map<string, ArticleLinkCandidate[]>();
  for (const candidate of candidates) {
    if (!approved.has(candidate.id) || !Number.isSafeInteger(candidate.start) || candidate.start < 0 ||
        candidate.text.slice(candidate.start, candidate.start + candidate.label.length) !== candidate.label) continue;
    const key = JSON.stringify([candidate.path, candidate.paragraphId, candidate.text]);
    const group = groups.get(key) ?? [];
    group.push(candidate);
    groups.set(key, group);
  }
  const edits: ArticleLinkEdit[] = [];
  for (const group of groups.values()) {
    const before = group[0]!.text;
    const descending = [...group].sort((a, b) => b.start - a.start || b.label.length - a.label.length || compare(a.targetPath, b.targetPath));
    let after = before;
    const acceptedSpans: Span[] = [];
    for (const candidate of descending) {
      const span = { start: candidate.start, end: candidate.start + candidate.label.length };
      if (overlaps(span, acceptedSpans)) continue;
      acceptedSpans.push(span);
      after = after.slice(0, span.start) + '[[' + candidate.targetPath + '|' + candidate.label + ']]' + after.slice(span.end);
    }
    if (after !== before) edits.push({ path: group[0]!.path, paragraphId: group[0]!.paragraphId, before, after });
  }
  return edits.sort((a, b) => compare(a.path, b.path) || a.paragraphId - b.paragraphId);
}
