/**
 * 法令集の画面。D1もfetchも触らない純関数だけを置く。
 * 法令本文はbotが押し込んだ未信頼テキストなので、必ずescapeHtmlを通す。
 *
 * 構成はe-Gov法令検索に倣う（検索band / 2段ヘッダ / 沿革・目次のsidebar + 条文本文）。
 * 色・書体・余白はデジタル庁デザインシステム(DADS)に合わせ、値は
 * @digital-go-jp/design-tokens v2.0.1 の tokens-simple.css から写している。
 */

export const STATUS_ORDER = ['active', 'suspended', 'unconstitutional', 'superseded', 'repealed'];

const STATUS_CLASS = {
  active: 'ok',
  suspended: 'warn',
  unconstitutional: 'error',
  superseded: 'past',
  repealed: 'past'
};

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[character]);
}

export function formatDate(milliseconds, offsetMinutes = 540) {
  if (milliseconds === null || milliseconds === undefined || milliseconds === '') return '-';
  const value = Number(milliseconds);
  if (!Number.isFinite(value)) return '-';
  const shifted = new Date(value + offsetMinutes * 60_000);
  return `${shifted.getUTCFullYear()}年${shifted.getUTCMonth() + 1}月${shifted.getUTCDate()}日`;
}

export function instrumentPath(row) {
  const base = row.type === 'constitution' ? '/constitution' : '/law';
  return `${base}/${encodeURIComponent(row.instrument_id)}`;
}

export function sortInstruments(rows) {
  return [...rows].sort((left, right) => {
    const rank = STATUS_ORDER.indexOf(left.status) - STATUS_ORDER.indexOf(right.status);
    return rank || Number(right.effective_at) - Number(left.effective_at)
      || Number(right.version) - Number(left.version);
  });
}

/**
 * 憲法本文から実行規則ブロックを切り離す。条文と機械可読な規則は読み方が違う。
 */
export function splitConstitution(content) {
  const text = String(content ?? '');
  const match = text.match(/```governance-rules\n([\s\S]*?)```/);
  if (!match) return { prose: text.trim(), rules: null };
  return { prose: text.replace(match[0], '').trim(), rules: match[1].trim() };
}

/**
 * 見出しと段落だけの素朴な構造化。HTMLとして解釈させないため、
 * 返すのは文字列ではなくblockの配列にする。
 */
export function outlineBlocks(markdown) {
  const blocks = [];
  for (const line of String(markdown ?? '').split('\n')) {
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      blocks.push({ kind: 'heading', level: heading[1].length, text: heading[2].trim() });
      continue;
    }
    if (!line.trim()) continue;
    const previous = blocks.at(-1);
    if (previous?.kind === 'paragraph') previous.text += `\n${line}`;
    else blocks.push({ kind: 'paragraph', text: line });
  }
  return blocks;
}

export function matchesQuery(row, query) {
  const needle = String(query ?? '').trim().toLowerCase();
  if (!needle) return true;
  const provisions = row.provisions_json ?? '';
  return `${row.title}\n${row.code}\n${row.text}\n${provisions}`.toLowerCase().includes(needle);
}

export function parseProvisions(row) {
  if (!row?.provisions_json) return null;
  try {
    return JSON.parse(row.provisions_json);
  } catch {
    return null;
  }
}

function badge(row) {
  return `<span class="badge badge-${STATUS_CLASS[row.status] ?? 'past'}">${escapeHtml(row.publication_status)}</span>`;
}

function excerpt(row, length = 110) {
  const line = String(row.text ?? '')
    .split(/\n+/)
    .find((entry) => entry.trim() && !entry.trim().startsWith('#'))
    ?? '';
  return line.length > length ? `${line.slice(0, length)}…` : line;
}

/**
 * DADSのトークンをそのまま変数に置く。本文16px以上、行高1.5以上、
 * テキストのコントラスト比4.5:1以上という基本デザインの規定に合わせる。
 */
function styles() {
  return `
  :root {
    --blue-900: #0017c1;
    --blue-1000: #00118f;
    --blue-50: #e8f1fe;
    --purple-900: #5109ad;
    --green-800: #197a4b;
    --red-800: #ec0000;
    --yellow-400: #ffc700;
    --yellow-700: #b78f00;
    --gray-50: #f2f2f2;
    --gray-200: #cccccc;
    --gray-536: #767676;
    --gray-600: #666666;
    --gray-700: #4d4d4d;
    --gray-900: #1a1a1a;
    --white: #ffffff;
    --black: #000000;
    --ink: var(--gray-900);
    --muted: var(--gray-536);
    --line: var(--gray-200);
    --bg: var(--gray-50);
    --link: var(--blue-900);
    --primary: var(--blue-900);
    --primary-hover: var(--blue-1000);
    --measure: 60rem;
  }
  * { box-sizing: border-box; }
  html { -webkit-text-size-adjust: 100%; }
  body {
    margin: 0; background: var(--bg); color: var(--ink);
    font-size: 16px; line-height: 1.7;
    font-family: 'Noto Sans JP', 'Hiragino Sans', 'Yu Gothic Medium', Meiryo, system-ui, sans-serif;
  }
  a { color: var(--link); text-underline-offset: .15em; }
  a:visited { color: var(--purple-900); }
  a:hover { color: var(--primary-hover); }
  :focus-visible {
    outline: 3px solid var(--yellow-400); outline-offset: 1px;
    box-shadow: 0 0 0 1px var(--black); border-radius: 2px;
  }
  .skip {
    position: absolute; left: -9999px; top: 0; z-index: 10;
    background: var(--white); color: var(--link); padding: .5rem 1rem;
  }
  .skip:focus { left: .5rem; top: .5rem; }

  .site-header { background: var(--white); border-bottom: 1px solid var(--line); }
  .site-header .inner, .doc-header .inner, .page, .site-footer .inner, .search-band form {
    max-width: var(--measure); margin: 0 auto; padding-left: clamp(1rem, 4vw, 2rem); padding-right: clamp(1rem, 4vw, 2rem);
  }
  .site-header .inner {
    display: flex; align-items: center; justify-content: space-between; gap: 1rem; min-height: 56px;
  }
  .brand { display: flex; align-items: baseline; gap: .6rem; text-decoration: none; color: var(--ink); }
  .brand-mark { font-size: 1.25rem; font-weight: 700; color: var(--primary); letter-spacing: .04em; }
  .brand-name { font-size: 1rem; font-weight: 700; }
  .site-header nav a { font-size: .875rem; margin-left: 1.25rem; }

  .doc-header { background: var(--white); border-bottom: 1px solid var(--line); }
  .doc-header .inner {
    display: flex; align-items: center; justify-content: space-between;
    gap: 1rem; min-height: 52px; flex-wrap: wrap;
  }
  .doc-header h1 { font-size: 1.125rem; font-weight: 700; margin: 0; line-height: 1.5; }
  .doc-header .sub { color: var(--gray-700); font-weight: 400; font-size: .9375rem; }

  .search-band { background: var(--white); border-bottom: 1px solid var(--line); padding: 1.5rem 0 1.75rem; }
  fieldset.scope {
    border: 0; margin: 0 0 .75rem; padding: 0;
    display: flex; flex-wrap: wrap; gap: .25rem 1.5rem; align-items: center;
  }
  fieldset.scope legend { float: left; font-size: .875rem; color: var(--gray-700); padding: 0 .75rem 0 0; }
  .radio { display: inline-flex; align-items: center; gap: .4rem; font-size: .9375rem; min-height: 32px; }
  .radio input { width: 1.125rem; height: 1.125rem; accent-color: var(--primary); }
  .filters { background: var(--gray-50); border: 1px solid var(--line); padding: .6rem .9rem; margin-bottom: .9rem; }
  .filters fieldset.scope { margin: 0; }
  .search-row { display: flex; }
  .search-row input[type="search"] {
    flex: 1 1 auto; min-width: 0; font: inherit; color: var(--ink); background: var(--white);
    border: 1px solid var(--gray-600); border-right: 0; padding: .65rem .8rem; min-height: 48px;
  }
  .search-row button {
    flex: 0 0 auto; font: inherit; font-weight: 700; color: var(--white);
    background: var(--primary); border: 1px solid var(--primary);
    padding: 0 1.5rem; min-height: 48px; cursor: pointer;
  }
  .search-row button:hover { background: var(--primary-hover); border-color: var(--primary-hover); }

  .page { padding-top: 1.5rem; padding-bottom: 3rem; }
  .split { display: grid; grid-template-columns: 17rem minmax(0, 1fr); gap: 1.5rem; align-items: start; }
  /* 画面が狭いときは、目次より先に本文を読ませる。 */
  @media (max-width: 52rem) {
    .split { grid-template-columns: minmax(0, 1fr); }
    .split > main.doc { order: 1; }
    .split > aside.side { order: 2; }
  }
  .panel { background: var(--white); border: 1px solid var(--line); }
  .panel h2 {
    font-size: .875rem; margin: 0; padding: .6rem .9rem; background: var(--gray-50);
    border-bottom: 1px solid var(--line); color: var(--gray-700); font-weight: 700;
  }
  aside.side { position: sticky; top: 1rem; display: grid; gap: 1rem; }
  @media (max-width: 52rem) { aside.side { position: static; } }
  .side ol { list-style: none; margin: 0; padding: .4rem 0; }
  .side li a, .side li span { display: block; padding: .35rem .9rem; font-size: .9375rem; text-decoration: none; }
  .side li a:hover { background: var(--blue-50); text-decoration: underline; }
  .side li .current { font-weight: 700; background: var(--blue-50); }
  .side .note { padding: .5rem .9rem; margin: 0; font-size: .875rem; color: var(--gray-700); }

  main.doc { background: var(--white); border: 1px solid var(--line); padding: 1.5rem clamp(1rem, 3vw, 2rem) 2rem; }
  .doc-meta {
    display: flex; flex-wrap: wrap; gap: .5rem .75rem; align-items: center; margin: 0;
    padding-bottom: .9rem; border-bottom: 1px solid var(--line); font-size: .9375rem; color: var(--gray-700);
  }
  .tabs { display: flex; flex-wrap: wrap; margin: 1.1rem 0 1.4rem; justify-content: center; }
  .tabs a {
    font-size: .9375rem; text-decoration: none; color: var(--ink); background: var(--white);
    border: 1px solid var(--gray-600); padding: .45rem 1.1rem; margin-left: -1px;
    min-height: 40px; display: inline-flex; align-items: center;
  }
  .tabs a:first-child { margin-left: 0; }
  .tabs a:hover { background: var(--blue-50); }
  h2.section {
    font-size: 1.125rem; font-weight: 700; margin: 2rem 0 .8rem;
    padding-bottom: .4rem; border-bottom: 2px solid var(--gray-900); scroll-margin-top: 1rem;
  }
  h3 { font-size: 1rem; font-weight: 700; margin: 1.4rem 0 .3rem; }
  .law-title { font-size: 1.5rem; font-weight: 700; text-align: center; margin: 1.4rem 0 1.8rem; line-height: 1.5; }
  .lede { margin: 0 0 1rem; text-indent: 1em; }
  ol.articles { list-style: none; margin: 0; padding: 0; }
  .article { margin: 0 0 .9rem; padding-left: 5.5em; text-indent: -5.5em; scroll-margin-top: 1rem; }
  /* text-indentは継承するので、ぶら下げの番号側では打ち消す。 */
  .article .num { font-weight: 700; display: inline-block; min-width: 5em; text-indent: 0; }
  /* 項番号は条番号より短いので、ぶら下げ幅も詰める。 */
  .article.item { padding-left: 2.5em; text-indent: -2.5em; margin-bottom: .5rem; }
  .article.item .num { min-width: 2em; font-weight: 400; }
  .offense { border-top: 1px solid var(--line); padding: .9rem 0 .2rem; }
  .label { font-size: .875rem; color: var(--gray-700); margin: .7rem 0 .1rem; font-weight: 700; }
  ul.plain { margin: .1rem 0 0; padding-left: 1.4rem; }
  .badge {
    display: inline-block; font-size: .875rem; line-height: 1.5; padding: .05rem .6rem;
    border: 1px solid currentColor; border-radius: 2px; font-weight: 700; white-space: nowrap;
  }
  .badge-ok { color: var(--green-800); background: #f0f9f4; }
  .badge-warn { color: var(--yellow-700); background: #fbf5e0; }
  .badge-error { color: var(--red-800); background: #fdeaea; }
  .badge-past { color: var(--gray-700); background: var(--gray-50); }
  .notice {
    border: 1px solid var(--line); border-left: 4px solid var(--yellow-700);
    background: var(--white); padding: .8rem 1rem; margin: 0 0 1.2rem;
  }
  .notice-error { border-left-color: var(--red-800); }
  pre.json {
    overflow-x: auto; padding: .8rem 1rem; font-size: .875rem; line-height: 1.7; margin: .4rem 0 0;
    background: var(--gray-50); border: 1px solid var(--line);
    font-family: 'Noto Sans Mono', ui-monospace, SFMono-Regular, Menlo, monospace;
  }
  details.rules summary { cursor: pointer; padding: .4rem 0; font-weight: 700; }
  .hash { color: var(--gray-700); font-size: .875rem; word-break: break-all; margin: 1.6rem 0 0; }
  .actions { display: flex; justify-content: flex-end; gap: 1.25rem; margin: 1.5rem 0 0; font-size: .9375rem; }

  .result-count { margin: 0 0 .75rem; color: var(--gray-700); font-size: .9375rem; }
  .group { margin-bottom: 1.75rem; }
  .group > h2 { font-size: 1.125rem; margin: 0 0 .6rem; padding-bottom: .35rem; border-bottom: 2px solid var(--gray-900); }
  table.laws { width: 100%; border-collapse: collapse; background: var(--white); }
  table.laws th, table.laws td { border: 1px solid var(--line); padding: .7rem .9rem; text-align: left; vertical-align: top; }
  table.laws th { background: var(--gray-50); font-size: .875rem; color: var(--gray-700); white-space: nowrap; }
  table.laws td.name a { font-weight: 700; }
  table.laws td.name p { margin: .2rem 0 0; font-size: .875rem; color: var(--gray-700); }
  table.laws td.when { white-space: nowrap; font-size: .9375rem; }
  @media (max-width: 40rem) {
    table.laws, table.laws tbody, table.laws tr, table.laws td { display: block; width: 100%; }
    table.laws thead { display: none; }
    table.laws tr { border: 1px solid var(--line); margin-bottom: .75rem; }
    table.laws td { border: 0; padding: .4rem .9rem; }
  }

  .site-footer { background: var(--gray-50); border-top: 1px solid var(--line); margin-top: 2rem; }
  .site-footer .inner { padding-top: 1.5rem; padding-bottom: 1.5rem; font-size: .875rem; color: var(--gray-700); }
  .site-footer ul { list-style: none; display: flex; flex-wrap: wrap; gap: 1.25rem; margin: .6rem 0 0; padding: 0; }
  .copyright { background: var(--gray-700); color: var(--white); text-align: center; font-size: .875rem; padding: .8rem 1rem; }

  .reading { max-width: 42rem; margin: 1rem auto 2rem; }
  .reading h2 { font-size: 1.25rem; margin-bottom: 1rem; }
  .reading h3 { color: var(--primary); margin: 1.25rem 0 .25rem; }
  .reading p, .provision p { line-height: 1.85; margin: 0 0 .75rem; overflow-wrap: anywhere; }
  .articles .provision { padding: .5rem 0; text-indent: 0; max-width: 44rem; }
  .provision strong { display:block; margin-bottom:.4rem; color:var(--gray-700); }
  .doc .lede { white-space:pre-line; }
  .doc details.rules { margin: 1rem 0; }
  @media print {
    .site-header, .search-band, aside.side, .tabs, .actions, .site-footer, .copyright, .skip { display: none; }
    body { background: var(--white); }
    main.doc, .panel { border: 0; }
    .split { display: block; }
  }`;
}

export function renderLayout({ title, guildId, docTitle = null, docSub = null, backHref = null, backLabel = '一覧へ戻る', body, search = null }) {
  const guild = encodeURIComponent(guildId);
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<meta name="description" content="このコミュニティの自主規約・運用方針白書・論点台帳・議案・審査記録の公開ポータルです。">
<style>${styles()}</style>
</head>
<body>
<a class="skip" href="#main">本文へ移動</a>
<header class="site-header">
  <div class="inner">
    <a class="brand" href="/?guild=${guild}">
      <span class="brand-mark">法令集</span>
      <span class="brand-name">統治ポータル</span>
    </a>
    <nav aria-label="サイト内">
      <a href="/?guild=${guild}">法令集</a>
      <a href="/whitepaper?guild=${guild}">白書・論点</a>
      <a href="/bills?guild=${guild}">議案</a>
      <a href="/cases?guild=${guild}">審査記録</a>
      <a href="/wiki">記憶</a>
    </nav>
  </div>
</header>
${docTitle ? `<div class="doc-header"><div class="inner">
  <h1>${escapeHtml(docTitle)}${docSub ? ` <span class="sub">${escapeHtml(docSub)}</span>` : ''}</h1>
  <a href="${escapeHtml(backHref ?? `/?guild=${guild}`)}">${escapeHtml(backLabel)}</a>
</div></div>` : ''}
${search ?? ''}
<div class="page" id="main">
${body}
</div>
<footer class="site-footer">
  <div class="inner">
    <p style="margin:0 0 .5rem">本サイトはコミュニティ自主規約の運用記録であり、法的助言・公的判断を行うものではありません。現実の日本法・Discord利用規約・サーバー運営者の法的対応義務が常に最優先されます。</p>
    <ul>
      <li><a href="/?guild=${guild}">法令集</a></li>
      <li><a href="/whitepaper?guild=${guild}">運用方針・白書</a></li>
      <li><a href="/dossiers?guild=${guild}">論点台帳</a></li>
      <li><a href="/precedents?guild=${guild}">適用基準集</a></li>
      <li><a href="/bills?guild=${guild}">議案一覧</a></li>
      <li><a href="/cases?guild=${guild}">審査・措置記録</a></li>
      <li><a href="/?guild=${guild}&amp;history=1">旧版・停止・廃止を含む一覧</a></li>
      <li><a href="/v1/laws?guild=${guild}">規約データ (JSON)</a></li>
      <li><a href="/wiki">記憶 (メンバー向け)</a></li>
    </ul>
  </div>
  <div class="copyright">コミュニティ自主規約の公開ポータル（個人情報・非公開弁明・発言原文転載を含まない匿名化資料を掲載しています）</div>
</footer>
</body>
</html>`;
}

function layout(opts) {
  return renderLayout(opts);
}

function searchBand(guildId, { query = '', type = '', history = false } = {}) {
  return `<div class="search-band">
<form method="get" action="/" role="search">
  <input type="hidden" name="guild" value="${escapeHtml(guildId)}">
  <fieldset class="scope">
    <legend>検索対象</legend>
    <label class="radio"><input type="radio" name="history" value=""${history ? '' : ' checked'}> 現行の法令</label>
    <label class="radio"><input type="radio" name="history" value="1"${history ? ' checked' : ''}> 旧版・停止・廃止も含む</label>
  </fieldset>
  <div class="filters">
    <fieldset class="scope">
      <legend>種別</legend>
      <label class="radio"><input type="radio" name="type" value=""${type ? '' : ' checked'}> すべて</label>
      <label class="radio"><input type="radio" name="type" value="constitution"${type === 'constitution' ? ' checked' : ''}> 憲法</label>
      <label class="radio"><input type="radio" name="type" value="law"${type === 'law' ? ' checked' : ''}> 法律</label>
    </fieldset>
  </div>
  <div class="search-row">
    <label class="skip" for="q">法令名・本文・条文を検索</label>
    <input type="search" id="q" name="q" value="${escapeHtml(query)}" placeholder="法令名・本文・条文を検索">
    <button type="submit">検索</button>
  </div>
</form>
</div>`;
}

function lawRow(guildId, row) {
  const articles = parseProvisions(row)?.articles?.length ?? 0;
  return `<tr>
    <td class="name">
      <a href="${instrumentPath(row)}?guild=${encodeURIComponent(guildId)}">${escapeHtml(row.title)}</a>
      <p>${escapeHtml(excerpt(row))}</p>
    </td>
    <td>${badge(row)}</td>
    <td class="when">第${escapeHtml(row.version)}版${articles ? `<br>全${articles}条` : ''}</td>
    <td class="when">${formatDate(row.effective_at)}${row.ended_at ? `<br>失効 ${formatDate(row.ended_at)}` : ''}</td>
  </tr>`;
}

export function renderList({ guildId, rows, query = '', type = '', history = false }) {
  const ordered = sortInstruments(rows);
  const groups = [
    { key: 'constitution', heading: '憲法', rows: ordered.filter((row) => row.type === 'constitution') },
    { key: 'law', heading: '法律', rows: ordered.filter((row) => row.type !== 'constitution') }
  ].filter((group) => group.rows.length);
  const table = (group) => `<section class="group">
    ${groups.length > 1 ? `<h2>${group.heading}</h2>` : ''}
    <table class="laws">
      <thead><tr><th scope="col">法令名</th><th scope="col">状態</th><th scope="col">版</th><th scope="col">施行日</th></tr></thead>
      <tbody>${group.rows.map((row) => lawRow(guildId, row)).join('\n')}</tbody>
    </table>
  </section>`;
  const empty = query
    ? `<p class="notice">「${escapeHtml(query)}」に一致する法令はありません。検索語を短くするか、「旧版・停止・廃止も含む」で探してください。</p>`
    : '<p class="notice">まだ公開された法令はありません。</p>';
  return layout({
    title: query ? `「${query}」の検索結果 - 法令集` : '法令集',
    guildId,
    search: searchBand(guildId, { query, type, history }),
    body: [
      ordered.length
        ? `<p class="result-count">${ordered.length}件${query ? `（「${escapeHtml(query)}」の検索結果）` : ''}${history ? ' / 旧版・停止・廃止を含む' : ''}</p>`
        : '',
      ordered.length ? groups.map(table).join('\n') : empty
    ].filter(Boolean).join('\n')
  });
}

function versionsPanel(guildId, versions, current) {
  if (!versions.length) return '';
  return `<section class="panel">
    <h2>沿革</h2>
    <ol>${sortInstruments(versions).map((row) => (String(row.instrument_id) === String(current.instrument_id)
    ? `<li><span class="current">第${escapeHtml(row.version)}版（表示中）<br>${formatDate(row.effective_at)} 施行</span></li>`
    : `<li><a href="${instrumentPath(row)}?guild=${encodeURIComponent(guildId)}">第${escapeHtml(row.version)}版<br>${formatDate(row.effective_at)} 施行</a></li>`)).join('')}
    </ol>
    ${versions.length < 2 ? '<p class="note">この法令はまだ改正されていません。</p>' : ''}
  </section>`;
}

function tocPanel(entries) {
  if (!entries.length) return '';
  return `<nav class="panel" aria-label="目次">
    <h2>目次</h2>
    <ol>${entries.map((entry) => `<li><a href="#${escapeHtml(entry.id)}">${escapeHtml(entry.label)}</a></li>`).join('')}</ol>
  </nav>`;
}

// Resolve before HTML escaping. Keep archive JSON, hashes, links and the legal source intact.
export function displayText(text, names = {}) {
  return String(text ?? '').replace(/<(#|@&)(\d{17,20})>|(?<!\d)(\d{17,20})(?!\d)/g,
    (raw, marker, mention, bare) => {
      const entry = names[mention ?? bare];
      if (marker === '#' && entry?.kind !== 'channel') return '［参照できないチャンネル］';
      if (marker === '@&' && entry?.kind !== 'role') return '［参照できないロール］';
      if (!entry) return raw;
      return (entry.kind === 'channel' ? '#' : '@') + entry.name;
    });
}

function referenceNote(row, names) {
  const refs = new Set((row.text + ' ' + row.provisions_json).match(/(?<!\d)\d{17,20}(?!\d)/g) ?? []);
  const labels = [...refs].filter(id => names[id]).map(id => escapeHtml(displayText(id, names)));
  return labels.length ? '<p class="doc-meta">Discordでの現在の名称　' + labels.join('　') + '</p>' : '';
}

// Reading aids are bound to the published version, never to a reusable law code.
const guides = new Map([
 ['460314e4a9a2e92cf2db2f0d425dc4b25b246f6cbda4ac2d9da61f6b9d8e8a9d',[
  ['攻撃の呼びかけ','このサーバーを拠点に、実際の攻撃を呼びかけたり、手配・指揮したりしてはいけません。'],
  ['自由にできること','技術解説、研究、知識の共有、被害相談は自由です。']]],
 ['f2584c2febce90cc2990c727d24d95185c7988e7290a9c64b8a1569565e02769',[
  ['広告を出す場所','広告は「リンク共有」に投稿してください。ほかのチャンネルへの広告は禁止です。'],
  ['自作物の紹介','自分の記事やプログラムを紹介するだけなら、広告には当たりません。']]],
 ['0a7527559f4bb55ea3ed7627179609fe1785a0d145a4ae2c73c766736417483e',[
  ['共有と招待','自作の記事やプログラムの紹介、通常のメンション、友達の招待は自由です。'],
  ['宣伝','広告は <#1269637837041565769> へ。自作の紹介だけなら広告には当たりません。'],
  ['コードの盗用','サーバー外での被害も相談できます。条文に記載された相談先のロールは現在確認できません。']]],
 ['36d887e84700d6f74d52aa224f9a386abba5ebefd8f167f1cb8937e88448d6f9',[
  ['相談・提案での禁止事項','相談や提案を扱うAIの指示を書き換えて、法律・権限・安全策を無視させようとする投稿は禁止です。'],
  ['議論は自由','引用、批判、分析、説明や正当な議論だけなら違反にはなりません。'],
  ['削除と戒告','違反が確認された場合、裁判を待たずにその投稿だけを削除し、本人に戒告します。削除にも戒告にも裁判所で異議を申し立てられます。']]],
 ['6eee9cd9925a83a2efc5bd9fd8a42cb022372e98b0c9c6efa4598db85ad3c1d2',[
  ['相談と救助','助けを求めることや相談すること自体は違反になりません。'],
  ['禁止される行為','故意の過量摂取（OD）と薬物乱用が対象です。勧誘や使用の助長も認められません。'],
  ['判断の条件','公示・施行後の本人の行為だと、本人の公開投稿から具体的に確認できる必要があります。冗談、うわさ、過去の体験談、適正な服薬だけでは認定できません。'],
  ['処分','通報後、裁判所が本人の弁明を聞く機会を設けます。全条件が立証された場合に限り、戒告か終身刑のうち必要最小限のものを選びます。上訴期間中と上訴審中は執行しません。'],
  ['終身刑','一審・上訴審・最終審のすべてで、違反と刑の必要性に全席が一致した場合だけです。本人は各審で反論できます。人による承認や拒否はありません。'],
  ['制限の範囲','<#1437420093259907175> での投稿、スレッド作成、返信だけを無期限に制限します。役職は変わりません。定期審査はなく、個別恩赦や裁判所による無効判断があります。']]],
 ['0ddb3c796f8916ec970d27c1fe4c023b67f1500e9f720463ea1ffd4caf4ef2fc',[
  ['国会','毎朝9時（日本時間）にAIが直近7日を点検します。法案を作らず、案内の改善や現状維持を選ぶこともあります。'],
  ['議会での相談','Botが開いたスレッドに誰でも書き込めます。新規相談は1人24時間に3件まで。返信は何回でもできます。'],
  ['議論と採決','意見を募るのは24時間、通常の審議は48時間です。意見がなくても審議し、同時に採決するのは最大5案です。'],
  ['通常法の投票','名簿に載ったobserverが投票します。投票時間は原則12時間以上。反対が賛成より多い場合だけ否決され、同数や無投票では拒否になりません。'],
  ['裁判と救済','行為当時の法律を使います。本人は証拠を確認して反論し、判断に不服があれば上訴できます。重大な処分の条件や恩赦は条文A3で確認できます。']]],
]);

const revisions = new Map([
  ['0598b7bf466a3739a20350113e6baa7b558a8d042289e2ba38776986b2ad2da3','0a7527559f4bb55ea3ed7627179609fe1785a0d145a4ae2c73c766736417483e'],
  ['08972b04f83ce6b9b559980b255d410c98d8a3179f749876f1b498af61644304','f2584c2febce90cc2990c727d24d95185c7988e7290a9c64b8a1569565e02769'],
  ['db8c7418c9b9f1368cd4d12a5d68536d087306c8f68853f41abea941af298b0a','460314e4a9a2e92cf2db2f0d425dc4b25b246f6cbda4ac2d9da61f6b9d8e8a9d'],
  ['ae7a4d7a5ab2565417817ddfaa4cd81c10afef098b8c115d9dd6af0a96061e7b','36d887e84700d6f74d52aa224f9a386abba5ebefd8f167f1cb8937e88448d6f9'],
]);

function readingGuide(row,names) {
  const version=revisions.get(row.content_hash) ?? row.content_hash;
  const entries=guides.get(version);
  if (!entries || row.status!=='active') return '';
  const lines=entries.map(([label,text])=>[label,revisions.has(row.content_hash) && label==='コードの盗用'
    ? 'サーバー内外の盗用や無断使用について相談できます。' : text]);
  if (['f2584c2febce90cc2990c727d24d95185c7988e7290a9c64b8a1569565e02769','460314e4a9a2e92cf2db2f0d425dc4b25b246f6cbda4ac2d9da61f6b9d8e8a9d'].includes(version))
    lines.push(['違反した場合','通報を受け、役職に関係なく本人の公開投稿を審査します。裁判所は弁明の機会を設け、違反が立証された場合に戒告します。上訴の受付中と審理中は執行しません。']);
  return `<section class="reading"><h2>この法律の要点</h2>
    ${lines.map(([label,text])=>`<h3>${escapeHtml(label)}</h3><p>${escapeHtml(displayText(text,names))}</p>`).join('')}
    <a href="#articles">正式な条文を読む ↓</a></section>`;
}

function articlesSection(provisions, names) {
  const articles = provisions?.articles ?? [];
  if (!articles.length) return { toc: [], body: '' };
  const toc = articles.map((article, idx) => {
    const id = article.code ? `a-${article.code}` : `a-${idx + 1}`;
    const label = displayText(
      String(article.text ?? '').match(/^第[^（\n]{1,10}条（[^）\n]+）/u)?.[0]
        ?? (article.heading ? `第${idx + 1}条（${article.heading}）` : article.code ?? `第${idx + 1}条`),
      names,
    );
    return { id, label };
  });
  const body = `<h2 class="section" id="articles">条文</h2>
  <ol class="articles">${articles.map((article, idx) => {
    const id = article.code ? `a-${article.code}` : `a-${idx + 1}`;
    const headingTag = /^第[^（\n]{1,10}条（/u.test(article.text ?? '')
      ? ''
      : `<strong>${escapeHtml(article.heading ? `第${idx + 1}条（${article.heading}）` : String(article.code ?? `第${idx + 1}条`))}</strong>`;
    return `
    <li class="article provision" id="${escapeHtml(id)}">
      ${headingTag}
      ${displayText(article.text,names).split(/\n+|(?<=。)(?=.{35})/u).filter(Boolean).map(line=>
        '<p>'+escapeHtml(line)+'</p>').join('')}
    </li>`;
  }).join('')}
  </ol>`;
  return { toc, body };
}

const V3_SANCTION_LABEL = {
  reprimand: '注意（記録のみ）',
  delete_message: '該当投稿の削除',
  timeout: 'タイムアウト（発言・リアクション停止）',
  attachments: '添付・リンク機能の一時制限',
  threads: 'スレッド作成の一時制限',
  stream: '画面共有・配信の一時制限',
  soundboard: 'サウンドボードの一時制限',
  voice_messages: '音声メッセージの一時制限',
  invites: '招待作成の一時制限',
  prison: '期間限定の利用制限',
  life: '無期限の利用制限（個別解除審査対象）',
};

function formatV3Duration(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return '';
  if (sec % 86400 === 0) return `${sec / 86400}日`;
  if (sec % 3600 === 0) return `${sec / 3600}時間`;
  if (sec % 60 === 0) return `${sec / 60}分`;
  return `${sec}秒`;
}

function sanctionLabel(sanction) {
  if (sanction && 'kind' in sanction && !('type' in sanction)) {
    const base = V3_SANCTION_LABEL[sanction.kind] ?? String(sanction.kind ?? '');
    const dur = sanction.durationSeconds ? `（上限 ${formatV3Duration(Number(sanction.durationSeconds))}）` : '';
    const del = sanction.deleteMessage && sanction.kind !== 'delete_message' ? '＋該当投稿の削除' : '';
    return `${base}${dur}${del}`;
  }
  const type = ({
    warning: '警告', restriction: '機能制限', timeout: '発言停止', kick: '追放', ban: '参加禁止'
  })[sanction?.type] ?? String(sanction?.type ?? '');
  const seconds = Number(sanction?.maximumSeconds);
  const limit = Number.isFinite(seconds) && seconds > 0 ? `　上限 ${Math.round(seconds / 60)}分` : '';
  const definition = sanction?.definitionCode ? `　定義 ${sanction.definitionCode}` : '';
  return `${type}${limit}${definition}`;
}

function offencesSection(provisions, names) {
  const offenses = provisions?.offenses?.length
    ? provisions.offenses
    : provisions?.offense
      ? [provisions.offense]
      : [];
  if (!offenses.length) return '';
  return `<h2 class="section" id="offenses">違反と処分</h2>${offenses.map((offense) => `
  <section class="offense">
    <h3>${escapeHtml(offense.title)}（${escapeHtml(offense.code)}）</h3>
    <p class="label">すべて満たしたときだけ違反になる要件</p>
    <ul class="plain">${(offense.elements ?? []).map((item) => `<li>${escapeHtml(displayText(item, names))}</li>`).join('')}</ul>
    ${offense.exceptions?.length ? `<p class="label">例外・保護される行為</p><ul class="plain">${offense.exceptions.map((item) => `<li>${escapeHtml(displayText(item, names))}</li>`).join('')}</ul>` : ''}
    <p class="label">科すことができる処分の上限</p>
    <ul class="plain">
      ${(offense.sanctions ?? []).map((sanction) => `<li>${escapeHtml(sanctionLabel(sanction))}</li>`).join('')}
      ${offense.deleteOnViolation ? '<li>違反確定時は該当投稿を自動削除</li>' : ''}
      ${offense.emergencyDelete ? '<li>緊急被害の恐れがある場合は審査受付時に暫定削除（証拠は非公開保全）</li>' : ''}
    </ul>
  </section>`).join('')}`;
}

function definitionsSection(provisions) {
  const definitions = provisions?.sanctionDefinitions ?? [];
  if (!definitions.length) return '';
  return `<h2 class="section" id="definitions">機能制限の定義</h2>${definitions.map((definition) => `
  <section class="offense">
    <h3>${escapeHtml(definition.title)}（${escapeHtml(definition.code)}）</h3>
    <p class="label">上限 ${Math.round(Number(definition.maximumDurationSeconds ?? 0) / 60)}分</p>
    <pre class="json">${escapeHtml(JSON.stringify(definition.rules, null, 2))}</pre>
  </section>`).join('')}`;
}

const PROCEDURE_LABELS = {
  parliament_agenda: '議題の検討', legislation_draft: '起草・改稿', ai_ratification: 'AIによる採択',
  constitutional_panel: '憲法審査', public_vote: '人間の公開投票', law_enactment: '公示・成立',
  police_review: '警察の判断', case_filing: '事件の受付', defense_window: '答弁期間',
  judicial_panel: '裁判所の判断', human_approval: '人間の執行承認', appeal_window: '上訴期間',
  sanction_execution: '処分の執行', contest_window: '不服申立て期間', agent_task: '調査・記録・提案',
  notice: '通知', wait: '待機', terminal: '終了'
};
const LEGAL_LABELS = {
  institution: '機関', procedure: '手続', regulation: '規律', binding: '職務の割当て',
  records: '記録', parliament: '国会', investigation: '調査', sanctions: '処分', votes: '投票',
  law: '通常法', constitutionalAmendment: '憲法改正', defaultScope: '標準の投票資格', allowedScopes: '認める投票資格',
  duration: '期間', earlyClose: '早期開票', yesRatio: '賛成割合', comparison: '成立の比較条件',
  quorumRatio: '定足数の割合', minimumBallots: '最低投票数', publicBallots: '公開投票',
  trustedVeto: '特別有権者の拒否', noRatio: '拒否となる反対割合', enabledForScope: '適用する投票範囲',
  denominator: '割合の分母', approvals: '執行の承認人数', timeoutAboveImmediate: '即時上限を超える発言停止',
  kick: '追放', ban: '参加禁止', approve: '採択', responsible: '責任あり', decision: '判断',
  constitutional: '合憲', unconstitutional: '違憲', propose: '提案', record: '記録',
  scope: '承認資格', rejectVotes: '執行を取りやめる拒否票数', excludeParties: '当事者を承認者から除外',
  all: '全員', trusted: '特別有権者', administrators: 'Discord管理者', operators: '統治運営者', designated: '指定ユーザー・ロール',
  users: '指定ユーザー', roles: '指定ロール', humanVeto: '人間の拒否権', veto: '独立した拒否権', gt: 'を超える', gte: '以上',
  all_ballots_cast: '全員の投票で開票', never: '期限まで待つ', decisive_cast_ballots: '有効な賛否票',
  maximumVisits: '実施回数の上限', institutionId: '担当機関'
};

function legalValue(value, key = '', names = {}) {
  if (Array.isArray(value)) return `<ul class="plain">${value.map((entry) => `<li>${legalValue(entry, key, names)}</li>`).join('')}</ul>`;
  if (value && typeof value === 'object') return `<dl>${Object.entries(value).map(([name, entry]) => `<dt>${escapeHtml(LEGAL_LABELS[name] ?? name)}</dt><dd>${legalValue(entry, name, names)}</dd>`).join('')}</dl>`;
  if (typeof value === 'boolean') return value ? 'あり' : 'なし';
  if (typeof value === 'number' && ['yesRatio', 'quorumRatio', 'noRatio'].includes(key)) return value === 2 / 3 ? '3分の2' : `${value * 100}%`;
  const duration = typeof value === 'string' ? /^(\d+)(m|h|d)$/.exec(value) : null;
  return escapeHtml(duration ? `${duration[1]}${({ m: '分', h: '時間', d: '日' })[duration[2]]}` : LEGAL_LABELS[value] ?? displayText(value, names));
}

function governanceSection(provisions, names) {
  const describe = value => legalValue(value, '', names);
  const definitions = provisions?.governance;
  if (!Array.isArray(definitions) || !definitions.length) return '';
  return `<h2 class="section" id="governance">統治機関・手続・投票と承認</h2>${definitions.map((definition) => {
    const value = definition.value ?? {};
    let description = '';
    if (definition.kind === 'institution') description = `<p>${escapeHtml(displayText(value.mandate, names))}</p><p>AI ${escapeHtml(value.seats)}席 / 判断に必要な票数</p>${describe(value.required)}`;
    else if (definition.kind === 'procedure') {
      const states = value.states ?? {};
      const stageName = (key) => `${PROCEDURE_LABELS[states[key]?.handler] ?? key}（${key}）`;
      description = `<p>${escapeHtml(displayText(value.mandate, names))}</p><p>開始: ${escapeHtml(stageName(value.initial))}</p>
        ${value.trigger ? `<div>開始条件: ${describe(value.trigger)}</div>` : ''}
        <table class="laws"><thead><tr><th scope="col">段階</th><th scope="col">期間・条件</th><th scope="col">次の段階</th></tr></thead><tbody>${Object.entries(states).map(([key, state]) => `<tr>
          <th scope="row">${escapeHtml(stageName(key))}</th>
          <td>${state.duration ? describe(state.duration) : '期間の指定なし'}${describe(state.config)}</td>
          <td>${Object.entries(state.on ?? {}).map(([outcome, target]) => `${escapeHtml(LEGAL_LABELS[outcome] ?? outcome)} → ${escapeHtml(stageName(target))}`).join('<br>') || '終了'}</td>
        </tr>`).join('')}</tbody></table>`;
    } else description = describe(value);
    return `<section class="offense"><h3>${escapeHtml(value.name ?? LEGAL_LABELS[definition.key] ?? definition.key)}</h3>
      <p class="label">${escapeHtml(LEGAL_LABELS[definition.kind] ?? definition.kind)} / 根拠条項 ${escapeHtml(definition.article)}</p>
      ${description}<details class="rules"><summary>実行定義の原文</summary><pre class="json">${escapeHtml(JSON.stringify(definition, null, 2))}</pre></details></section>`;
  }).join('')}`;
}

function tabs(entries) {
  if (entries.length < 2) return '';
  return `<div class="tabs">${entries.map((entry) => `<a href="#${escapeHtml(entry.id)}">${escapeHtml(entry.label)}</a>`).join('')}</div>`;
}

export function renderLaw({ guildId, row, versions = [], names = {} }) {
  const provisions = parseProvisions(row);
  const { toc, body } = articlesSection(provisions, names);
  const rows = provisions?.articles ?? [];
  const exact = rows.length && [rows.map(a=>a.text),rows.map(a=>a.code+' '+a.text)]
    .some(parts=>parts.join('\n')===row.text);
  const guide=exact ? readingGuide(row,names) : '';
  const showOffenses = Boolean(
    (provisions?.offenses?.length && !(exact && provisions.offenses.every(o=>o.civic && !o.sanctions?.length)))
    || provisions?.offense
  );
  const current = versions.find((entry) => entry.status === 'active');
  const outdated = current && String(current.instrument_id) !== String(row.instrument_id)
    ? `<p class="notice">これは過去の版です。<a href="${instrumentPath(current)}?guild=${encodeURIComponent(guildId)}">現行版（第${escapeHtml(current.version)}版）を見る</a></p>`
    : '';
  const halted = row.status !== 'active' && !outdated
    ? `<p class="notice notice-error">この法令は${escapeHtml(row.publication_status)}です。執行されません。</p>`
    : '';
  const sections = [
    toc.length ? { id: 'articles', label: '条文' } : null,
    showOffenses ? { id: 'offenses', label: '違反と処分' } : null,
    provisions?.sanctionDefinitions?.length ? { id: 'definitions', label: '機能制限の定義' } : null,
    provisions?.governance?.length ? { id: 'procedure-data', label: '統治機関・手続・投票と承認' } : null
  ].filter(Boolean);
  return layout({
    title: `${row.title} - 法令集`,
    guildId,
    docTitle: row.title,
    docSub: `第${row.version}版`,
    body: `<div class="split">
  <aside class="side">
    ${versionsPanel(guildId, versions, row)}
    ${tocPanel(toc)}
  </aside>
  <main class="doc">
    <p class="doc-meta">${badge(row)}<span>${formatDate(row.effective_at)} 施行</span>${row.ended_at ? `<span>${formatDate(row.ended_at)} 失効</span>` : ''}<span>第${escapeHtml(row.version)}版</span></p>
    ${outdated}${halted}
    ${guide || '<h2 class="law-title">'+escapeHtml(row.title)+'</h2>'}
    ${tabs(sections)}
    ${exact ? '' : '<p class="lede">'+escapeHtml(displayText(row.text, names))+'</p>'}
    ${body}
    ${showOffenses ? offencesSection(provisions, names) : ''}
    ${definitionsSection(provisions)}
    ${provisions?.governance?.length ? '<details class="rules" id="procedure-data"><summary>機関ごとの権限・手続を確認する</summary>'+governanceSection(provisions,names)+'</details>' : ''}
    <details class="rules"><summary>原文と照合用データ</summary>
    <pre class="json">${escapeHtml(row.text)}</pre><p class="hash">本文hash: ${escapeHtml(row.content_hash)}</p></details>
    <p class="actions"><a href="/v1/laws/${encodeURIComponent(row.code)}?guild=${encodeURIComponent(guildId)}">この法令のJSON</a></p>
  </main>
</div>`
  });
}

export function renderConstitution({ guildId, row, versions = [], names = {} }) {
  const { prose, rules } = splitConstitution(row.text);
  const parsed = outlineBlocks(displayText(prose, names));
  const titleBlock = parsed[0]?.kind === 'heading' && parsed[0].level === 1 ? parsed[0] : null;
  const rest = titleBlock ? parsed.slice(1) : parsed;
  const toc = [];
  let sectionIndex = 0;
  const blocks = rest.map((block) => {
    if (block.kind !== 'heading') {
      // 「1. …」で始まる項は、条文と同じぶら下げで並べる。
      return block.text.split('\n').map((line) => {
        const numbered = line.match(/^(\d+)\.\s*(.*)$/);
        return numbered
          ? `<p class="article item"><span class="num">${escapeHtml(numbered[1])}</span>${escapeHtml(numbered[2])}</p>`
          : `<p class="lede">${escapeHtml(line)}</p>`;
      }).join('\n');
    }
    if (block.level !== 2) return `<h3>${escapeHtml(block.text)}</h3>`;
    sectionIndex += 1;
    toc.push({ id: `s-${sectionIndex}`, label: block.text });
    return `<h2 class="section" id="s-${sectionIndex}">${escapeHtml(block.text)}</h2>`;
  }).join('\n');
  const rulesBlock = rules
    ? `<h2 class="section" id="rules">実行規則</h2>
<p>手続を機械が実行するための正本です。日本語の条文と矛盾する改正案は成立できません。</p>
<details class="rules"><summary>実行規則のJSONを開く</summary><pre class="json">${escapeHtml(rules)}</pre></details>`
    : '';
  const outdated = row.status !== 'active'
    ? '<p class="notice">これは過去の憲法です。現行憲法は一覧から開けます。</p>'
    : '';
  return layout({
    title: `${row.title} - 法令集`,
    guildId,
    docTitle: titleBlock?.text ?? row.title,
    docSub: `第${row.version}版`,
    body: `<div class="split">
  <aside class="side">
    ${versionsPanel(guildId, versions, row)}
    ${tocPanel(rulesBlock ? [...toc, { id: 'rules', label: '実行規則' }] : toc)}
  </aside>
  <main class="doc">
    <p class="doc-meta">${badge(row)}<span>${formatDate(row.effective_at)} 施行</span><span>第${escapeHtml(row.version)}版</span></p>
    ${outdated}
    ${referenceNote(row, names)}
    <h2 class="law-title">${escapeHtml(titleBlock?.text ?? row.title)}</h2>
    ${blocks}
    ${rulesBlock}
    <p class="hash">本文hash: ${escapeHtml(row.content_hash)}</p>
  </main>
</div>`
  });
}

export function renderMessage({ guildId, title, message }) {
  return layout({
    title,
    guildId,
    body: `<main class="doc"><p class="notice notice-error">${escapeHtml(message)}</p></main>`
  });
}
