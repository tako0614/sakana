/**
 * Screen-Specific Styles: Parliament, Context Writing Room, Whitepaper Reader & Court (`worker/src/polity/styles/pages.ts`).
 */
export const PAGES_CSS = `
/* ---------- Empty States ---------- */
.empty-card { padding: 24px 26px; }
.empty-title { font-size: 14.5px; font-weight: 600; color: var(--ink); }
.empty-body { margin-top: 6px; font-size: 13.5px; color: var(--muted); line-height: 1.75; }

/* ---------- Parliament & 2-Column Proposal Review ---------- */
.card-stack { display: flex; flex-direction: column; gap: 12px; }
.prop-card {
  display: block;
  padding: 18px 22px;
  background: var(--paper);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  color: inherit;
  transition: border-color 0.14s ease, box-shadow 0.14s ease;
}
.prop-card:hover { border-color: var(--border-strong); box-shadow: var(--shadow-sm); text-decoration: none; }
.prop-top { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.prop-title { font-size: 15.5px; font-weight: 600; color: var(--ink); font-feature-settings: "palt" 1; }
.prop-summary { margin-top: 6px; font-size: 13.5px; color: var(--ink-2); line-height: 1.65; }
.prop-summary-clamp {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.impact-brief-body { white-space: pre-wrap; font-size: 14px; line-height: 1.75; color: var(--ink-2); }

/* ---------- Rules List ---------- */
.rule-list-item {
  padding: 16px 22px;
  border-bottom: 1px solid var(--border-soft);
}
.rule-list-item:last-child { border-bottom: 0; }
.rule-list-item h2,
.rule-list-item h3 { font-size: 14.5px; font-weight: 600; }
.rule-list-item p { margin: 5px 0 0; font-size: 13.5px; color: var(--ink-2); line-height: 1.7; }
.rule-detail-fold {
  margin-top: 10px;
}
.rule-detail-fold > summary {
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  font-weight: 500;
  color: var(--muted);
  list-style: none;
  user-select: none;
}
.rule-detail-fold > summary::-webkit-details-marker { display: none; }
.rule-detail-fold > summary::before {
  content: '▸';
  font-size: 11px;
  color: var(--faint);
  transition: transform 0.12s ease;
}
.rule-detail-fold[open] > summary::before { transform: rotate(90deg); }
.rule-detail-fold > summary:hover { color: var(--ink); }
.rule-detail-dl {
  margin: 10px 0 0;
  padding: 12px 14px;
  background: var(--canvas);
  border: 1px solid var(--border-soft);
  border-radius: var(--radius-sm);
  display: grid;
  gap: 10px;
}
.rule-detail-group dt {
  font-size: 12px;
  font-weight: 600;
  color: var(--muted);
  margin-bottom: 3px;
}
.rule-detail-group dd {
  margin: 0;
  font-size: 13px;
  color: var(--ink-2);
  line-height: 1.65;
}
.rule-detail-list {
  margin: 0;
  padding-left: 18px;
  display: grid;
  gap: 4px;
}
.tier-guide-list {
  margin: 0;
  padding-left: 18px;
  display: grid;
  gap: 8px;
  font-size: 13.5px;
  color: var(--ink-2);
  line-height: 1.7;
}
.tier-guide-list strong { color: var(--ink); }

.search-mark {
  background: var(--warn-bg);
  color: var(--ink);
  border-radius: 3px;
  padding: 0 2px;
}
.prop-meta {
  margin-top: 12px;
  display: flex;
  align-items: center;
  gap: 6px 14px;
  flex-wrap: wrap;
  font-size: 12.5px;
  color: var(--muted);
}

.git-ref-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--canvas);
  color: var(--ink-2);
  font-size: 12px;
  font-weight: 500;
  text-decoration: none;
}
a.git-ref-pill:hover { border-color: var(--border-strong); color: var(--ink); text-decoration: none; }
.git-ref-inline {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  color: var(--ink-2);
}
.deadline-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 9px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 500;
  background: var(--warn-bg);
  color: var(--warn);
  border: 1px solid var(--warn-border);
  white-space: nowrap;
}

/* Citizen Approval Progress Meter (zero inline styles) */
.approval-meter { margin-top: 12px; }
.approval-meter-compact { margin-top: 10px; max-width: 340px; }
.approval-meter-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  font-size: 12.5px;
  margin-bottom: 5px;
}
.meter-ok-ink { color: var(--ok); }
.meter-danger-ink { color: var(--danger); }
.meter-neutral-ink { color: var(--ink-2); }
.meter-track-wrap {
  position: relative;
  height: 7px;
  display: flex;
  align-items: center;
}
.meter-bar {
  display: block;
  width: 100%;
  height: 7px;
  appearance: none;
  border: 0;
  border-radius: 999px;
  overflow: hidden;
  background: var(--subtle);
}
.meter-bar::-webkit-progress-bar { background: var(--subtle); border-radius: 999px; }
.meter-bar.meter-ok::-webkit-progress-value { background: var(--ok); border-radius: 999px; }
.meter-bar.meter-ok::-moz-progress-bar { background: var(--ok); border-radius: 999px; }
.meter-bar.meter-danger::-webkit-progress-value { background: var(--danger); border-radius: 999px; }
.meter-bar.meter-danger::-moz-progress-bar { background: var(--danger); border-radius: 999px; }
.meter-bar.meter-neutral::-webkit-progress-value { background: var(--accent); border-radius: 999px; }
.meter-bar.meter-neutral::-moz-progress-bar { background: var(--accent); border-radius: 999px; }
.meter-threshold {
  position: absolute;
  left: 50%;
  top: -2px;
  bottom: -2px;
  width: 1.5px;
  background: var(--ink);
  opacity: 0.35;
  pointer-events: none;
}

.code-chip {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--canvas);
  color: var(--ink-2);
  font-size: 12px;
}
.code-chip:hover { border-color: var(--border-strong); color: var(--accent-ink); text-decoration: none; }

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

.diff-index {
  margin-bottom: 14px;
  overflow: hidden;
}
.diff-index-head {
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
.diff-index-list {
  list-style: none;
  margin: 0;
  padding: 6px 0;
}
.diff-index-list li {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 5px 16px;
  font-size: 12.5px;
}
.diff-index-list li:hover { background: var(--canvas); }

.diff-card {
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--paper);
  overflow: hidden;
  margin-bottom: 14px;
}
.diff-card:last-child { margin-bottom: 0; }
.diff-head {
  list-style: none;
  cursor: pointer;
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
.diff-card:not([open]) > .diff-head { border-bottom: 0; }
.diff-head::-webkit-details-marker { display: none; }
.diff-file-title { font-weight: 600; color: var(--ink); overflow-wrap: anywhere; }
.diff-head-right { display: flex; align-items: center; gap: 12px; }
.diff-stats { display: flex; gap: 6px; font-family: var(--mono); font-size: 12px; font-weight: 500; }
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

/* ---------- Context Writing Room ---------- */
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
.editor-status-row {
  display: flex;
  align-items: center;
  gap: 8px;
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
.editor-textarea:focus-visible { box-shadow: inset 0 0 0 2px var(--accent); }
.editor-textarea::placeholder { color: var(--faint); }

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

/* ---------- Whitepaper Editorial Reader & Markdown Prose ---------- */
.reading-toc {
  position: sticky;
  top: 78px;
  max-height: calc(100vh - 102px);
  overflow-y: auto;
  padding-right: 6px;
  scrollbar-width: thin;
  scrollbar-color: var(--border-strong) transparent;
}
.side-label { font-size: 11.5px; font-weight: 600; letter-spacing: 0.04em; color: var(--muted); margin: 0 0 8px; }
.side-group + .side-group { margin-top: 24px; }
.toc-list { list-style: none; margin: 0; padding: 0; border-left: 1px solid var(--border); }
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
.toc-link.active { color: var(--accent-ink); border-left-color: var(--accent); font-weight: 500; }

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
.prose h5 { font-size: 13.5px; margin: 14px 0 4px; color: var(--ink); }
.prose p { margin: 12px 0; }
.prose ul, .prose ol { margin: 10px 0 14px; padding-left: 22px; }
.prose li { margin: 5px 0; }
.prose hr { border: 0; border-top: 1px solid var(--border); margin: 24px 0; }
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
.toc-mobile > summary { cursor: pointer; padding: 12px 16px; font-size: 13.5px; font-weight: 500; color: var(--ink); }
.toc-mobile-body { padding: 0 16px 16px; border-top: 1px solid var(--border-soft); }

/* ---------- Court (裁判所) ---------- */
.stat-strip {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 24px;
  padding: 13px 18px;
  background: var(--canvas);
  border-bottom: 1px solid var(--border);
  font-size: 13px;
  color: var(--muted);
}
.stat-strip strong { color: var(--ink); font-weight: 600; margin-left: 4px; }
.stat-ok { color: var(--ok) !important; }
.stat-danger { color: var(--danger) !important; }

.court-case-card p { margin: 4px 0 0; font-size: 13.5px; color: var(--ink-2); line-height: 1.7; white-space: pre-wrap; }
.case-section {
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid var(--border-soft);
}
.case-meta-label {
  display: block;
  font-size: 12px;
  font-weight: 600;
  color: var(--muted);
}
.court-label { display: block; font-size: 12.5px; font-weight: 600; color: var(--ink-2); margin-bottom: 6px; }
.court-textarea {
  display: block;
  width: 100%;
  border: 1px solid var(--border-strong);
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
.court-textarea:focus { outline: none; border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); }
`;
