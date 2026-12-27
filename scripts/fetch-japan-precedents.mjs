#!/usr/bin/env node
/**
 * Japanese court precedent fetcher (`scripts/fetch-japan-precedents.mjs`).
 *
 * Talks ONLY to the official 裁判所 裁判例検索 (https://www.courts.go.jp/hanrei/) and has two modes:
 *
 *   node scripts/fetch-japan-precedents.mjs [--pages N] [--max-new N]   (--max-new = 論点ごとの追加上限)
 *     Syncs `laws/shared/japan-precedents-synced.json` from ALL court levels (最高裁・高裁・地裁・簡裁・家裁):
 *       - the "最近の最高裁判例" list, and
 *       - topic searches of the 統合検索 (名誉毀損・侮辱・脅迫・軽犯罪法・プライバシー・業務妨害・ストーカー・不正アクセス …).
 *     For each new decision it reads the official detail page (判示事項・裁判要旨・参照法条) and, because lower-court
 *     pages usually carry no summary, extracts 主文 / 事案の概要 / 罪となるべき事実 / 量刑の理由 and keyword passages
 *     from the full-text PDF (needs `pdftotext` from poppler-utils; without it only pages with an official summary
 *     are stored). Run weekly by `.github/workflows/japan-precedents.yml`, which commits the result to main on change.
 *
 *   node scripts/fetch-japan-precedents.mjs --verify-curated
 *     Looks up every Supreme Court entry of the curated registry (`laws/shared/japan-precedents.json`)
 *     by decision date, matches the reporter citation, and records `verification` / `sourceUrl` /
 *     `caseNumber` so the judges only ever cite precedents that exist on the official site.
 *
 * No npm dependencies, no credentials, bounded request volume (requests are spaced 1.2s apart).
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ORIGIN = 'https://www.courts.go.jp';
const RECENT_SUPREME_URL = `${ORIGIN}/hanrei/search2/index.html?courtCaseType=1&filter%5Brecent%5D=1`;
const INTEGRATED_SEARCH_URL = `${ORIGIN}/hanrei/search1/index.html`;
const SUPREME_SEARCH_URL = `${ORIGIN}/hanrei/search2/index.html`;
const REQUEST_GAP_MS = 1200;
const REQUEST_TIMEOUT_MS = 90_000;
const PAGE_SIZE = 30;
const MAX_PDF_BYTES = 12 * 1024 * 1024;
const MAX_SYNCED_ENTRIES = 600;
const MAX_REJECTED_IDS = 4000;
const MIN_KEYWORD_HITS = 6;
/** Full-text keyword matches only count for these case types (tort / speech / criminal), never for the excluded ones. */
const KEYWORD_MATCH_NAME_RE = /損害賠償|慰謝料|発信者情報|削除|謝罪|名誉|侮辱|プライバシー|被告事件|違反/;
const KEYWORD_MATCH_EXCLUDE_RE = /処分取消|審決|不認定|選挙|特許|商標|意匠|著作権|不正競争|労働|解雇|懲戒/;
const MAX_FIELD_CHARS = 1600;

const REPO_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SYNCED_PATH = resolve(REPO_DIR, 'laws/shared/japan-precedents-synced.json');
const CURATED_PATH = resolve(REPO_DIR, 'laws/shared/japan-precedents.json');

/**
 * Topic searches. A listed decision is stored when its 事件名 matches `nameRe`, or (unless `nameRequired`) when
 * the full text mentions the topic `keywords` at least MIN_KEYWORD_HITS times. `query2` narrows `query1` (AND).
 */
export const SYNC_TOPICS = [
  { key: 'saikosai-recent', label: '最近の最高裁判例', listUrl: RECENT_SUPREME_URL, acceptAll: true, keywords: [] },
  {
    key: 'meiyo-kison',
    label: '名誉毀損',
    query1: '名誉毀損',
    query2: '投稿',
    nameRe: /名誉毀損|名誉棄損/,
    keywords: ['名誉毀損', '名誉を毀損', '社会的評価'],
  },
  {
    key: 'bujoku',
    label: '侮辱・名誉感情',
    query1: '侮辱 名誉感情',
    query2: '投稿',
    nameRe: /侮辱/,
    keywords: ['侮辱', '名誉感情'],
  },
  {
    key: 'kyohaku',
    label: '脅迫・強要',
    query1: '脅迫',
    query2: '畏怖', // 「脅迫」単独は検索上限（2000件）を超えて結果が表示されないため絞り込む
    nameRe: /脅迫|強要/,
    nameRequired: true,
    keywords: ['脅迫', '害悪', '畏怖'],
  },
  { key: 'keihanzai', label: '軽犯罪法', query1: '軽犯罪法', nameRe: /軽犯罪法/, keywords: ['軽犯罪法'] },
  {
    key: 'hasshinsha-kaiji',
    label: '発信者情報開示（中傷・晒し）',
    query1: '発信者情報',
    query2: '名誉 侮辱 プライバシー',
    keywords: ['名誉', '侮辱', 'プライバシー'],
  },
  {
    key: 'privacy',
    label: 'プライバシー・晒し',
    query1: 'プライバシー',
    query2: '投稿',
    keywords: ['プライバシー', '私生活', '個人情報'],
  },
  {
    key: 'gyomu-bogai',
    label: '業務妨害・信用毀損',
    query1: '業務妨害',
    nameRe: /業務妨害|信用毀損/,
    nameRequired: true,
    keywords: ['業務妨害', '偽計', '威力'],
  },
  {
    key: 'stalker',
    label: 'ストーカー・つきまとい',
    query1: 'ストーカー',
    nameRe: /ストーカー/,
    nameRequired: true,
    keywords: ['つきまとい', 'ストーカー'],
  },
  {
    key: 'fusei-access',
    label: '不正アクセス・不正指令',
    query1: '不正アクセス 不正指令電磁的記録',
    nameRe: /不正アクセス|不正指令/,
    nameRequired: true,
    keywords: ['不正アクセス', '不正指令'],
  },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function decodeEntities(s) {
  return s
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&');
}

/** Strips tags and collapses whitespace; `keepLines` preserves line breaks of `white-space: pre-line` fields. */
function cleanText(html, keepLines = false) {
  const text = decodeEntities(String(html ?? '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ''));
  if (!keepLines) return text.replace(/\s+/g, ' ').trim();
  return text
    .split(/\r?\n/)
    .map((l) => l.replace(/[ \t\u3000]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

/** `令和8年12月21日` -> `2026-12-21` (empty string when unparseable). */
export function japaneseDateToIso(raw) {
  const m = String(raw ?? '').match(/(令和|平成|昭和|大正|明治)\s*(元|\d+)\s*年\s*(\d+)\s*月\s*(\d+)\s*日/);
  if (!m) return '';
  const base = { 令和: 2018, 平成: 1988, 昭和: 1925, 大正: 1911, 明治: 1867 }[m[1]];
  const year = base + (m[2] === '元' ? 1 : Number(m[2]));
  return `${year}-${String(Number(m[3])).padStart(2, '0')}-${String(Number(m[4])).padStart(2, '0')}`;
}

/** `2026-12-21` -> `{ gengo: '令和', year: 8, month: 12, day: 21 }` for the official search form. */
export function isoToJapaneseEra(iso) {
  const m = String(iso ?? '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const n = y * 10000 + mo * 100 + d;
  if (n >= 20190501) return { gengo: '令和', year: y - 2018, month: mo, day: d };
  if (n >= 19890108) return { gengo: '平成', year: y - 1988, month: mo, day: d };
  if (n >= 19261225) return { gengo: '昭和', year: y - 1925, month: mo, day: d };
  return null;
}

export function courtLevelOf(court) {
  const c = String(court ?? '');
  if (c.includes('最高裁判所')) return 'supreme';
  if (c.includes('高等裁判所')) return 'high';
  if (c.includes('地方裁判所')) return 'district';
  if (c.includes('簡易裁判所')) return 'summary';
  if (c.includes('家庭裁判所')) return 'family';
  return 'other';
}

/**
 * Parses a search result page into rows: `{ sourceId, detailType, caseNumber, caseName, dateJa, court, hasPdf }`.
 * Works for every tab (最高裁 detail2 / 高裁 detail3 / 下級裁 detail4 / 行政 detail5 / 労働 detail6 / 知財 detail7・8).
 */
export function parseListRows(html) {
  const rows = [];
  const seen = new Set();
  for (const m of String(html ?? '').matchAll(/<tr>([\s\S]*?)<\/tr>/g)) {
    const row = m[1];
    const link = row.match(/\/(\d{3,8})\/(detail\d)\/index\.html/);
    if (!link || seen.has(link[1])) continue;
    seen.add(link[1]);
    const paras = [...row.matchAll(/<p>([\s\S]*?)<\/p>/g)].map((p) => cleanText(p[1], true).split('\n'));
    const head = paras[0] ?? [];
    const meta = paras[1] ?? [];
    const dateIdx = meta.findIndex((l) => japaneseDateToIso(l) !== '');
    const courtParts = [];
    for (const line of meta.slice(dateIdx + 1)) {
      // Court name (+ 支部 / 部) lines come right after the date; stop at 判決・結果・原審 lines.
      if (/裁判所|支部$|^(?:民事|刑事)?第?\d+部$|^\d+部$/.test(line) && !/\s/.test(line)) courtParts.push(line);
      else break;
    }
    rows.push({
      sourceId: link[1],
      detailType: link[2],
      caseNumber: (head[0] ?? '').replace(/\s+/g, '').replace(/号$/, ''),
      caseName: head.slice(1).join(' ').trim().slice(0, 200),
      dateJa: dateIdx >= 0 ? meta[dateIdx].replace(/\s+/g, '') : '',
      court: courtParts.join(''),
      hasPdf: row.includes(`hanrei-pdf-${link[1]}.pdf`),
    });
  }
  return rows;
}

/** Parses one official detail page into a flat `{ <dt label>: <dd text> }` record. */
export function parseDetailFields(html) {
  const fields = {};
  for (const m of String(html ?? '').matchAll(/<dt>([^<]+)<\/dt>\s*<dd>([\s\S]*?)<\/dd>/g)) {
    const label = cleanText(m[1]);
    if (label && !(label in fields)) fields[label] = cleanText(m[2], true);
  }
  return fields;
}

function splitReferencedLaws(raw) {
  return String(raw ?? '')
    .split(/[\n,、，]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 20);
}

/** Joins `pdftotext` output into continuous Japanese text (drops page / line-number-only lines and line breaks). */
export function normalizeJudgmentText(raw) {
  return String(raw ?? '')
    .split(/\r?\n/)
    .map((l) => l.replace(/[\u3000\t ]+/g, ' ').trim())
    .filter((l) => l && !/^[-‐－ ]*\d{1,3}[-‐－ ]*$/.test(l))
    .map((l) => l.replace(/^\d{1,2} (?=[^\d\s])/, '')) // margin line number glued to the line start
    .join('')
    .replace(/ +/g, ' ');
}

function sliceBetween(text, startRe, endRe, maxChars) {
  const start = text.match(startRe);
  if (!start || start.index === undefined) return '';
  const from = start.index + start[0].length;
  const rest = text.slice(from, from + maxChars * 6);
  const end = rest.match(endRe);
  const body = (end && end.index !== undefined ? rest.slice(0, end.index) : rest).trim();
  return body.length > maxChars ? `${body.slice(0, maxChars - 1)}…` : body;
}

/**
 * Pulls the LLM-relevant parts out of a judgment's full text:
 * `disposition` (主文), `summary` (事案の概要 / 罪となるべき事実), `sentencingReason` (量刑の理由),
 * and up to three passages around the topic keywords taken from the court's own reasoning section.
 */
export function extractJudgmentParts(rawText, keywords = []) {
  const text = normalizeJudgmentText(rawText);
  if (text.length < 200) return { disposition: '', summary: '', sentencingReason: '', excerpts: [], keywordHits: 0 };

  const disposition = sliceBetween(text.slice(0, 6000), /主 ?文/, /事 ?実 ?及 ?び ?理 ?由|理 ?由|事 ?実/, 420);
  const civilSummary = text.match(/本件は[、，][^。]{20,520}(?:事案|事件)である。/);
  const criminalFacts = sliceBetween(text, /[（(【]?罪となるべき事実[）)】]?/, /[（(【]証拠の標目|[（(【]法令の適用|[（(【]事実認定の補足/, 520);
  // Fallback for judgments that open the 事案の概要 section without the stock "本件は…事案である" sentence.
  const overview = sliceBetween(text, /事案の概要(?:等)?/, /前提事実|争いのない事実|当事者の主張|争点/, 420);
  const summary = civilSummary ? civilSummary[0] : criminalFacts || overview;
  const sentencingReason = sliceBetween(text, /[（(【]量刑の理由[）)】]/, /よって[、，]主文|令和\d+年\d+月\d+日[^。]{0,30}裁判所/, 520);

  let keywordHits = 0;
  for (const kw of keywords) keywordHits += text.split(kw).length - 1;

  // Prefer the court's own reasoning (当裁判所の判断 / 争点に対する判断) over the parties' allegations.
  const reasoningAt = text.search(/当裁判所の判断|争点に対する判断|裁判所の判断/);
  const reasoning = reasoningAt >= 0 ? text.slice(reasoningAt) : text;
  const excerpts = [];
  let cursor = 0;
  while (excerpts.length < 3 && keywords.length > 0) {
    let best = -1;
    for (const kw of keywords) {
      const at = reasoning.indexOf(kw, cursor);
      if (at >= 0 && (best < 0 || at < best)) best = at;
    }
    if (best < 0) break;
    const sentenceStart = Math.max(reasoning.lastIndexOf('。', best) + 1, best - 160);
    const passage = reasoning.slice(sentenceStart, sentenceStart + 280);
    const lastStop = passage.lastIndexOf('。');
    excerpts.push((lastStop > 80 ? passage.slice(0, lastStop + 1) : `${passage}…`).trim());
    cursor = sentenceStart + 900; // spread passages across the reasoning instead of taking adjacent sentences
  }
  return { disposition, summary, sentencingReason, excerpts, keywordHits };
}

async function fetchResponse(url, accept) {
  if (!url.startsWith(`${ORIGIN}/hanrei/`) && !url.startsWith(`${ORIGIN}/assets/hanrei/`)) {
    throw new Error(`Blocked non-courts.go.jp URL: ${url}`);
  }
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'precedent-registry-sync/1.0 (weekly; low volume)', Accept: accept },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res;
    } catch (err) {
      lastErr = err;
      await sleep(REQUEST_GAP_MS * attempt * 2);
    }
  }
  throw new Error(`Failed to fetch ${url}: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
}

async function fetchHtml(url) {
  return (await fetchResponse(url, 'text/html')).text();
}

let pdftotextAvailable = null;
function hasPdftotext() {
  if (pdftotextAvailable === null) {
    pdftotextAvailable = spawnSync('pdftotext', ['-v'], { encoding: 'utf8' }).error === undefined;
  }
  return pdftotextAvailable;
}

/** Downloads the official full-text PDF and returns its text ('' when unavailable or too large). */
async function fetchJudgmentText(sourceId, workDir) {
  if (!hasPdftotext()) return '';
  const res = await fetchResponse(`${ORIGIN}/assets/hanrei/hanrei-pdf-${sourceId}.pdf`, 'application/pdf');
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length === 0 || bytes.length > MAX_PDF_BYTES) return '';
  const pdfPath = join(workDir, `${sourceId}.pdf`);
  writeFileSync(pdfPath, bytes);
  const out = spawnSync('pdftotext', ['-enc', 'UTF-8', '-nopgbrk', pdfPath, '-'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  rmSync(pdfPath, { force: true });
  return out.status === 0 ? out.stdout : '';
}

function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

/** Builds one synced registry entry from the list row, the detail page fields and the extracted judgment parts. */
export function buildSyncedEntry(row, fields, parts, topicKey) {
  const dateJa = (fields['裁判年月日'] ?? row.dateJa ?? '').replace(/\s+/g, '') || row.dateJa;
  const date = japaneseDateToIso(dateJa);
  const caseNumber = (fields['事件番号'] ?? row.caseNumber ?? '').replace(/\s+/g, '').replace(/号$/, '') || row.caseNumber;
  if (!date || !caseNumber) return null;
  const court =
    (fields['法廷名'] ?? fields['裁判所名・部'] ?? fields['裁判所名'] ?? row.court ?? '')
      .replace(/\s+/g, '')
      .replace(/^(.+?裁判所)\1/, '$1') || row.court; // the official page sometimes repeats the court name before the 部
  const type = (fields['裁判種別'] ?? '').replace(/\s+/g, '');
  const reporter = (fields['判例集等巻・号・頁'] ?? fields['高裁判例集登載巻・号・頁'] ?? '').replace(/\s+/g, ' ').trim();
  return {
    id: `courts-${row.sourceId}`,
    sourceId: String(row.sourceId),
    citation: `${court} ${dateJa}${type ? ` ${type}` : ''}${reporter ? ` ${reporter}` : ''}（${caseNumber}）`,
    court,
    courtLevel: courtLevelOf(court),
    date,
    caseNumber,
    caseName: (fields['事件名'] ?? row.caseName ?? '').replace(/\s+/g, ' ').trim().slice(0, 200),
    type,
    result: (fields['結果'] ?? '').replace(/\s+/g, ' ').trim(),
    reporter,
    topicKeys: [topicKey],
    issue: (fields['判示事項'] ?? fields['判示事項の要旨'] ?? '').slice(0, MAX_FIELD_CHARS),
    rule: (fields['裁判要旨'] ?? '').slice(0, MAX_FIELD_CHARS),
    laws: splitReferencedLaws(fields['参照法条']),
    disposition: parts.disposition,
    summary: parts.summary,
    sentencingReason: parts.sentencingReason,
    excerpts: parts.excerpts,
    sourceUrl: `${ORIGIN}/hanrei/${row.sourceId}/${row.detailType}/index.html`,
  };
}

/** Merges freshly fetched entries into the existing list (by id), newest first, bounded. Pure for testing. */
export function mergeSyncedEntries(existing, fetched, maxEntries = MAX_SYNCED_ENTRIES) {
  const byId = new Map(existing.map((e) => [e.id, e]));
  let added = 0;
  let updated = 0;
  for (const entry of fetched) {
    const prev = byId.get(entry.id);
    const next = prev
      ? { ...prev, ...entry, topicKeys: [...new Set([...(prev.topicKeys ?? []), ...(entry.topicKeys ?? [])])] }
      : entry;
    if (!prev) added += 1;
    else if (JSON.stringify(prev) !== JSON.stringify(next)) updated += 1;
    byId.set(entry.id, next);
  }
  const merged = [...byId.values()]
    .sort((a, b) => (a.date === b.date ? b.id.localeCompare(a.id) : b.date.localeCompare(a.date)))
    .slice(0, maxEntries);
  return { merged, added, updated };
}

function argNumber(flag, fallback) {
  const i = process.argv.indexOf(flag);
  const n = i >= 0 ? Number(process.argv[i + 1]) : NaN;
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

async function syncAllCourts() {
  const pages = argNumber('--pages', 1);
  const maxNewPerTopic = argNumber('--max-new', 8);
  const current = readJson(SYNCED_PATH, null);
  const existing = Array.isArray(current?.precedents) ? current.precedents : [];
  const existingById = new Map(existing.map((e) => [e.id, e]));
  const rejected = new Set(Array.isArray(current?.rejectedSourceIds) ? current.rejectedSourceIds.map(String) : []);
  const rejectedBefore = rejected.size;
  const workDir = mkdtempSync(join(tmpdir(), 'japan-precedents-'));
  const fetched = [];
  let listedRows = 0;

  if (!hasPdftotext()) {
    console.warn('pdftotext が見つかりません。公式の判示事項がある裁判例だけを保存します（poppler-utils を入れると主文・事案の概要も抽出します）。');
  }

  try {
    for (const topic of SYNC_TOPICS) {
      let newCount = 0; // per-topic budget so one busy topic cannot crowd out the others
      for (let page = 0; page < pages; page += 1) {
        const params = new URLSearchParams({ sort: '1' });
        if (topic.query1) params.set('query1', topic.query1);
        if (topic.query2) params.set('query2', topic.query2);
        if (page > 0) params.set('offset', String(page * PAGE_SIZE));
        const listUrl = topic.listUrl ?? `${INTEGRATED_SEARCH_URL}?${params.toString()}`;
        await sleep(REQUEST_GAP_MS);
        const rows = parseListRows(await fetchHtml(listUrl));
        listedRows += rows.length;
        if (rows.length === 0 && page === 0) {
          // The official search shows nothing when a query exceeds its 2000-hit cap: narrow the topic with `query2`.
          console.warn(`! 「${topic.label}」の一覧は0件でした（検索上限超過の可能性。query2 で絞り込んでください）。`);
        }
        for (const row of rows) {
          const id = `courts-${row.sourceId}`;
          const known = existingById.get(id) ?? fetched.find((e) => e.id === id);
          if (known) {
            // Already stored: only tag the extra topic (no network).
            if (!known.topicKeys?.includes(topic.key)) fetched.push({ ...known, topicKeys: [topic.key] });
            continue;
          }
          if (rejected.has(row.sourceId)) continue;
          const nameMatches = Boolean(topic.nameRe?.test(row.caseName));
          if (topic.nameRequired && !nameMatches) continue;
          const keywordEligible = KEYWORD_MATCH_NAME_RE.test(row.caseName) && !KEYWORD_MATCH_EXCLUDE_RE.test(row.caseName);
          if (!topic.acceptAll && !nameMatches && !keywordEligible) continue;
          if (!topic.acceptAll && newCount >= maxNewPerTopic) continue;

          await sleep(REQUEST_GAP_MS);
          const fields = parseDetailFields(await fetchHtml(`${ORIGIN}/hanrei/${row.sourceId}/${row.detailType}/index.html`));
          let rawText = '';
          // Supreme Court pages carry an official 判示事項 / 裁判要旨, so only lower-court PDFs are downloaded.
          if (row.hasPdf && !topic.acceptAll) {
            await sleep(REQUEST_GAP_MS);
            rawText = await fetchJudgmentText(row.sourceId, workDir).catch(() => '');
          }
          const parts = extractJudgmentParts(rawText, topic.keywords);
          const entry = buildSyncedEntry(row, fields, parts, topic.key);
          const hasContent = Boolean(entry && (entry.issue || entry.rule || entry.summary || entry.disposition));
          const relevant = topic.acceptAll || nameMatches || parts.keywordHits >= MIN_KEYWORD_HITS;
          if (!entry || !hasContent) continue; // retried later (e.g. 判示事項 not published yet)
          if (!relevant) {
            if (rawText) rejected.add(row.sourceId); // judged off-topic from its full text: never download again
            continue;
          }
          fetched.push(entry);
          newCount += 1;
          console.log(`+ [${topic.label}] ${entry.citation} ${entry.caseName}`);
        }
        if (rows.length < PAGE_SIZE) break;
      }
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }

  if (listedRows === 0) {
    throw new Error('どの一覧からも1件も取得できませんでした（サイト構造が変わった可能性があります）。');
  }
  const { merged, added, updated } = mergeSyncedEntries(existing, fetched);
  if (added === 0 && updated === 0 && rejected.size === rejectedBefore && current) {
    console.log(`変更なし（登録済み ${existing.length} 件）`);
    return;
  }
  writeJson(SYNCED_PATH, {
    schemaVersion: 1,
    description:
      '裁判所公式サイト（裁判例検索）から週次で自動取得した裁判例。最高裁・高裁・地裁・簡裁・家裁を含む。issue / rule / laws は公式記載のまま、disposition（主文）・summary（事案の概要または罪となるべき事実）・sentencingReason（量刑の理由）・excerpts（裁判所の判断部分の抜粋）は判決全文 PDF からの機械抽出。サーバー条文への当てはめは未整理のため、search_japan_precedents の検索対象としてのみ使う。',
    source: `${ORIGIN}/hanrei/search1/index.html`,
    topics: Object.fromEntries(SYNC_TOPICS.map((t) => [t.key, t.label])),
    updatedAt: new Date().toISOString().slice(0, 10),
    precedents: merged,
    rejectedSourceIds: [...rejected].sort((a, b) => Number(a) - Number(b)).slice(-MAX_REJECTED_IDS),
  });
  console.log(`更新: 追加 ${added} 件 / 内容更新 ${updated} 件 / 合計 ${merged.length} 件 / 対象外として記録 ${rejected.size} 件`);
}

/** Normalizes reporter citations so `刑集14巻4号416頁` and `刑集 第14巻4号416頁` compare equal. */
export function normalizeReporter(raw) {
  return String(raw ?? '')
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[\s\u3000第]/g, '')
    .replace(/最高裁判所(刑事|民事)判例集/g, (_, k) => (k === '刑事' ? '刑集' : '民集'))
    .replace(/最高裁判所裁判集(刑事|民事)/g, (_, k) => (k === '刑事' ? '集刑' : '集民'));
}

async function verifyCurated() {
  const registry = readJson(CURATED_PATH, null);
  if (!registry || !Array.isArray(registry.precedents)) throw new Error('curated registry が読めません。');
  let verified = 0;
  const unresolved = [];
  for (const p of registry.precedents) {
    const era = isoToJapaneseEra(p.date);
    if (p.authority !== 'supreme' || !era || !String(p.court).startsWith('最高裁判所')) {
      unresolved.push(`${p.id}: 最高裁判例検索の対象外（${p.court}）`);
      continue;
    }
    const wantReporter = normalizeReporter(String(p.citation).split(/\s+/).slice(1).join(''));
    const params = new URLSearchParams({
      courtCaseType: '1',
      'filter[judgeDateMode]': '1',
      'filter[judgeGengoFrom]': era.gengo,
      'filter[judgeYearFrom]': String(era.year),
      'filter[judgeMonthFrom]': String(era.month),
      'filter[judgeDayFrom]': String(era.day),
    });
    await sleep(REQUEST_GAP_MS);
    const rows = parseListRows(await fetchHtml(`${SUPREME_SEARCH_URL}?${params.toString()}`));
    let match = null;
    for (const row of rows.slice(0, 40)) {
      await sleep(REQUEST_GAP_MS);
      const f = parseDetailFields(await fetchHtml(`${ORIGIN}/hanrei/${row.sourceId}/detail2/index.html`));
      if (japaneseDateToIso(f['裁判年月日']) !== p.date) continue;
      if (wantReporter && normalizeReporter(f['判例集等巻・号・頁']).includes(wantReporter)) {
        match = { id: row.sourceId, f };
        break;
      }
    }
    if (!match) {
      p.verification = 'unverified';
      unresolved.push(`${p.id}: ${p.citation} が見つかりません（同日の候補 ${rows.length} 件）`);
      continue;
    }
    const officialCourt = (match.f['法廷名'] ?? '').replace(/\s+/g, '');
    if (officialCourt && officialCourt !== p.court) {
      unresolved.push(`${p.id}: 法廷名を公式記載に修正（${p.court} → ${officialCourt}）`);
      p.court = officialCourt;
    }
    p.caseNumber = (match.f['事件番号'] ?? '').replace(/\s+/g, '');
    p.verification = 'verified';
    p.sourceUrl = `${ORIGIN}/hanrei/${match.id}/detail2/index.html`;
    verified += 1;
    console.log(`OK  ${p.id}  ${p.caseNumber}  ${(match.f['判示事項'] ?? '').replace(/\s+/g, ' ').slice(0, 70)}`);
  }
  writeJson(CURATED_PATH, registry);
  console.log(`\n照合済み ${verified} / ${registry.precedents.length} 件`);
  if (unresolved.length > 0) console.log(`要確認:\n- ${unresolved.join('\n- ')}`);
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedDirectly) {
  const run = process.argv.includes('--verify-curated') ? verifyCurated : syncAllCourts;
  run().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
