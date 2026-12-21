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
    { id: 'overview', label: '概要', href: `${base}` },
    { id: 'rules', label: 'ルール', href: `${base}/rules` },
    { id: 'code', label: 'コード', href: `${base}/code` },
    { id: 'proposals', label: '改正', href: `${base}/proposals` },
    { id: 'context', label: 'コンテキスト', href: `${base}/context` },
    { id: 'chronicle', label: '歴史', href: `${base}/chronicle` },
    { id: 'audit', label: '監査', href: `${base}/audit` },
  ];

  const navHtml = tabs
    .map(
      (t) =>
        `<a class="nav-tab${opts.activeTab === t.id ? ' active' : ''}" href="${t.href}">${esc(t.label)}</a>`,
    )
    .join('');

  const loginUrl = `/auth/login?g=${encodeURIComponent(opts.guildId)}&next=${encodeURIComponent(opts.returnTo)}`;
  const authHtml = opts.session
    ? `<span class="user-name" title="Discord ID: ${esc(opts.session.uid)}">${esc(opts.session.name)}</span>`
    : `<a href="${esc(loginUrl)}">ログイン</a>`;

  const commitShort = opts.kernel.activeCommit ? opts.kernel.activeCommit.slice(0, 7) : 'genesis';

  return `<!doctype html>
<html lang="ja">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>${esc(opts.title)} — Sakana</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.ico">
  <link rel="stylesheet" href="/assets/polity.css?v=2">
</head>
<body data-guild-id="${esc(opts.guildId)}">
  <header class="topbar">
    <div class="topbar-inner">
      <a class="brand" href="${base}">Sakana</a>
      <nav class="nav-tabs" aria-label="主要メニュー">${navHtml}</nav>
      <div class="topbar-actions">
        <button type="button" id="open-search" class="text-btn" aria-label="検索">検索 <span class="kbd">/</span></button>
        <button type="button" id="theme-toggle" class="text-btn" aria-label="テーマ切替">Dark</button>
        ${authHtml}
      </div>
    </div>
  </header>

  <main class="container">
    ${opts.bodyHtml}
  </main>

  <footer class="footer">
    <div class="mono">commit ${esc(commitShort)} · constitution ${esc(opts.kernel.constitutionVersion)} · ${esc(opts.kernel.canonicalModel)}</div>
    <div>
      <a href="${base}/rules">ルール</a> ·
      <a href="${base}/code">コード</a> ·
      <a href="${base}/audit">監査</a> ·
      <a href="${base}/wiki">記憶Wiki</a>
    </div>
  </footer>

  <div id="search-modal" class="modal-backdrop" role="dialog" aria-modal="true" aria-label="横断検索">
    <div class="modal-box">
      <input id="search-input" class="modal-input" type="text" placeholder="憲法・ルール・コード・改正・歴史を検索 (Escで閉じる)" autocomplete="off">
      <div id="search-results" class="modal-results">
        <div class="muted modal-hint">語句を入力すると現行の憲法・ルール・コード・改正・歴史を横断検索します。</div>
      </div>
    </div>
  </div>

  <script src="/assets/polity.js?v=2" defer></script>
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

export function renderDependencyGraphSvg(guildId: string, modules: readonly ModuleGraphNode[]): string {
  const organs = modules.filter((m) => m.category === 'organ');
  const rules = modules.filter((m) => m.category === 'rule');
  const societies = modules.filter((m) => m.category === 'society');

  const cols: Array<{ label: string; x: number; items: Array<{ id: string; label: string; href: string }> }> = [
    {
      label: 'Constitution',
      x: 16,
      items: [
        { id: 'constitution/charter', label: 'constitution/charter', href: `/${guildId}/code/constitution/charter.ts` },
        { id: 'constitution/amendment', label: 'constitution/amendment', href: `/${guildId}/code/constitution/amendment.ts` },
        { id: 'constitution/runtime', label: 'constitution/runtime', href: `/${guildId}/code/constitution/runtime.ts` },
      ],
    },
    {
      label: 'Organs',
      x: 244,
      items: organs.map((m) => ({ id: m.domain, label: m.domain, href: `/${guildId}/code/laws/${m.domain}/index.ts` })),
    },
    {
      label: 'Rules',
      x: 472,
      items: rules.map((m) => ({ id: m.domain, label: m.domain, href: `/${guildId}/code/laws/${m.domain}/index.ts` })),
    },
    {
      label: 'Society',
      x: 700,
      items: societies.map((m) => ({ id: m.domain, label: m.domain, href: `/${guildId}/code/laws/${m.domain}/index.ts` })),
    },
  ];

  const boxW = 196;
  const boxH = 28;
  const rowGap = 38;
  const topPad = 32;
  const maxRows = Math.max(3, ...cols.map((c) => c.items.length));
  const svgH = topPad + maxRows * rowGap + 14;
  const svgW = 912;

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
    .map((c) => `<text x="${c.x}" y="18" fill="var(--muted)" font-size="11" font-weight="600">${esc(c.label)}</text>`)
    .join('');

  const nodes = cols
    .flatMap((col) =>
      col.items.map((item) => {
        const p = pos.get(item.id)!;
        return `<a href="${esc(item.href)}"><g class="dag-node" transform="translate(${p.x},${p.y})"><rect width="${boxW}" height="${boxH}" /><text x="10" y="18">${esc(item.label)}</text></g></a>`;
      }),
    )
    .join('');

  return `<div class="dag-wrap"><svg class="dag-svg" viewBox="0 0 ${svgW} ${svgH}" role="img" aria-label="法モジュール依存関係">${colHeaders}${edges.join('')}${nodes}</svg></div>`;
}
