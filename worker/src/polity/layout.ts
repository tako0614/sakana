import type { Session } from './auth.ts';
import { esc } from './security.ts';

export const PRODUCT_NAME = 'Lexernel';

export type ActiveTab = 'rules' | 'parliament' | 'court' | 'context' | 'code';

export interface KernelMeta {
  readonly activeCommit: string;
  readonly activeVersion?: string;
  readonly gitBranch?: string;
  readonly gitCommitCount?: number;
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
}

export function renderPageShell(opts: PageShellOptions): string {
  const base = `/${esc(opts.guildId)}`;
  const activeCount = opts.activeProposalCount ?? 0;

  const tabs: Array<{ id: ActiveTab; label: string; href: string; count?: number }> = [
    { id: 'parliament', label: '議会', href: `${base}`, count: activeCount },
    { id: 'rules', label: 'ルール', href: `${base}/rules` },
    { id: 'court', label: '裁判所', href: `${base}/court` },
    { id: 'context', label: 'マイ方針', href: `${base}/context` },
    { id: 'code', label: 'コード', href: `${base}/code` },
  ];

  const navHtml = tabs
    .map((t) => {
      const cls = opts.activeTab === t.id ? 'active' : '';
      const dot = t.count && t.count > 0 ? `<span class="nav-dot">${t.count}</span>` : '';
      return `<a class="${cls}"${opts.activeTab === t.id ? ' aria-current="page"' : ''} href="${t.href}">${esc(t.label)}${dot}</a>`;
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

  return `<!doctype html>
<html lang="ja">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>${esc(opts.title)} — ${PRODUCT_NAME}</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.ico">
  <script src="/assets/theme-init.js?v=2"></script>
  <link rel="stylesheet" href="/assets/polity.css?v=17">
</head>
<body data-guild-id="${esc(opts.guildId)}" data-logged-in="${opts.session ? '1' : '0'}">
  <header class="topbar">
    <div class="topbar-inner">
      <a class="brand" href="${base}">${PRODUCT_NAME}</a>
      <nav class="nav" aria-label="メインナビゲーション">${navHtml}</nav>
      <div class="top-right">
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
        <a class="mono" href="${base}/commits">${esc(versionLabel)}</a>
        <a href="${base}/chronicle">白書</a>
        <a href="${base}/audit">監査ログ</a>
        ${repoFootHtml}
      </div>
      <div class="footer-right">
        <button type="button" id="theme-toggle" class="text-btn">ダーク表示</button>
      </div>
    </div>
  </footer>

  <dialog id="polity-confirm-dialog" class="confirm-dialog" aria-labelledby="confirm-dialog-title">
    <div class="confirm-dialog-body">
      <h3 id="confirm-dialog-title">操作の確認</h3>
      <p id="confirm-dialog-message" class="muted mt-xs"></p>
      <div class="btn-row mt-md confirm-dialog-actions">
        <button type="button" id="confirm-dialog-cancel" class="btn btn-secondary btn-sm">キャンセル</button>
        <button type="button" id="confirm-dialog-ok" class="btn btn-danger btn-sm">実行する</button>
      </div>
    </div>
  </dialog>

  <div id="polity-toast" class="toast hidden" role="status" aria-live="polite"></div>

  <script src="/assets/polity.js?v=17" defer></script>
</body>
</html>`;
}
