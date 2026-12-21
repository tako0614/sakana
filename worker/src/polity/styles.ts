/**
 * High-Craft OS Kernel Explorer / GitHub Primer-inspired stylesheet for Sakana Polity OS.
 * Served at `/assets/polity.css` so CSP can strictly forbid unsafe inline styles/scripts.
 */
export const POLITY_CSS = `
:root {
  --bg: #0b0e14;
  --bg-subtle: #11161f;
  --bg-elev: #161c28;
  --bg-code: #0d1117;
  --border: #263042;
  --border-strong: #37455f;
  --text: #e6edf3;
  --text-muted: #8b9bb4;
  --accent: #58a6ff;
  --accent-soft: rgba(88, 166, 255, 0.14);
  --green: #3fb950;
  --green-soft: rgba(63, 185, 80, 0.14);
  --amber: #e3b341;
  --amber-soft: rgba(227, 179, 65, 0.14);
  --red: #f85149;
  --red-soft: rgba(248, 81, 73, 0.14);
  --purple: #bc8cff;
  --purple-soft: rgba(188, 140, 255, 0.14);
  --shadow: 0 8px 28px rgba(0, 0, 0, 0.35);
  --radius: 10px;
  --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
  --sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "Hiragino Kaku Gothic ProN", "Noto Sans JP", sans-serif;
}

:root[data-theme="light"] {
  --bg: #f6f8fa;
  --bg-subtle: #ffffff;
  --bg-elev: #ffffff;
  --bg-code: #f0f3f7;
  --border: #d0d7de;
  --border-strong: #afb8c1;
  --text: #1f2328;
  --text-muted: #59636e;
  --accent: #0969da;
  --accent-soft: rgba(9, 105, 218, 0.1);
  --green: #1a7f37;
  --green-soft: rgba(26, 127, 55, 0.1);
  --amber: #9a6700;
  --amber-soft: rgba(154, 103, 0, 0.11);
  --red: #cf222e;
  --red-soft: rgba(207, 34, 46, 0.1);
  --purple: #8250df;
  --purple-soft: rgba(130, 80, 223, 0.1);
  --shadow: 0 6px 20px rgba(31, 35, 40, 0.08);
}

*, *::before, *::after { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: var(--bg); color: var(--text); font-family: var(--sans); font-size: 15px; line-height: 1.6; }
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }
code, pre { font-family: var(--mono); }
code { background: var(--bg-code); border: 1px solid var(--border); padding: 1px 6px; border-radius: 5px; font-size: 0.86em; }

/* Top Navigation */
.topbar { position: sticky; top: 0; z-index: 40; background: color-mix(in srgb, var(--bg-subtle) 92%, transparent); backdrop-filter: blur(10px); border-bottom: 1px solid var(--border); }
.topbar-inner { max-width: 1240px; margin: 0 auto; padding: 10px 20px; display: flex; align-items: center; gap: 14px; flex-wrap: wrap; }
.brand { display: flex; align-items: center; gap: 9px; font-weight: 700; font-size: 16px; color: var(--text); letter-spacing: -0.01em; }
.brand:hover { text-decoration: none; }
.brand-mark { width: 26px; height: 26px; border-radius: 7px; background: linear-gradient(135deg, var(--accent), var(--purple)); display: inline-flex; align-items: center; justify-content: center; color: #fff; font-family: var(--mono); font-size: 13px; font-weight: 800; }
.nav-tabs { display: flex; gap: 4px; flex-wrap: wrap; flex: 1; }
.nav-tab { padding: 6px 11px; border-radius: 7px; color: var(--text-muted); font-size: 13.5px; font-weight: 500; transition: background 0.15s, color 0.15s; }
.nav-tab:hover { background: var(--bg-elev); color: var(--text); text-decoration: none; }
.nav-tab.active { background: var(--accent-soft); color: var(--accent); font-weight: 600; }
.topbar-actions { display: flex; align-items: center; gap: 8px; }
.icon-btn { display: inline-flex; align-items: center; gap: 6px; padding: 6px 10px; border-radius: 7px; border: 1px solid var(--border); background: var(--bg-elev); color: var(--text); font-size: 12.5px; cursor: pointer; font-family: var(--sans); }
.icon-btn:hover { border-color: var(--border-strong); background: var(--bg-code); }
.kbd { font-family: var(--mono); font-size: 11px; padding: 1px 5px; border-radius: 4px; border: 1px solid var(--border); color: var(--text-muted); }

/* Live Kernel Strip */
.kernel-strip { background: var(--bg-code); border-bottom: 1px solid var(--border); font-size: 12.5px; color: var(--text-muted); }
.kernel-strip-inner { max-width: 1240px; margin: 0 auto; padding: 6px 20px; display: flex; gap: 16px; align-items: center; flex-wrap: wrap; }
.pulse-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--green); display: inline-block; box-shadow: 0 0 0 3px var(--green-soft); margin-right: 4px; }
.pulse-dot.warn { background: var(--amber); box-shadow: 0 0 0 3px var(--amber-soft); }
.kernel-pill { display: inline-flex; align-items: center; gap: 5px; }

/* Main Container */
.container { max-width: 1240px; margin: 0 auto; padding: 24px 20px 64px; }
.page-header { display: flex; justify-content: space-between; align-items: flex-end; gap: 16px; flex-wrap: wrap; margin-bottom: 20px; padding-bottom: 14px; border-bottom: 1px solid var(--border); }
.page-header h1 { margin: 0; font-size: 24px; letter-spacing: -0.02em; }
.page-header p { margin: 4px 0 0; color: var(--text-muted); font-size: 14px; }

/* Cards & Grids */
.grid-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; }
.grid-3 { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px; }
.grid-4 { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 14px; }
.card { background: var(--bg-elev); border: 1px solid var(--border); border-radius: var(--radius); padding: 18px; margin-bottom: 16px; }
.card-title { margin: 0 0 10px; font-size: 16px; font-weight: 650; display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.stat-card { background: var(--bg-elev); border: 1px solid var(--border); border-radius: var(--radius); padding: 14px 16px; }
.stat-label { font-size: 12px; color: var(--text-muted); text-transform: uppercase; letter-spacing: 0.04em; }
.stat-val { font-size: 22px; font-weight: 700; margin-top: 4px; font-family: var(--mono); }
.stat-sub { font-size: 12.5px; color: var(--text-muted); margin-top: 2px; }
.muted { color: var(--text-muted); font-size: 13px; }

/* Badges */
.badge { display: inline-flex; align-items: center; gap: 4px; padding: 2px 9px; border-radius: 999px; font-size: 12px; font-weight: 600; border: 1px solid var(--border); background: var(--bg-code); color: var(--text); white-space: nowrap; }
.badge-constitutional, .badge-high { border-color: color-mix(in srgb, var(--red) 45%, transparent); background: var(--red-soft); color: var(--red); }
.badge-restricted, .badge-medium { border-color: color-mix(in srgb, var(--amber) 45%, transparent); background: var(--amber-soft); color: var(--amber); }
.badge-ordinary, .badge-low, .badge-ok { border-color: color-mix(in srgb, var(--green) 45%, transparent); background: var(--green-soft); color: var(--green); }
.badge-organ { border-color: color-mix(in srgb, var(--purple) 45%, transparent); background: var(--purple-soft); color: var(--purple); }
.badge-society { border-color: color-mix(in srgb, var(--accent) 45%, transparent); background: var(--accent-soft); color: var(--accent); }

/* Buttons & Forms */
.btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; padding: 8px 15px; border-radius: 7px; border: 1px solid transparent; background: var(--green); color: #fff; font-size: 13.5px; font-weight: 600; cursor: pointer; text-decoration: none; }
.btn:hover { filter: brightness(1.08); text-decoration: none; }
.btn-primary { background: var(--accent); }
.btn-danger { background: var(--red); }
.btn-secondary { background: var(--bg-code); color: var(--text); border-color: var(--border); }
.btn-sm { padding: 5px 10px; font-size: 12.5px; }
textarea, input[type="text"], select { width: 100%; background: var(--bg-code); color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; font-family: inherit; font-size: 14px; }
textarea:focus, input[type="text"]:focus, select:focus { outline: none; border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); }
.form-row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-top: 10px; }

/* Server Rules Dual Columns */
.rule-card { background: var(--bg-elev); border: 1px solid var(--border); border-left: 4px solid var(--amber); border-radius: var(--radius); padding: 18px; margin-bottom: 16px; }
.rule-card.sev-high { border-left-color: var(--red); }
.rule-card.sev-low { border-left-color: var(--green); }
.rule-split { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; margin: 12px 0; }
.rule-box { background: var(--bg-code); border: 1px solid var(--border); border-radius: 8px; padding: 12px 14px; }
.rule-box h4 { margin: 0 0 8px; font-size: 13px; text-transform: uppercase; letter-spacing: 0.03em; }
.rule-box.prohibit h4 { color: var(--red); }
.rule-box.protect h4 { color: var(--green); }
.rule-box ul { margin: 0; padding-left: 18px; font-size: 13.5px; }
.param-pills { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 8px; }
.param-pill { font-family: var(--mono); font-size: 12px; background: var(--bg-code); border: 1px solid var(--border); padding: 3px 8px; border-radius: 6px; }

/* Code Explorer (2B) */
.explorer-layout { display: grid; grid-template-columns: 270px minmax(0, 1fr); gap: 18px; align-items: start; }
.tree-sidebar { position: sticky; top: 64px; max-height: calc(100vh - 84px); overflow-y: auto; background: var(--bg-elev); border: 1px solid var(--border); border-radius: var(--radius); padding: 12px; }
.tree-group-title { font-size: 11.5px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; color: var(--text-muted); margin: 12px 6px 5px; }
.tree-group-title:first-child { margin-top: 2px; }
.tree-item { display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 5px 8px; border-radius: 6px; font-family: var(--mono); font-size: 12.5px; color: var(--text); word-break: break-all; }
.tree-item:hover { background: var(--bg-code); text-decoration: none; }
.tree-item.active { background: var(--accent-soft); color: var(--accent); font-weight: 600; }

.code-shell { background: var(--bg-code); border: 1px solid var(--border); border-radius: var(--radius); overflow: hidden; }
.code-toolbar { display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; padding: 10px 14px; background: var(--bg-elev); border-bottom: 1px solid var(--border); font-size: 13px; }
.dual-tabs { display: inline-flex; border: 1px solid var(--border); border-radius: 7px; overflow: hidden; }
.dual-tab { background: transparent; border: 0; padding: 4px 10px; font-size: 12.5px; color: var(--text-muted); cursor: pointer; }
.dual-tab.active { background: var(--accent-soft); color: var(--accent); font-weight: 600; }
.dual-pane.split { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.35fr); }
.dual-md { padding: 16px; border-right: 1px solid var(--border); background: var(--bg-subtle); overflow-x: auto; font-size: 14px; }
.code-table { width: 100%; border-collapse: collapse; font-family: var(--mono); font-size: 12.5px; line-height: 1.5; }
.code-table td { padding: 0 12px; vertical-align: top; }
.code-table .ln { width: 46px; text-align: right; color: var(--text-muted); user-select: none; border-right: 1px solid var(--border); opacity: 0.7; }
.code-table .lc { white-space: pre; }
.code-scroll { overflow-x: auto; padding: 10px 0; }
.tok-kw { color: #ff7b72; }
.tok-str { color: #a5d6ff; }
.tok-com { color: #8b949e; font-style: italic; }
.tok-num { color: #79c0ff; }
.tok-type { color: #ffa657; }
:root[data-theme="light"] .tok-kw { color: #cf222e; }
:root[data-theme="light"] .tok-str { color: #0a3069; }
:root[data-theme="light"] .tok-com { color: #6e7781; }
:root[data-theme="light"] .tok-num { color: #0550ae; }
:root[data-theme="light"] .tok-type { color: #953800; }

/* Diff Viewer */
.diff-box { background: var(--bg-code); border: 1px solid var(--border); border-radius: 8px; overflow-x: auto; font-family: var(--mono); font-size: 12.5px; line-height: 1.48; padding: 10px 0; }
.diff-line { padding: 0 12px; white-space: pre; min-width: max-content; }
.diff-add { background: var(--green-soft); color: var(--green); }
.diff-del { background: var(--red-soft); color: var(--red); }
.diff-hunk { background: var(--accent-soft); color: var(--accent); font-weight: 600; }

/* Provenance Stepper */
.stepper { display: flex; gap: 6px; flex-wrap: wrap; margin: 12px 0; }
.step { flex: 1; min-width: 120px; padding: 8px 10px; border-radius: 8px; border: 1px solid var(--border); background: var(--bg-code); font-size: 12px; }
.step.done { border-color: color-mix(in srgb, var(--green) 50%, transparent); background: var(--green-soft); }
.step.fail { border-color: color-mix(in srgb, var(--red) 50%, transparent); background: var(--red-soft); }
.step strong { display: block; font-size: 12.5px; }

/* Score Bar */
.score-bar { display: flex; height: 10px; border-radius: 999px; overflow: hidden; background: var(--bg-code); border: 1px solid var(--border); margin: 8px 0; }
.score-pos { background: var(--green); }
.score-neu { background: var(--text-muted); opacity: 0.4; }
.score-neg { background: var(--red); }

/* Dependency Graph SVG */
.dag-wrap { overflow-x: auto; background: var(--bg-code); border: 1px solid var(--border); border-radius: 8px; padding: 12px; }
.dag-svg { width: 100%; min-width: 680px; height: auto; display: block; }
.dag-node rect { fill: var(--bg-elev); stroke: var(--border-strong); stroke-width: 1.3; rx: 7; }
.dag-node.cat-constitution rect { stroke: var(--red); }
.dag-node.cat-organ rect { stroke: var(--purple); }
.dag-node.cat-rule rect { stroke: var(--amber); }
.dag-node.cat-society rect { stroke: var(--accent); }
.dag-node text { fill: var(--text); font-family: var(--mono); font-size: 11px; }
.dag-edge { stroke: var(--border-strong); stroke-width: 1.2; fill: none; opacity: 0.7; }

/* Audit & Tables */
.data-table { width: 100%; border-collapse: collapse; font-size: 13px; }
.data-table th, .data-table td { text-align: left; padding: 9px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
.data-table th { color: var(--text-muted); font-weight: 600; font-size: 12px; text-transform: uppercase; letter-spacing: 0.03em; }
.verify-banner { padding: 12px 14px; border-radius: 8px; border: 1px solid var(--border); background: var(--bg-code); margin-bottom: 14px; display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.verify-banner.ok { border-color: var(--green); background: var(--green-soft); color: var(--green); }
.verify-banner.fail { border-color: var(--red); background: var(--red-soft); color: var(--red); }

/* Markdown Prose */
.prose h2, .prose h3, .prose h4 { margin-top: 14px; margin-bottom: 6px; }
.prose p { margin: 6px 0; }
.prose ul { margin: 6px 0; padding-left: 20px; }
.md-code { background: var(--bg-code); border: 1px solid var(--border); border-radius: 7px; padding: 10px; overflow-x: auto; font-size: 12.5px; }

/* Callout */
.callout { border: 1px solid var(--border); border-left: 4px solid var(--accent); background: var(--accent-soft); border-radius: 8px; padding: 12px 15px; margin-bottom: 16px; font-size: 13.5px; }
.callout.warn { border-left-color: var(--amber); background: var(--amber-soft); }

/* Cmd+K Modal */
.modal-backdrop { position: fixed; inset: 0; background: rgba(0, 0, 0, 0.58); z-index: 100; display: none; align-items: flex-start; justify-content: center; padding-top: 10vh; }
.modal-backdrop.open { display: flex; }
.modal-box { width: min(640px, calc(100vw - 32px)); background: var(--bg-elev); border: 1px solid var(--border-strong); border-radius: 12px; box-shadow: var(--shadow); overflow: hidden; }
.modal-input { border: 0 !important; border-bottom: 1px solid var(--border) !important; border-radius: 0 !important; padding: 14px 16px !important; font-size: 15px !important; background: var(--bg-subtle) !important; }
.modal-results { max-height: 55vh; overflow-y: auto; padding: 8px; }
.search-hit { display: block; padding: 9px 11px; border-radius: 7px; color: var(--text); }
.search-hit:hover, .search-hit.selected { background: var(--accent-soft); text-decoration: none; }
.search-hit-title { font-weight: 600; font-size: 13.5px; display: flex; align-items: center; gap: 8px; }
.search-hit-snip { font-size: 12.5px; color: var(--text-muted); margin-top: 2px; }

.hidden { display: none !important; }
.footer { max-width: 1240px; margin: 0 auto; padding: 20px; border-top: 1px solid var(--border); color: var(--text-muted); font-size: 12.5px; display: flex; justify-content: space-between; flex-wrap: wrap; gap: 10px; }

@media (max-width: 900px) {
  .grid-4 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .grid-3, .grid-2, .rule-split, .explorer-layout, .dual-pane.split { grid-template-columns: 1fr; }
  .tree-sidebar { position: static; max-height: 280px; }
  .dual-md { border-right: 0; border-bottom: 1px solid var(--border); }
}
`;
