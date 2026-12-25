/**
 * Synchronous tiny theme initializer (`/assets/theme-init.js`) loaded in `<head>`
 * under strict CSP (`script-src 'self'`, zero inline scripts) to prevent dark-mode FOUC.
 */
export const POLITY_THEME_INIT_JS = `try{if(localStorage.getItem('polity-theme')==='dark')document.documentElement.setAttribute('data-theme','dark');}catch{}`;

/**
 * Minimal CSP-strict client script served at `/assets/polity.js`.
 * Theme toggle, safe TS syntax highlighting (with multiline template & regex handling),
 * Dual View toggle, Context editor progress & prompt chips, Whitepaper TOC scrollspy,
 * polling with timeout notice, and Web Crypto SHA-256 verifier.
 */
export const POLITY_CLIENT_JS = `(() => {
  'use strict';

  const root = document.documentElement;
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

  // Safe DOM TypeScript syntax highlighter (handles block comments, multiline template strings, and regex literals)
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
        let j = i;
        while (j < len) {
          if (raw[j] === '\\\\') { j += 2; continue; }
          if (raw[j] === '\`') { j += 1; inTemplate = false; break; }
          j += 1;
        }
        appendTok(cell, 'tok-str', raw.slice(i, j));
        i = j;
        lastNonWs = '\`';
        lastWord = '';
        continue;
      }
      const ch = raw[i];
      const next = raw[i + 1];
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
      if (ch === "'" || ch === '"' || ch === '\`') {
        let j = i + 1;
        let closed = false;
        while (j < len) {
          if (raw[j] === '\\\\') { j += 2; continue; }
          if (raw[j] === ch) { j += 1; closed = true; break; }
          j += 1;
        }
        if (ch === '\`' && !closed) inTemplate = true;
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
        if (c === '/' || c === "'" || c === '"' || c === '\`' || /[A-Za-z0-9_$]/.test(c)) break;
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

  // Code Explorer Dual View toggle
  const dualPane = document.getElementById('dual-pane');
  const dualMd = document.getElementById('dual-md');
  const dualCode = document.getElementById('dual-code');
  document.querySelectorAll('.dual-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.getAttribute('data-dual');
      document.querySelectorAll('.dual-tab').forEach((b) => b.classList.toggle('active', b === btn));
      if (!dualPane || !dualMd || !dualCode) return;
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
    });
  });

  // Context C(u) char counter, progress bar, prompt starter chips & draft adopt
  const ctxTextarea = document.getElementById('citizen-context-input');
  const ctxCounter = document.getElementById('citizen-context-counter');
  const ctxProgress = document.getElementById('citizen-context-progress');
  if (ctxTextarea && ctxCounter) {
    const maxLen = Number(ctxTextarea.getAttribute('maxlength') || 2000);
    const updateCount = () => {
      const len = ctxTextarea.value.length;
      ctxCounter.textContent = len + ' / ' + maxLen;
      if (ctxProgress) ctxProgress.value = len;
    };
    updateCount();
    ctxTextarea.addEventListener('input', updateCount);
  }
  document.querySelectorAll('.prompt-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      if (!ctxTextarea) return;
      const snippet = (chip.getAttribute('data-insert') || '').replace(/\\\\n/g, '\\n');
      if (!snippet) return;
      const cur = ctxTextarea.value;
      const sep = cur.length > 0 && !cur.endsWith('\\n') ? '\\n\\n' : '';
      ctxTextarea.value = (cur + sep + snippet).slice(0, Number(ctxTextarea.getAttribute('maxlength') || 2000));
      ctxTextarea.dispatchEvent(new Event('input'));
      ctxTextarea.focus();
      ctxTextarea.selectionStart = ctxTextarea.selectionEnd = ctxTextarea.value.length;
    });
  });
  const adoptBtn = document.getElementById('adopt-auto-draft');
  const draftSource = document.getElementById('auto-draft-raw');
  if (adoptBtn && draftSource && ctxTextarea) {
    adoptBtn.addEventListener('click', () => {
      ctxTextarea.value = draftSource.textContent || '';
      ctxTextarea.dispatchEvent(new Event('input'));
      ctxTextarea.focus();
    });
  }

  // Auto-poll /api/my-context when redirected to /context?auto=1 (with timeout notice)
  const ctxForm = document.getElementById('citizen-context-form');
  const pageGuildId = document.body.getAttribute('data-guild-id') || '';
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
      } catch {
        // Ignore transient network errors while polling
      }
    }, 3000);
  }

  // Auto-poll /api/my-cases when redirected to /court?appealed=1 (with timeout notice)
  const courtPanel = document.getElementById('court-cases-panel');
  if (
    courtPanel &&
    pageGuildId &&
    (new URLSearchParams(window.location.search).get('appealed') === '1' ||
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
      } catch {
        // Ignore transient network errors while polling
      }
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
  const guildId = document.body.getAttribute('data-guild-id') || '';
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

  if (verifyBtn && verifyBanner && verifyStatusText && guildId) {
    verifyBtn.addEventListener('click', async () => {
      verifyStatusText.textContent = 'SHA-256 を検証中...';
      verifyBanner.className = 'surface verify-card';
      try {
        const blocks = [];
        let afterSeq = 0;
        let truncated = false;
        for (let page = 0; page < 200; page += 1) {
          const res = await fetch('/' + encodeURIComponent(guildId) + '/api/audit-chain?afterSeq=' + afterSeq);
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
          expectedPrev = b.entryHash;
          prevSeq = b.seq;
        }
        if (brokenAt) {
          verifyBanner.className = 'surface verify-card fail';
          verifyStatusText.textContent = '整合性エラー: seq #' + brokenAt.seq + ' (' + brokenAt.reason + ')';
        } else if (skippedSeqs > 0 || truncated) {
          verifyBanner.className = 'surface verify-card warn';
          verifyStatusText.textContent =
            '取得できたブロックの SHA-256 は一致しましたが、未連続ブロックがあります（' + blocks.length + '件 / #' + blocks[0].seq + '〜#' + prevSeq + '・未連続 ' + skippedSeqs + '件' + (truncated ? '・上限到達' : '') + '）';
        } else {
          verifyBanner.className = 'surface verify-card ok';
          verifyStatusText.textContent = '完全検証一致: #1〜#' + prevSeq + ' の全 ' + blocks.length + ' ブロック改ざんなし（最新 ' + expectedPrev.slice(0, 12) + '…）';
        }
      } catch (err) {
        verifyBanner.className = 'surface verify-card fail';
        verifyStatusText.textContent = '検証エラー: ' + String(err);
      }
    });
  }
})();
`;
