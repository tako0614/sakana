/**
 * Code Explorer, Audit Verify Banner, Unified Workspace Tree, Executive Feed & Responsive Breakpoints (`worker/src/polity/styles/workspace.ts`).
 */
export const WORKSPACE_CSS = `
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

/* ---------- Audit Verification Banner ---------- */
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

.param-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; }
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

/* ---------- Executive Activity Feed ---------- */
.exec-run-row { padding: 16px 20px; border-bottom: 1px solid var(--border-soft); }
.exec-run-row:last-child { border-bottom: 0; }
.exec-actions { margin: 8px 0 0; padding-left: 18px; font-size: 12.5px; color: var(--ink-2); }
.exec-actions li { margin: 3px 0; }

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
  .nav-ext:not(.nav-logout) { display: none; }
}
`;
