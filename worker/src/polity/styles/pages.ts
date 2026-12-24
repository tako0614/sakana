/**
 * Screen-Specific Styles: Home, Proposals, Context Writing Room & Whitepaper Reader (`worker/src/polity/styles/pages.ts`).
 */
export const PAGES_CSS = `
/* ---------- Screen 1: Home ---------- */
.hero-card { padding: 32px 32px 28px; }
.hero-card h1 { font-size: 26px; font-weight: 700; letter-spacing: -0.028em; }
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
.empty-card { padding: 24px 26px; }
.empty-title { font-size: 14.5px; font-weight: 600; color: var(--ink); }
.empty-body { margin-top: 6px; font-size: 13.5px; color: var(--muted); line-height: 1.75; }

/* Accordion for Constitution Principles */
.accordion { overflow: hidden; }
.article-row { border-bottom: 1px solid var(--border-soft); }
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
.article-num { font-family: var(--mono); font-size: 12px; color: var(--muted); }
.article-name { font-size: 14.5px; font-weight: 550; color: var(--ink); }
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
.article-text { padding: 0 22px 18px 88px; font-size: 14px; color: var(--ink-2); line-height: 1.8; }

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
.prop-card:hover { border-color: var(--border-strong); box-shadow: var(--shadow-md); text-decoration: none; }
.prop-card-active { border-left: 3px solid var(--accent); }
.prop-top { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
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
.step-num { font-family: var(--mono); font-size: 11.5px; font-weight: 600; color: var(--muted); }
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

.editor-toggle {
  padding: 12px 24px;
  border-top: 1px solid var(--border-soft);
  background: var(--paper);
}
.toggle-check {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: var(--ink-2);
  cursor: pointer;
  user-select: none;
}
.toggle-check input[type="checkbox"] {
  width: 15px;
  height: 15px;
  accent-color: var(--accent);
  cursor: pointer;
}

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
.editor-foot-main {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.login-preview { padding: 32px; text-align: left; }
.preview-points { list-style: none; margin: 18px 0 24px; padding: 0; display: grid; gap: 10px; }
.preview-points li {
  padding: 12px 16px;
  border-radius: var(--radius-md);
  background: var(--canvas);
  border: 1px solid var(--border-soft);
  font-size: 13.5px;
  color: var(--ink-2);
}
.preview-points strong { color: var(--ink); font-weight: 600; display: block; margin-bottom: 2px; }

/* ---------- Screen 4: Whitepaper Editorial Reader ---------- */
.reading-grid { display: grid; grid-template-columns: 236px minmax(0, 1fr); gap: 32px; align-items: start; }
.reading-grid-toc { grid-template-columns: 236px minmax(0, 1fr) 204px; }
.reading-sidebar, .reading-toc {
  position: sticky;
  top: 78px;
  max-height: calc(100vh - 102px);
  overflow-y: auto;
  padding-right: 6px;
  scrollbar-width: thin;
  scrollbar-color: var(--border-strong) transparent;
}
.side-label { font-size: 11.5px; font-weight: 650; letter-spacing: 0.04em; color: var(--muted); margin: 0 0 8px; }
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
.toc-link.active { color: var(--accent-ink); border-left-color: var(--accent); font-weight: 550; }

.article-paper { padding: 36px 44px 48px; max-width: 740px; }
.article-meta { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-bottom: 10px; }
.article-paper h1 {
  font-size: 26px;
  font-weight: 700;
  letter-spacing: -0.025em;
  padding-bottom: 18px;
  border-bottom: 1px solid var(--border-soft);
  margin-bottom: 24px;
}

.prose { font-size: 15px; line-height: 1.9; color: var(--ink-2); }
.prose > :first-child { margin-top: 0; }
.prose h2 { font-size: 19px; margin: 34px 0 12px; padding-bottom: 8px; border-bottom: 1px solid var(--border-soft); color: var(--ink); }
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
.toc-mobile > summary { cursor: pointer; padding: 12px 16px; font-size: 13.5px; font-weight: 550; color: var(--ink); }
.toc-mobile-body { padding: 0 16px 16px; border-top: 1px solid var(--border-soft); }

/* ---------- Screen 5: Court (裁判所) ---------- */
.stat-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 12px;
}
.stat-box { padding: 16px 18px; }
.stat-label { font-size: 12px; color: var(--muted); }
.stat-num { margin-top: 4px; font-size: 22px; font-weight: 700; color: var(--ink); letter-spacing: -0.02em; }
.stat-ok { color: var(--ok); }
.stat-danger { color: var(--danger); }

.court-case-card p { margin: 4px 0 0; font-size: 13.5px; color: var(--ink-2); line-height: 1.7; white-space: pre-wrap; }
.court-note { padding: 10px 14px; border-radius: var(--radius-md); background: var(--canvas); border: 1px solid var(--border-soft); }
.court-label { display: block; font-size: 12.5px; font-weight: 600; color: var(--ink-2); margin-bottom: 6px; }
.court-textarea {
  display: block;
  width: 100%;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--paper);
  color: var(--ink);
  padding: 12px 14px;
  font: inherit;
  font-size: 14px;
  line-height: 1.7;
  resize: vertical;
  min-height: 96px;
}
.court-textarea:focus { outline: none; border-color: var(--accent); }
@media (max-width: 720px) {
  .stat-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
`;
