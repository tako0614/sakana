import type { Session } from '../wiki/types.ts';
import { esc } from './security.ts';

export type ActiveTab = 'home' | 'changes' | 'context' | 'chronicle' | 'transparency';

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
  readonly activeProposalCount?: number;
  readonly wikiEnabled?: boolean;
}

export function renderPageShell(opts: PageShellOptions): string {
  const base = `/${esc(opts.guildId)}`;
  const activeCount = opts.activeProposalCount ?? 0;

  const tabs: Array<{ id: ActiveTab; label: string; href: string; count?: number }> = [
    { id: 'home', label: 'ホーム', href: `${base}` },
    { id: 'changes', label: '改正', href: `${base}/changes`, count: activeCount },
    { id: 'context', label: '自分の枠', href: `${base}/context` },
    { id: 'chronicle', label: '白書', href: `${base}/chronicle` },
  ];

  const navHtml = tabs
    .map((t) => {
      const cls = opts.activeTab === t.id ? 'active' : '';
      const dot = t.count && t.count > 0 ? `<span class="nav-dot">${t.count}</span>` : '';
      return `<a class="${cls}" href="${t.href}">${esc(t.label)}${dot}</a>`;
    })
    .join('');

  const loginUrl = `/${encodeURIComponent(opts.guildId)}/login?next=${encodeURIComponent(opts.returnTo)}`;
  let authHtml = `<a class="login-btn" href="${esc(loginUrl)}">ログイン</a>`;
  if (opts.session) {
    const avatarUrl = opts.session.avatar
      ? `https://cdn.discordapp.com/avatars/${encodeURIComponent(opts.session.uid)}/${encodeURIComponent(opts.session.avatar)}.png?size=64`
      : null;
    const initial = (opts.session.name || 'U').slice(0, 1).toUpperCase();
    const avatarEl = avatarUrl
      ? `<img class="user-avatar" src="${esc(avatarUrl)}" alt="" width="22" height="22">`
      : `<span class="user-initial" aria-hidden="true">${esc(initial)}</span>`;
    authHtml = `<a class="user-chip" href="${base}/context" title="Discord ID: ${esc(opts.session.uid)}">${avatarEl}<span>${esc(opts.session.name)}</span></a><a class="nav-ext" href="${base}/logout">ログアウト</a>`;
  }

  const commitShort = opts.kernel.activeCommit ? opts.kernel.activeCommit.slice(0, 7) : 'genesis';
  const wikiTopHtml = opts.wikiEnabled ? `<a class="nav-ext" href="${base}/wiki">記憶Wiki</a>` : '';
  const wikiFootHtml = opts.wikiEnabled ? `<a href="${base}/wiki">記憶Wiki</a>` : '';

  return `<!doctype html>
<html lang="ja">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>${esc(opts.title)} — Sakana</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.ico">
  <link rel="stylesheet" href="/assets/polity.css?v=5">
</head>
<body data-guild-id="${esc(opts.guildId)}">
  <header class="topbar">
    <div class="topbar-inner">
      <a class="brand" href="${base}">Sakana</a>
      <nav class="nav" aria-label="メインナビゲーション">${navHtml}</nav>
      <div class="top-right">
        ${wikiTopHtml}
        ${authHtml}
      </div>
    </div>
  </header>

  <main class="main-wrap">
    ${opts.bodyHtml}
  </main>

  <footer class="footer">
    <div class="footer-inner">
      <div class="footer-links">
        <a href="${base}/code">憲法・公開コード</a>
        <a href="${base}/audit">監査ログ</a>
        ${wikiFootHtml}
      </div>
      <div class="footer-right">
        <button type="button" id="theme-toggle" class="text-btn">ダーク表示</button>
        <span class="faint mono">${esc(opts.kernel.constitutionVersion)} · ${esc(commitShort)}</span>
      </div>
    </div>
  </footer>

  <script src="/assets/polity.js?v=5" defer></script>
</body>
</html>`;
}
