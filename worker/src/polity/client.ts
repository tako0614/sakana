/**
 * Minimal, zero-dependency, CSP-strict client-side script served at `/assets/polity.js`.
 * Powers:
 *  - Dark / Light theme persistence
 *  - Cmd+K / `/` instant search across Constitution, Rules, 2B Code, Proposals & Chronicle
 *  - Safe DOM-based TypeScript syntax highlighting (zero innerHTML injection)
 *  - Dual View tabs (Code / LAW.md / Split)
 *  - Live Context C(u) char counter & auto-draft adopt button
 *  - Live deadline countdown badges
 *  - Client-side Zero-Trust Web Crypto SHA-256 Audit Chain verification!
 */
export const POLITY_CLIENT_JS = `(() => {
  'use strict';

  // 1. Theme Switcher
  const root = document.documentElement;
  const savedTheme = localStorage.getItem('polity-theme');
  if (savedTheme === 'light' || savedTheme === 'dark') {
    root.setAttribute('data-theme', savedTheme);
  } else if (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches) {
    root.setAttribute('data-theme', 'light');
  }
  const themeBtn = document.getElementById('theme-toggle');
  if (themeBtn) {
    const syncLabel = () => {
      const isLight = root.getAttribute('data-theme') === 'light';
      themeBtn.textContent = isLight ? '🌙 Dark' : '☀️ Light';
    };
    syncLabel();
    themeBtn.addEventListener('click', () => {
      const next = root.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
      root.setAttribute('data-theme', next);
      localStorage.setItem('polity-theme', next);
      syncLabel();
    });
  }

  // 2. Cmd+K / '/' Instant Search Modal
  const modal = document.getElementById('search-modal');
  const openSearchBtn = document.getElementById('open-search');
  const searchInput = document.getElementById('search-input');
  const searchResults = document.getElementById('search-results');
  const guildId = document.body.getAttribute('data-guild-id') || '';
  let searchTimer = null;

  const closeModal = () => modal && modal.classList.remove('open');
  const openModal = () => {
    if (!modal) return;
    modal.classList.add('open');
    if (searchInput) {
      searchInput.focus();
      searchInput.select();
    }
  };
  if (openSearchBtn) openSearchBtn.addEventListener('click', openModal);
  if (modal) {
    modal.addEventListener('click', (e) => { if (e.target === modal) closeModal(); });
  }
  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      openModal();
    } else if (e.key === '/' && document.activeElement && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)) {
      e.preventDefault();
      openModal();
    } else if (e.key === 'Escape') {
      closeModal();
    }
  });

  const renderSearchHits = (hits) => {
    if (!searchResults) return;
    searchResults.textContent = '';
    if (!hits || hits.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'muted';
      empty.style.padding = '14px';
      empty.textContent = '該当する憲法・ルール・法コード・議案・歴史文書はありません。';
      searchResults.appendChild(empty);
      return;
    }
    for (const hit of hits) {
      const a = document.createElement('a');
      a.className = 'search-hit';
      a.href = hit.url;
      const t = document.createElement('div');
      t.className = 'search-hit-title';
      const badge = document.createElement('span');
      badge.className = 'badge';
      badge.textContent = hit.kind;
      const titleSpan = document.createElement('span');
      titleSpan.textContent = hit.title;
      t.appendChild(badge);
      t.appendChild(titleSpan);
      const sn = document.createElement('div');
      sn.className = 'search-hit-snip';
      sn.textContent = hit.snippet || '';
      a.appendChild(t);
      a.appendChild(sn);
      searchResults.appendChild(a);
    }
  };

  if (searchInput && guildId) {
    searchInput.addEventListener('input', () => {
      clearTimeout(searchTimer);
      const q = searchInput.value.trim();
      if (!q) {
        if (searchResults) searchResults.textContent = '';
        return;
      }
      searchTimer = setTimeout(async () => {
        try {
          const res = await fetch('/' + encodeURIComponent(guildId) + '/api/search?q=' + encodeURIComponent(q));
          if (!res.ok) return;
          const data = await res.json();
          renderSearchHits(data.hits || []);
        } catch {
          // ignore network hiccup
        }
      }, 160);
    });
  }

  // 3. Safe DOM-based TypeScript Syntax Highlighter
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
      if (m.index > lastIdx) {
        cell.appendChild(document.createTextNode(raw.slice(lastIdx, m.index)));
      }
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
    if (lastIdx < raw.length) {
      cell.appendChild(document.createTextNode(raw.slice(lastIdx)));
    }
  });

  // 4. Dual View Switcher (Code / LAW.md / Split)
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

  // 5. Context C(u) Live Character Counter & Adopt Auto-Draft
  const ctxTextarea = document.getElementById('citizen-context-input');
  const ctxCounter = document.getElementById('citizen-context-counter');
  if (ctxTextarea && ctxCounter) {
    const maxLen = Number(ctxTextarea.getAttribute('maxlength') || 2000);
    const updateCount = () => {
      ctxCounter.textContent = ctxTextarea.value.length + ' / ' + maxLen + ' 文字';
    };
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

  // 6. Live Deadline Countdown Timers
  const tickCountdowns = () => {
    const now = Date.now();
    document.querySelectorAll('[data-deadline-ms]').forEach((el) => {
      const target = Number(el.getAttribute('data-deadline-ms') || 0);
      if (!target) return;
      const diff = target - now;
      if (diff <= 0) {
        el.textContent = '投票窓終了（集計待機）';
        return;
      }
      const totalSec = Math.floor(diff / 1000);
      const h = Math.floor(totalSec / 3600);
      const m = Math.floor((totalSec % 3600) / 60);
      const s = totalSec % 60;
      el.textContent = '残り ' + h + '時間 ' + String(m).padStart(2, '0') + '分 ' + String(s).padStart(2, '0') + '秒';
    });
  };
  tickCountdowns();
  if (document.querySelector('[data-deadline-ms]')) {
    setInterval(tickCountdowns, 1000);
  }

  // 7. Client-Side Zero-Trust Web Crypto SHA-256 Audit Chain Verifier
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

  const runClientVerify = async () => {
    if (!guildId || !verifyStatusText || !verifyBanner) return;
    verifyStatusText.textContent = 'Web Crypto API (SHA-256) でハッシュ連鎖を再計算中...';
    verifyBanner.className = 'verify-banner';
    try {
      const res = await fetch('/' + encodeURIComponent(guildId) + '/api/audit-chain');
      const data = await res.json();
      const blocks = data.blocks || [];
      if (blocks.length === 0) {
        verifyBanner.className = 'verify-banner ok';
        verifyStatusText.textContent = '監査チェーンは空です（初期状態）。';
        return;
      }
      const GENESIS = '0'.repeat(64);
      let expectedPrev = blocks[0].seq === 1 ? GENESIS : blocks[0].prevHash;
      let brokenAt = null;
      for (const b of blocks) {
        if (b.prevHash !== expectedPrev) {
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
        const computed = await sha256Hex(preimage);
        if (computed !== b.entryHash) {
          brokenAt = { seq: b.seq, reason: 'entryHash 再計算不一致' };
          break;
        }
        expectedPrev = b.entryHash;
      }
      if (brokenAt) {
        verifyBanner.className = 'verify-banner fail';
        verifyStatusText.textContent = '⚠️ 整合性エラー検出: seq #' + brokenAt.seq + ' (' + brokenAt.reason + ')';
      } else {
        verifyBanner.className = 'verify-banner ok';
        verifyStatusText.textContent = '✓ クライアント側 SHA-256 検証完了：全 ' + blocks.length + ' ブロック改ざんゼロを確認（最新ハッシュ ' + expectedPrev.slice(0, 14) + '…）';
      }
    } catch (err) {
      verifyBanner.className = 'verify-banner fail';
      verifyStatusText.textContent = '検証エラー: ' + String(err);
    }
  };
  if (verifyBtn) {
    verifyBtn.addEventListener('click', runClientVerify);
  }
})();
`;
