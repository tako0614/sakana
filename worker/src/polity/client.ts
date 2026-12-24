/**
 * Minimal CSP-strict client script served at `/assets/polity.js`.
 * Light-first theme toggle, safe TS syntax highlighting, Dual View toggle,
 * Context editor progress & prompt chips, Whitepaper TOC scrollspy, and Web Crypto SHA-256 verifier.
 */
export const POLITY_CLIENT_JS = `(() => {
  'use strict';

  // Light-first default: only activate dark theme when explicitly chosen
  const root = document.documentElement;
  const savedTheme = localStorage.getItem('polity-theme');
  if (savedTheme === 'dark') {
    root.setAttribute('data-theme', 'dark');
  }
  const isDarkNow = () => root.getAttribute('data-theme') === 'dark';
  const themeBtn = document.getElementById('theme-toggle');
  if (themeBtn) {
    const syncLabel = () => { themeBtn.textContent = isDarkNow() ? 'ライト表示' : 'ダーク表示'; };
    syncLabel();
    themeBtn.addEventListener('click', () => {
      const next = isDarkNow() ? 'light' : 'dark';
      if (next === 'dark') root.setAttribute('data-theme', 'dark');
      else root.removeAttribute('data-theme');
      localStorage.setItem('polity-theme', next);
      syncLabel();
    });
  }

  // Safe DOM TypeScript syntax highlighting (handles /* ... */ block comments cleanly)
  const KEYWORDS = new Set([
    'import', 'export', 'from', 'const', 'let', 'var', 'function', 'async', 'await',
    'return', 'if', 'else', 'for', 'of', 'in', 'while', 'switch', 'case', 'break',
    'continue', 'try', 'catch', 'finally', 'throw', 'new', 'typeof', 'instanceof',
    'interface', 'type', 'readonly', 'class', 'extends', 'implements', 'private',
    'public', 'true', 'false', 'null', 'undefined', 'as', 'default', 'void'
  ]);
  const TOKEN_RE = /(\\/\\/.*$|\\/\\*[\\s\\S]*?\\*\\/|'(?:\\\\.|[^'\\\\])*'|"(?:\\\\.|[^"\\\\])*"|\`(?:\\\\.|[^\`\\\\])*\`|\\b\\d[\\d_.]*\\b|\\b[A-Za-z_$][A-Za-z0-9_$]*\\b)/g;

  let inBlockComment = false;
  document.querySelectorAll('td.lc[data-lang="ts"]').forEach((cell) => {
    const raw = cell.textContent || '';
    cell.textContent = '';
    if (inBlockComment) {
      const endIdx = raw.indexOf('*/');
      if (endIdx === -1) {
        const span = document.createElement('span');
        span.className = 'tok-com';
        span.textContent = raw;
        cell.appendChild(span);
        return;
      }
      const span = document.createElement('span');
      span.className = 'tok-com';
      span.textContent = raw.slice(0, endIdx + 2);
      cell.appendChild(span);
      inBlockComment = false;
      const rest = raw.slice(endIdx + 2);
      if (rest) cell.appendChild(document.createTextNode(rest));
      return;
    }
    const blockStart = raw.indexOf('/*');
    const lineComment = raw.indexOf('//');
    if (blockStart !== -1 && (lineComment === -1 || blockStart < lineComment) && raw.indexOf('*/', blockStart + 2) === -1) {
      if (blockStart > 0) cell.appendChild(document.createTextNode(raw.slice(0, blockStart)));
      const span = document.createElement('span');
      span.className = 'tok-com';
      span.textContent = raw.slice(blockStart);
      cell.appendChild(span);
      inBlockComment = true;
      return;
    }
    let lastIdx = 0;
    TOKEN_RE.lastIndex = 0;
    let m;
    while ((m = TOKEN_RE.exec(raw)) !== null) {
      if (m.index > lastIdx) cell.appendChild(document.createTextNode(raw.slice(lastIdx, m.index)));
      const tok = m[0];
      const span = document.createElement('span');
      if (tok.startsWith('//') || tok.startsWith('/*')) span.className = 'tok-com';
      else if (tok.startsWith("'") || tok.startsWith('"') || tok.startsWith('\`')) span.className = 'tok-str';
      else if (/^\\d/.test(tok)) span.className = 'tok-num';
      else if (KEYWORDS.has(tok)) span.className = 'tok-kw';
      else if (/^[A-Z]/.test(tok)) span.className = 'tok-type';
      span.textContent = tok;
      cell.appendChild(span);
      lastIdx = m.index + tok.length;
    }
    if (lastIdx < raw.length) cell.appendChild(document.createTextNode(raw.slice(lastIdx)));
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

  // Context C(u) char counter, progress bar, prompt starter chips & auto-draft copy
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
        const res = await fetch('/' + encodeURIComponent(guildId) + '/api/audit-chain');
        const data = await res.json();
        const blocks = data.blocks || [];
        if (blocks.length === 0) {
          verifyBanner.className = 'surface verify-card ok';
          verifyStatusText.textContent = '監査チェーンは空です（異常なし）。';
          return;
        }
        const GENESIS = '0'.repeat(64);
        let expectedPrev = blocks[0].seq === 1 ? GENESIS : blocks[0].prevHash;
        let prevSeq = blocks[0].seq - 1;
        let brokenAt = null;
        for (const b of blocks) {
          if (b.seq === prevSeq + 1 && b.prevHash !== expectedPrev) {
            brokenAt = { seq: b.seq, reason: 'prevHash 不一致' };
            break;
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
        } else {
          verifyBanner.className = 'surface verify-card ok';
          verifyStatusText.textContent = '検証一致: 全 ' + blocks.length + ' ブロック改ざんなし（最新 ' + expectedPrev.slice(0, 12) + '…）';
        }
      } catch (err) {
        verifyBanner.className = 'surface verify-card fail';
        verifyStatusText.textContent = '検証エラー: ' + String(err);
      }
    });
  }
})();
`;
