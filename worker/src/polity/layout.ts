import type { Session } from '../wiki/types.ts';
import { esc } from './security.ts';

export type ActiveTab = 'laws' | 'changes' | 'context';

export interface KernelMeta {
  readonly activeCommit: string;
  readonly constitutionVersion: string;
  readonly canonicalModel: string;
}

export interface PageShellOptions {
  readonly guildId: string;
  readonly title: string;
  readonly activeTab: ActiveTab;
  readonly bodyHtml: string;
  readonly kernel: KernelMeta;
  readonly session: Session | null;
  readonly returnTo: string;
}

export function renderPageShell(opts: PageShellOptions): string {
  const base = `/${esc(opts.guildId)}`;
  const tabs: Array<{ id: ActiveTab; label: string; href: string }> = [
    { id: 'laws', label: '法', href: `${base}` },
    { id: 'changes', label: '改正', href: `${base}/changes` },
    { id: 'context', label: '自分の枠', href: `${base}/context` },
  ];

  const navHtml = tabs
    .map((t) => `<a class="${opts.activeTab === t.id ? 'active' : ''}" href="${t.href}">${esc(t.label)}</a>`)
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
  <link rel="stylesheet" href="/assets/polity.css?v=3">
</head>
<body data-guild-id="${esc(opts.guildId)}">
  <header class="topbar">
    <div class="topbar-inner">
      <a class="brand" href="${base}">Sakana</a>
      <nav class="nav" aria-label="メニュー">${navHtml}</nav>
      <div class="top-right">
        <a href="${base}/wiki">記憶Wiki</a>
        <button type="button" id="theme-toggle" class="text-btn">Dark</button>
        ${authHtml}
      </div>
    </div>
  </header>

  <main class="container">
    ${opts.bodyHtml}
  </main>

  <footer class="footer">
    <span class="mono">commit ${esc(commitShort)} · 憲法 ${esc(opts.kernel.constitutionVersion)} · ${esc(opts.kernel.canonicalModel)}</span>
    <span><a href="${base}/code">公開コード (constitution / laws)</a></span>
  </footer>

  <script src="/assets/polity.js?v=3" defer></script>
</body>
</html>`;
}
