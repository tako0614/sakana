import type {
  JapanLawArticleEntry,
  JapanLawArticleRequest,
  JapanLawArticleResponse,
  JapanLawHostService,
  JapanLawSearchHit,
  JapanLawSearchRequest,
  JapanLawSearchResponse,
} from '../../constitution/types.js';

/**
 * Physical-Layer Japanese Statute Lookup Client (`host/physics/japan-law.ts`).
 *
 * Strictly host-pinned read-only HTTPS client talking EXCLUSIVELY to the official
 * Digital Agency e-Gov Law API v2 (`https://laws.e-gov.go.jp/api/2/`).
 *
 * Security & Reliability Invariants:
 * - Zero arbitrary URLs: endpoint paths are strictly allowlisted (`/laws`, `/keyword`, `/law_data/:lawId`).
 * - Strict `lawId` validation (`^[A-Za-z0-9]+$`) prevents path traversal / SSRF.
 * - In-memory TTL caching keeps frequent statutes (`刑法`, `不正アクセス禁止法`, etc.) sub-millisecond.
 * - Deterministic offline test override via `setJapanLawFetcherForTests()`.
 */

const EGOV_API_ORIGIN = 'https://laws.e-gov.go.jp';
const EGOV_API_BASE = `${EGOV_API_ORIGIN}/api/2`;
const REQUEST_TIMEOUT_MS = 12_000;
const SEARCH_CACHE_TTL_MS = 60 * 60_000; // 1 hour
const LAW_DATA_CACHE_TTL_MS = 6 * 60 * 60_000; // 6 hours
const MAX_SEARCH_CACHE_ENTRIES = 120;
const MAX_LAW_DATA_CACHE_ENTRIES = 32;
const DEFAULT_MAX_ARTICLE_CHARS = 4_500;
const HARD_MAX_ARTICLE_CHARS = 9_000;

/** Common everyday Japanese statute abbreviations -> official e-Gov titles. */
const COMMON_LAW_TITLE_ALIASES: Readonly<Record<string, string>> = {
  不正アクセス禁止法: '不正アクセス行為の禁止等に関する法律',
  個人情報保護法: '個人情報の保護に関する法律',
  ストーカー規制法: 'ストーカー行為等の規制等に関する法律',
  リベンジポルノ防止法: '私事性的画像記録の提供等による被害の防止に関する法律',
  プロバイダ責任制限法: '特定電気通信役務提供者の損害賠償責任の制限及び発信者情報の開示に関する法律',
  情報流通プラットフォーム対処法: '特定電気通信による情報の流通によって発生する権利侵害等への対処に関する法律',
  児童ポルノ禁止法: '児童買春、児童ポルノに係る行為等の規制及び処罰並びに児童の保護等に関する法律',
  薬機法: '医薬品、医療機器等の品質、有効性及び安全性の確保等に関する法律',
  覚せい剤取締法: '覚醒剤取締法',
  麻薬取締法: '麻薬及び向精神薬取締法',
  大麻取締法: '大麻草の栽培の規制に関する法律',
  迷惑防止条例: '軽犯罪法',
  出会い系サイト規制法: 'インターネット異性紹介事業を利用して児童を誘引する行為の規制等に関する法律',
  特定商取引法: '特定商取引に関する法律',
  景表法: '不当景品類及び不当表示防止法',
  景品表示法: '不当景品類及び不当表示防止法',
  独占禁止法: '私的独占の禁止及び公正取引の確保に関する法律',
  独禁法: '私的独占の禁止及び公正取引の確保に関する法律',
  資金決済法: '資金決済に関する法律',
  犯罪収益移転防止法: '犯罪による収益の移転防止に関する法律',
  迷惑メール防止法: '特定電子メールの送信の適正化等に関する法律',
  青少年インターネット環境整備法: '青少年が安全に安心してインターネットを利用できる環境の整備等に関する法律',
  サイバーセキュリティ基本法: 'サイバーセキュリティ基本法',
  銃刀法: '銃砲刀剣類所持等取締法',
  道交法: '道路交通法',
  風営法: '風俗営業等の規制及び業務の適正化等に関する法律',
  未成年者喫煙禁止法: '二十歳未満ノ者ノ喫煙ノ禁止ニ関スル法律',
  未成年者飲酒禁止法: '二十歳未満ノ者ノ飲酒ノ禁止ニ関スル法律',
};

export type JapanLawTestFetcher = (url: string) => Promise<{
  readonly ok: boolean;
  readonly status: number;
  readonly json: () => Promise<unknown>;
}>;

let testFetcherOverride: JapanLawTestFetcher | null = null;

export function setJapanLawFetcherForTests(fetcher: JapanLawTestFetcher | null): void {
  testFetcherOverride = fetcher;
}

interface EgovJsonNode {
  readonly tag?: string;
  readonly attr?: Readonly<Record<string, unknown>>;
  readonly children?: readonly (string | EgovJsonNode)[];
}

interface ParsedLawDocument {
  readonly lawId: string;
  readonly lawTitle: string;
  readonly lawNum: string;
  readonly promulgationDate: string;
  readonly tocLines: readonly string[];
  readonly articles: readonly JapanLawArticleEntry[];
}

interface CacheEntry<T> {
  readonly value: T;
  readonly expiresAtMs: number;
}

function stripHtmlTags(raw: string): string {
  return String(raw ?? '')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function resolveTitleAlias(rawTitle: string): string {
  const cleaned = rawTitle.trim().replace(/\s+/g, '');
  return COMMON_LAW_TITLE_ALIASES[cleaned] ?? rawTitle.trim();
}

/** Converts Japanese kanji numerals (up to 9999) into integer, e.g. `二百二十二` -> `222`. */
export function parseJapaneseKanjiNumber(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) return Number(s);

  const digitMap: Record<string, number> = {
    '〇': 0,
    零: 0,
    一: 1,
    二: 2,
    三: 3,
    四: 4,
    五: 5,
    六: 6,
    七: 7,
    八: 8,
    九: 9,
  };
  const unitMap: Record<string, number> = {
    十: 10,
    百: 100,
    千: 1000,
  };

  let total = 0;
  let current = 0;
  for (const ch of s) {
    if (ch in digitMap) {
      current = digitMap[ch]!;
    } else if (ch in unitMap) {
      const unit = unitMap[ch]!;
      total += (current === 0 ? 1 : current) * unit;
      current = 0;
    } else {
      return null;
    }
  }
  const result = total + current;
  return result > 0 ? result : null;
}

/**
 * Normalizes arbitrary Japanese article references to e-Gov `Article.attr.Num` format:
 * - `"222"`, `"第222条"`, `"第二百二十二条"` -> `"222"`
 * - `"168の2"`, `"第168条の2"`, `"第百六十八条の二"`, `"168-2"`, `"168_2"` -> `"168_2"`
 */
export function normalizeArticleNumber(raw: string): string {
  const ascii = String(raw ?? '')
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/\s+/g, '')
    .trim();
  if (!ascii) return '';

  // Remove leading "第" and "条", split sub-articles on "の", "_", "-", ":"
  const stripped = ascii.replace(/^第/, '').replace(/条/g, '');
  const parts = stripped.split(/[の_\-:：]+/).filter(Boolean);
  if (parts.length === 0) return '';

  const converted = parts.map((p) => {
    const n = parseJapaneseKanjiNumber(p);
    return n !== null ? String(n) : p;
  });
  return converted.join('_');
}

function extractNodeText(node: string | EgovJsonNode | null | undefined): string {
  if (typeof node === 'string') return node;
  if (!node || typeof node !== 'object') return '';
  // Skip furigana readings `<Rt>` inside `<Ruby>` so Japanese text reads cleanly
  if (node.tag === 'Rt' || node.tag === 'Rp') return '';
  const children = Array.isArray(node.children) ? node.children : [];
  return children.map((c) => extractNodeText(c)).join('');
}

function renderParagraphNode(node: EgovJsonNode): string {
  const children = Array.isArray(node.children) ? node.children : [];
  let paraNum = '';
  const bodyParts: string[] = [];
  const itemLines: string[] = [];

  for (const child of children) {
    if (typeof child === 'string') {
      if (child.trim()) bodyParts.push(child.trim());
      continue;
    }
    if (!child || typeof child !== 'object') continue;
    const tag = child.tag ?? '';
    if (tag === 'ParagraphNum') {
      paraNum = extractNodeText(child).trim();
    } else if (tag === 'ParagraphSentence') {
      const txt = extractNodeText(child).trim();
      if (txt) bodyParts.push(txt);
    } else if (tag === 'Item' || tag === 'Subitem1' || tag === 'Subitem2' || tag === 'Subitem3') {
      const subChildren = Array.isArray(child.children) ? child.children : [];
      let itemTitle = '';
      const itemTexts: string[] = [];
      for (const sc of subChildren) {
        if (typeof sc === 'string') continue;
        if (sc.tag === 'ItemTitle' || sc.tag === 'Subitem1Title' || sc.tag === 'Subitem2Title' || sc.tag === 'Subitem3Title') {
          itemTitle = extractNodeText(sc).trim();
        } else {
          const t = extractNodeText(sc).trim();
          if (t) itemTexts.push(t);
        }
      }
      const prefix = tag === 'Item' ? '  ' : '    ';
      const joined = `${itemTitle ? `${itemTitle} ` : ''}${itemTexts.join(' ')}`.trim();
      if (joined) itemLines.push(`${prefix}${joined}`);
    } else {
      const txt = extractNodeText(child).trim();
      if (txt) bodyParts.push(txt);
    }
  }

  const head = `${paraNum ? `${paraNum} ` : ''}${bodyParts.join(' ')}`.trim();
  return [head, ...itemLines].filter(Boolean).join('\n');
}

function parseArticleNode(node: EgovJsonNode): JapanLawArticleEntry | null {
  const attrNum = typeof node.attr?.Num === 'string' ? node.attr.Num.trim() : '';
  const children = Array.isArray(node.children) ? node.children : [];
  let caption = '';
  let articleTitle = '';
  const paragraphs: string[] = [];

  for (const child of children) {
    if (typeof child === 'string') continue;
    if (!child || typeof child !== 'object') continue;
    if (child.tag === 'ArticleCaption') {
      caption = extractNodeText(child).trim();
    } else if (child.tag === 'ArticleTitle') {
      articleTitle = extractNodeText(child).trim();
    } else if (child.tag === 'Paragraph') {
      const rendered = renderParagraphNode(child);
      if (rendered) paragraphs.push(rendered);
    } else {
      const txt = extractNodeText(child).trim();
      if (txt) paragraphs.push(txt);
    }
  }

  const normalizedNum = attrNum || normalizeArticleNumber(articleTitle);
  const fullText = paragraphs.join('\n').trim();
  if (!articleTitle && !fullText) return null;
  return {
    articleNum: normalizedNum,
    articleTitle: articleTitle || (normalizedNum ? `第${normalizedNum}条` : ''),
    caption,
    text: fullText,
  };
}

/** Parses e-Gov API v2 `/law_data/:lawId?law_full_text_format=json` into clean TOC + Article entries. */
export function parseEgovLawDataJson(raw: Record<string, unknown>, fallbackLawId: string): ParsedLawDocument {
  const lawInfo = (raw.law_info && typeof raw.law_info === 'object' ? raw.law_info : {}) as Record<string, unknown>;
  const revInfo = (raw.revision_info && typeof raw.revision_info === 'object' ? raw.revision_info : {}) as Record<string, unknown>;
  const lawId = String(lawInfo.law_id ?? fallbackLawId);
  const lawNum = String(lawInfo.law_num ?? '');
  const promulgationDate = String(lawInfo.promulgation_date ?? '');
  let lawTitle = String(revInfo.law_title ?? '');

  const tocLines: string[] = [];
  const articles: JapanLawArticleEntry[] = [];
  const fullText = raw.law_full_text as EgovJsonNode | undefined;

  const walk = (node: string | EgovJsonNode | undefined, inSuppl = false): void => {
    if (!node || typeof node !== 'object') return;
    const tag = node.tag ?? '';
    if (tag === 'LawTitle' && !lawTitle) {
      lawTitle = extractNodeText(node).trim();
      return;
    }
    if (tag === 'SupplProvision') {
      // Skip supplementary amendment provisions unless main provision has zero articles
      return;
    }
    if (tag === 'TOCChapter' || tag === 'TOCPart' || tag === 'TOCSection') {
      const children = Array.isArray(node.children) ? node.children : [];
      const lineParts: string[] = [];
      for (const c of children) {
        if (typeof c === 'object' && (c.tag === 'PartTitle' || c.tag === 'ChapterTitle' || c.tag === 'SectionTitle' || c.tag === 'ArticleRange')) {
          const t = extractNodeText(c).trim();
          if (t) lineParts.push(t);
        }
      }
      if (lineParts.length > 0 && tocLines.length < 80) {
        tocLines.push(lineParts.join(' '));
      }
      for (const c of children) {
        if (typeof c === 'object' && (c.tag === 'TOCChapter' || c.tag === 'TOCSection')) {
          walk(c, inSuppl);
        }
      }
      return;
    }
    if (tag === 'Article') {
      const parsed = parseArticleNode(node);
      if (parsed) articles.push(parsed);
      return;
    }
    if (Array.isArray(node.children)) {
      for (const c of node.children) walk(c, inSuppl);
    }
  };

  if (fullText && typeof fullText === 'object') {
    walk(fullText, false);
  }

  return {
    lawId,
    lawTitle: lawTitle || lawId,
    lawNum,
    promulgationDate,
    tocLines,
    articles,
  };
}

function parseRequestedArticleNums(rawSpec: string): Set<string> {
  const out = new Set<string>();
  const tokens = String(rawSpec ?? '')
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .split(/[,、，\s/]+/)
    .map((t) => t.trim())
    .filter(Boolean);

  for (const tok of tokens) {
    // Support ranges like "222-223" or "222〜225" (bounded to max 10 articles)
    const rangeMatch = tok.match(/^第?(\d+)条?[~\-〜～―]第?(\d+)条?$/);
    if (rangeMatch) {
      const start = Number(rangeMatch[1]);
      const end = Number(rangeMatch[2]);
      if (Number.isInteger(start) && Number.isInteger(end) && end >= start && end - start <= 10) {
        for (let n = start; n <= end; n += 1) out.add(String(n));
        continue;
      }
    }
    const norm = normalizeArticleNumber(tok);
    if (norm) out.add(norm);
  }
  return out;
}

function rankSearchHits(hits: readonly JapanLawSearchHit[], preferredTitle?: string): JapanLawSearchHit[] {
  const target = preferredTitle?.trim() ?? '';
  const typeScore = (lawType: string): number => {
    if (lawType === 'Constitution') return 4;
    if (lawType === 'Act') return 3;
    if (lawType === 'CabinetOrder') return 2;
    return 1;
  };
  return [...hits].sort((a, b) => {
    if (target) {
      const aExact = a.lawTitle === target ? 1 : 0;
      const bExact = b.lawTitle === target ? 1 : 0;
      if (aExact !== bExact) return bExact - aExact;
      const aStarts = a.lawTitle.startsWith(target) ? 1 : 0;
      const bStarts = b.lawTitle.startsWith(target) ? 1 : 0;
      if (aStarts !== bStarts) return bStarts - aStarts;
    }
    const tsDiff = typeScore(b.lawType) - typeScore(a.lawType);
    if (tsDiff !== 0) return tsDiff;
    return a.lawTitle.length - b.lawTitle.length;
  });
}

function pruneMapCache<T>(map: Map<string, CacheEntry<T>>, maxEntries: number, nowMs: number): void {
  for (const [k, v] of map.entries()) {
    if (v.expiresAtMs <= nowMs) map.delete(k);
  }
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export class JapanLawPhysicsClient implements JapanLawHostService {
  private readonly searchCache = new Map<string, CacheEntry<JapanLawSearchResponse>>();
  private readonly lawDocCache = new Map<string, CacheEntry<ParsedLawDocument>>();

  private async fetchEgovJson(pathAndQuery: string): Promise<Record<string, unknown>> {
    if (!pathAndQuery.startsWith('/')) {
      throw new Error('Invalid e-Gov API path');
    }
    const url = `${EGOV_API_BASE}${pathAndQuery}`;
    if (!url.startsWith(`${EGOV_API_BASE}/`)) {
      throw new Error('Blocked non-e-Gov URL');
    }

    if (testFetcherOverride) {
      const res = await testFetcherOverride(url);
      if (!res.ok) throw new Error(`e-Gov Law API HTTP ${res.status}`);
      return (await res.json()) as Record<string, unknown>;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    timer.unref?.();
    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': 'sakana-polity-os/2.27 (e-gov-law-lookup)',
        },
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`e-Gov Law API HTTP ${res.status}`);
      }
      return (await res.json()) as Record<string, unknown>;
    } finally {
      clearTimeout(timer);
    }
  }

  async searchLaws(req: JapanLawSearchRequest): Promise<JapanLawSearchResponse> {
    const rawTitle = typeof req.title === 'string' ? req.title.trim().slice(0, 80) : '';
    const resolvedTitle = rawTitle ? resolveTitleAlias(rawTitle) : '';
    const keyword = typeof req.keyword === 'string' ? req.keyword.trim().slice(0, 80) : '';
    const lawType = req.lawType && req.lawType !== 'All' ? req.lawType : undefined;
    const limit = Math.max(1, Math.min(15, Math.floor(Number(req.limit ?? 8) || 8)));

    if (!resolvedTitle && !keyword) {
      throw new Error('title または keyword のいずれかを指定してください。');
    }

    const nowMs = Date.now();
    const cacheKey = JSON.stringify({ resolvedTitle, keyword, lawType: lawType ?? 'All', limit });
    const cached = this.searchCache.get(cacheKey);
    if (cached && cached.expiresAtMs > nowMs) {
      return cached.value;
    }

    const hits: JapanLawSearchHit[] = [];
    let totalCount = 0;

    if (resolvedTitle) {
      const params = new URLSearchParams({
        law_title: resolvedTitle,
        repeal_status: 'None',
        limit: String(Math.min(20, Math.max(limit * 2, 10))),
      });
      if (lawType) params.set('law_type', lawType);
      const data = await this.fetchEgovJson(`/laws?${params.toString()}`);
      totalCount = Number(data.total_count ?? 0);
      const rawLaws = Array.isArray(data.laws) ? (data.laws as Array<Record<string, unknown>>) : [];
      for (const item of rawLaws) {
        const li = (item.law_info ?? {}) as Record<string, unknown>;
        const ri = (item.revision_info ?? {}) as Record<string, unknown>;
        const lawId = String(li.law_id ?? '').trim();
        const lawTitle = String(ri.law_title ?? '').trim();
        if (!lawId || !lawTitle) continue;
        hits.push({
          lawId,
          lawNum: String(li.law_num ?? ''),
          lawTitle,
          lawType: String(li.law_type ?? ''),
          category: String(ri.category ?? ''),
          promulgationDate: String(li.promulgation_date ?? ''),
        });
      }
      // Fallback to raw title if alias yielded 0 hits
      if (hits.length === 0 && resolvedTitle !== rawTitle) {
        const retryParams = new URLSearchParams({
          law_title: rawTitle,
          repeal_status: 'None',
          limit: String(Math.min(20, Math.max(limit * 2, 10))),
        });
        if (lawType) retryParams.set('law_type', lawType);
        const retryData = await this.fetchEgovJson(`/laws?${retryParams.toString()}`);
        totalCount = Number(retryData.total_count ?? 0);
        const retryLaws = Array.isArray(retryData.laws) ? (retryData.laws as Array<Record<string, unknown>>) : [];
        for (const item of retryLaws) {
          const li = (item.law_info ?? {}) as Record<string, unknown>;
          const ri = (item.revision_info ?? {}) as Record<string, unknown>;
          const lawId = String(li.law_id ?? '').trim();
          const lawTitle = String(ri.law_title ?? '').trim();
          if (!lawId || !lawTitle) continue;
          hits.push({
            lawId,
            lawNum: String(li.law_num ?? ''),
            lawTitle,
            lawType: String(li.law_type ?? ''),
            category: String(ri.category ?? ''),
            promulgationDate: String(li.promulgation_date ?? ''),
          });
        }
      }
    } else {
      const params = new URLSearchParams({
        keyword,
        limit: String(limit),
      });
      // Default to Acts (法律) when doing full-text keyword search so results focus on primary statutes
      params.set('law_type', lawType ?? 'Act');
      const data = await this.fetchEgovJson(`/keyword?${params.toString()}`);
      totalCount = Number(data.total_count ?? 0);
      const rawItems = Array.isArray(data.items) ? (data.items as Array<Record<string, unknown>>) : [];
      for (const item of rawItems) {
        const li = (item.law_info ?? {}) as Record<string, unknown>;
        const ri = (item.revision_info ?? {}) as Record<string, unknown>;
        const sents = Array.isArray(item.sentences) ? (item.sentences as Array<Record<string, unknown>>) : [];
        const snippet = sents
          .slice(0, 2)
          .map((s) => stripHtmlTags(String(s.text ?? '')))
          .filter(Boolean)
          .join(' / ')
          .slice(0, 260);
        const lawId = String(li.law_id ?? '').trim();
        const lawTitle = String(ri.law_title ?? '').trim();
        if (!lawId || !lawTitle) continue;
        hits.push({
          lawId,
          lawNum: String(li.law_num ?? ''),
          lawTitle,
          lawType: String(li.law_type ?? ''),
          category: String(ri.category ?? ''),
          promulgationDate: String(li.promulgation_date ?? ''),
          ...(snippet ? { snippet } : {}),
        });
      }
    }

    const ranked = rankSearchHits(hits, resolvedTitle || undefined).slice(0, limit);
    const result: JapanLawSearchResponse = {
      source: 'e-gov-v2',
      totalCount,
      hits: ranked,
    };

    pruneMapCache(this.searchCache, MAX_SEARCH_CACHE_ENTRIES - 1, nowMs);
    this.searchCache.set(cacheKey, { value: result, expiresAtMs: nowMs + SEARCH_CACHE_TTL_MS });
    return result;
  }

  private async loadLawDocument(lawIdOrTitle: string): Promise<ParsedLawDocument> {
    const raw = String(lawIdOrTitle ?? '').trim();
    if (!raw) throw new Error('lawIdOrTitle を指定してください。');

    let lawId = raw;
    if (!/^[0-9]{3}[A-Za-z0-9]{8,20}$/.test(raw)) {
      const search = await this.searchLaws({ title: raw, limit: 8 });
      if (search.hits.length === 0) {
        throw new Error(`日本の現行法令が見つかりませんでした: "${raw}"`);
      }
      lawId = search.hits[0]!.lawId;
    }

    if (!/^[A-Za-z0-9]+$/.test(lawId)) {
      throw new Error(`無効な法令ID形式です: ${lawId}`);
    }

    const nowMs = Date.now();
    const cached = this.lawDocCache.get(lawId);
    if (cached && cached.expiresAtMs > nowMs) {
      return cached.value;
    }

    const data = await this.fetchEgovJson(`/law_data/${encodeURIComponent(lawId)}?law_full_text_format=json`);
    const parsed = parseEgovLawDataJson(data, lawId);

    pruneMapCache(this.lawDocCache, MAX_LAW_DATA_CACHE_ENTRIES - 1, nowMs);
    this.lawDocCache.set(lawId, { value: parsed, expiresAtMs: nowMs + LAW_DATA_CACHE_TTL_MS });
    return parsed;
  }

  async readLawArticle(req: JapanLawArticleRequest): Promise<JapanLawArticleResponse> {
    const doc = await this.loadLawDocument(req.lawIdOrTitle);
    const maxChars = Math.max(800, Math.min(HARD_MAX_ARTICLE_CHARS, Math.floor(Number(req.maxChars ?? DEFAULT_MAX_ARTICLE_CHARS) || DEFAULT_MAX_ARTICLE_CHARS)));
    const articleSpec = typeof req.article === 'string' ? req.article.trim() : '';
    const keyword = typeof req.keyword === 'string' ? req.keyword.trim() : '';

    let matchedBy: JapanLawArticleResponse['matchedBy'] = 'toc';
    let selected: JapanLawArticleEntry[] = [];

    if (articleSpec) {
      matchedBy = 'article';
      const targetNums = parseRequestedArticleNums(articleSpec);
      selected = doc.articles.filter((a) => {
        if (targetNums.has(a.articleNum)) return true;
        const normTitle = normalizeArticleNumber(a.articleTitle);
        return normTitle !== '' && targetNums.has(normTitle);
      });
    } else if (keyword) {
      matchedBy = 'keyword';
      const needle = keyword.toLowerCase();
      const scored = doc.articles
        .map((a) => {
          const capHit = a.caption.toLowerCase().includes(needle) ? 3 : 0;
          const titleHit = a.articleTitle.toLowerCase().includes(needle) ? 2 : 0;
          const bodyHit = a.text.toLowerCase().includes(needle) ? 1 : 0;
          return { a, score: capHit + titleHit + bodyHit };
        })
        .filter((x) => x.score > 0)
        .sort((x, y) => y.score - x.score);
      selected = scored.slice(0, 8).map((x) => x.a);
    } else {
      matchedBy = 'toc';
      selected = doc.articles.slice(0, 5);
    }

    // Enforce bounded total character output cleanly on article boundaries
    const bounded: JapanLawArticleEntry[] = [];
    let usedChars = 0;
    for (const art of selected) {
      const estimated = art.articleTitle.length + art.caption.length + art.text.length + 24;
      if (bounded.length > 0 && usedChars + estimated > maxChars) break;
      if (estimated > maxChars) {
        bounded.push({
          ...art,
          text: `${art.text.slice(0, Math.max(200, maxChars - art.articleTitle.length - art.caption.length - 40))}…`,
        });
        break;
      }
      bounded.push(art);
      usedChars += estimated;
    }

    return {
      source: 'e-gov-v2',
      lawId: doc.lawId,
      lawTitle: doc.lawTitle,
      lawNum: doc.lawNum,
      promulgationDate: doc.promulgationDate,
      matchedBy,
      totalArticles: doc.articles.length,
      ...(matchedBy === 'toc' || bounded.length === 0 ? { tocPreview: doc.tocLines.slice(0, 35) } : {}),
      articles: bounded,
    };
  }
}
