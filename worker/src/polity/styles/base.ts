/**
 * Shell Navigation, Containers, Surfaces, Buttons, Tables, Notices & Footer (`worker/src/polity/styles/base.ts`).
 */
export const BASE_CSS = `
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
  position: relative;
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
  background: var(--accent-soft);
  color: var(--accent-ink);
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
  color: var(--accent-badge-ink);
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
.logout-form {
  display: inline;
  margin: 0;
}
.nav-logout {
  background: transparent;
  border: 0;
  font: inherit;
  cursor: pointer;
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
  max-width: 170px;
}
.user-chip span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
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
  font-weight: 600;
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

/* ---------- Main Containers ---------- */
.main-wrap {
  flex: 1;
  width: 100%;
  padding: 40px 24px 88px;
}
.wrap-home { max-width: 820px; margin: 0 auto; }
.wrap-writing { max-width: 680px; margin: 0 auto; }
.wrap-wide { max-width: 1120px; margin: 0 auto; }
.wrap-code { max-width: 1240px; margin: 0 auto; }

.case-shortcut {
  display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap;
  gap: 10px; padding: 16px 20px; margin-bottom: 24px; border-radius: var(--radius-md);
  background: var(--accent-soft); border: 1px solid var(--accent-border); color: var(--ink);
}
.case-shortcut strong, .case-shortcut .muted { display: block; }
.case-shortcut .muted { margin-top: 4px; font-size: 13px; }
.court-case-card { scroll-margin-top: 125px; }
.court-case-card:target { border-color: var(--accent); }
#proposal-diff { min-width: 0; }
.review-main { min-width: 0; }
@media (max-width: 680px) {
  .topbar .nav { justify-content: space-between; gap: 0; }
  .topbar .nav a { padding-inline: clamp(3px, 1.5vw, 10px); min-height: 42px; }
  .topbar .nav-dot { display: none; }
}

/* ---------- Surface Cards & Sections ---------- */
.surface {
  background: var(--paper);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
}
.surface-pad { padding: 24px 28px; }
.surface-pad-sm { padding: 18px 22px; }
.card-divider {
  margin-top: 16px;
  padding-top: 16px;
  border-top: 1px solid var(--border-soft);
}
.auth-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px 18px;
  flex-wrap: wrap;
  padding: 16px 20px;
}
.auth-strip p { margin: 0; font-size: 13.5px; color: var(--ink-2); }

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

.block { margin-top: 36px; }
.block:first-child { margin-top: 0; }
.block-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 14px;
}
.block-head h2 { font-size: 16px; font-weight: 600; }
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
  font-weight: 500;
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
.btn-chosen { box-shadow: 0 0 0 2px var(--accent-soft), 0 0 0 3.5px var(--accent); }
.btn:disabled { opacity: 0.55; cursor: not-allowed; }

.pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 6px;
  font-size: 12px;
  font-weight: 500;
  background: var(--subtle);
  color: var(--ink-2);
  white-space: nowrap;
}
.pill-accent { background: var(--accent-soft); color: var(--accent-ink); }
.pill-ok { background: var(--ok-bg); color: var(--ok); }
.pill-warn { background: var(--warn-bg); color: var(--warn); }
.pill-danger { background: var(--danger-bg); color: var(--danger); }

/* ---------- Tables, Forms, Notices & Fold Cards ---------- */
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

.field-stack { display: flex; flex-direction: column; gap: 10px; margin-top: 12px; }
.btn-row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }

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
.notice.warn { border-color: var(--warn-border); background: var(--warn-bg); color: var(--warn); }
.notice.fail { border-color: var(--danger-border); background: var(--danger-bg); color: var(--danger); }

.fold-card { overflow: hidden; }
.fold-card > summary {
  cursor: pointer;
  padding: 15px 22px;
  font-size: 13.5px;
  font-weight: 500;
  color: var(--ink-2);
}
.fold-card > summary:hover { background: var(--canvas); color: var(--ink); }
.fold-body {
  padding: 14px 22px 20px;
  border-top: 1px solid var(--border-soft);
}
.fold-list {
  border-top: 1px solid var(--border-soft);
}

.mt-xs { margin-top: 6px; }
.mt-sm { margin-top: 12px; }
.mt-md { margin-top: 20px; }
.mt-lg { margin-top: 28px; }
.mb-sm { margin-bottom: 12px; }
.mb-md { margin-bottom: 18px; }
.ml-xs { margin-left: 6px; }

/* ---------- Inline Icons, Filter Bar, Confirm Dialog & Toast ---------- */
.ico {
  display: inline-block;
  vertical-align: -2px;
  flex-shrink: 0;
}
.ico-folder { color: var(--accent-ink); }
.ico-file { color: var(--muted); }

.text-input,
.filter-search,
.repo-search-input,
.tree-filter-input {
  border: 1px solid var(--border-strong);
  border-radius: 8px;
  background: var(--paper);
  color: var(--ink);
  font: inherit;
  font-size: 13.5px;
  padding: 8px 12px;
  transition: border-color 0.14s ease, box-shadow 0.14s ease;
}
.text-input { width: 100%; }
.text-input:focus,
.filter-search:focus,
.repo-search-input:focus,
.tree-filter-input:focus {
  outline: none;
  border-color: var(--accent);
  box-shadow: 0 0 0 3px var(--accent-soft);
}

.filter-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px 14px;
  flex-wrap: wrap;
  margin-bottom: 18px;
}
.filter-pills {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.filter-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 11px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--paper);
  color: var(--ink-2);
  font: inherit;
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  text-decoration: none;
  transition: background 0.12s ease, border-color 0.12s ease, color 0.12s ease;
}
.filter-pill:hover { background: var(--subtle); color: var(--ink); text-decoration: none; }
.filter-pill.active {
  background: var(--primary-bg);
  color: var(--primary-ink);
  border-color: var(--primary-bg);
}
.filter-search {
  min-width: 200px;
  padding: 6px 11px;
  font-size: 13px;
}

.confirm-dialog {
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-lg);
  background: var(--paper);
  color: var(--ink);
  box-shadow: var(--shadow-md);
  max-width: 440px;
  width: calc(100% - 32px);
  padding: 0;
  margin: auto;
}
.confirm-dialog::backdrop {
  background: rgba(15, 23, 42, 0.45);
  backdrop-filter: blur(2px);
}
.confirm-dialog-body { padding: 22px 24px; }
.confirm-dialog-actions { justify-content: flex-end; }

.toast {
  position: fixed;
  right: 20px;
  bottom: 20px;
  z-index: 60;
  padding: 9px 15px;
  border-radius: 9px;
  background: var(--primary-bg);
  color: var(--primary-ink);
  font-size: 13px;
  font-weight: 500;
  box-shadow: var(--shadow-md);
}

/* ---------- Footer ---------- */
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
`;
