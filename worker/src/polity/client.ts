/**
 * Minimal CSP-strict client script served at `/assets/polity.js`.
 * Theme toggle, safe TS syntax highlighting, Dual View toggle, char counter, SHA-256 audit verifier.
 */
export const POLITY_CLIENT_JS = `(() => {
  'use strict';

  const root = document.documentElement;
  const savedTheme = localStorage.getItem('polity-theme');
  const systemDark = () => Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  if (savedTheme === 'light' || savedTheme === 'dark') {
    root.setAttribute('data-theme', savedTheme);
  }
  const isDarkNow = () => {
    const attr = root.getAttribute('data-theme');
    return attr ? attr === 'dark' : systemDark();
  };
  const themeBtn = document.getElementById('theme-toggle');
  if (themeBtn) {
    const syncLabel = () => { themeBtn.textContent = isDarkNow() ? 'Light' : 'Dark'; };
    syncLabel();
    themeBtn.addEventListener('click', () => {
      const next = isDarkNow() ? 'light' : 'dark';
      root.setAttribute('data-theme', next);
      localStorage.setItem('polity-theme', next);
      syncLabel();
    });
  }

  // Safe DOM TypeScript syntax highlighting
  const KEYWORDS = new Set([
    'import', 'export', 'from', 'const', 'let', 'var', 'function', 'async', 'await',
    'return', 'if', 'else', 'for', 'of', 'in', 'while', 'switch', 'case', 'break',
    'continue', 'try', 'catch', 'finally', 'throw', 'new', 'typeof', 'instanceof',
    'interface', 'type', 'readonly', 'class', 'extends', 'implements', 'private',
    'public', 'true', 'false', 'null', 'undefined', 'as', 'default', 'void'
  ]);
  const TOKEN_RE = /(\\/\\/.*$|'(?:\\\\.|[^'\\\\])*'|"(?:\\\\.|[^"\\\\])*"|\`(?:\\\\.|[^\`\\\\])*\`|\\b\\d[\\d_.]*\\b|\\b[A-Za-z_$][A-Za-z0-9_$]*\\b)/g;

  document.querySelectorAll('td.lc[data-lang="ts"]').forEach((cell) => {
    const raw = cell.textContent || '';
    cell.textContent = '';
    let lastIdx = 0;
    TOKEN_RE.lastIndex = 0;
    let m;
    while ((m = TOKEN_RE.exec(raw)) !== null) {
      if (m.index > lastIdx) cell.appendChild(document.createTextNode(raw.slice(lastIdx, m.index)));
      const tok = m[0];
      const span = document.createElement('span');
      if (tok.startsWith('//')) span.className = 'tok-com';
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

  // Dual View toggle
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

  // Context C(u) char counter & auto-draft copy
  const ctxTextarea = document.getElementById('citizen-context-input');
  const ctxCounter = document.getElementById('citizen-context-counter');
  if (ctxTextarea && ctxCounter) {
    const maxLen = Number(ctxTextarea.getAttribute('maxlength') || 2000);
    const updateCount = () => { ctxCounter.textContent = ctxTextarea.value.length + ' / ' + maxLen; };
    updateCount();
    ctxTextarea.addEventListener('input', updateCount);
  }
  const adoptBtn = document.getElementById('adopt-auto-draft');
  const draftSource = document.getElementById('auto-draft-raw');
  if (adoptBtn && draftSource && ctxTextarea) {
    adoptBtn.addEventListener('click', () => {
      ctxTextarea.value = draftSource.textContent || '';
      ctxTextarea.dispatchEvent(new Event('input'));
      ctxTextarea.focus();
    });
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
      verifyBanner.className = 'verify-row';
      try {
        const res = await fetch('/' + encodeURIComponent(guildId) + '/api/audit-chain');
        const data = await res.json();
        const blocks = data.blocks || [];
        if (blocks.length === 0) {
          verifyBanner.className = 'verify-row ok';
          verifyStatusText.textContent = '監査チェーンは空です（異常なし）。';
          return;
        }
        const GENESIS = '0'.repeat(64);
        let expectedPrev = blocks[0].seq === 1 ? GENESIS : blocks[0].prevHash;
        let brokenAt = null;
        for (const b of blocks) {
          if (b.prevHash !== expectedPrev) { brokenAt = { seq: b.seq, reason: 'prevHash 不一致' }; break; }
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
        }
        if (brokenAt) {
          verifyBanner.className = 'verify-row fail';
          verifyStatusText.textContent = '整合性エラー: seq #' + brokenAt.seq + ' (' + brokenAt.reason + ')';
        } else {
          verifyBanner.className = 'verify-row ok';
          verifyStatusText.textContent = '検証一致: 全 ' + blocks.length + ' ブロック改ざんなし（最新 ' + expectedPrev.slice(0, 12) + '…）';
        }
      } catch (err) {
        verifyBanner.className = 'verify-row fail';
        verifyStatusText.textContent = '検証エラー: ' + String(err);
      }
    });
  }
})();
`;
