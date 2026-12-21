import type { Session } from '../wiki/types.ts';
import { esc } from './security.ts';

export type ActiveTab = 'overview' | 'rules' | 'code' | 'proposals' | 'context' | 'chronicle' | 'audit';

export interface KernelStripMeta {
  readonly activeCommit: string;
  readonly constitutionVersion: string;
  readonly canonicalModel: string;
  readonly healthyCount: number;
  readonly totalModules: number;
  readonly trippedCount: number;
}

export interface PageShellOptions {
  readonly guildId: string;
  readonly title: string;
  readonly activeTab: ActiveTab;
  readonly bodyHtml: string;
  readonly kernel: KernelStripMeta;
  readonly session: Session | null;
  readonly returnTo: string;
}

export function renderPageShell(opts: PageShellOptions): string {
  const base = `/${esc(opts.guildId)}`;
  const tabs: Array<{ id: ActiveTab; label: string; href: string }> = [
    { id: 'overview', label: '国家概要', href: `${base}` },
    { id: 'rules', label: 'サーバールール', href: `${base}/rules` },
    { id: 'code', label: '憲法・法コード', href: `${base}/code` },
    { id: 'proposals', label: '改正PR', href: `${base}/proposals` },
    { id: 'context', label: '自分の枠 C(u)', href: `${base}/context` },
    { id: 'chronicle', label: '歴史・観測', href: `${base}/chronicle` },
    { id: 'audit', label: '監査検証', href: `${base}/audit` },
  ];

  const navHtml = tabs
    .map(
      (t) =>
        `<a class="nav-tab${opts.activeTab === t.id ? ' active' : ''}" href="${t.href}">${esc(t.label)}</a>`,
    )
    .join('');

  const loginUrl = `/auth/login?g=${encodeURIComponent(opts.guildId)}&next=${encodeURIComponent(opts.returnTo)}`;
  const authHtml = opts.session
    ? `<span class="badge badge-ok" title="Discord ID: ${esc(opts.session.uid)}">👤 ${esc(opts.session.name)}</span>`
    : `<a class="icon-btn" href="${esc(loginUrl)}">Discordログイン</a>`;

  const commitShort = opts.kernel.activeCommit ? opts.kernel.activeCommit.slice(0, 8) : 'genesis';
  const dotClass = opts.kernel.trippedCount > 0 ? 'pulse-dot warn' : 'pulse-dot';

  return `<!doctype html>
<html lang="ja">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${esc(opts.title)} — Sakana Polity OS</title>
  <link rel="stylesheet" href="/assets/polity.css">
</head>
<body data-guild-id="${esc(opts.guildId)}">
  <header class="topbar">
    <div class="topbar-inner">
      <a class="brand" href="${base}">
        <span class="brand-mark">法</span>
        <span>Sakana Polity OS</span>
      </a>
      <nav class="nav-tabs" aria-label="Primary">${navHtml}</nav>
      <div class="topbar-actions">
        <button type="button" id="open-search" class="icon-btn" aria-label="検索を開く">
          <span>🔍 検索</span><span class="kbd">⌘K</span>
        </button>
        <button type="button" id="theme-toggle" class="icon-btn" aria-label="テーマ切替">☀️ Light</button>
        ${authHtml}
      </div>
    </div>
  </header>

  <div class="kernel-strip">
    <div class="kernel-strip-inner">
      <span class="kernel-pill"><span class="${dotClass}"></span><strong>LIVE</strong> commit <code>${esc(commitShort)}</code></span>
      <span class="kernel-pill">憲法 <code>${esc(opts.kernel.constitutionVersion)}</code></span>
      <span class="kernel-pill">正本AI重み <code>${esc(opts.kernel.canonicalModel)}</code></span>
      <span class="kernel-pill">稼働モジュール <code>${opts.kernel.healthyCount}/${opts.kernel.totalModules}</code></span>
      <span class="kernel-pill">コード公開範囲 <code>2B: constitution/** + laws/**</code></span>
    </div>
  </div>

  <main class="container">
    ${opts.bodyHtml}
  </main>

  <footer class="footer">
    <div>Sakana Polity OS — 法 = 決定論的コード × 単一の正本AI重み W</div>
    <div>
      <a href="${base}/rules">サーバールール</a> ·
      <a href="${base}/code">コードブラウザ</a> ·
      <a href="${base}/audit">SHA-256検証</a> ·
      <a href="${base}/wiki">記憶Wiki</a>
    </div>
  </footer>

  <div id="search-modal" class="modal-backdrop" role="dialog" aria-modal="true" aria-label="Polity OS 横断検索">
    <div class="modal-box">
      <input id="search-input" class="modal-input" type="text" placeholder="憲法・サーバールール・法コード・改正PR・歴史白書を横断検索... (Escで閉じる)" autocomplete="off">
      <div id="search-results" class="modal-results">
        <div class="muted" style="padding:14px">キーワードを入力すると現行憲法・ルール・実コード・改正PR・歴史白書を即座に検索します。</div>
      </div>
    </div>
  </div>

  <script src="/assets/polity.js" defer></script>
</body>
</html>`;
}

export interface ModuleGraphNode {
  readonly domain: string;
  readonly category: 'organ' | 'society' | 'rule';
  readonly title: string;
  readonly dependsOn: readonly string[];
  readonly health: string;
}

/**
 * Renders a crisp, zero-JS-library layered SVG Dependency DAG:
 * Layer 0: constitution/ (Kernel)
 * Layer 1: laws/organs/*
 * Layer 2: laws/rules/*
 * Layer 3: laws/society/*
 */
export function renderDependencyGraphSvg(guildId: string, modules: readonly ModuleGraphNode[]): string {
  const organs = modules.filter((m) => m.category === 'organ');
  const rules = modules.filter((m) => m.category === 'rule');
  const societies = modules.filter((m) => m.category === 'society');

  const cols: Array<{ label: string; cat: string; x: number; items: Array<{ id: string; label: string; href: string }> }> = [
    {
      label: 'Constitution (Tier 3)',
      cat: 'constitution',
      x: 20,
      items: [
        { id: 'constitution/charter', label: 'constitution/charter', href: `/${guildId}/code/constitution/charter.ts` },
        { id: 'constitution/amendment', label: 'constitution/amendment', href: `/${guildId}/code/constitution/amendment.ts` },
        { id: 'constitution/runtime', label: 'constitution/runtime', href: `/${guildId}/code/constitution/runtime.ts` },
      ],
    },
    {
      label: 'Organs (統治機関)',
      cat: 'organ',
      x: 245,
      items: organs.map((m) => ({ id: m.domain, label: m.domain, href: `/${guildId}/code/laws/${m.domain}/index.ts` })),
    },
    {
      label: 'Rules (サーバールール Tier 2)',
      cat: 'rule',
      x: 475,
      items: rules.map((m) => ({ id: m.domain, label: m.domain, href: `/${guildId}/code/laws/${m.domain}/index.ts` })),
    },
    {
      label: 'Society (社会実装)',
      cat: 'society',
      x: 705,
      items: societies.map((m) => ({ id: m.domain, label: m.domain, href: `/${guildId}/code/laws/${m.domain}/index.ts` })),
    },
  ];

  const boxW = 195;
  const boxH = 30;
  const rowGap = 42;
  const topPad = 36;
  const maxRows = Math.max(3, ...cols.map((c) => c.items.length));
  const svgH = topPad + maxRows * rowGap + 18;
  const svgW = 920;

  const pos = new Map<string, { x: number; y: number }>();
  for (const col of cols) {
    col.items.forEach((item, idx) => {
      pos.set(item.id, { x: col.x, y: topPad + idx * rowGap });
    });
  }

  const edges: string[] = [];
  for (const m of modules) {
    const src = pos.get(m.domain);
    if (!src) continue;
    for (const dep of m.dependsOn) {
      const dst = pos.get(dep);
      if (!dst) continue;
      const x1 = src.x + (dst.x < src.x ? 0 : boxW);
      const y1 = src.y + boxH / 2;
      const x2 = dst.x + (dst.x < src.x ? boxW : 0);
      const y2 = dst.y + boxH / 2;
      const midX = (x1 + x2) / 2;
      edges.push(`<path class="dag-edge" d="M ${x1} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${x2} ${y2}" />`);
    }
  }

  const colHeaders = cols
    .map((c) => `<text x="${c.x}" y="20" fill="var(--text-muted)" font-size="11" font-weight="700">${esc(c.label)}</text>`)
    .join('');

  const nodes = cols
    .flatMap((col) =>
      col.items.map((item) => {
        const p = pos.get(item.id)!;
        return `<a href="${esc(item.href)}"><g class="dag-node cat-${col.cat}" transform="translate(${p.x},${p.y})"><rect width="${boxW}" height="${boxH}" /><text x="10" y="19">${esc(item.label)}</text></g></a>`;
      }),
    )
    .join('');

  return `<div class="dag-wrap"><svg class="dag-svg" viewBox="0 0 ${svgW} ${svgH}" role="img" aria-label="法モジュール依存関係グラフ">${colHeaders}${edges.join('')}${nodes}</svg></div>`;
}
