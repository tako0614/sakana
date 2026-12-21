/**
 * Light-first, calm modern stylesheet for Sakana Polity OS.
 * Purpose-built layouts per screen:
 *   - Home (orientation & primary member action)
 *   - Changes (2-column proposal review & decision)
 *   - Context (focused paper writing experience)
 *   - Chronicle (2-column long-form reading with sticky TOC)
 *   - Code & Audit (wide transparency inspection layer)
 * Strictly CSP-safe: zero inline styles, zero emojis, zero visual clutter.
 */
export const POLITY_CSS = `
:root {
  color-scheme: light;
  --canvas: #f7f8fa;
  --paper: #ffffff;
  --subtle: #f1f3f6;
  --code-bg: #f8fafc;
  --topbar-bg: rgba(255, 255, 255, 0.88);

  --ink: #111827;
  --ink-2: #374151;
  --muted: #6b7280;
  --faint: #9ca3af;

  --border: #e5e7eb;
  --border-soft: #eef0f4;
  --border-strong: #d1d5db;

  --accent: #2563eb;
  --accent-ink: #1d4ed8;
  --accent-soft: #eff6ff;
  --accent-border: #bfdbfe;

  --primary-bg: #111827;
  --primary-hover: #1f2937;
  --primary-ink: #ffffff;

  --ok: #15803d;
  --ok-bg: #f0fdf4;
  --ok-border: #bbf7d0;
  --warn: #b45309;
  --warn-bg: #fffbeb;
  --warn-border: #fde68a;
  --danger: #b91c1c;
  --danger-bg: #fef2f2;
  --danger-border: #fecaca;

  --diff-add-bg: #ecfdf5;
  --diff-add-ink: #14532d;
  --diff-del-bg: #fef2f2;
  --diff-del-ink: #7f1d1d;
  --diff-hunk-bg: #f3f4f6;
  --diff-hunk-ink: #4b5563;

  --tok-kw: #9b1c1c;
  --tok-str: #0369a1;
  --tok-com: #6b7280;
  --tok-num: #1d4ed8;
  --tok-type: #9a3412;

  --shadow-sm: 0 1px 2px rgba(17, 24, 39, 0.04);
  --shadow-md: 0 4px 16px rgba(17, 24, 39, 0.05);
  --radius-sm: 6px;
  --radius-md: 10px;
  --radius-lg: 14px;

  --sans: -apple-system, BlinkMacSystemFont, "Inter", "Hiragino Sans", "Hiragino Kaku Gothic ProN", "Noto Sans JP", "Segoe UI", sans-serif;
  --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}

:root[data-theme="dark"] {
  color-scheme: dark;
  --canvas: #0d1014;
  --paper: #14181f;
  --subtle: #1b2029;
  --code-bg: #11151c;
  --topbar-bg: rgba(13, 16, 20, 0.88);

  --ink: #f3f4f6;
  --ink-2: #c5ccd6;
  --muted: #8b95a5;
  --faint: #646e7d;

  --border: #232a35;
  --border-soft: #1b212b;
  --border-strong: #323b4a;

  --accent: #60a5fa;
  --accent-ink: #93c5fd;
  --accent-soft: rgba(96, 165, 250, 0.12);
  --accent-border: rgba(96, 165, 250, 0.28);

  --primary-bg: #f3f4f6;
  --primary-hover: #ffffff;
  --primary-ink: #0d1014;

  --ok: #4ade80;
  --ok-bg: rgba(74, 222, 128, 0.09);
  --ok-border: rgba(74, 222, 128, 0.25);
  --warn: #fbbf24;
  --warn-bg: rgba(251, 191, 36, 0.09);
  --warn-border: rgba(251, 191, 36, 0.25);
  --danger: #f87171;
  --danger-bg: rgba(248, 113, 113, 0.1);
  --danger-border: rgba(248, 113, 113, 0.28);

  --diff-add-bg: rgba(34, 197, 94, 0.12);
  --diff-add-ink: #86efac;
  --diff-del-bg: rgba(239, 68, 68, 0.13);
  --diff-del-ink: #fca5a5;
  --diff-hunk-bg: #1b212b;
  --diff-hunk-ink: #93c5fd;

  --tok-kw: #f87171;
  --tok-str: #7dd3fc;
  --tok-com: #6b7280;
  --tok-num: #60a5fa;
  --tok-type: #fdba74;

  --shadow-sm: 0 1px 2px rgba(0, 0, 0, 0.24);
  --shadow-md: 0 6px 20px rgba(0, 0, 0, 0.32);
}

*, *::before, *::after { box-sizing: border-box; }
html {
  -webkit-text-size-adjust: 100%;
  scroll-padding-top: 76px;
}
body {
  margin: 0;
  min-height: 100vh;
  display: flex;
  flex-direction: column;
  background: var(--canvas);
  color: var(--ink);
  font-family: var(--sans);
  font-size: 14.5px;
  line-height: 1.75;
  font-feature-settings: "palt" 1;
  -webkit-font-smoothing: antialiased;
}

a { color: var(--accent-ink); text-decoration: none; }
a:hover { text-decoration: underline; }
code, pre { font-family: var(--mono); }
code {
  font-size: 0.85em;
  background: var(--subtle);
  color: var(--ink);
  padding: 1px 6px;
  border-radius: 5px;
}
h1, h2, h3, h4 {
  margin: 0;
  font-weight: 650;
  letter-spacing: -0.02em;
  line-height: 1.35;
  color: var(--ink);
}
p { margin: 0.5rem 0; }

.muted { color: var(--muted); font-size: 13px; }
.faint { color: var(--faint); font-size: 12.5px; }
.mono { font-family: var(--mono); font-variant-numeric: tabular-nums; }
.num { font-variant-numeric: tabular-nums; }
.hidden { display: none !important; }

/* ---------- Top Navigation ---------- */
.topbar {
  position: sticky;
  top: 0;
  z-index: 30;
  background: var(--topbar-bg);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  border-bottom: 1px solid var(--border);
}
.topbar-inner {
  max-width: 1240px;
  margin: 0 auto;
  padding: 0 24px;
  height: 58px;
  display: flex;
  align-items: center;
  gap: 24px;
}
.brand {
  font-size: 15.5px;
  font-weight: 700;
  letter-spacing: -0.025em;
  color: var(--ink);
  white-space: nowrap;
}
.brand:hover { text-decoration: none; opacity: 0.8; }

.nav {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: 1;
  overflow-x: auto;
  scrollbar-width: none;
}
.nav::-webkit-scrollbar { display: none; }
.nav a {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: 8px;
  font-size: 13.5px;
  font-weight: 500;
  color: var(--muted);
  white-space: nowrap;
  transition: background 0.14s ease, color 0.14s ease;
}
.nav a:hover {
  background: var(--subtle);
  color: var(--ink);
  text-decoration: none;
}
.nav a.active {
  background: var(--subtle);
  color: var(--ink);
  font-weight: 600;
}
.nav-dot {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--accent);
  color: #ffffff;
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.top-right {
  display: flex;
  align-items: center;
  gap: 14px;
  white-space: nowrap;
}
.nav-ext {
  font-size: 13px;
  color: var(--muted);
  padding: 5px 8px;
  border-radius: 7px;
}
.nav-ext:hover {
  color: var(--ink);
  background: var(--subtle);
  text-decoration: none;
}
.user-chip {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 4px 10px 4px 5px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--paper);
  color: var(--ink);
  font-size: 13px;
  font-weight: 500;
}
.user-chip:hover {
  border-color: var(--border-strong);
  text-decoration: none;
}
.user-avatar {
  width: 22px;
  height: 22px;
  border-radius: 50%;
  object-fit: cover;
  display: block;
}
.user-initial {
  width: 22px;
  height: 22px;
  border-radius: 50%;
  background: var(--subtle);
  color: var(--ink-2);
  font-size: 11.5px;
  font-weight: 650;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.login-btn {
  display: inline-flex;
  align-items: center;
  padding: 6px 13px;
  border-radius: 8px;
  border: 1px solid var(--border-strong);
  background: var(--paper);
  color: var(--ink);
  font-size: 13px;
  font-weight: 500;
  box-shadow: var(--shadow-sm);
}
.login-btn:hover {
  background: var(--subtle);
  text-decoration: none;
}

/* ---------- Main Containers (Width matched to screen purpose) ---------- */
.main-wrap {
  flex: 1;
  width: 100%;
  padding: 40px 24px 88px;
}
.wrap-home { max-width: 820px; margin: 0 auto; }
.wrap-writing { max-width: 680px; margin: 0 auto; }
.wrap-reading { max-width: 1200px; margin: 0 auto; }
.wrap-wide { max-width: 1120px; margin: 0 auto; }
.wrap-code { max-width: 1240px; margin: 0 auto; }

/* ---------- Surface Cards & Sections ---------- */
.surface {
  background: var(--paper);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-sm);
}
.surface-pad { padding: 24px 28px; }
.surface-pad-sm { padding: 18px 22px; }

.page-header { margin-bottom: 28px; }
.page-header-top {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}
.page-header h1 { font-size: 26px; font-weight: 700; letter-spacing: -0.025em; }
.page-lead {
  margin-top: 8px;
  color: var(--ink-2);
  font-size: 15px;
  line-height: 1.75;
  max-width: 64ch;
}
.back-link {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  color: var(--muted);
  margin-bottom: 12px;
}
.back-link:hover { color: var(--ink); text-decoration: none; }

.block { margin-top: 40px; }
.block:first-child { margin-top: 0; }
.block-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 14px;
}
.block-head h2 { font-size: 16px; font-weight: 650; }
.quiet-link { font-size: 13px; color: var(--muted); }
.quiet-link:hover { color: var(--accent-ink); }

/* ---------- Buttons & Pills ---------- */
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 9px 18px;
  border-radius: 9px;
  border: 1px solid var(--primary-bg);
  background: var(--primary-bg);
  color: var(--primary-ink);
  font: inherit;
  font-size: 13.5px;
  font-weight: 550;
  cursor: pointer;
  text-decoration: none;
  transition: background 0.14s ease, border-color 0.14s ease, transform 0.08s ease;
}
.btn:hover { background: var(--primary-hover); text-decoration: none; }
.btn:active { transform: translateY(0.5px); }
.btn-secondary {
  background: var(--paper);
  color: var(--ink);
  border-color: var(--border-strong);
  box-shadow: var(--shadow-sm);
}
.btn-secondary:hover { background: var(--subtle); }
.btn-ghost {
  background: transparent;
  color: var(--muted);
  border-color: transparent;
  padding: 8px 12px;
}
.btn-ghost:hover { background: var(--subtle); color: var(--ink); }
.btn-danger {
  background: transparent;
  color: var(--danger);
  border-color: var(--danger-border);
}
.btn-danger:hover { background: var(--danger-bg); }
.btn-sm { padding: 6px 12px; font-size: 12.5px; border-radius: 7px; }
.btn-block { width: 100%; }

.pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 9px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 550;
  background: var(--subtle);
  color: var(--ink-2);
  border: 1px solid transparent;
  white-space: nowrap;
}
.pill-accent { background: var(--accent-soft); color: var(--accent-ink); border-color: var(--accent-border); }
.pill-ok { background: var(--ok-bg); color: var(--ok); border-color: var(--ok-border); }
.pill-warn { background: var(--warn-bg); color: var(--warn); border-color: var(--warn-border); }
.pill-danger { background: var(--danger-bg); color: var(--danger); border-color: var(--danger-border); }

/* ---------- Screen 1: Home ---------- */
.hero-card {
  padding: 32px 32px 28px;
}
.hero-card h1 {
  font-size: 26px;
  font-weight: 700;
  letter-spacing: -0.028em;
}
.hero-lead {
  margin-top: 10px;
  color: var(--ink-2);
  font-size: 15px;
  line-height: 1.8;
  max-width: 60ch;
}
.hero-action {
  margin-top: 22px;
  padding-top: 20px;
  border-top: 1px solid var(--border-soft);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}
.hero-slot-status { font-size: 13.5px; color: var(--ink-2); }
.hero-slot-status strong { color: var(--ink); font-weight: 600; }
.hero-cta-group { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }

.status-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 15px 20px;
  background: var(--paper);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  font-size: 13.5px;
  color: var(--muted);
}

.empty-card {
  padding: 24px 26px;
}
.empty-title {
  font-size: 14.5px;
  font-weight: 600;
  color: var(--ink);
}
.empty-body {
  margin-top: 6px;
  font-size: 13.5px;
  color: var(--muted);
  line-height: 1.75;
}

/* Accordion for Constitution Principles */
.accordion { overflow: hidden; }
.article-row {
  border-bottom: 1px solid var(--border-soft);
}
.article-row:last-child { border-bottom: 0; }
.article-row > summary {
  list-style: none;
  cursor: pointer;
  padding: 15px 22px;
  display: grid;
  grid-template-columns: 54px minmax(0, 1fr) 16px;
  align-items: center;
  gap: 12px;
  transition: background 0.12s ease;
}
.article-row > summary::-webkit-details-marker { display: none; }
.article-row > summary:hover { background: var(--canvas); }
.article-num {
  font-family: var(--mono);
  font-size: 12px;
  color: var(--muted);
}
.article-name {
  font-size: 14.5px;
  font-weight: 550;
  color: var(--ink);
}
.chevron {
  width: 8px;
  height: 8px;
  border-right: 1.6px solid var(--faint);
  border-bottom: 1.6px solid var(--faint);
  transform: rotate(45deg);
  transition: transform 0.16s ease;
  justify-self: end;
}
.article-row[open] > summary .chevron { transform: rotate(-135deg); }
.article-text {
  padding: 0 22px 18px 88px;
  font-size: 14px;
  color: var(--ink-2);
  line-height: 1.8;
}

.help-strip {
  margin-top: 36px;
  padding: 16px 20px;
  border-radius: var(--radius-md);
  background: var(--subtle);
  color: var(--ink-2);
  font-size: 13.5px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

/* ---------- Screen 2: Proposals & 2-Column Proposal Review ---------- */
.card-stack { display: flex; flex-direction: column; gap: 12px; }
.prop-card {
  display: block;
  padding: 20px 24px;
  background: var(--paper);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-sm);
  color: inherit;
  transition: border-color 0.14s ease, box-shadow 0.14s ease;
}
.prop-card:hover {
  border-color: var(--border-strong);
  box-shadow: var(--shadow-md);
  text-decoration: none;
}
.prop-card-active { border-left: 3px solid var(--accent); }
.prop-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.prop-title { font-size: 15.5px; font-weight: 650; color: var(--ink); }
.prop-summary { margin-top: 6px; font-size: 13.5px; color: var(--ink-2); line-height: 1.65; }
.prop-meta {
  margin-top: 12px;
  display: flex;
  align-items: center;
  gap: 6px 16px;
  flex-wrap: wrap;
  font-size: 12.5px;
  color: var(--muted);
}

.list-surface { overflow: hidden; }
.list-row {
  display: block;
  padding: 16px 22px;
  border-bottom: 1px solid var(--border-soft);
  color: inherit;
  transition: background 0.12s ease;
}
.list-row:last-child { border-bottom: 0; }
.list-row:hover { background: var(--canvas); text-decoration: none; }

.steps-grid {
  margin-top: 20px;
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 14px;
}
.step-box {
  padding: 16px 18px;
  border-radius: var(--radius-md);
  background: var(--canvas);
  border: 1px solid var(--border-soft);
}
.step-num {
  font-family: var(--mono);
  font-size: 11.5px;
  font-weight: 600;
  color: var(--muted);
}
.step-title { margin-top: 4px; font-size: 13.5px; font-weight: 600; color: var(--ink); }
.step-desc { margin-top: 4px; font-size: 12.5px; color: var(--muted); line-height: 1.6; }

/* 2-Column Proposal Detail */
.review-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 330px;
  gap: 28px;
  align-items: start;
}
.review-aside {
  position: sticky;
  top: 76px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.check-list { list-style: none; margin: 12px 0 0; padding: 0; }
.check-list li {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 0;
  border-bottom: 1px solid var(--border-soft);
  font-size: 13px;
}
.check-list li:last-child { border-bottom: 0; padding-bottom: 0; }
.check-label { color: var(--ink-2); }
.check-val { font-weight: 600; color: var(--ink); text-align: right; }

.diff-card {
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--paper);
  overflow: hidden;
  margin-bottom: 14px;
}
.diff-card:last-child { margin-bottom: 0; }
.diff-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 10px 16px;
  background: var(--canvas);
  border-bottom: 1px solid var(--border);
  font-size: 12.5px;
}
.diff-stats { display: flex; gap: 8px; font-family: var(--mono); font-size: 12px; }
.stat-add { color: var(--ok); }
.stat-del { color: var(--danger); }
.diff-body {
  overflow-x: auto;
  padding: 8px 0;
  background: var(--code-bg);
  font-family: var(--mono);
  font-size: 12.5px;
  line-height: 1.55;
}
.diff-line { padding: 0 16px; white-space: pre; min-width: max-content; }
.diff-add { background: var(--diff-add-bg); color: var(--diff-add-ink); }
.diff-del { background: var(--diff-del-bg); color: var(--diff-del-ink); }
.diff-hunk { background: var(--diff-hunk-bg); color: var(--diff-hunk-ink); }

/* ---------- Screen 3: Context Writing Room ---------- */
.editor-card { overflow: hidden; }
.editor-top {
  padding: 16px 24px;
  border-bottom: 1px solid var(--border-soft);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.char-progress {
  display: block;
  width: 100%;
  height: 3px;
  appearance: none;
  border: 0;
  background: var(--border-soft);
}
.char-progress::-webkit-progress-bar { background: var(--border-soft); }
.char-progress::-webkit-progress-value { background: var(--accent); transition: width 0.12s ease; }
.char-progress::-moz-progress-bar { background: var(--accent); }

.editor-textarea {
  display: block;
  width: 100%;
  border: 0;
  background: var(--paper);
  color: var(--ink);
  padding: 22px 24px;
  font: inherit;
  font-size: 15px;
  line-height: 1.85;
  resize: vertical;
  min-height: 280px;
}
.editor-textarea:focus { outline: none; }
.editor-textarea::placeholder { color: var(--faint); }

.prompt-strip {
  padding: 12px 24px;
  border-top: 1px solid var(--border-soft);
  background: var(--canvas);
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.prompt-label { font-size: 12px; color: var(--muted); margin-right: 4px; }
.prompt-chip {
  padding: 4px 10px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--paper);
  color: var(--ink-2);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
  transition: border-color 0.12s ease, background 0.12s ease;
}
.prompt-chip:hover { border-color: var(--border-strong); background: var(--subtle); }

.editor-foot {
  padding: 14px 24px;
  border-top: 1px solid var(--border);
  background: var(--paper);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.login-preview {
  padding: 32px;
  text-align: left;
}
.preview-points {
  list-style: none;
  margin: 18px 0 24px;
  padding: 0;
  display: grid;
  gap: 10px;
}
.preview-points li {
  padding: 12px 16px;
  border-radius: var(--radius-md);
  background: var(--canvas);
  border: 1px solid var(--border-soft);
  font-size: 13.5px;
  color: var(--ink-2);
}
.preview-points strong { color: var(--ink); font-weight: 600; display: block; margin-bottom: 2px; }

/* ---------- Screen 4: Whitepaper Editorial Reader (3-col Desktop: Docs / Paper / TOC) ---------- */
.reading-grid {
  display: grid;
  grid-template-columns: 236px minmax(0, 1fr);
  gap: 32px;
  align-items: start;
}
.reading-grid-toc {
  grid-template-columns: 236px minmax(0, 1fr) 204px;
}
.reading-sidebar, .reading-toc {
  position: sticky;
  top: 78px;
  max-height: calc(100vh - 102px);
  overflow-y: auto;
  padding-right: 6px;
  scrollbar-width: thin;
  scrollbar-color: var(--border-strong) transparent;
}
.side-label {
  font-size: 11.5px;
  font-weight: 650;
  letter-spacing: 0.04em;
  color: var(--muted);
  margin: 0 0 8px;
}
.side-group + .side-group { margin-top: 24px; }
.doc-list, .toc-list { list-style: none; margin: 0; padding: 0; }
.doc-link {
  display: block;
  padding: 7px 10px;
  border-radius: 7px;
  font-size: 13px;
  color: var(--ink-2);
  line-height: 1.45;
  margin-bottom: 2px;
}
.doc-link:hover { background: var(--subtle); color: var(--ink); text-decoration: none; }
.doc-link.active {
  background: var(--paper);
  color: var(--ink);
  font-weight: 600;
  box-shadow: var(--shadow-sm);
  border: 1px solid var(--border);
}
.toc-list { border-left: 1px solid var(--border); }
.toc-link {
  display: block;
  padding: 4px 0 4px 12px;
  font-size: 12.5px;
  color: var(--muted);
  line-height: 1.5;
  border-left: 2px solid transparent;
  margin-left: -1px;
}
.toc-link-sub { padding-left: 22px; font-size: 12px; }
.toc-link:hover { color: var(--ink); text-decoration: none; }
.toc-link.active {
  color: var(--accent-ink);
  border-left-color: var(--accent);
  font-weight: 550;
}

.article-paper {
  padding: 36px 44px 48px;
  max-width: 740px;
}
.article-meta {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 10px;
}
.article-paper h1 {
  font-size: 26px;
  font-weight: 700;
  letter-spacing: -0.025em;
  padding-bottom: 18px;
  border-bottom: 1px solid var(--border-soft);
  margin-bottom: 24px;
}

.prose {
  font-size: 15px;
  line-height: 1.9;
  color: var(--ink-2);
}
.prose > :first-child { margin-top: 0; }
.prose h2 {
  font-size: 19px;
  margin: 34px 0 12px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--border-soft);
  color: var(--ink);
}
.prose h3 { font-size: 16px; margin: 24px 0 8px; color: var(--ink); }
.prose h4 { font-size: 14.5px; margin: 18px 0 6px; color: var(--ink); }
.prose p { margin: 12px 0; }
.prose ul { margin: 10px 0 14px; padding-left: 22px; }
.prose li { margin: 5px 0; }
.prose blockquote {
  margin: 16px 0;
  padding: 8px 16px;
  border-left: 3px solid var(--border-strong);
  background: var(--canvas);
  color: var(--ink-2);
  border-radius: 0 6px 6px 0;
}
.md-code {
  background: var(--code-bg);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 12px 16px;
  overflow-x: auto;
  font-size: 12.5px;
  line-height: 1.6;
  white-space: pre-wrap;
}

.toc-mobile { display: none; margin-bottom: 18px; }
.toc-mobile > summary {
  cursor: pointer;
  padding: 12px 16px;
  font-size: 13.5px;
  font-weight: 550;
  color: var(--ink);
}
.toc-mobile-body { padding: 0 16px 16px; border-top: 1px solid var(--border-soft); }

/* ---------- Screen 5: Code Explorer (2B Transparency) ---------- */
.code-layout {
  display: grid;
  grid-template-columns: 248px minmax(0, 1fr);
  gap: 24px;
  align-items: start;
}
.file-tree {
  position: sticky;
  top: 76px;
  max-height: calc(100vh - 100px);
  overflow-y: auto;
  padding: 14px;
  scrollbar-width: thin;
  scrollbar-color: var(--border-strong) transparent;
}
.tree-group {
  font-size: 11px;
  font-weight: 650;
  letter-spacing: 0.04em;
  color: var(--muted);
  padding: 10px 8px 4px;
}
.tree-group:first-child { padding-top: 2px; }
.tree-link {
  display: block;
  padding: 5px 8px;
  border-radius: 6px;
  font-size: 12.5px;
  line-height: 1.45;
  color: var(--ink-2);
  overflow-wrap: anywhere;
}
.tree-file {
  font-family: var(--mono);
  font-size: 12px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.tree-link:hover { background: var(--subtle); color: var(--ink); text-decoration: none; }
.tree-link.active { background: var(--accent-soft); color: var(--accent-ink); font-weight: 600; }

.code-shell { overflow: hidden; }
.code-bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  padding: 11px 16px;
  background: var(--canvas);
  border-bottom: 1px solid var(--border);
  font-size: 12.5px;
}
.dual-tabs {
  display: inline-flex;
  border: 1px solid var(--border);
  border-radius: 7px;
  overflow: hidden;
  background: var(--paper);
}
.dual-tab {
  background: transparent;
  border: 0;
  padding: 4px 11px;
  font: inherit;
  font-size: 12px;
  color: var(--muted);
  cursor: pointer;
}
.dual-tab + .dual-tab { border-left: 1px solid var(--border); }
.dual-tab.active { background: var(--subtle); color: var(--ink); font-weight: 600; }
.dual-pane.split { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.35fr); }
.dual-md {
  padding: 20px 24px;
  border-right: 1px solid var(--border);
  background: var(--paper);
  font-size: 13.5px;
  overflow-x: auto;
}
.code-scroll { overflow-x: auto; padding: 12px 0; background: var(--paper); }
.code-table { width: 100%; border-collapse: collapse; font-family: var(--mono); font-size: 12.5px; line-height: 1.6; }
.code-table td { padding: 0 14px; vertical-align: top; }
.code-table .ln { width: 46px; text-align: right; color: var(--faint); user-select: none; border-right: 1px solid var(--border-soft); }
.code-table .lc { white-space: pre; padding-left: 16px; }
.tok-kw { color: var(--tok-kw); }
.tok-str { color: var(--tok-str); }
.tok-com { color: var(--tok-com); }
.tok-num { color: var(--tok-num); }
.tok-type { color: var(--tok-type); }
.md-pad { padding: 24px 28px; background: var(--paper); }

/* ---------- Screen 6: Audit & Forms / Tables / Notices ---------- */
.verify-card {
  padding: 22px 24px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}
.verify-card.ok { border-color: var(--ok-border); background: var(--ok-bg); }
.verify-card.fail { border-color: var(--danger-border); background: var(--danger-bg); }
.verify-title { font-size: 14.5px; font-weight: 600; color: var(--ink); }
.verify-card.ok .verify-title { color: var(--ok); }
.verify-card.fail .verify-title { color: var(--danger); }

.data-table { width: 100%; border-collapse: collapse; font-size: 13px; }
.data-table th, .data-table td {
  text-align: left;
  padding: 12px 16px;
  border-bottom: 1px solid var(--border-soft);
  vertical-align: top;
}
.data-table th {
  font-size: 12px;
  font-weight: 600;
  color: var(--muted);
  background: var(--canvas);
  border-bottom-color: var(--border);
}
.data-table tr:last-child td { border-bottom: 0; }
.table-wrap { overflow-x: auto; }

.input, .select {
  width: 100%;
  background: var(--paper);
  color: var(--ink);
  border: 1px solid var(--border-strong);
  border-radius: 8px;
  padding: 8px 11px;
  font: inherit;
  font-size: 13.5px;
}
.input:focus, .select:focus {
  outline: none;
  border-color: var(--accent);
  box-shadow: 0 0 0 3px var(--accent-soft);
}
.field-stack { display: flex; flex-direction: column; gap: 10px; margin-top: 12px; }
.btn-row { display: flex; gap: 8px; flex-wrap: wrap; }

.notice {
  padding: 12px 16px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--paper);
  font-size: 13.5px;
  color: var(--ink-2);
  margin-bottom: 18px;
}
.notice.ok { border-color: var(--ok-border); background: var(--ok-bg); color: var(--ok); }
.notice.fail { border-color: var(--danger-border); background: var(--danger-bg); color: var(--danger); }

.fold-card { overflow: hidden; }
.fold-card > summary {
  cursor: pointer;
  padding: 15px 22px;
  font-size: 13.5px;
  font-weight: 550;
  color: var(--ink-2);
}
.fold-card > summary:hover { background: var(--canvas); color: var(--ink); }
.fold-body {
  padding: 0 22px 20px;
  border-top: 1px solid var(--border-soft);
  padding-top: 14px;
}

.mt-xs { margin-top: 6px; }
.mt-sm { margin-top: 12px; }
.mt-md { margin-top: 20px; }
.mt-lg { margin-top: 28px; }
.ml-xs { margin-left: 6px; }

/* ---------- Unified Code Workspace (Left Persistent Tree + Main Canvas) ---------- */
.workspace-grid {
  display: grid;
  grid-template-columns: 252px minmax(0, 1fr);
  gap: 28px;
  align-items: start;
}
.workspace-grid-toc {
  grid-template-columns: 242px minmax(0, 1fr) 196px;
}
.workspace-tree {
  position: sticky;
  top: 76px;
  max-height: calc(100vh - 100px);
  overflow-y: auto;
  padding: 14px;
  scrollbar-width: thin;
  scrollbar-color: var(--border-strong) transparent;
}
.tree-section { margin-top: 12px; }
.tree-section:first-child { margin-top: 0; }
.tree-folder > summary {
  list-style: none;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 8px;
  border-radius: 6px;
  font-family: var(--mono);
  font-size: 12px;
  font-weight: 600;
  color: var(--ink-2);
}
.tree-folder > summary::-webkit-scrollbar,
.tree-folder > summary::-webkit-details-marker { display: none; }
.tree-folder > summary:hover { background: var(--subtle); color: var(--ink); }
.tree-children {
  margin-top: 2px;
  padding-left: 8px;
  border-left: 1px solid var(--border-soft);
  margin-left: 8px;
}
.tree-root-link {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 7px 10px;
  border-radius: 7px;
  font-size: 13px;
  font-weight: 550;
  color: var(--ink-2);
}
.tree-root-link:hover { background: var(--subtle); color: var(--ink); text-decoration: none; }
.tree-root-link.active { background: var(--accent-soft); color: var(--accent-ink); font-weight: 600; }

.param-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 12px;
}
.param-box {
  display: block;
  padding: 14px 16px;
  background: var(--paper);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  color: inherit;
  transition: border-color 0.14s ease;
}
.param-box:hover { border-color: var(--border-strong); text-decoration: none; }
.param-k { font-size: 11.5px; color: var(--muted); }
.param-v { margin-top: 4px; font-family: var(--mono); font-size: 13px; font-weight: 600; color: var(--ink); word-break: break-word; }

.repo-row {
  display: grid;
  grid-template-columns: 200px minmax(0, 1fr) auto;
  gap: 14px;
  align-items: center;
  padding: 14px 20px;
  border-bottom: 1px solid var(--border-soft);
  color: inherit;
  transition: background 0.12s ease;
}
.repo-row:last-child { border-bottom: 0; }
.repo-row:hover { background: var(--canvas); text-decoration: none; }
.repo-path { font-family: var(--mono); font-size: 13px; font-weight: 600; color: var(--ink); }
.repo-desc { font-size: 13.5px; color: var(--ink-2); }
.repo-meta { display: flex; align-items: center; gap: 8px; white-space: nowrap; }

.module-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 12px;
  align-items: baseline;
  padding: 14px 20px;
  border-bottom: 1px solid var(--border-soft);
  color: inherit;
  transition: background 0.12s ease;
}
.module-row:last-child { border-bottom: 0; }
.module-row:hover { background: var(--canvas); text-decoration: none; }

.crumb-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 14px;
  font-size: 13px;
  color: var(--muted);
}
.crumb-path { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.crumb-path a { color: var(--muted); }
.crumb-path a:hover { color: var(--ink); }
.crumb-current { color: var(--ink); font-weight: 600; }

/* ---------- Community Polls & Executive Activity Feed ---------- */
.poll-options { display: flex; flex-direction: column; gap: 8px; }
.poll-opt-form { margin: 0; }
.poll-opt-btn, .poll-opt-static {
  width: 100%;
  display: block;
  text-align: left;
  padding: 10px 14px;
  border-radius: 9px;
  border: 1px solid var(--border);
  background: var(--canvas);
  color: var(--ink);
  font: inherit;
  font-size: 13.5px;
}
.poll-opt-btn { cursor: pointer; transition: border-color 0.14s ease, background 0.14s ease; }
.poll-opt-btn:hover { border-color: var(--accent); background: var(--accent-soft); }
.poll-opt-btn.voted, .poll-opt-static.voted {
  border-color: var(--accent-border);
  background: var(--accent-soft);
}
.poll-opt-top {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
}
.poll-bar {
  display: block;
  width: 100%;
  height: 4px;
  margin-top: 7px;
  appearance: none;
  border: 0;
  border-radius: 999px;
  overflow: hidden;
  background: var(--border-soft);
}
.poll-bar::-webkit-progress-bar { background: var(--border-soft); }
.poll-bar::-webkit-progress-value { background: var(--accent); }
.poll-bar::-moz-progress-bar { background: var(--accent); }

.exec-run-row {
  padding: 16px 20px;
  border-bottom: 1px solid var(--border-soft);
}
.exec-run-row:last-child { border-bottom: 0; }
.exec-actions {
  margin: 8px 0 0;
  padding-left: 18px;
  font-size: 12.5px;
  color: var(--ink-2);
}
.exec-actions li { margin: 3px 0; }

/* ---------- Quiet Transparency Footer ---------- */
.footer {
  border-top: 1px solid var(--border);
  background: var(--paper);
}
.footer-inner {
  max-width: 1240px;
  margin: 0 auto;
  padding: 18px 24px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px 24px;
  flex-wrap: wrap;
  font-size: 12.5px;
  color: var(--muted);
}
.footer-links {
  display: flex;
  align-items: center;
  gap: 16px;
  flex-wrap: wrap;
}
.footer-links a { color: var(--muted); }
.footer-links a:hover { color: var(--ink); text-decoration: none; }
.footer-right {
  display: flex;
  align-items: center;
  gap: 14px;
  flex-wrap: wrap;
}
.text-btn {
  background: transparent;
  border: 0;
  padding: 0;
  color: var(--muted);
  font: inherit;
  font-size: 12.5px;
  cursor: pointer;
}
.text-btn:hover { color: var(--ink); }

/* ---------- Responsive ---------- */
@media (max-width: 1120px) {
  .reading-grid-toc, .workspace-grid-toc { grid-template-columns: 242px minmax(0, 1fr); }
  .reading-toc { display: none; }
}

@media (max-width: 960px) {
  .review-grid, .reading-grid, .reading-grid-toc, .workspace-grid, .workspace-grid-toc, .code-layout { grid-template-columns: 1fr; }
  .review-aside, .reading-sidebar, .workspace-tree, .file-tree { position: static; max-height: none; }
  .reading-sidebar, .reading-toc, .workspace-tree { display: none; }
  .toc-mobile { display: block; }
  .article-paper { padding: 26px 24px 36px; max-width: none; }
  .dual-pane.split { grid-template-columns: 1fr; }
  .dual-md { border-right: 0; border-bottom: 1px solid var(--border); }
  .param-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .repo-row { grid-template-columns: 1fr; gap: 4px; }
}

@media (max-width: 680px) {
  .topbar-inner { padding: 0 16px; gap: 12px; }
  .main-wrap { padding: 24px 16px 64px; }
  .hero-card { padding: 24px 20px; }
  .surface-pad { padding: 20px; }
  .steps-grid { grid-template-columns: 1fr; }
  .article-row > summary { grid-template-columns: 44px minmax(0, 1fr) 14px; padding: 14px 16px; }
  .article-text { padding: 0 16px 16px 16px; }
  .nav-ext { display: none; }
}
`;
