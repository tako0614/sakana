/**
 * Minimal, high-craft editorial & engineering stylesheet for Sakana Polity OS.
 * Harmonious with sakana.takos.jp's quiet paper aesthetic:
 *  - Neutral monochrome paper + single restrained blue link accent
 *  - Crisp 1px hairlines instead of nested card boxes
 *  - Zero emojis, zero glowing dots, zero neon gradients
 *  - Respects `prefers-color-scheme` with explicit manual Light/Dark toggle
 */
export const POLITY_CSS = `
:root {
  color-scheme: light dark;
  --bg: #ffffff;
  --surface: #fafafa;
  --code-bg: #f6f8fa;
  --ink: #111315;
  --ink-2: #3f4650;
  --muted: #66707c;
  --line: #e4e7ec;
  --line-soft: #f0f2f5;
  --line-strong: #cdd3dc;
  --accent: #1d4ed8;
  --accent-bg: rgba(29, 78, 216, 0.06);
  --ok: #166534;
  --ok-bg: #f0fdf4;
  --warn: #92400e;
  --warn-bg: #fffbeb;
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
    --bg: #0d1014;
    --surface: #12161c;
    --code-bg: #151a21;
    --ink: #eceff4;
    --ink-2: #b4bcc8;
    --muted: #7f8998;
    --line: #232933;
    --line-soft: #1a1f27;
    --line-strong: #343c49;
    --accent: #6ea8fe;
    --accent-bg: rgba(110, 168, 254, 0.09);
    --ok: #4ade80;
    --ok-bg: rgba(74, 222, 128, 0.08);
    --warn: #fbbf24;
    --warn-bg: rgba(251, 191, 36, 0.08);
    --danger: #f87171;
    --danger-bg: rgba(248, 113, 113, 0.09);
    --diff-add-bg: rgba(34, 197, 94, 0.11);
    --diff-add-ink: #86efac;
    --diff-del-bg: rgba(239, 68, 68, 0.12);
    --diff-del-ink: #fca5a5;
    --diff-hunk-bg: #1a2029;
    --diff-hunk-ink: #93c5fd;
    --tok-kw: #f87171;
    --tok-str: #93c5fd;
    --tok-com: #7f8998;
    --tok-num: #60a5fa;
    --tok-type: #fdba74;
  }
}

:root[data-theme="dark"] {
  --bg: #0d1014;
  --surface: #12161c;
  --code-bg: #151a21;
  --ink: #eceff4;
  --ink-2: #b4bcc8;
  --muted: #7f8998;
  --line: #232933;
  --line-soft: #1a1f27;
  --line-strong: #343c49;
  --accent: #6ea8fe;
  --accent-bg: rgba(110, 168, 254, 0.09);
  --ok: #4ade80;
  --ok-bg: rgba(74, 222, 128, 0.08);
  --warn: #fbbf24;
  --warn-bg: rgba(251, 191, 36, 0.08);
  --danger: #f87171;
  --danger-bg: rgba(248, 113, 113, 0.09);
  --diff-add-bg: rgba(34, 197, 94, 0.11);
  --diff-add-ink: #86efac;
  --diff-del-bg: rgba(239, 68, 68, 0.12);
  --diff-del-ink: #fca5a5;
  --diff-hunk-bg: #1a2029;
  --diff-hunk-ink: #93c5fd;
  --tok-kw: #f87171;
  --tok-str: #93c5fd;
  --tok-com: #7f8998;
  --tok-num: #60a5fa;
  --tok-type: #fdba74;
}

*, *::before, *::after { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; scroll-padding-top: 68px; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--ink);
  font-family: var(--sans);
  font-size: 14.5px;
  line-height: 1.75;
  font-feature-settings: "palt" 1;
}
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }
code, pre { font-family: var(--mono); }
code {
  font-size: 0.86em;
  background: var(--code-bg);
  padding: 1px 5px;
  border-radius: 3px;
  color: var(--ink);
}
h1, h2, h3, h4 { margin: 0; font-weight: 600; letter-spacing: -0.015em; line-height: 1.38; color: var(--ink); }
p { margin: 0.5rem 0; }
.muted { color: var(--muted); font-size: 13px; }
.mono { font-family: var(--mono); }

/* Header — single quiet bar */
.topbar {
  position: sticky;
  top: 0;
  z-index: 30;
  background: color-mix(in srgb, var(--bg) 92%, transparent);
  backdrop-filter: blur(8px);
  border-bottom: 1px solid var(--line);
}
.topbar-inner {
  max-width: 1120px;
  margin: 0 auto;
  padding: 0 24px;
  min-height: 52px;
  display: flex;
  align-items: center;
  gap: 24px;
  flex-wrap: wrap;
}
.brand {
  font-size: 15px;
  font-weight: 700;
  color: var(--ink);
  letter-spacing: -0.01em;
  white-space: nowrap;
}
.brand:hover { text-decoration: none; }
.nav-tabs {
  display: flex;
  align-items: center;
  gap: 2px;
  flex: 1;
  overflow-x: auto;
  overflow-y: hidden;
  scrollbar-width: none;
}
.nav-tabs::-webkit-scrollbar { display: none; }
.nav-tab {
  padding: 15px 10px;
  font-size: 13.5px;
  color: var(--muted);
  white-space: nowrap;
  transition: color 0.12s ease;
}
.nav-tab:hover { color: var(--ink); text-decoration: none; }
.nav-tab.active { color: var(--ink); font-weight: 600; box-shadow: inset 0 -2px 0 var(--ink); }
.topbar-actions {
  display: flex;
  align-items: center;
  gap: 12px;
  font-size: 13px;
}
.text-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  background: transparent;
  border: 0;
  padding: 4px 6px;
  border-radius: 4px;
  color: var(--muted);
  font: inherit;
  font-size: 13px;
  cursor: pointer;
}
.text-btn:hover { color: var(--ink); background: var(--surface); }
.kbd {
  font-family: var(--mono);
  font-size: 11px;
  padding: 0 5px;
  border: 1px solid var(--line-strong);
  border-radius: 3px;
  color: var(--muted);
  line-height: 1.5;
}
.user-name { font-size: 13px; color: var(--ink-2); font-weight: 500; }

/* Layout */
.container {
  max-width: 1120px;
  margin: 0 auto;
  padding: 36px 24px 80px;
}
.narrow { max-width: 780px; }

.page-head {
  padding-bottom: 20px;
  border-bottom: 1px solid var(--line);
  margin-bottom: 32px;
}
.page-head-row {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 16px;
  flex-wrap: wrap;
}
.page-head h1 { font-size: 24px; font-weight: 650; }
.page-lead { margin-top: 8px; color: var(--ink-2); font-size: 14.5px; max-width: 72ch; }
.meta-line {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 18px;
  margin-top: 14px;
  font-size: 12.5px;
  color: var(--muted);
}
.meta-line span { display: inline-flex; align-items: center; gap: 5px; }

/* Sections */
.section { margin-top: 40px; }
.section:first-child { margin-top: 0; }
.section-head {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 12px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--line);
  margin-bottom: 16px;
}
.section-head h2 { font-size: 16px; font-weight: 650; }
.section-link { font-size: 13px; color: var(--muted); }
.section-link:hover { color: var(--accent); }

/* Minimal inline tags (quiet, never loud pills) */
.tag {
  display: inline-block;
  font-family: var(--mono);
  font-size: 11.5px;
  line-height: 1.4;
  padding: 1px 6px;
  border-radius: 3px;
  border: 1px solid var(--line);
  color: var(--ink-2);
  background: var(--surface);
  white-space: nowrap;
}
.tag-constitutional, .tag-high { color: var(--danger); border-color: color-mix(in srgb, var(--danger) 30%, var(--line)); background: var(--danger-bg); }
.tag-restricted, .tag-medium { color: var(--warn); border-color: color-mix(in srgb, var(--warn) 32%, var(--line)); background: var(--warn-bg); }
.tag-ordinary, .tag-low, .tag-ok { color: var(--ok); border-color: color-mix(in srgb, var(--ok) 30%, var(--line)); background: var(--ok-bg); }

/* Clean divided rows */
.row-list { list-style: none; margin: 0; padding: 0; }
.row-list > li {
  padding: 14px 0;
  border-bottom: 1px solid var(--line-soft);
}
.row-list > li:last-child { border-bottom: 0; }
.row-top {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 12px;
  flex-wrap: wrap;
}
.row-title { font-weight: 600; color: var(--ink); font-size: 14.5px; }
.row-desc { margin-top: 4px; color: var(--ink-2); font-size: 13.5px; }
.row-meta { margin-top: 6px; font-size: 12.5px; color: var(--muted); display: flex; flex-wrap: wrap; gap: 4px 14px; }

/* Constitution Articles — crisp legal typography */
.articles { margin: 0; padding: 0; list-style: none; }
.articles > li {
  display: grid;
  grid-template-columns: 72px minmax(0, 1fr);
  gap: 16px;
  padding: 14px 0;
  border-bottom: 1px solid var(--line-soft);
}
.articles > li:last-child { border-bottom: 0; }
.article-num {
  font-family: var(--mono);
  font-size: 12.5px;
  color: var(--muted);
  padding-top: 2px;
}
.article-title { font-weight: 600; font-size: 14.5px; margin-bottom: 3px; }
.article-body { color: var(--ink-2); font-size: 14px; }

/* Server Rules — clean editorial structure */
.rule-item {
  padding: 24px 0;
  border-bottom: 1px solid var(--line);
}
.rule-item:first-of-type { padding-top: 4px; }
.rule-item:last-of-type { border-bottom: 0; }
.rule-head {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 12px;
  flex-wrap: wrap;
}
.rule-head h2 { font-size: 17px; font-weight: 650; display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; }
.rule-summary { margin: 8px 0 16px; color: var(--ink-2); max-width: 74ch; }
.rule-cols {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 24px;
  padding: 14px 0;
  border-top: 1px solid var(--line-soft);
  border-bottom: 1px solid var(--line-soft);
}
.rule-col h3 {
  font-size: 12px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--muted);
  margin-bottom: 8px;
}
.rule-col ul { margin: 0; padding-left: 18px; font-size: 13.5px; color: var(--ink-2); }
.rule-col li { margin: 3px 0; }
.rule-ladder { margin: 14px 0 10px; font-size: 13.5px; color: var(--ink-2); }
.rule-ladder strong { font-size: 12px; color: var(--muted); display: block; margin-bottom: 4px; font-weight: 600; }
.rule-ladder ul { margin: 0; padding-left: 0; list-style: none; }
.rule-ladder li { margin: 2px 0; }
.rule-foot {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 12px;
  flex-wrap: wrap;
  margin-top: 10px;
  font-size: 12.5px;
  color: var(--muted);
}

/* Tables */
.data-table { width: 100%; border-collapse: collapse; font-size: 13px; }
.data-table th, .data-table td {
  text-align: left;
  padding: 9px 10px;
  border-bottom: 1px solid var(--line-soft);
  vertical-align: top;
}
.data-table th {
  font-size: 12px;
  font-weight: 600;
  color: var(--muted);
  border-bottom-color: var(--line);
}
.data-table td:first-child, .data-table th:first-child { padding-left: 0; }
.data-table td:last-child, .data-table th:last-child { padding-right: 0; }

/* Buttons & Forms — understated monochrome */
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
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
  transition: opacity 0.12s ease;
}
.btn:hover { opacity: 0.86; text-decoration: none; }
.btn-secondary {
  background: var(--bg);
  color: var(--ink);
  border-color: var(--line-strong);
}
.btn-secondary:hover { background: var(--surface); opacity: 1; }
.btn-danger {
  background: transparent;
  color: var(--danger);
  border-color: color-mix(in srgb, var(--danger) 40%, var(--line));
}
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
textarea:focus, input[type="text"]:focus, select:focus {
  outline: none;
  border-color: var(--ink);
}
.form-row { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; margin-top: 12px; }

/* Subtle inline notice */
.note-strip {
  padding: 10px 14px;
  border: 1px solid var(--line);
  background: var(--surface);
  border-radius: 5px;
  font-size: 13px;
  color: var(--ink-2);
  margin-bottom: 24px;
}
.note-strip.ok { border-color: color-mix(in srgb, var(--ok) 40%, var(--line)); background: var(--ok-bg); color: var(--ok); }
.note-strip.fail { border-color: color-mix(in srgb, var(--danger) 40%, var(--line)); background: var(--danger-bg); color: var(--danger); }

/* Code Explorer (2B) */
.explorer-layout {
  display: grid;
  grid-template-columns: 240px minmax(0, 1fr);
  gap: 28px;
  align-items: start;
}
.tree-sidebar {
  position: sticky;
  top: 68px;
  max-height: calc(100vh - 88px);
  overflow-y: auto;
  padding-right: 12px;
  border-right: 1px solid var(--line);
  scrollbar-width: thin;
  scrollbar-color: var(--line-strong) transparent;
}
.tree-group-title {
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--muted);
  margin: 16px 0 4px;
}
.tree-group-title:first-child { margin-top: 0; }
.tree-item {
  display: block;
  padding: 3.5px 7px;
  border-radius: 4px;
  font-family: var(--mono);
  font-size: 12.5px;
  color: var(--ink-2);
  word-break: break-all;
}
.tree-item:hover { background: var(--surface); color: var(--ink); text-decoration: none; }
.tree-item.active { background: var(--code-bg); color: var(--ink); font-weight: 600; }

.module-summary-bar {
  padding-bottom: 14px;
  margin-bottom: 16px;
  border-bottom: 1px solid var(--line);
}
.code-shell {
  border: 1px solid var(--line);
  border-radius: 6px;
  overflow: hidden;
  background: var(--bg);
}
.code-toolbar {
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
.dual-tabs {
  display: inline-flex;
  border: 1px solid var(--line);
  border-radius: 4px;
  overflow: hidden;
  background: var(--bg);
}
.dual-tab {
  background: transparent;
  border: 0;
  padding: 3px 10px;
  font-size: 12px;
  color: var(--muted);
  cursor: pointer;
}
.dual-tab + .dual-tab { border-left: 1px solid var(--line); }
.dual-tab.active { background: var(--surface); color: var(--ink); font-weight: 600; }
.dual-pane.split { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.35fr); }
.dual-md {
  padding: 18px 20px;
  border-right: 1px solid var(--line);
  background: var(--bg);
  overflow-x: auto;
  font-size: 13.5px;
}
.code-scroll { overflow-x: auto; padding: 10px 0; background: var(--code-bg); }
.code-table { width: 100%; border-collapse: collapse; font-family: var(--mono); font-size: 12.5px; line-height: 1.55; }
.code-table td { padding: 0 12px; vertical-align: top; }
.code-table .ln { width: 44px; text-align: right; color: var(--muted); user-select: none; opacity: 0.65; }
.code-table .lc { white-space: pre; }
.tok-kw { color: var(--tok-kw); }
.tok-str { color: var(--tok-str); }
.tok-com { color: var(--tok-com); }
.tok-num { color: var(--tok-num); }
.tok-type { color: var(--tok-type); }

/* Diff Viewer */
.diff-box {
  border: 1px solid var(--line);
  border-radius: 6px;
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

/* Proposal Pipeline */
.pipeline {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  border-top: 1px solid var(--line);
  border-bottom: 1px solid var(--line);
  margin: 20px 0 28px;
}
.pipeline-step {
  padding: 12px 14px;
  font-size: 12.5px;
  color: var(--muted);
}
.pipeline-step + .pipeline-step { border-left: 1px solid var(--line); }
.pipeline-step strong { display: block; color: var(--ink); font-size: 13px; margin-bottom: 2px; }
.pipeline-step.done strong::after { content: " / 通過"; color: var(--ok); font-weight: 500; font-size: 11.5px; }
.pipeline-step.fail strong::after { content: " / 却下"; color: var(--danger); font-weight: 500; font-size: 11.5px; }

/* Score Bar */
.score-bar {
  display: flex;
  height: 6px;
  border-radius: 3px;
  overflow: hidden;
  background: var(--line-soft);
  margin: 8px 0;
}
.score-pos { background: var(--ok); }
.score-neu { background: var(--line-strong); }
.score-neg { background: var(--danger); }

/* Dependency Graph SVG — quiet monochrome */
.dag-wrap {
  overflow-x: auto;
  border: 1px solid var(--line);
  border-radius: 6px;
  padding: 16px;
  background: var(--surface);
}
.dag-svg { width: 100%; min-width: 680px; height: auto; display: block; }
.dag-node rect { fill: var(--bg); stroke: var(--line-strong); stroke-width: 1; rx: 4; }
.dag-node:hover rect { stroke: var(--ink); }
.dag-node text { fill: var(--ink); font-family: var(--mono); font-size: 11px; }
.dag-edge { stroke: var(--line-strong); stroke-width: 1; fill: none; }

/* Disclosure details */
details.disclosure { border-top: 1px solid var(--line); padding: 14px 0; }
details.disclosure > summary {
  cursor: pointer;
  font-weight: 600;
  font-size: 14.5px;
  color: var(--ink);
  list-style: none;
  display: flex;
  justify-content: space-between;
  align-items: center;
}
details.disclosure > summary::-webkit-details-marker { display: none; }
details.disclosure > summary::after { content: "+"; font-family: var(--mono); color: var(--muted); }
details.disclosure[open] > summary::after { content: "−"; }
details.disclosure > .disclosure-body { padding-top: 14px; }

/* Markdown Prose */
.prose h2, .prose h3, .prose h4 { margin: 18px 0 6px; }
.prose h2 { font-size: 16px; }
.prose h3 { font-size: 14.5px; }
.prose p { margin: 6px 0; color: var(--ink-2); }
.prose ul { margin: 6px 0; padding-left: 20px; color: var(--ink-2); }
.md-code {
  background: var(--code-bg);
  border: 1px solid var(--line);
  border-radius: 5px;
  padding: 10px 12px;
  overflow-x: auto;
  font-size: 12.5px;
}

/* Search Modal */
.modal-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.38);
  z-index: 100;
  display: none;
  align-items: flex-start;
  justify-content: center;
  padding-top: 12vh;
}
.modal-backdrop.open { display: flex; }
.modal-box {
  width: min(600px, calc(100vw - 32px));
  background: var(--bg);
  border: 1px solid var(--line-strong);
  border-radius: 8px;
  box-shadow: 0 18px 50px rgba(0, 0, 0, 0.18);
  overflow: hidden;
}
.modal-input {
  border: 0 !important;
  border-bottom: 1px solid var(--line) !important;
  border-radius: 0 !important;
  padding: 13px 16px !important;
  font-size: 14.5px !important;
}
.modal-results { max-height: 55vh; overflow-y: auto; padding: 6px; }
.search-hit { display: block; padding: 8px 10px; border-radius: 5px; color: var(--ink); }
.search-hit:hover { background: var(--surface); text-decoration: none; }
.search-hit-title { font-weight: 500; font-size: 13.5px; display: flex; align-items: center; gap: 8px; }
.search-hit-snip { font-size: 12.5px; color: var(--muted); margin-top: 2px; }

.verify-bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 14px;
  flex-wrap: wrap;
  padding: 12px 14px;
  border: 1px solid var(--line);
  border-radius: 5px;
  background: var(--surface);
  margin-bottom: 20px;
  font-size: 13px;
}
.verify-bar.ok { border-color: color-mix(in srgb, var(--ok) 40%, var(--line)); background: var(--ok-bg); color: var(--ok); }
.verify-bar.fail { border-color: color-mix(in srgb, var(--danger) 40%, var(--line)); background: var(--danger-bg); color: var(--danger); }

.grid-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 28px; }
.hidden { display: none !important; }
.head-actions { display: flex; gap: 8px; flex-wrap: wrap; }
.inline-group { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
.rule-code-prefix { font-family: var(--mono); color: var(--muted); margin-right: 10px; font-weight: 500; font-size: 13.5px; }
.rule-code-lg { font-family: var(--mono); color: var(--muted); font-size: 14px; font-weight: 500; }
.ml-sm { margin-left: 6px; }
.ml-md { margin-left: 10px; }
.mt-sm { margin-top: 8px; }
.mt-md { margin-top: 18px; }
.mt-lg { margin-top: 28px; }
.mb-xs { margin-bottom: 6px; }
.mb-sm { margin-bottom: 8px; }
.label-row { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 6px; }
.field-label { font-size: 13.5px; font-weight: 500; }
.select-score { max-width: 220px; }
.input-reason { flex: 1; min-width: 200px; }
.prose-body-sm { font-size: 13.5px; color: var(--ink-2); }
.break-word { word-break: break-word; }
.pre-wrap { white-space: pre-wrap; margin-top: 8px; }
.md-pad { padding: 18px 22px; background: var(--bg); }
.modal-hint { padding: 12px 10px; }
.score-svg { width: 100%; height: 6px; display: block; margin: 8px 0; border-radius: 3px; overflow: hidden; }
.score-svg-pos { fill: var(--ok); }
.score-svg-neu { fill: var(--line-strong); }
.score-svg-neg { fill: var(--danger); }

.footer {
  max-width: 1120px;
  margin: 0 auto;
  padding: 20px 24px 36px;
  border-top: 1px solid var(--line);
  color: var(--muted);
  font-size: 12.5px;
  display: flex;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px;
}
.footer a { color: var(--muted); }
.footer a:hover { color: var(--ink); }

@media (max-width: 860px) {
  .topbar-inner { padding: 6px 16px; gap: 10px; }
  .nav-tab { padding: 8px 8px; }
  .container { padding: 24px 16px 60px; }
  .grid-2, .rule-cols, .explorer-layout, .dual-pane.split, .pipeline { grid-template-columns: 1fr; }
  .pipeline-step + .pipeline-step { border-left: 0; border-top: 1px solid var(--line); }
  .tree-sidebar { position: static; max-height: 240px; border-right: 0; border-bottom: 1px solid var(--line); padding: 0 0 12px; }
  .dual-md { border-right: 0; border-bottom: 1px solid var(--line); }
  .articles > li { grid-template-columns: 1fr; gap: 2px; }
}
`;
