/**
 * Synchronous tiny theme initializer (`/assets/theme-init.js`) loaded in `<head>`
 * under strict CSP (`script-src 'self'`, zero inline scripts) to prevent dark-mode FOUC.
 */
export const POLITY_THEME_INIT_JS = `try{var t=localStorage.getItem('polity-theme');if(t==='dark'||(!t&&window.matchMedia&&window.matchMedia('(prefers-color-scheme: dark)').matches))document.documentElement.setAttribute('data-theme','dark');}catch{}`;

/**
 * CSP-strict interactive client script served at `/assets/polity.js`.
 * Handles:
 *  - Theme toggle & toast notifications
 *  - Native `<dialog>` confirmation modal for destructive/irreversible actions (`[data-confirm]`)
 *  - Live deadline countdowns (`[data-deadline-ms]`)
 *  - Parliament & Court client-side filter pills + search
 *  - Collapsible diff expand/collapse all
 *  - Safe DOM TypeScript syntax highlighter (multiline template strings & regex literals)
 *  - Clickable line numbers (`#L42` & `Shift+Click` `#L42-L58` range highlight), Copy file & Copy link
 *  - Persisted Dual View toggle (`code` / `split` / `md`)
 *  - Sidebar file filter + `/` keyboard shortcut for code search
 *  - Generic live character counters (`[data-char-count-for]`)
 *  - Context editor progress, unsaved guard (`beforeunload`) & draft restore
 *  - Live polling for `/context?auto=1`, `/court?appealed=1`, `/court?petitioned=1`, and `/parliament/:id?voted=1`
 *  - Whitepaper TOC scrollspy & Web Crypto SHA-256 audit chain verifier
 */
export const POLITY_CLIENT_JS = `(() => {
  'use strict';

  const root = document.documentElement;
  const pageGuildId = document.body.getAttribute('data-guild-id') || '';
  const isLoggedIn = document.body.getAttribute('data-logged-in') === '1';

  // Auto-open <details> when hash targets a section containing or inside a <details> (e.g., #sessions)
  const openHashDetails = () => {
    const rawHash = ((window.location && window.location.hash) || '').replace(/^#/, '');
    if (!rawHash) return;
    const target = document.getElementById(rawHash);
    if (!target) return;
    if (target.tagName === 'DETAILS') target.open = true;
    const innerDetails = typeof target.querySelector === 'function' ? target.querySelector('details') : null;
    if (innerDetails) innerDetails.open = true;
    let parent = target.parentElement;
    while (parent) {
      if (parent.tagName === 'DETAILS') parent.open = true;
      parent = parent.parentElement;
    }
  };
  openHashDetails();
  if (typeof window.addEventListener === 'function') window.addEventListener('hashchange', openHashDetails);

  // Toast helper
  const toastEl = document.getElementById('polity-toast');
  let toastTimer = null;
  const showToast = (msg) => {
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.classList.remove('hidden');
    if (toastTimer) window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => toastEl.classList.add('hidden'), 2400);
  };

  // Theme toggle
  const isDarkNow = () => root.getAttribute('data-theme') === 'dark';
  const themeBtn = document.getElementById('theme-toggle');
  if (themeBtn) {
    const syncLabel = () => { themeBtn.textContent = isDarkNow() ? 'ライト表示' : 'ダーク表示'; };
    syncLabel();
    themeBtn.addEventListener('click', () => {
      const next = isDarkNow() ? 'light' : 'dark';
      if (next === 'dark') root.setAttribute('data-theme', 'dark');
      else root.removeAttribute('data-theme');
      try { localStorage.setItem('polity-theme', next); } catch {}
      syncLabel();
    });
  }

  // Accessible native <dialog> confirmation for destructive / 1-shot submit buttons
  const confirmDialog = document.getElementById('polity-confirm-dialog');
  const confirmMsg = document.getElementById('confirm-dialog-message');
  const confirmOk = document.getElementById('confirm-dialog-ok');
  const confirmCancel = document.getElementById('confirm-dialog-cancel');
  let pendingConfirmBtn = null;
  if (confirmDialog && confirmMsg && confirmOk && confirmCancel) {
    document.addEventListener('click', (ev) => {
      const btn = ev.target && ev.target.closest ? ev.target.closest('button[data-confirm]') : null;
      if (!btn) return;
      if (btn.getAttribute('data-confirmed-once') === '1') {
        btn.removeAttribute('data-confirmed-once');
        return;
      }
      const form = btn.form;
      if (form && typeof form.checkValidity === 'function' && !form.checkValidity()) {
        form.reportValidity();
        ev.preventDefault();
        return;
      }
      ev.preventDefault();
      pendingConfirmBtn = btn;
      confirmMsg.textContent = btn.getAttribute('data-confirm') || 'この操作を実行しますか？';
      if (typeof confirmDialog.showModal === 'function') {
        confirmDialog.showModal();
      } else if (window.confirm(confirmMsg.textContent)) {
        btn.setAttribute('data-confirmed-once', '1');
        if (form && typeof form.requestSubmit === 'function') form.requestSubmit(btn);
        else btn.click();
      }
    });
    confirmCancel.addEventListener('click', () => {
      pendingConfirmBtn = null;
      if (typeof confirmDialog.close === 'function') confirmDialog.close();
    });
    confirmOk.addEventListener('click', () => {
      const btn = pendingConfirmBtn;
      pendingConfirmBtn = null;
      if (typeof confirmDialog.close === 'function') confirmDialog.close();
      if (!btn) return;
      btn.setAttribute('data-confirmed-once', '1');
      const form = btn.form;
      if (form && typeof form.requestSubmit === 'function') form.requestSubmit(btn);
      else btn.click();
    });
  }

  // Live countdown timers ([data-deadline-ms])
  const deadlineEls = Array.from(document.querySelectorAll('[data-deadline-ms]'));
  if (deadlineEls.length > 0) {
    const formatRem = (ms) => {
      const diff = ms - Date.now();
      if (diff <= 0) return '締切処理待ち';
      const totalMin = Math.ceil(diff / 60000);
      const d = Math.floor(totalMin / 1440);
      const h = Math.floor((totalMin % 1440) / 60);
      const m = totalMin % 60;
      if (d > 0) return 'あと ' + d + '日 ' + h + '時間';
      if (h > 0) return 'あと ' + h + '時間 ' + m + '分';
      return 'あと ' + m + '分';
    };
    const refreshDeadlines = () => {
      deadlineEls.forEach((el) => {
        const ms = Number(el.getAttribute('data-deadline-ms') || '0');
        const prefix = el.getAttribute('data-deadline-prefix') || '';
        const span = el.querySelector('span');
        if (ms > 0 && span) span.textContent = (prefix ? prefix + ' ' : '') + formatRem(ms);
      });
    };
    refreshDeadlines();
    window.setInterval(refreshDeadlines, 30000);
  }

  // Parliament filter pills + instant search
  const propFilterBtns = Array.from(document.querySelectorAll('[data-prop-filter]'));
  const propSearchInput = document.getElementById('proposal-search-input');
  const propItems = Array.from(document.querySelectorAll('[data-proposal-item]'));
  const propSections = Array.from(document.querySelectorAll('[data-bucket-section]'));
  const propFilterEmpty = document.getElementById('proposal-filter-empty');
  if (propFilterBtns.length > 0 && propItems.length > 0) {
    let activeBucket = 'all';
    const applyPropFilters = () => {
      const q = (propSearchInput ? propSearchInput.value : '').trim().toLowerCase();
      let visibleTotal = 0;
      const countsByBucket = { active: 0, resolved: 0, rejected: 0 };
      propItems.forEach((el) => {
        const bucket = el.getAttribute('data-bucket') || '';
        const hay = el.getAttribute('data-search') || '';
        const matchBucket = activeBucket === 'all' || bucket === activeBucket;
        const matchQuery = !q || hay.includes(q);
        const show = matchBucket && matchQuery;
        el.classList.toggle('hidden', !show);
        if (show) {
          visibleTotal += 1;
          if (bucket in countsByBucket) countsByBucket[bucket] += 1;
        }
      });
      propSections.forEach((sec) => {
        const b = sec.getAttribute('data-bucket-section') || '';
        const shouldHide =
          (activeBucket !== 'all' && b !== activeBucket) ||
          (q.length > 0 && (countsByBucket[b] || 0) === 0);
        sec.classList.toggle('hidden', shouldHide);
      });
      const rejectedFold = document.getElementById('rejected-proposals-fold');
      if (rejectedFold && (activeBucket === 'rejected' || (q.length > 0 && countsByBucket.rejected > 0))) {
        rejectedFold.open = true;
      }
      if (propFilterEmpty) propFilterEmpty.classList.toggle('hidden', visibleTotal > 0);
    };
    propFilterBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        activeBucket = btn.getAttribute('data-prop-filter') || 'all';
        propFilterBtns.forEach((b) => {
          const on = b === btn;
          b.classList.toggle('active', on);
          b.setAttribute('aria-selected', on ? 'true' : 'false');
        });
        applyPropFilters();
      });
    });
    if (propSearchInput) propSearchInput.addEventListener('input', applyPropFilters);
  }

  // Court legislative ruling filter pills
  const rulingFilterBtns = Array.from(document.querySelectorAll('[data-ruling-filter]'));
  const rulingItems = Array.from(document.querySelectorAll('[data-ruling-item]'));
  if (rulingFilterBtns.length > 0 && rulingItems.length > 0) {
    rulingFilterBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.getAttribute('data-ruling-filter') || 'all';
        rulingFilterBtns.forEach((b) => {
          const on = b === btn;
          b.classList.toggle('active', on);
          b.setAttribute('aria-selected', on ? 'true' : 'false');
        });
        rulingItems.forEach((row) => {
          const v = row.getAttribute('data-ruling-item') || '';
          row.classList.toggle('hidden', target !== 'all' && v !== target);
        });
      });
    });
  }

  // Diff expand / collapse all buttons
  document.querySelectorAll('[data-diff-toggle]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const expand = btn.getAttribute('data-diff-toggle') === 'expand';
      document.querySelectorAll('details.diff-card').forEach((d) => { d.open = expand; });
    });
  });

  // Generic live character counters ([data-char-count-for])
  document.querySelectorAll('[data-char-count-for]').forEach((badge) => {
    const targetId = badge.getAttribute('data-char-count-for');
    const field = targetId ? document.getElementById(targetId) : null;
    if (!field) return;
    const maxLen = Number(field.getAttribute('maxlength') || '1500');
    const update = () => { badge.textContent = field.value.length + ' / ' + maxLen; };
    update();
    field.addEventListener('input', update);
  });

  // Keyboard shortcut: press '/' to focus code search input
  const repoSearchInput = document.getElementById('repo-search-input');
  if (repoSearchInput) {
    document.addEventListener('keydown', (ev) => {
      if (ev.key !== '/' || ev.ctrlKey || ev.metaKey || ev.altKey) return;
      const tag = (document.activeElement && document.activeElement.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
      ev.preventDefault();
      repoSearchInput.focus();
      repoSearchInput.select();
    });
  }

  // Live sidebar file tree filter
  document.querySelectorAll('.tree-filter-input').forEach((input) => {
    const container = input.closest('.workspace-tree, .toc-mobile-body');
    if (!container) return;
    input.addEventListener('input', () => {
      const q = (input.value || '').trim().toLowerCase();
      const links = container.querySelectorAll('.tree-file[data-tree-path]');
      const folders = container.querySelectorAll('details.tree-folder');
      links.forEach((a) => {
        const p = a.getAttribute('data-tree-path') || '';
        a.classList.toggle('hidden', q.length > 0 && !p.includes(q));
      });
      if (q.length > 0) {
        folders.forEach((f) => {
          const hasVisible = f.querySelector('.tree-file:not(.hidden)');
          f.classList.toggle('hidden', !hasVisible && f.querySelectorAll('.tree-file').length > 0);
          if (hasVisible) f.open = true;
        });
      } else {
        folders.forEach((f) => f.classList.remove('hidden'));
      }
    });
  });

  // Safe DOM TypeScript syntax highlighter (block comments, multiline template strings & regex literals)
  const KEYWORDS = new Set([
    'import', 'export', 'from', 'const', 'let', 'var', 'function', 'async', 'await',
    'return', 'if', 'else', 'for', 'of', 'in', 'while', 'switch', 'case', 'break',
    'continue', 'try', 'catch', 'finally', 'throw', 'new', 'typeof', 'instanceof',
    'interface', 'type', 'readonly', 'class', 'extends', 'implements', 'private',
    'public', 'true', 'false', 'null', 'undefined', 'as', 'default', 'void'
  ]);
  const REGEX_PRECEDING_KW = new Set(['return', 'case', 'throw', 'typeof', 'in', 'of', 'else', 'do', 'void']);
  const appendTok = (cell, cls, text) => {
    if (!text) return;
    if (!cls) { cell.appendChild(document.createTextNode(text)); return; }
    const span = document.createElement('span');
    span.className = cls;
    span.textContent = text;
    cell.appendChild(span);
  };

  let inBlockComment = false;
  let inTemplate = false;
  let templateExprDepth = 0;
  document.querySelectorAll('td.lc[data-lang="ts"]').forEach((cell) => {
    const raw = cell.textContent || '';
    cell.textContent = '';
    let i = 0;
    const len = raw.length;
    let lastNonWs = '';
    let lastWord = '';

    const canStartRegex = () => {
      if (!lastNonWs) return true;
      if ('([{,;=!?:&|+-*%^~<>'.includes(lastNonWs)) return true;
      return REGEX_PRECEDING_KW.has(lastWord);
    };

    const scanTemplateBody = (startIdx) => {
      let j = startIdx;
      while (j < len) {
        if (raw[j] === '\\\\') { j += 2; continue; }
        if (raw[j] === '$' && raw[j + 1] === '{') {
          appendTok(cell, 'tok-str', raw.slice(startIdx, j));
          appendTok(cell, 'tok-kw', '\${');
          inTemplate = false;
          templateExprDepth += 1;
          return j + 2;
        }
        if (raw[j] === '\`') {
          j += 1;
          inTemplate = false;
          appendTok(cell, 'tok-str', raw.slice(startIdx, j));
          return j;
        }
        j += 1;
      }
      appendTok(cell, 'tok-str', raw.slice(startIdx, len));
      inTemplate = true;
      return len;
    };

    while (i < len) {
      if (inBlockComment) {
        const endIdx = raw.indexOf('*/', i);
        if (endIdx === -1) {
          appendTok(cell, 'tok-com', raw.slice(i));
          break;
        }
        appendTok(cell, 'tok-com', raw.slice(i, endIdx + 2));
        inBlockComment = false;
        i = endIdx + 2;
        continue;
      }
      if (inTemplate) {
        i = scanTemplateBody(i);
        lastNonWs = '\`';
        lastWord = '';
        continue;
      }
      const ch = raw[i];
      const next = raw[i + 1];
      if (templateExprDepth > 0 && ch === '}') {
        templateExprDepth -= 1;
        appendTok(cell, 'tok-kw', '}');
        i = scanTemplateBody(i + 1);
        lastNonWs = '\`';
        lastWord = '';
        continue;
      }
      if (ch === '/' && next === '/') {
        appendTok(cell, 'tok-com', raw.slice(i));
        break;
      }
      if (ch === '/' && next === '*') {
        const endIdx = raw.indexOf('*/', i + 2);
        if (endIdx === -1) {
          appendTok(cell, 'tok-com', raw.slice(i));
          inBlockComment = true;
          break;
        }
        appendTok(cell, 'tok-com', raw.slice(i, endIdx + 2));
        i = endIdx + 2;
        continue;
      }
      if (ch === '/' && next !== '/' && next !== '*' && canStartRegex()) {
        let j = i + 1;
        let inClass = false;
        let closed = false;
        while (j < len) {
          const c = raw[j];
          if (c === '\\\\') { j += 2; continue; }
          if (c === '[') inClass = true;
          else if (c === ']') inClass = false;
          else if (c === '/' && !inClass) { j += 1; closed = true; break; }
          j += 1;
        }
        if (closed) {
          while (j < len && /[a-z]/i.test(raw[j])) j += 1;
          appendTok(cell, 'tok-str', raw.slice(i, j));
          i = j;
          lastNonWs = '/';
          lastWord = '';
          continue;
        }
      }
      if (ch === '\`') {
        appendTok(cell, 'tok-str', '\`');
        i = scanTemplateBody(i + 1);
        lastNonWs = '\`';
        lastWord = '';
        continue;
      }
      if (ch === "'" || ch === '"') {
        let j = i + 1;
        while (j < len) {
          if (raw[j] === '\\\\') { j += 2; continue; }
          if (raw[j] === ch) { j += 1; break; }
          j += 1;
        }
        appendTok(cell, 'tok-str', raw.slice(i, j));
        i = j;
        lastNonWs = ch;
        lastWord = '';
        continue;
      }
      if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(raw[i - 1]))) {
        let j = i + 1;
        while (j < len && /[0-9_.]/.test(raw[j])) j += 1;
        appendTok(cell, 'tok-num', raw.slice(i, j));
        i = j;
        lastNonWs = '0';
        lastWord = '';
        continue;
      }
      if (/[A-Za-z_$]/.test(ch)) {
        let j = i + 1;
        while (j < len && /[A-Za-z0-9_$]/.test(raw[j])) j += 1;
        const tok = raw.slice(i, j);
        const cls = KEYWORDS.has(tok) ? 'tok-kw' : /^[A-Z]/.test(tok) ? 'tok-type' : '';
        appendTok(cell, cls, tok);
        i = j;
        lastNonWs = tok[tok.length - 1];
        lastWord = tok;
        continue;
      }
      let j = i + 1;
      while (j < len) {
        const c = raw[j];
        if (c === '/' || c === "'" || c === '"' || c === '\`' || (templateExprDepth > 0 && c === '}') || /[A-Za-z0-9_$]/.test(c)) break;
        j += 1;
      }
      const chunk = raw.slice(i, j);
      appendTok(cell, '', chunk);
      const trimmedChunk = chunk.trim();
      if (trimmedChunk) {
        lastNonWs = trimmedChunk[trimmedChunk.length - 1];
        lastWord = '';
      }
      i = j;
    }
  });

  // Code Blob: Clickable line selection (#L42 / #L42-L58), Copy file & Copy permalink
  const blobTable = document.getElementById('blob-code-table');
  const copyBlobBtn = document.getElementById('copy-blob-btn');
  const copyLineBtn = document.getElementById('copy-line-link-btn');
  const blobRawSource = document.getElementById('blob-raw-source');
  if (copyBlobBtn && blobRawSource) {
    copyBlobBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(blobRawSource.value || '');
        showToast('ファイル内容をコピーしました');
      } catch {
        showToast('コピーに失敗しました');
      }
    });
  }
  if (blobTable) {
    let anchorLine = null;
    const applyLineSelection = (start, end, scrollIntoView) => {
      const lo = Math.min(start, end);
      const hi = Math.max(start, end);
      blobTable.querySelectorAll('tr.line-selected').forEach((r) => r.classList.remove('line-selected'));
      let firstRow = null;
      for (let ln = lo; ln <= hi; ln += 1) {
        const row = blobTable.querySelector('tr[data-line="' + ln + '"]');
        if (row) {
          row.classList.add('line-selected');
          if (!firstRow) firstRow = row;
        }
      }
      if (copyLineBtn) copyLineBtn.classList.toggle('hidden', !firstRow);
      if (scrollIntoView && firstRow) {
        firstRow.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }
    };
    const parseHashRange = () => {
      const m = window.location.hash.match(/^#L(\\d+)(?:-L(\\d+))?$/);
      if (!m) return null;
      const a = Number(m[1]);
      const b = m[2] ? Number(m[2]) : a;
      return { a, b };
    };
    const initialRange = parseHashRange();
    if (initialRange) {
      anchorLine = initialRange.a;
      applyLineSelection(initialRange.a, initialRange.b, true);
    }
    blobTable.addEventListener('click', (ev) => {
      const link = ev.target && ev.target.closest ? ev.target.closest('a.ln-link[data-line-num]') : null;
      if (!link) return;
      ev.preventDefault();
      const clicked = Number(link.getAttribute('data-line-num') || '0');
      if (!clicked) return;
      const start = ev.shiftKey && anchorLine ? Math.min(anchorLine, clicked) : clicked;
      const end = ev.shiftKey && anchorLine ? Math.max(anchorLine, clicked) : clicked;
      if (!ev.shiftKey) anchorLine = clicked;
      const nextHash = start === end ? '#L' + start : '#L' + start + '-L' + end;
      try { window.history.replaceState(null, '', nextHash); } catch {}
      applyLineSelection(start, end, false);
    });
    if (copyLineBtn) {
      copyLineBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(window.location.href);
          showToast('行リンクをコピーしました');
        } catch {
          showToast('リンクのコピーに失敗しました');
        }
      });
    }
  }

  // Code Explorer Dual View toggle (persisted in localStorage)
  const dualPane = document.getElementById('dual-pane');
  const dualMd = document.getElementById('dual-md');
  const dualCode = document.getElementById('dual-code');
  const dualTabs = Array.from(document.querySelectorAll('.dual-tab'));
  if (dualPane && dualMd && dualCode && dualTabs.length > 0) {
    const setDualMode = (mode) => {
      dualTabs.forEach((b) => {
        const on = b.getAttribute('data-dual') === mode;
        b.classList.toggle('active', on);
        b.setAttribute('aria-selected', on ? 'true' : 'false');
      });
      if (mode === 'split') {
        dualPane.classList.add('split');
        dualMd.classList.remove('hidden');
        dualCode.classList.remove('hidden');
      } else if (mode === 'md') {
        dualPane.classList.remove('split');
        dualMd.classList.remove('hidden');
        dualCode.classList.add('hidden');
      } else {
        dualPane.classList.remove('split');
        dualMd.classList.add('hidden');
        dualCode.classList.remove('hidden');
      }
    };
    try {
      const savedMode = localStorage.getItem('polity-dual-mode');
      if (savedMode === 'split' || savedMode === 'md' || savedMode === 'code') {
        setDualMode(savedMode);
      }
    } catch {}
    dualTabs.forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.getAttribute('data-dual') || 'code';
        setDualMode(mode);
        try { localStorage.setItem('polity-dual-mode', mode); } catch {}
      });
    });
  }

  // Context C(u) char counter, progress bar, unsaved guard & draft restore
  const ctxForm = document.getElementById('citizen-context-form');
  const ctxTextarea = document.getElementById('citizen-context-input');
  const ctxCounter = document.getElementById('citizen-context-counter');
  const ctxProgress = document.getElementById('citizen-context-progress');
  const unsavedPill = document.getElementById('unsaved-indicator');
  if (ctxForm && ctxTextarea && ctxCounter) {
    const maxLen = Number(ctxTextarea.getAttribute('maxlength') || 2000);
    const autoCheckbox = ctxForm.querySelector('input[name="autoUpdate"]');
    const initialText = ctxTextarea.value;
    const initialChecked = autoCheckbox ? autoCheckbox.checked : true;
    let isSubmitting = false;
    const isDirty = () =>
      !isSubmitting && (ctxTextarea.value !== initialText || (autoCheckbox ? autoCheckbox.checked !== initialChecked : false));
    const updateState = () => {
      const len = ctxTextarea.value.length;
      ctxCounter.textContent = len + ' / ' + maxLen;
      if (ctxProgress) ctxProgress.value = len;
      if (unsavedPill) unsavedPill.classList.toggle('hidden', !isDirty());
    };
    updateState();
    ctxTextarea.addEventListener('input', updateState);
    if (autoCheckbox) autoCheckbox.addEventListener('change', updateState);
    ctxForm.addEventListener('submit', () => { isSubmitting = true; });
    window.addEventListener('beforeunload', (ev) => {
      if (isDirty()) {
        ev.preventDefault();
        ev.returnValue = '';
      }
    });
  }
  const adoptBtn = document.getElementById('adopt-auto-draft');
  const draftSource = document.getElementById('auto-draft-raw');
  if (adoptBtn && draftSource && ctxTextarea) {
    adoptBtn.addEventListener('click', () => {
      ctxTextarea.value = draftSource.textContent || '';
      ctxTextarea.dispatchEvent(new Event('input'));
      ctxTextarea.focus();
      showToast('エディタへ読み込みました（保存を押すと確定します）');
    });
  }

  // Auto-poll /api/my-context when redirected to /context?auto=1
  if (ctxForm && pageGuildId && new URLSearchParams(window.location.search).get('auto') === '1') {
    const initialUpdatedAt = Number(ctxForm.getAttribute('data-updated-at') || '0');
    let attempts = 0;
    const pollTimer = window.setInterval(async () => {
      attempts += 1;
      if (attempts > 20) {
        window.clearInterval(pollTimer);
        const statusEl = document.getElementById('context-poll-status');
        if (statusEl) {
          statusEl.className = 'notice warn';
          statusEl.textContent = '反映に少し時間がかかっています。しばらく待ってからページを再読み込みしてください。';
        }
        return;
      }
      try {
        const res = await fetch('/' + encodeURIComponent(pageGuildId) + '/api/my-context', { cache: 'no-store' });
        if (!res.ok) return;
        const data = await res.json();
        if (data && (data.hasEffectiveText || data.hasAutoDraft) && Number(data.updatedAtMs || 0) > initialUpdatedAt) {
          window.clearInterval(pollTimer);
          window.location.replace(window.location.pathname);
        }
      } catch {}
    }, 3000);
  }

  // Auto-poll /api/proposal/:id right after Observer votes (?voted=1)
  const votePanel = document.getElementById('observer-vote-panel');
  if (votePanel && pageGuildId && votePanel.getAttribute('data-voted') === '1') {
    const propId = votePanel.getAttribute('data-proposal-id') || '';
    const initialUpdated = Number(votePanel.getAttribute('data-updated-at') || '0');
    let vAttempts = 0;
    const vTimer = window.setInterval(async () => {
      vAttempts += 1;
      if (vAttempts > 20 || !propId) {
        window.clearInterval(vTimer);
        const stEl = document.getElementById('vote-poll-status');
        if (stEl) {
          stEl.className = 'notice warn';
          stEl.textContent = '投票の同期に少し時間がかかっています。しばらく後に再読み込みして集計を確認してください。';
        }
        return;
      }
      try {
        const res = await fetch('/' + encodeURIComponent(pageGuildId) + '/api/proposal/' + encodeURIComponent(propId), { cache: 'no-store' });
        if (!res.ok) return;
        const data = await res.json();
        if (data && Number(data.updatedAtMs || 0) > initialUpdated) {
          window.clearInterval(vTimer);
          window.location.replace(window.location.pathname);
        }
      } catch {}
    }, 3000);
  }

  // Auto-poll /api/my-cases when redirected to /court?appealed=1 or ?defended=1
  const courtPanel = document.getElementById('court-cases-panel');
  const courtQuery = new URLSearchParams((window.location && window.location.search) || '');
  if (
    courtPanel &&
    pageGuildId &&
    (courtQuery.get('appealed') === '1' ||
      courtQuery.get('defended') === '1' ||
      courtPanel.getAttribute('data-has-pending') === '1')
  ) {
    const initialCaseUpdated = Number(courtPanel.getAttribute('data-updated-at') || '0');
    let courtAttempts = 0;
    const courtTimer = window.setInterval(async () => {
      courtAttempts += 1;
      if (courtAttempts > 20) {
        window.clearInterval(courtTimer);
        const statusEl = document.getElementById('court-poll-status');
        if (statusEl) {
          statusEl.className = 'notice warn';
          statusEl.textContent = '再審の反映に少し時間がかかっています。数十秒後にページを再読み込みしてください。';
        }
        return;
      }
      try {
        const res = await fetch('/' + encodeURIComponent(pageGuildId) + '/api/my-cases', { cache: 'no-store' });
        if (!res.ok) return;
        const data = await res.json();
        if (data && !data.hasPending && Number(data.latestUpdatedAtMs || 0) > initialCaseUpdated) {
          window.clearInterval(courtTimer);
          window.location.replace(window.location.pathname);
        }
      } catch {}
    }, 3000);
  }

  // Auto-poll /api/court-petitions ONLY when user just submitted (?petitioned=1) or is logged in with a pending petition
  const petitionsPanel = document.getElementById('court-petitions-panel');
  if (
    petitionsPanel &&
    pageGuildId &&
    (courtQuery.get('petitioned') === '1' ||
      (isLoggedIn && petitionsPanel.getAttribute('data-has-pending') === '1'))
  ) {
    const initialPetUpdated = Number(petitionsPanel.getAttribute('data-updated-at') || '0');
    let petAttempts = 0;
    const petTimer = window.setInterval(async () => {
      petAttempts += 1;
      if (petAttempts > 25) {
        window.clearInterval(petTimer);
        const stEl = document.getElementById('petition-poll-status');
        if (stEl) {
          stEl.className = 'notice warn';
          stEl.textContent = '違憲審査の審理に少し時間がかかっています。数十秒後にページを再読み込みしてください。';
        }
        return;
      }
      try {
        const res = await fetch('/' + encodeURIComponent(pageGuildId) + '/api/court-petitions', { cache: 'no-store' });
        if (!res.ok) return;
        const data = await res.json();
        if (data && !data.hasPending && Number(data.latestUpdatedAtMs || 0) > initialPetUpdated) {
          window.clearInterval(petTimer);
          window.location.replace(window.location.pathname);
        }
      } catch {}
    }, 3000);
  }

  // Whitepaper TOC scrollspy
  const tocLinks = Array.from(document.querySelectorAll('.reading-toc .toc-link'));
  if (tocLinks.length > 0 && 'IntersectionObserver' in window) {
    const targetIds = tocLinks.map((a) => (a.getAttribute('href') || '').replace(/^#/, '')).filter(Boolean);
    const targets = targetIds.map((id) => document.getElementById(id)).filter(Boolean);
    const setActive = (id) => {
      tocLinks.forEach((a) => a.classList.toggle('active', a.getAttribute('href') === '#' + id));
    };
    if (targetIds[0]) setActive(targetIds[0]);
    const io = new IntersectionObserver(
      (entries) => {
        const visible = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
        if (visible[0] && visible[0].target && visible[0].target.id) {
          setActive(visible[0].target.id);
        }
      },
      { rootMargin: '-76px 0px -65% 0px', threshold: 0 },
    );
    targets.forEach((el) => io.observe(el));
  }

  // Client-side Web Crypto SHA-256 Audit Chain Verifier
  const verifyBtn = document.getElementById('verify-chain-btn');
  const verifyBanner = document.getElementById('verify-banner');
  const verifyStatusText = document.getElementById('verify-status-text');

  const canonicalJson = (value) => {
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
    const keys = Object.keys(value).sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
  };
  const sha256Hex = async (text) => {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
  };

  if (verifyBtn && verifyBanner && verifyStatusText && pageGuildId) {
    verifyBtn.addEventListener('click', async () => {
      if (verifyBtn.disabled) return;
      verifyBtn.disabled = true;
      verifyStatusText.textContent = 'SHA-256 を検証中...';
      verifyBanner.className = 'surface verify-card';
      try {
        const blocks = [];
        let afterSeq = 0;
        let truncated = false;
        for (let page = 0; page < 200; page += 1) {
          const res = await fetch('/' + encodeURIComponent(pageGuildId) + '/api/audit-chain?afterSeq=' + afterSeq);
          if (!res.ok) throw new Error('HTTP ' + res.status);
          const data = await res.json();
          const chunk = Array.isArray(data.blocks) ? data.blocks : [];
          if (chunk.length === 0) break;
          blocks.push(...chunk);
          afterSeq = Number(chunk[chunk.length - 1].seq || 0);
          if (chunk.length < 500) break;
          if (page === 199) truncated = true;
        }
        if (blocks.length === 0) {
          verifyBanner.className = 'surface verify-card ok';
          verifyStatusText.textContent = '監査チェーンは空です（異常なし）。';
          return;
        }
        const GENESIS = '0'.repeat(64);
        let expectedPrev = GENESIS;
        let prevSeq = 0;
        let skippedSeqs = 0;
        let brokenAt = null;
        const verifiedSeqs = new Set();
        for (const b of blocks) {
          if (b.seq <= prevSeq) {
            brokenAt = { seq: b.seq, reason: 'seq 順序異常' };
            break;
          }
          if (b.seq === 1) {
            if (b.prevHash !== GENESIS) {
              brokenAt = { seq: b.seq, reason: 'genesis prevHash 不一致' };
              break;
            }
          } else if (b.seq === prevSeq + 1) {
            if (b.prevHash !== expectedPrev) {
              brokenAt = { seq: b.seq, reason: 'prevHash 不一致' };
              break;
            }
          } else {
            skippedSeqs += (b.seq - prevSeq - 1);
          }
          const preimage = canonicalJson({
            createdAtMs: b.createdAtMs,
            eventType: b.eventType,
            guildId: b.guildId ?? null,
            oldCommit: b.oldCommit ?? null,
            newCommit: b.newCommit ?? null,
            payload: b.payload ?? {},
            prevHash: b.prevHash,
          });
          if ((await sha256Hex(preimage)) !== b.entryHash) { brokenAt = { seq: b.seq, reason: 'entryHash 不一致' }; break; }
          verifiedSeqs.add(Number(b.seq));
          expectedPrev = b.entryHash;
          prevSeq = b.seq;
        }
        if (brokenAt) {
          verifyBanner.className = 'surface verify-card fail';
          verifyStatusText.textContent = '整合性エラー: seq #' + brokenAt.seq + ' (' + brokenAt.reason + ')';
        } else {
          document.querySelectorAll('tr[data-audit-seq]').forEach((row) => {
            const seq = Number(row.getAttribute('data-audit-seq') || '0');
            const mark = row.querySelector('.audit-verified-mark');
            if (mark && verifiedSeqs.has(seq)) mark.classList.remove('hidden');
          });
          if (skippedSeqs > 0 || truncated) {
            verifyBanner.className = 'surface verify-card warn';
            verifyStatusText.textContent =
              '取得できたブロックの SHA-256 は一致しましたが、未連続ブロックがあります（' + blocks.length + '件 / #' + blocks[0].seq + '〜#' + prevSeq + '・未連続 ' + skippedSeqs + '件' + (truncated ? '・上限到達' : '') + '）';
          } else {
            verifyBanner.className = 'surface verify-card ok';
            verifyStatusText.textContent = '完全検証一致: #1〜#' + prevSeq + ' の全 ' + blocks.length + ' ブロック改ざんなし（最新 ' + expectedPrev.slice(0, 12) + '…）';
          }
        }
      } catch (err) {
        verifyBanner.className = 'surface verify-card fail';
        verifyStatusText.textContent = '検証エラー: ' + String(err);
      } finally {
        verifyBtn.disabled = false;
      }
    });
  }
})();
`;
