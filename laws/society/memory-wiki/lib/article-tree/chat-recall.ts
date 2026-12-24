import { createHash } from 'node:crypto';
import { db as archiveDb } from '../../../archive/lib/db.js';
import type { ToolDefinition } from '../../../shared/ai/types.js';
import { articleRecallConfigured } from './config.js';
import { excerptId } from './excerpt.js';
import {
  ArticleRecallIndex, type ArticleRecallParagraph, type ArticleRecallRef, type ArticleRecallStrategy, type ArticleSourceScope
} from './recall-index.js';
import { articleBranchTitle } from './root-overview.js';
import { selectArticleMemories } from './jev.js';
import { prepareRecallConversation, type ArticleRecallConversation } from './recall-conversation.js';
import type { ArticleSource } from './types.js';

export type { ArticleRecallConversation, ArticleRecallPerson, ArticleRecallTurn } from './recall-conversation.js';
export { articleRecallConfigured } from './config.js';

const DEEP_CANDIDATES = 255;
const FALLBACK_CANDIDATES = 2;
const MAX_LOOKUPS = 12;
const AUTO_CHARS = 3600;
const TOOL_CHARS = 5900;
const ROOT_FALLBACK = '> このWikiは、サーバーで話された出来事と、その背景や続報を整理した記憶です。必要な話だけ目次から辿れます。';
const PROMPT_WIKI_LINK = /\[\[([^\[\]|]+)(?:\|([^\[\]]+))?\]\]/gu;
const HISTORY_SEEDS = 24;
const HISTORY_SOURCES = 24;
const HISTORY_IDS = 64;

type ArticleReadIndex = Pick<ArticleRecallIndex, 'ranked' | 'read' | 'current'>
  & Partial<Pick<ArticleRecallIndex, 'children' | 'related' | 'rankedRelated' | 'bySources'>>
  & { overview?: (scope: ArticleSourceScope) => { text: string; lead?: string; revision: string } };
type DirectoryItem = { path: string; title: string };
type Trace = { status: string; embedMs: number; searchMs: number; candidates: number; selected: number };
type ChatRecallOptions = {
  guildId: string;
  canReadChannel: (id: string) => boolean;
  cite: (source: ArticleSource) => number | null;
  strategy?: ArticleRecallStrategy;
};
type RecallInput = {
  conversation: ArticleRecallConversation; thought?: string; localThought?: string; readTarget?: string | null;
  onTrace?: (trace: Trace) => void;
};
type ArticleMemoryArgs = { path?: unknown; query?: unknown; paragraph?: unknown };
type SearchResult = { hits: ArticleRecallParagraph[]; fallback: boolean; trace: Trace };

export interface ArticleChatRecall {
  root(): string;
  auto(input: RecallInput): Promise<{ text: string; sourceIds: string[] } | null>;
  tool(args: ArticleMemoryArgs, conversation?: ArticleRecallConversation, onQueryMiss?: (query: string) => Promise<string>): Promise<string>;
  citation(path: string): { path: string; label: string } | null;
  checkpoint(): unknown;
  restore(host: unknown): void;
  assertCurrent(): void;
}

export const articleMemoryToolDefinition: ToolDefinition = {
  type: 'function',
  function: {
    name: 'memory',
    description: 'サーバーのWikiを読む。path は記事やリンクに出たパス (空なら根)。query は全体を検索する語句。path も指定するとその記事と直接関連する記事を優先し、全体からも探す。paragraph は記事の既知の段落番号。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '聞きたい過去の話を具体的に' },
        path: { type: 'string', description: '目次やリンクに出た記事のパス' },
        paragraph: { type: 'integer', description: 'path 内の特定の段落番号' }
      },
      additionalProperties: false
    }
  }
};

type RecallSource = ArticleSource & { mentionedIds?: readonly string[] };
const sourceColumns = `message_id AS id, channel_id AS channelId, author_id AS authorId,
  coalesce(author_name,'') AS authorName, created_at AS createdAt, edited_at AS editedAt,
  reply_to AS replyTo, coalesce(content,'') AS content`;
const liveSource = 'FROM messages WHERE guild_id=? AND message_id=? AND deleted=0 AND is_bot=0';
const sourceStatement = archiveDb.prepare<[string, string], ArticleSource>(`SELECT ${sourceColumns} ${liveSource}`);
const participantSourceStatement = archiveDb.prepare<[string, string], ArticleSource & { mentionsJson: string }>(`
  SELECT ${sourceColumns}, (SELECT json_group_array(user_id) FROM message_mentions
    WHERE message_mentions.message_id=messages.message_id) AS mentionsJson ${liveSource}`);
const repliesStatement = archiveDb.prepare<[string, string], ArticleSource>(`SELECT ${sourceColumns}
  FROM messages WHERE guild_id=? AND reply_to=? AND deleted=0 AND is_bot=0 ORDER BY created_at LIMIT 8`);

let index: { path: string; value: ArticleRecallIndex } | undefined;
let loggedFailure: string | undefined;

function articleIndex(guildId: string): ArticleRecallIndex | null {
  if (!articleRecallConfigured(guildId)) return null;
  const path = process.env.MEMORY_ARTICLE_TREE_DB_PATH!.trim();
  if (index?.path !== path) {
    try {
      const value = new ArticleRecallIndex(path);
      index?.value.close();
      index = { path, value };
      loggedFailure = undefined;
    } catch {
      if (loggedFailure !== path) console.warn('Article memory: could not open the configured article database');
      loggedFailure = path;
      return null;
    }
  }
  return index.value;
}

export function warmArticleRecall(guildId: string): void {
  articleIndex(guildId)?.warm();
}

export function createArticleChatRecall(options: ChatRecallOptions): ArticleChatRecall | null {
  const backend = articleIndex(options.guildId);
  if (!backend) return null;
  backend.warm();
  return createArticleRecallSession(backend, {
    ...options, strategy: options.strategy ?? 'current', getReplies: id => repliesStatement.all(options.guildId, id),
    getSource: (id, includeMentions) => {
      if (!includeMentions) return sourceStatement.get(options.guildId, id);
      const row = participantSourceStatement.get(options.guildId, id);
      if (!row) return undefined;
      const { mentionsJson, ...source } = row;
      return { ...source, mentionedIds: JSON.parse(mentionsJson) as string[] };
    }
  });
}

function clean(value: unknown, max: number): string {
  return max > 0 && typeof value === 'string' ? value.trim().slice(0, max).replace(/[\uD800-\uDBFF]$/u, '') : '';
}

function invalidated(): Error {
  return Object.assign(new Error('Article memory changed during this reply'), {
    code: 'AGENT_CONTEXT_INVALIDATED', retryable: false
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function createArticleRecallSession(backend: ArticleReadIndex, {
  canReadChannel, cite, getSource, getReplies = () => [], select = selectArticleMemories, strategy = 'current'
}: Pick<ChatRecallOptions, 'canReadChannel' | 'cite'> & {
  getSource: (id: string, includeMentions?: boolean) => RecallSource | undefined;
  getReplies?: (id: string) => readonly RecallSource[];
  select?: typeof selectArticleMemories;
  strategy?: ArticleRecallStrategy;
}): ArticleChatRecall {
  const lookups = new Map<string, Promise<SearchResult>>();
  const delivered = new Map<number, ArticleRecallRef>();
  const directories = new Map<string, Map<string, string>>();
  let rootResult: string | undefined;
  let overviewRevision: string | undefined;
  let localClue = '';

  // A snapshot is local to one synchronous read/check. Rebuild it after
  // network awaits and before every model/Discord delivery.
  function evidence(includeMentions = false) {
    const sources = new Map<string, { row: RecallSource; digest: string } | null>();
    const channels = new Map<string, boolean>();
    const scope: ArticleSourceScope = (expected) => {
      if (!channels.has(expected.channelId)) channels.set(expected.channelId, canReadChannel(expected.channelId));
      if (!channels.get(expected.channelId)) return false;
      if (!sources.has(expected.id)) {
        const row = getSource(expected.id, includeMentions);
        sources.set(expected.id, row ? {
          row, digest: createHash('sha256').update(row.content).digest('hex')
        } : null);
      }
      const found = sources.get(expected.id);
      return Boolean(found && found.row.channelId === expected.channelId && found.row.authorId === expected.authorId
        && found.row.createdAt === expected.createdAt && found.row.editedAt === expected.editedAt && found.digest === expected.digest);
    };
    return { scope, source: (id: string) => sources.get(id)?.row,
      mentionsOf: (id: string) => sources.get(id)?.row.mentionedIds ?? [] };
  }

  function remember(hit: ArticleRecallRef): void {
    const previous = delivered.get(hit.paragraphId);
    if (previous && (previous.path !== hit.path || previous.revision !== hit.revision)) throw invalidated();
    delivered.set(hit.paragraphId, { path: hit.path, paragraphId: hit.paragraphId, revision: hit.revision });
  }

  function directory(path: string, limit: number): DirectoryItem[] {
    const items = navigation(path, evidence().scope).slice(0, limit);
    if (!items.length) return items;
    const seen = directories.get(path) ?? new Map<string, string>();
    for (const item of items) {
      const prior = seen.get(item.path);
      if (prior !== undefined && prior !== item.title) throw invalidated();
      seen.set(item.path, item.title);
    }
    directories.set(path, seen);
    return items;
  }

  function directoryLines(items: DirectoryItem[]): string[] {
    return items.map(({ path, title }) => `- ${clean(articleBranchTitle(path, title), 70)} — ${path}`);
  }

  function navigation(path: string, scope: ArticleSourceScope): DirectoryItem[] {
    return backend.related?.(path, scope, 24) ?? backend.children?.(path, scope) ?? [];
  }

  async function retrieve(topic: string, conversation: ReturnType<typeof prepareRecallConversation>, limit: number,
      localHint: string, preferredPath: string): Promise<SearchResult> {
    const started = performance.now();
    let embedMs = 0;
    let candidates: ArticleRecallParagraph[];
    try {
      const { ids, recent } = conversation;
      const snapshot = evidence(ids.length > 0);
      const linked = strategy === 'rrf-links' || strategy === 'rrf-history-links';
      const directLimit = linked ? Math.max(1, limit - Math.ceil(limit / 3)) : limit;
      const ranking = strategy === 'current' ? 'current' : 'rrf';
      const query = [...recent.map(line => clean(line, 260)), topic, localHint].filter(Boolean).join('\n');
      const participants = ids.length ? { ids, mentionsOf: snapshot.mentionsOf } : undefined;
      candidates = preferredPath && backend.rankedRelated
        ? await backend.rankedRelated(query, directLimit, snapshot.scope, ms => { embedMs += ms; },
          participants, preferredPath, ranking)
        : await backend.ranked(query, directLimit, snapshot.scope, ms => { embedMs += ms; },
          participants, '', ranking);
    } catch {
      return {
        hits: [], fallback: false,
        trace: { status: 'index_error', embedMs, searchMs: Math.max(0, performance.now() - started - embedMs), candidates: 0, selected: 0 }
      };
    }
    const empty = (status: string): SearchResult => ({
      hits: [], fallback: false,
      trace: { status, embedMs, searchMs: Math.max(0, performance.now() - started - embedMs), candidates: candidates.length, selected: 0 }
    });
    if (!candidates.length) return empty('empty');
    if (strategy === 'rrf-links' || strategy === 'rrf-history-links') {
      const scoped = evidence().scope;
      const expanded: ArticleRecallParagraph[] = [];
      const seen = new Set(candidates.map(hit => `${hit.path}\0${hit.paragraphId}`));
      const targetPaths = new Set<string>();
      try {
        if (strategy === 'rrf-history-links' && backend.bySources) {
          const routes = new Map<string, { seed: ArticleRecallParagraph; sourceId: string;
            kind: 'shared' | 'parent' | 'reply' }>();
          const inspected = new Set<string>();
          const add = (id: string, seed: ArticleRecallParagraph, sourceId: string,
              kind: 'shared' | 'parent' | 'reply') => {
            if (id && routes.size < HISTORY_IDS && !routes.has(id)) routes.set(id, { seed, sourceId, kind });
          };
          for (const seed of candidates.slice(0, HISTORY_SEEDS)) {
            const checked = evidence();
            if (!backend.current([seed], checked.scope)) continue;
            for (const sourceId of seed.sourceIds) {
              if (inspected.has(sourceId)) continue;
              if (inspected.size >= HISTORY_SOURCES) break;
              inspected.add(sourceId);
              const source = checked.source(sourceId);
              if (!source) continue;
              add(sourceId, seed, sourceId, 'shared');
              if (source.replyTo) {
                const parent = getSource(source.replyTo);
                if (parent?.id === source.replyTo && canReadChannel(parent.channelId)) {
                  add(parent.id, seed, sourceId, 'parent');
                }
              }
              for (const reply of getReplies(sourceId).slice(0, 8)) {
                if (reply.replyTo === sourceId && canReadChannel(reply.channelId)) {
                  const live = getSource(reply.id);
                  if (live?.replyTo === sourceId && canReadChannel(live.channelId)) {
                    add(reply.id, seed, sourceId, 'reply');
                  }
                }
              }
              if (routes.size >= HISTORY_IDS) break;
            }
            if (routes.size >= HISTORY_IDS || inspected.size >= HISTORY_SOURCES) break;
          }
          const historyLimit = Math.min(Math.ceil((limit - candidates.length) / 2), limit - candidates.length);
          const replies = [...routes].filter(([, route]) => route.kind !== 'shared').map(([id]) => id);
          const shared = [...routes].filter(([, route]) => route.kind === 'shared').map(([id]) => id);
          const replyHits = backend.bySources(replies, Math.ceil(historyLimit * 2 / 3), evidence().scope);
          const sharedHits = backend.bySources(shared, historyLimit - replyHits.length, evidence().scope);
          for (const hit of [...replyHits, ...sharedHits]) {
            const key = `${hit.path}\0${hit.paragraphId}`;
            if (seen.has(key)) continue;
            const route = hit.sourceIds.map(id => ({ id, route: routes.get(id) })).find(item => item.route);
            if (!route?.route) continue;
            const { seed, sourceId, kind } = route.route;
            if (!backend.current([seed, hit], evidence().scope)) continue;
            seen.add(key);
            expanded.push({ ...hit, via: { path: seed.path, paragraphId: seed.paragraphId,
              revision: seed.revision, edge: { sourceId, targetId: route.id, kind } } });
          }
        }
        for (const seed of candidates) {
          if (!backend.current([seed], scoped)) continue;
          for (const link of seed.links) {
            if (targetPaths.has(link.path)) continue;
            targetPaths.add(link.path);
            for (const hit of backend.read(link.path, scoped)) {
              const key = `${hit.path}\0${hit.paragraphId}`;
              if (seen.has(key)) continue;
              seen.add(key);
              expanded.push({ ...hit, via: { path: seed.path, paragraphId: seed.paragraphId, revision: seed.revision } });
              if (expanded.length >= limit - candidates.length) break;
            }
            if (expanded.length >= limit - candidates.length) break;
          }
          if (expanded.length >= limit - candidates.length) break;
        }
      } catch {
        return empty('index_error');
      }
      candidates = [...candidates, ...expanded].slice(0, limit);
    }
    // The backend's scope may have been evaluated before another ranked
    // candidate was processed. Check the exact batch again at provider handoff.
    const current = evidence().scope;
    try {
      if (!backend.current(candidates, current)) {
        candidates = candidates.filter((hit) => backend.current([hit], current));
        if (!candidates.length) return empty('empty');
      }
    } catch { return empty('index_error'); }
    let hits: ArticleRecallParagraph[];
    let fallback = false;
    try {
      const cards = candidates.map(hit => {
        const speakers = conversation.labels(hit.participantEvidence?.authorIds);
        const mentioned = conversation.labels(hit.participantEvidence?.mentionedIds);
        const subjects = conversation.labels(hit.participantEvidence?.subjectIds);
        const path = hit.path.split('/');
        const group = path.length >= 3 && path[0] !== 'people' ? path.at(-2) : undefined;
        const title = group ? `${clean(hit.title, 22)} / ${group}` : hit.title;
        return { title: conversation.scrub(title), text: conversation.scrub(hit.text),
          ...(speakers.length || mentioned.length || subjects.length ? { evidence: { speakers, mentioned, ...(subjects.length ? { subjects } : {}) } } : {}) };
      });
      const picks = await select(cards, conversation.decision);
      hits = picks.flatMap((position) => candidates[position] ? [candidates[position]] : []);
    } catch {
      fallback = true;
      hits = candidates.slice(0, FALLBACK_CANDIDATES);
    }
    return {
      hits, fallback,
      trace: { status: fallback ? 'jev_unavailable' : hits.length ? 'selected' : 'none', embedMs,
        searchMs: Math.max(0, performance.now() - started - embedMs), candidates: candidates.length, selected: fallback ? 0 : hits.length }
    };
  }

  function search(topic: string, conversation: ReturnType<typeof prepareRecallConversation>, limit: number,
      localHint = '', preferredPath = ''): Promise<SearchResult> {
    const key = JSON.stringify([topic, conversation.ids, conversation.decision, localHint, limit, preferredPath]);
    let result = lookups.get(key);
    if (!result) {
      if (lookups.size >= MAX_LOOKUPS) lookups.delete(lookups.keys().next().value!);
      result = retrieve(topic, conversation, limit, localHint, preferredPath);
      lookups.set(key, result);
    }
    return result;
  }

  function render(hits: readonly ArticleRecallParagraph[], maxChars: number, { fallback = false, shareSpace = false } = {}): {
    text: string; sourceIds: string[];
  } | null {
    const parts: string[] = [];
    const sourceIds = new Set<string>();
    const verified = evidence();
    const intro = fallback ? 'Wikiの未判定の候補。必要なときに memory で本文を開く。\n' : '';
    let remaining = maxChars - intro.length;
    for (const [index, hit] of hits.entries()) {
      if (remaining <= 0) break;
      try {
        if (!backend.current(hit.via ? [hit, hit.via] : [hit], verified.scope)) continue;
        if (hit.via?.edge) {
          const { sourceId, targetId, kind } = hit.via.edge;
          const seed = getSource(sourceId);
          const target = getSource(targetId);
          if (!seed || !target || !canReadChannel(seed.channelId) || !canReadChannel(target.channelId)
            || !hit.sourceIds.includes(targetId)
            || (kind === 'shared' && sourceId !== targetId)
            || (kind === 'parent' && seed.replyTo !== targetId)
            || (kind === 'reply' && target.replyTo !== sourceId)) continue;
        }
      } catch { return null; }
      // Keep room for the other selected memories even if the first article is long.
      const space = shareSpace ? Math.floor(remaining / (hits.length - index)) : remaining;
      const locator = `${hit.path} (段落 ${hit.paragraphId})`;
      const title = clean(hit.title, Math.min(80, space - locator.length - 32));
      const head = title ? `${title} — ${locator}` : locator;
      if (head.length + 2 > space) continue;
      if (fallback) {
        remember(hit);
        parts.push(head);
        remaining -= head.length + 2;
        continue;
      }
      if (head.length + 28 > space) continue;
      const refs = hit.sourceIds.slice(0, 3).flatMap((id) => {
        const source = verified.source(id);
        if (!source) return [];
        const ref = cite(source);
        if (ref === null) return [];
        sourceIds.add(id);
        return [`[${ref}]`];
      }).join(' ');
      const bodyLimit = Math.min(maxChars === AUTO_CHARS ? 380 : 780, space - head.length - refs.length - 5);
      const body = clean(hit.text, bodyLimit);
      if (!body) continue;
      const links = hit.links.slice(0, 4).map(({ path, label }) => `${clean(label, 50)} → ${path}`).join(' / ');
      const part = `${head}\n${body}${body.length < hit.text.trim().length ? '…' : ''}${refs ? ` ${refs}` : ''}`;
      const route = hit.via ? `経由: ${hit.via.path} (段落 ${hit.via.paragraphId})` : '';
      const trail = [links ? `関連: ${links}` : '', route].filter(Boolean).join('\n');
      // The exact paragraph remains openable by the locator when links do not fit.
      const withLinks = trail && trail.length <= 260 && part.length + trail.length + 1 <= space ? part + '\n' + trail : part;
      remember(hit);
      if (hit.via) remember(hit.via);
      parts.push(withLinks);
      remaining -= withLinks.length + 2;
    }
    if (!parts.length) return null;
    return {
      text: intro + parts.join(fallback ? '\n' : '\n\n'),
      sourceIds: [...sourceIds]
    };
  }

  return {
    citation(path) {
      if (excerptId(path) !== undefined || ![...delivered.values()].some(ref => ref.path === path)) return null;
      try {
        const visible = backend.read(path, evidence().scope).find(hit =>
          hit.path === path && delivered.get(hit.paragraphId)?.revision === hit.revision);
        return visible ? { path: visible.path, label: visible.title } : null;
      } catch { return null; }
    },
    root() {
      try {
        if (rootResult !== undefined) return rootResult;
        const overview = backend.overview?.(evidence().scope);
        if (overview?.text) overviewRevision = overview.revision;
        const overviewLead = overview && 'lead' in overview ? overview.lead : overview?.text;
        const safeLead = overviewLead?.replace(PROMPT_WIKI_LINK, (_match, _path: string, label?: string) => label?.trim() || '関連ページ');
        const body = safeLead ? safeLead.split('\n').map(line => `> ${line}`).join('\n') : '';
        rootResult = [
          '## サーバーWikiの概要（参照資料）',
          body || ROOT_FALLBACK
        ].join('\n');
      }
      catch { return `## サーバーWikiの概要（参照資料）\n${ROOT_FALLBACK}`; }
      return rootResult;
    },
    async auto({ conversation, thought, localThought, readTarget, onTrace }) {
      const subject = clean(conversation.current.text, 500);
      const focus = clean(thought, 240);
      if (!subject && !focus) return null;
      const topic = focus && subject ? `${subject}\n思い出す手がかり: ${focus}` : subject || focus;
      const context = prepareRecallConversation(conversation, focus);
      localClue ||= clean(localThought, 200);
      const hint = clean(readTarget, 200) || (focus ? '' : localClue);
      const result = await search(topic, context, DEEP_CANDIDATES, hint);
      onTrace?.(result.trace);
      return render(result.hits, AUTO_CHARS, { fallback: result.fallback, shareSpace: true });
    },
    async tool(args, conversation, onQueryMiss) {
      const path = clean(args.path, 240).replace(/^\/+|\/+$/gu, '');
      if (path.split('/').some(part => part === '.' || part === '..' || part !== part.trim()
        || /[\[\]\\|#?\p{Cc}]/u.test(part)) || path.includes('//')) return 'Wikiのパスが不正です。';
      const query = clean(args.query, 500);
      if (query) {
        const found = await search(query, prepareRecallConversation(conversation, query), DEEP_CANDIDATES, '', path);
        return render(found.hits, TOOL_CHARS, { fallback: found.fallback, shareSpace: true })?.text
          ?? (!path && onQueryMiss ? await onQueryMiss(query) : 'Wikiに使えそうな記憶は見つかりませんでした。');
      }
      const paragraphId = args.paragraph;
      if (paragraphId !== undefined && (typeof paragraphId !== 'number' || !Number.isSafeInteger(paragraphId) || paragraphId < 1)) {
        return '段落番号には記事に出ている正の整数を指定してください。';
      }
      const hits = path ? backend.read(path, evidence().scope) : [];
      if (paragraphId !== undefined) return render(hits.filter(hit => hit.paragraphId === paragraphId), TOOL_CHARS)?.text ?? 'その段落は読めません。';
      const related = directoryLines(directory(path, 24));
      const overview = path ? '' : this.root();
      const body = render(hits, TOOL_CHARS)?.text;
      return [overview, body,
        related.length ? `${path ? '関連ページ' : '注目記事'}\n${related.join('\n')}` : ''].filter(Boolean).join('\n\n')
        || 'そのWikiページは読めません。';
    },
    checkpoint() {
      return {
        delivered: [...delivered.values()],
        directories: [...directories].map(([path, entries]) => ({ path, entries: [...entries] })),
        ...(overviewRevision ? { overviewRevision } : {})
      };
    },
    restore(host) {
      if (host === null || host === undefined) return;
      if (!isRecord(host) || !Array.isArray(host.delivered) || !Array.isArray(host.directories)) throw invalidated();
      if (host.overviewRevision !== undefined) {
        if (typeof host.overviewRevision !== 'string' || (overviewRevision && overviewRevision !== host.overviewRevision)) throw invalidated();
        overviewRevision = host.overviewRevision;
      }
      // An in-flight session that read the old detached overview must reread the canonical article.
      if (host.branchOverviews !== undefined) throw invalidated();
      for (const ref of host.delivered) {
        if (!isRecord(ref) || typeof ref.path !== 'string' || typeof ref.paragraphId !== 'number'
          || !Number.isSafeInteger(ref.paragraphId) || ref.paragraphId < 1 || typeof ref.revision !== 'string') throw invalidated();
        remember({ path: ref.path, paragraphId: ref.paragraphId, revision: ref.revision });
      }
      for (const entry of host.directories) {
        if (!isRecord(entry) || typeof entry.path !== 'string' || !Array.isArray(entry.entries)) throw invalidated();
        const seen = directories.get(entry.path) ?? new Map<string, string>();
        for (const item of entry.entries) {
          if (!Array.isArray(item) || typeof item[0] !== 'string' || typeof item[1] !== 'string') throw invalidated();
          const prior = seen.get(item[0]);
          if (prior !== undefined && prior !== item[1]) throw invalidated();
          seen.set(item[0], item[1]);
        }
        directories.set(entry.path, seen);
      }
    },
    assertCurrent() {
      const { scope } = evidence();
      try {
        if (overviewRevision && backend.overview?.(scope).revision !== overviewRevision) throw invalidated();
        if (delivered.size && !backend.current([...delivered.values()], scope)) throw invalidated();
        for (const [path, expected] of directories) {
          const visible = new Map(navigation(path, scope).map(({ path, title }) => [path, title]));
          for (const [child, title] of expected) if (visible.get(child) !== title) throw invalidated();
        }
      } catch { throw invalidated(); }
    }
  };
}
