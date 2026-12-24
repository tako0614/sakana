import type { Session } from '../wiki/types.ts';
import { esc } from './security.ts';

export type ActiveTab = 'code' | 'changes' | 'context';

export interface KernelMeta {
  readonly activeCommit: string;
  readonly activeVersion?: string;
  readonly publicRepoUrl?: string | null;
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
    { id: 'code', label: 'コード', href: `${base}` },
    { id: 'changes', label: '改正', href: `${base}/changes`, count: activeCount },
    { id: 'context', label: '自分の枠', href: `${base}/context` },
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
    authHtml = `<a class="user-chip" href="${base}/context" title="Discord ID: ${esc(opts.session.uid)}">${avatarEl}<span>${esc(opts.session.name)}</span></a><form method="POST" action="${base}/logout" class="logout-form"><button type="submit" class="nav-ext nav-logout">ログアウト</button></form>`;
  }

  const commitShort = opts.kernel.activeCommit ? opts.kernel.activeCommit.slice(0, 7) : 'genesis';
  const versionLabel = opts.kernel.activeVersion ? `${opts.kernel.activeVersion} · ${commitShort}` : `${opts.kernel.constitutionVersion} · ${commitShort}`;
  const repoUrl =
    opts.kernel.publicRepoUrl && /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(opts.kernel.publicRepoUrl)
      ? opts.kernel.publicRepoUrl
      : null;
  const repoFootHtml = repoUrl
    ? `<a href="${esc(opts.kernel.activeVersion ? `${repoUrl}/tree/${encodeURIComponent(opts.kernel.activeVersion)}` : repoUrl)}" target="_blank" rel="noopener noreferrer">GitHub</a>`
    : '';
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
  <link rel="stylesheet" href="/assets/polity.css?v=9">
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
        <span class="mono">${esc(versionLabel)} · ${esc(opts.kernel.canonicalModel)}</span>
        ${repoFootHtml}
        ${wikiFootHtml}
      </div>
      <div class="footer-right">
        <button type="button" id="theme-toggle" class="text-btn">ダーク表示</button>
      </div>
    </div>
  </footer>

  <script src="/assets/polity.js?v=9" defer></script>
</body>
</html>`;
}
