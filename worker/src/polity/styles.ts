/**
 * Ultra-minimal, quiet typographic stylesheet for Sakana Polity OS.
 * Only 3 surfaces: 法 / 改正 / 自分の枠. Zero inline styles, zero emojis, zero clutter.
 */
export const POLITY_CSS = `
:root {
  color-scheme: light dark;
  --bg: #ffffff;
  --surface: #fafafa;
  --code-bg: #f6f8fa;
  --ink: #111315;
  --ink-2: #424a54;
  --muted: #6c7581;
  --line: #e5e7eb;
  --line-soft: #f0f2f4;
  --line-strong: #cfd5dd;
  --accent: #1d4ed8;
  --ok: #166534;
  --ok-bg: #f0fdf4;
  --danger: #991b1b;
  --danger-bg: #fef2f2;
  --diff-add-bg: #ecfdf5;
  --diff-add-ink: #14532d;
  --diff-del-bg: #fef2f2;
  --diff-del-ink: #7f1d1d;
  --diff-hunk-bg: #f3f4f6;
  --diff-hunk-ink: #374151;
  --tok-kw: #9b1c1c;
  --tok-str: #0c4a6e;
  --tok-com: #6b7280;
  --tok-num: #1d4ed8;
  --tok-type: #7c2d12;
  --sans: -apple-system, BlinkMacSystemFont, "Hiragino Sans", "Hiragino Kaku Gothic ProN", "Noto Sans JP", "Segoe UI", sans-serif;
  --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}

@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --bg: #0e1013;
    --surface: #14171c;
    --code-bg: #151920;
    --ink: #eceff4;
    --ink-2: #b2bac6;
    --muted: #7f8896;
    --line: #232831;
    --line-soft: #1a1e26;
    --line-strong: #343b47;
    --accent: #6ea8fe;
    --ok: #4ade80;
    --ok-bg: rgba(74, 222, 128, 0.08);
    --danger: #f87171;
    --danger-bg: rgba(248, 113, 113, 0.09);
    --diff-add-bg: rgba(34, 197, 94, 0.11);
    --diff-add-ink: #86efac;
    --diff-del-bg: rgba(239, 68, 68, 0.12);
    --diff-del-ink: #fca5a5;
    --diff-hunk-bg: #1b2029;
    --diff-hunk-ink: #93c5fd;
    --tok-kw: #f87171;
    --tok-str: #93c5fd;
    --tok-com: #7f8896;
    --tok-num: #60a5fa;
    --tok-type: #fdba74;
  }
}

:root[data-theme="dark"] {
  --bg: #0e1013;
  --surface: #14171c;
  --code-bg: #151920;
  --ink: #eceff4;
  --ink-2: #b2bac6;
  --muted: #7f8896;
  --line: #232831;
  --line-soft: #1a1e26;
  --line-strong: #343b47;
  --accent: #6ea8fe;
  --ok: #4ade80;
  --ok-bg: rgba(74, 222, 128, 0.08);
  --danger: #f87171;
  --danger-bg: rgba(248, 113, 113, 0.09);
  --diff-add-bg: rgba(34, 197, 94, 0.11);
  --diff-add-ink: #86efac;
  --diff-del-bg: rgba(239, 68, 68, 0.12);
  --diff-del-ink: #fca5a5;
  --diff-hunk-bg: #1b2029;
  --diff-hunk-ink: #93c5fd;
  --tok-kw: #f87171;
  --tok-str: #93c5fd;
  --tok-com: #7f8896;
  --tok-num: #60a5fa;
  --tok-type: #fdba74;
}

*, *::before, *::after { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; scroll-padding-top: 64px; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--ink);
  font-family: var(--sans);
  font-size: 14.5px;
  line-height: 1.8;
  font-feature-settings: "palt" 1;
}
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }
code, pre { font-family: var(--mono); }
code { font-size: 0.86em; background: var(--code-bg); padding: 1px 5px; border-radius: 3px; }
h1, h2, h3, h4 { margin: 0; font-weight: 600; letter-spacing: -0.015em; line-height: 1.4; }
p { margin: 0.5rem 0; }
.muted { color: var(--muted); font-size: 13px; }
.mono { font-family: var(--mono); }
.hidden { display: none !important; }

/* Single quiet topbar */
.topbar {
  position: sticky;
  top: 0;
  z-index: 20;
  background: color-mix(in srgb, var(--bg) 94%, transparent);
  backdrop-filter: blur(8px);
  border-bottom: 1px solid var(--line);
}
.topbar-inner {
  max-width: 1040px;
  margin: 0 auto;
  padding: 0 24px;
  height: 52px;
  display: flex;
  align-items: center;
  gap: 28px;
}
.brand { font-size: 15px; font-weight: 700; color: var(--ink); white-space: nowrap; }
.brand:hover { text-decoration: none; }
.nav { display: flex; align-items: center; gap: 6px; flex: 1; }
.nav a {
  padding: 15px 10px;
  font-size: 13.5px;
  color: var(--muted);
  white-space: nowrap;
}
.nav a:hover { color: var(--ink); text-decoration: none; }
.nav a.active { color: var(--ink); font-weight: 600; box-shadow: inset 0 -2px 0 var(--ink); }
.top-right { display: flex; align-items: center; gap: 16px; font-size: 13px; white-space: nowrap; }
.top-right a { color: var(--muted); }
.top-right a:hover { color: var(--ink); }
.text-btn {
  background: transparent;
  border: 0;
  padding: 0;
  color: var(--muted);
  font: inherit;
  font-size: 13px;
  cursor: pointer;
}
.text-btn:hover { color: var(--ink); }
.user-name { color: var(--ink-2); }

/* Page layout */
.container { max-width: 1040px; margin: 0 auto; padding: 40px 24px 88px; }
.col { max-width: 720px; }

.page-head { padding-bottom: 20px; border-bottom: 1px solid var(--line); margin-bottom: 36px; }
.page-head-row { display: flex; justify-content: space-between; align-items: baseline; gap: 16px; flex-wrap: wrap; }
.page-head h1 { font-size: 22px; font-weight: 650; }
.page-lead { margin-top: 8px; color: var(--ink-2); font-size: 14.5px; }
.meta-line {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 16px;
  margin-top: 12px;
  font-size: 12.5px;
  color: var(--muted);
}

.section { margin-top: 44px; }
.section:first-child { margin-top: 0; }
.section-head {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 12px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--line);
  margin-bottom: 14px;
}
.section-head h2 { font-size: 15px; font-weight: 650; }
.quiet-link { font-size: 13px; color: var(--muted); }
.quiet-link:hover { color: var(--accent); }

/* Constitution Articles */
.articles { list-style: none; margin: 0; padding: 0; }
.articles > li {
  display: grid;
  grid-template-columns: 64px minmax(0, 1fr);
  gap: 14px;
  padding: 13px 0;
  border-bottom: 1px solid var(--line-soft);
}
.articles > li:last-child { border-bottom: 0; }
.article-num { font-family: var(--mono); font-size: 12.5px; color: var(--muted); padding-top: 2px; }
.article-title { font-weight: 600; font-size: 14px; margin-bottom: 2px; }
.article-body { color: var(--ink-2); font-size: 14px; }

/* Simple divided lists */
.list { list-style: none; margin: 0; padding: 0; }
.list > li { padding: 13px 0; border-bottom: 1px solid var(--line-soft); }
.list > li:last-child { border-bottom: 0; }
.item-top { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; flex-wrap: wrap; }
.item-title { font-weight: 600; font-size: 14.5px; color: var(--ink); }
.item-desc { margin-top: 3px; font-size: 13.5px; color: var(--ink-2); }
.item-meta { margin-top: 5px; font-size: 12.5px; color: var(--muted); display: flex; gap: 4px 14px; flex-wrap: wrap; }

/* Code Explorer (2B) */
.code-layout { display: grid; grid-template-columns: 230px minmax(0, 1fr); gap: 28px; align-items: start; }
.file-tree {
  position: sticky;
  top: 68px;
  max-height: calc(100vh - 88px);
  overflow-y: auto;
  padding-right: 12px;
  border-right: 1px solid var(--line);
  scrollbar-width: thin;
  scrollbar-color: var(--line-strong) transparent;
}
.tree-group {
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--muted);
  margin: 16px 0 4px;
}
.tree-group:first-child { margin-top: 0; }
.tree-link {
  display: block;
  padding: 3px 6px;
  border-radius: 4px;
  font-family: var(--mono);
  font-size: 12.5px;
  color: var(--ink-2);
  word-break: break-all;
}
.tree-link:hover { background: var(--surface); color: var(--ink); text-decoration: none; }
.tree-link.active { background: var(--code-bg); color: var(--ink); font-weight: 600; }

.code-shell { border: 1px solid var(--line); border-radius: 5px; overflow: hidden; background: var(--bg); }
.code-bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  padding: 8px 14px;
  background: var(--surface);
  border-bottom: 1px solid var(--line);
  font-size: 12.5px;
}
.dual-tabs { display: inline-flex; border: 1px solid var(--line); border-radius: 4px; overflow: hidden; background: var(--bg); }
.dual-tab { background: transparent; border: 0; padding: 3px 10px; font-size: 12px; color: var(--muted); cursor: pointer; }
.dual-tab + .dual-tab { border-left: 1px solid var(--line); }
.dual-tab.active { background: var(--surface); color: var(--ink); font-weight: 600; }
.dual-pane.split { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.4fr); }
.dual-md { padding: 18px 20px; border-right: 1px solid var(--line); background: var(--bg); font-size: 13.5px; overflow-x: auto; }
.code-scroll { overflow-x: auto; padding: 10px 0; background: var(--code-bg); }
.code-table { width: 100%; border-collapse: collapse; font-family: var(--mono); font-size: 12.5px; line-height: 1.55; }
.code-table td { padding: 0 12px; vertical-align: top; }
.code-table .ln { width: 42px; text-align: right; color: var(--muted); user-select: none; opacity: 0.65; }
.code-table .lc { white-space: pre; }
.tok-kw { color: var(--tok-kw); }
.tok-str { color: var(--tok-str); }
.tok-com { color: var(--tok-com); }
.tok-num { color: var(--tok-num); }
.tok-type { color: var(--tok-type); }

/* Diff */
.diff-box {
  border: 1px solid var(--line);
  border-radius: 5px;
  background: var(--code-bg);
  overflow-x: auto;
  font-family: var(--mono);
  font-size: 12.5px;
  line-height: 1.5;
  padding: 8px 0;
}
.diff-line { padding: 0 14px; white-space: pre; min-width: max-content; }
.diff-add { background: var(--diff-add-bg); color: var(--diff-add-ink); }
.diff-del { background: var(--diff-del-bg); color: var(--diff-del-ink); }
.diff-hunk { background: var(--diff-hunk-bg); color: var(--diff-hunk-ink); }

/* Forms & Buttons */
.btn {
  display: inline-flex;
  align-items: center;
  padding: 7px 14px;
  border-radius: 5px;
  border: 1px solid var(--ink);
  background: var(--ink);
  color: var(--bg);
  font: inherit;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  text-decoration: none;
}
.btn:hover { opacity: 0.86; text-decoration: none; }
.btn-secondary { background: var(--bg); color: var(--ink); border-color: var(--line-strong); }
.btn-secondary:hover { background: var(--surface); opacity: 1; }
.btn-danger { background: transparent; color: var(--danger); border-color: color-mix(in srgb, var(--danger) 40%, var(--line)); }
.btn-danger:hover { background: var(--danger-bg); opacity: 1; }
.btn-sm { padding: 4px 10px; font-size: 12.5px; }

textarea, input[type="text"], select {
  width: 100%;
  background: var(--bg);
  color: var(--ink);
  border: 1px solid var(--line-strong);
  border-radius: 5px;
  padding: 9px 11px;
  font: inherit;
  font-size: 14px;
}
textarea:focus, input[type="text"]:focus, select:focus { outline: none; border-color: var(--ink); }
.form-row { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; margin-top: 12px; }
.label-row { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 6px; }
.select-score { max-width: 220px; }
.input-reason { flex: 1; min-width: 180px; }

/* Tables */
.data-table { width: 100%; border-collapse: collapse; font-size: 13px; }
.data-table th, .data-table td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--line-soft); vertical-align: top; }
.data-table th { font-size: 12px; font-weight: 600; color: var(--muted); border-bottom-color: var(--line); }
.data-table th:first-child, .data-table td:first-child { padding-left: 0; }
.data-table th:last-child, .data-table td:last-child { padding-right: 0; }

/* Notices & Details */
.notice {
  padding: 10px 14px;
  border: 1px solid var(--line);
  border-radius: 5px;
  background: var(--surface);
  font-size: 13px;
  color: var(--ink-2);
  margin-bottom: 20px;
}
.notice.ok { border-color: color-mix(in srgb, var(--ok) 40%, var(--line)); background: var(--ok-bg); color: var(--ok); }
.notice.fail { border-color: color-mix(in srgb, var(--danger) 40%, var(--line)); background: var(--danger-bg); color: var(--danger); }

details.fold { margin-top: 16px; border-top: 1px solid var(--line-soft); padding-top: 12px; }
details.fold > summary { cursor: pointer; font-size: 13.5px; color: var(--muted); }
details.fold > summary:hover { color: var(--ink); }

.prose h2, .prose h3, .prose h4 { margin: 16px 0 6px; }
.prose h2 { font-size: 15.5px; }
.prose h3 { font-size: 14.5px; }
.prose p, .prose ul { color: var(--ink-2); margin: 6px 0; }
.prose ul { padding-left: 20px; }
.md-code { background: var(--code-bg); border: 1px solid var(--line); border-radius: 5px; padding: 10px 12px; overflow-x: auto; font-size: 12.5px; white-space: pre-wrap; }
.md-pad { padding: 18px 22px; background: var(--bg); }
.verify-row { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 14px; font-size: 13px; }
.verify-row.ok { color: var(--ok); }
.verify-row.fail { color: var(--danger); }
.mt-sm { margin-top: 10px; }
.mt-md { margin-top: 18px; }
.mt-lg { margin-top: 28px; }
.ml-sm { margin-left: 8px; }

.footer {
  max-width: 1040px;
  margin: 0 auto;
  padding: 20px 24px 36px;
  border-top: 1px solid var(--line);
  color: var(--muted);
  font-size: 12.5px;
  display: flex;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
}

@media (max-width: 820px) {
  .topbar-inner { padding: 0 16px; gap: 14px; }
  .container { padding: 28px 16px 64px; }
  .articles > li { grid-template-columns: 1fr; gap: 2px; }
  .code-layout, .dual-pane.split { grid-template-columns: 1fr; }
  .file-tree { position: static; max-height: 220px; border-right: 0; border-bottom: 1px solid var(--line); padding: 0 0 12px; }
  .dual-md { border-right: 0; border-bottom: 1px solid var(--line); }
}
`;
