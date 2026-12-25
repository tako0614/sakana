/**
 * Code Explorer, Audit Verify Banner, Unified Workspace Tree, Session Feed & Responsive Breakpoints (`worker/src/polity/styles/workspace.ts`).
 */
export const WORKSPACE_CSS = `
/* ---------- Git-Native Repo Header Bar ---------- */
.repo-header { overflow: hidden; }
.repo-header-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px 16px;
  flex-wrap: wrap;
  padding: 12px 18px;
}
.repo-ident {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.repo-ext-link { display: inline-flex; align-items: center; gap: 4px; }
.repo-search-form { flex: 1; max-width: 300px; min-width: 180px; }
.repo-search-input { width: 100%; padding: 6px 11px; font-size: 13px; }
.repo-subtabs {
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 0 12px;
  border-top: 1px solid var(--border-soft);
  background: var(--canvas);
  overflow-x: auto;
}
.repo-subtab {
  padding: 9px 12px;
  font-size: 13px;
  font-weight: 500;
  color: var(--muted);
  border-bottom: 2px solid transparent;
  white-space: nowrap;
}
.repo-subtab:hover { color: var(--ink); text-decoration: none; }
.repo-subtab.active {
  color: var(--ink);
  font-weight: 600;
  border-bottom-color: var(--accent);
}

/* ---------- Git Directory Browser & Commits ---------- */
.commit-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 11px 16px;
  background: var(--canvas);
  border-bottom: 1px solid var(--border);
  font-size: 13px;
}
.commit-strip-main {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}
.commit-sha-link,
.commit-sha-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--paper);
  color: var(--ink);
  font-size: 12px;
}
.commit-sha-link:hover,
.commit-sha-pill:hover { border-color: var(--border-strong); color: var(--accent-ink); text-decoration: none; }
.commit-strip-subject { color: var(--ink); font-weight: 500; }
.commit-detail-title { font-size: 20px; font-weight: 700; letter-spacing: -0.02em; }

.git-tree-table td { vertical-align: middle; padding: 10px 16px; }
.tree-cell-name { width: 32%; }
.tree-entry-link {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  color: var(--ink);
  font-weight: 500;
}
.tree-entry-link:hover { color: var(--accent-ink); text-decoration: none; }
.tree-cell-commit { max-width: 340px; }
.tree-commit-msg { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tree-cell-meta { text-align: right; white-space: nowrap; }

.tree-filter-wrap { margin-bottom: 10px; }
.tree-filter-input { width: 100%; padding: 6px 10px; font-size: 12.5px; }

/* ---------- Code Explorer ---------- */
.tree-link {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 8px;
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
.tree-file span {
  overflow: hidden;
  text-overflow: ellipsis;
}
.tree-link:hover { background: var(--subtle); color: var(--ink); text-decoration: none; }
.tree-link.active { background: var(--accent-soft); color: var(--accent-ink); font-weight: 600; }

.tree-repo-root {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 8px;
  margin-bottom: 4px;
  border-radius: 6px;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--ink);
}
.tree-repo-root:hover { background: var(--subtle); text-decoration: none; }
.tree-repo-root.active { background: var(--accent-soft); color: var(--accent-ink); }
.tree-root-body { display: flex; flex-direction: column; gap: 1px; }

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
.code-table .ln { width: 52px; text-align: right; color: var(--faint); user-select: none; border-right: 1px solid var(--border-soft); }
.ln-link {
  display: block;
  color: inherit;
  text-decoration: none;
  padding: 0 2px;
}
.ln-link:hover { color: var(--accent-ink); text-decoration: none; }
.code-table tr.line-selected td { background: var(--accent-soft); }
.code-table tr.line-selected .ln { color: var(--accent-ink); font-weight: 600; }
.code-table .lc { white-space: pre; padding-left: 16px; }

.search-hit-lines {
  list-style: none;
  margin: 0;
  padding: 0;
  border: 1px solid var(--border-soft);
  border-radius: 7px;
  background: var(--code-bg);
  overflow: hidden;
}
.search-hit-lines li + li { border-top: 1px solid var(--border-soft); }
.search-line-link {
  display: flex;
  gap: 10px;
  padding: 6px 11px;
  font-size: 12px;
  color: var(--ink-2);
  overflow-x: auto;
}
.search-line-link:hover { background: var(--subtle); color: var(--ink); text-decoration: none; }
.search-ln { color: var(--accent-ink); font-weight: 600; flex-shrink: 0; }
.tok-kw { color: var(--tok-kw); }
.tok-str { color: var(--tok-str); }
.tok-com { color: var(--tok-com); }
.tok-num { color: var(--tok-num); }
.tok-type { color: var(--tok-type); }
.md-pad { padding: 24px 28px; background: var(--paper); }

/* ---------- Audit Verification Banner ---------- */
.verify-card {
  padding: 20px 24px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}
.verify-card.ok { border-color: var(--ok-border); background: var(--ok-bg); }
.verify-card.warn { border-color: var(--warn-border); background: var(--warn-bg); }
.verify-card.fail { border-color: var(--danger-border); background: var(--danger-bg); }
.verify-title { font-size: 14.5px; font-weight: 600; color: var(--ink); }
.verify-card.ok .verify-title { color: var(--ok); }
.verify-card.warn .verify-title { color: var(--warn); }
.verify-card.fail .verify-title { color: var(--danger); }
.audit-ev { font-weight: 500; color: var(--ink); white-space: nowrap; }
.audit-raw-type { font-size: 11px; margin-top: 2px; }
.audit-detail-fold > summary { cursor: pointer; font-size: 12px; }
.audit-detail-body { font-size: 12px; }
.audit-verified-mark { color: var(--ok); font-weight: 700; margin-left: 4px; }
.audit-search-form { margin: 0; }

/* ---------- Unified Code Workspace (Left Persistent Tree + Main Canvas) ---------- */
.workspace-grid {
  display: grid;
  grid-template-columns: 252px minmax(0, 1fr);
  gap: 28px;
  align-items: start;
}
.workspace-grid-toc { grid-template-columns: 242px minmax(0, 1fr) 196px; }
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
.tree-folder > summary.tree-dir-row {
  list-style: none;
  cursor: pointer;
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 4px 6px;
  border-radius: 6px;
  font-size: 12px;
  color: var(--ink-2);
}
.tree-folder > summary.tree-dir-row::-webkit-details-marker { display: none; }
.tree-folder > summary.tree-dir-row:hover { background: var(--subtle); color: var(--ink); }
.tree-folder > summary.tree-dir-row.active { background: var(--accent-soft); color: var(--accent-ink); }
.tree-dir-caret {
  width: 0;
  height: 0;
  border-left: 4.5px solid var(--muted);
  border-top: 3.5px solid transparent;
  border-bottom: 3.5px solid transparent;
  margin-right: 1px;
  transition: transform 0.12s ease;
  flex-shrink: 0;
}
.tree-folder[open] > summary .tree-dir-caret { transform: rotate(90deg); }
.tree-dir-link {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: inherit;
  font-weight: 500;
}
.tree-dir-link:hover { color: var(--accent-ink); text-decoration: none; }
.tree-dir-count { font-size: 11px; flex-shrink: 0; }
.tree-children {
  margin-top: 1px;
  padding-left: 10px;
  border-left: 1px solid var(--border-soft);
  margin-left: 9px;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.tree-root-link {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 7px 10px;
  border-radius: 7px;
  font-size: 13px;
  font-weight: 500;
  color: var(--ink-2);
}
.tree-root-link:hover { background: var(--subtle); color: var(--ink); text-decoration: none; }
.tree-root-link.active { background: var(--accent-soft); color: var(--accent-ink); font-weight: 600; }

.repo-meta { display: flex; align-items: center; gap: 8px; white-space: nowrap; }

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

/* ---------- Periodic Session Feed ---------- */
.exec-run-row { padding: 16px 22px; border-bottom: 1px solid var(--border-soft); }
.exec-run-row:last-child { border-bottom: 0; }

/* ---------- Responsive ---------- */
.toc-tablet { display: none; margin-bottom: 16px; }
.toc-tablet > summary { cursor: pointer; padding: 11px 16px; font-size: 13px; font-weight: 500; color: var(--ink); }

@media (max-width: 1120px) {
  .workspace-grid-toc { grid-template-columns: 242px minmax(0, 1fr); }
  .reading-toc { display: none; }
  .toc-tablet { display: block; }
}

@media (max-width: 960px) {
  .review-grid, .workspace-grid, .workspace-grid-toc { grid-template-columns: 1fr; }
  .review-aside { position: static; max-height: none; order: -1; }
  .workspace-tree { position: static; max-height: none; }
  .reading-toc, .workspace-tree, .toc-tablet { display: none; }
  .toc-mobile { display: block; }
  .article-paper { padding: 26px 24px 36px; max-width: none; }
  .dual-pane.split { grid-template-columns: 1fr; }
  .dual-md { border-right: 0; border-bottom: 1px solid var(--border); }
}

@media (max-width: 680px) {
  .topbar-inner {
    height: auto;
    padding: 10px 14px;
    gap: 8px 12px;
    flex-wrap: wrap;
  }
  .brand { order: 1; }
  .top-right { order: 2; margin-left: auto; gap: 8px; }
  .nav { order: 3; flex-basis: 100%; padding-bottom: 2px; gap: 4px; }
  .nav a { min-height: 36px; padding: 6px 10px; font-size: 13px; }
  .btn, .filter-pill { min-height: 38px; }
  .main-wrap { padding: 24px 16px 64px; }
  .surface-pad { padding: 20px; }
  .nav-ext:not(.nav-logout) { display: none; }
}
`;
