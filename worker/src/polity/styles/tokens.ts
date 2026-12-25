/**
 * Design Tokens & Base Reset (`worker/src/polity/styles/tokens.ts`).
 * Light-first palette + explicit dark mode custom properties with WCAG AA (>=4.5:1) contrast.
 */
export const TOKENS_CSS = `
:root {
  color-scheme: light;
  --canvas: #f7f8fa;
  --paper: #ffffff;
  --subtle: #f1f3f6;
  --code-bg: #f8fafc;
  --topbar-bg: rgba(255, 255, 255, 0.88);

  --ink: #111827;
  --ink-2: #374151;
  --muted: #4b5563;
  --faint: #64748b;

  --border: #e5e7eb;
  --border-soft: #eef0f4;
  --border-strong: #d1d5db;

  --accent: #2563eb;
  --accent-ink: #1d4ed8;
  --accent-badge-ink: #ffffff;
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
  --tok-com: #596370;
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
  --muted: #9ca3af;
  --faint: #7c8798;

  --border: #232a35;
  --border-soft: #1b212b;
  --border-strong: #323b4a;

  --accent: #60a5fa;
  --accent-ink: #93c5fd;
  --accent-badge-ink: #0d1014;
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
  --tok-com: #8d98a8;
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
  -webkit-font-smoothing: antialiased;
}

a { color: var(--accent-ink); text-decoration: none; }
a:hover { text-decoration: underline; }
a:focus-visible, button:focus-visible, summary:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
code, pre { font-family: var(--mono); }
code {
  font-size: 0.85em;
  background: var(--subtle);
  color: var(--ink);
  padding: 1px 6px;
  border-radius: 5px;
}
h1, h2, h3, h4, h5 {
  margin: 0;
  font-weight: 600;
  letter-spacing: -0.02em;
  line-height: 1.35;
  color: var(--ink);
  font-feature-settings: "palt" 1;
}
p { margin: 0.5rem 0; }

.muted { color: var(--muted); font-size: 13px; }
.faint { color: var(--faint); font-size: 12.5px; }
.mono { font-family: var(--mono); font-variant-numeric: tabular-nums; }
.num { font-variant-numeric: tabular-nums; }
.hidden { display: none !important; }
`;
