import { esc, formatJst, renderSafeMarkdown, renderSafeMarkdownWithToc, safeJsonParse } from '../security.ts';
import {
  auditEventLabel,
  docKindLabel,
  renderUnifiedTreeHtml,
  ruleNameLabel,
  tierPill,
  wrapUnifiedWorkspace,
  type AuditRow,
  type ChronicleRow,
  type CodeFileRow,
  type WorkspaceTreeData,
} from './shared.ts';

/**
 * Tab 1 Workspace Views (`worker/src/polity/views/workspace.ts`):
 * Code Blob Explorer, Chronicle Whitepaper, and Audit Chain.
 */

function summarizeAuditPayload(b: AuditRow): string {
  const p = safeJsonParse<Record<string, unknown>>(b.payload_json, {});
  const parts: string[] = [];
  if (typeof p.title === 'string' && p.title.trim()) parts.push(p.title.trim().slice(0, 60));
  if (typeof p.subject === 'string' && p.subject.trim()) parts.push(p.subject.trim().slice(0, 60));
  if (typeof p.ruleId === 'string' && p.ruleId.trim()) parts.push(ruleNameLabel(p.ruleId));
  if (typeof p.domain === 'string' && p.domain.trim()) parts.push(p.domain.trim());
  if (typeof p.tagName === 'string' && p.tagName.trim()) parts.push(`判決: ${p.tagName.trim()}`);
  if (typeof p.version === 'string' && p.version.trim()) parts.push(p.version.trim());
  if (typeof p.summary === 'string' && p.summary.trim() && parts.length === 0) parts.push(p.summary.trim().slice(0, 72));
  if (typeof p.reason === 'string' && p.reason.trim() && parts.length === 0) parts.push(p.reason.trim().slice(0, 72));
  if (b.new_commit) {
    parts.push(`${(b.old_commit || '—').slice(0, 7)} → ${b.new_commit.slice(0, 7)}`);
  }
  return parts.join(' · ') || '—';
}

export function renderCodeBlobView(input: {
  readonly guildId: string;
  readonly tree: WorkspaceTreeData;
  readonly selectedFile: CodeFileRow | null;
  readonly pairedLawMd: string | null;
  readonly pairedLawDir?: string;
}): string {
  const base = `/${esc(input.guildId)}`;
  if (!input.selectedFile) {
    return wrapUnifiedWorkspace({
      treeHtml: renderUnifiedTreeHtml(input.guildId, input.tree, { kind: 'blob', path: '' }),
      mainHtml: '<div class="surface surface-pad muted">稼働コードの同期待機中です。</div>',
    });
  }
  const f = input.selectedFile;
  const isMd = f.path.endsWith('.md');
  const fileDir = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : '';
  const lang = isMd ? 'md' : 'ts';
  const lines = f.content.split('\n');
  const codeRows = lines
    .map((line, i) => `<tr><td class="ln" id="L${i + 1}">${i + 1}</td><td class="lc" data-lang="${lang}">${esc(line)}</td></tr>`)
    .join('');

  const hasDual = Boolean(input.pairedLawMd && !isMd);
  const dualTabsHtml = hasDual
    ? `<div class="dual-tabs" role="tablist">
        <button type="button" class="dual-tab active" data-dual="code">コード</button>
        <button type="button" class="dual-tab" data-dual="split">並列</button>
        <button type="button" class="dual-tab" data-dual="md">解説</button>
      </div>`
    : '';

  const segs = f.path.split('/');
  const crumbHtml = segs
    .map((seg, i) => (i === segs.length - 1 ? `<span class="crumb-current mono">${esc(seg)}</span>` : `<span class="mono">${esc(seg)}</span><span>/</span>`))
    .join('');

  const mainHtml = `
    <div class="crumb-bar">
      <div class="crumb-path"><a href="${base}">Sakana</a><span>/</span>${crumbHtml}</div>
      <div class="repo-meta">${tierPill(f.tier)}<span class="faint mono num">${lines.length}行</span><span class="faint mono" title="SHA-256">${esc(f.sha256.slice(0, 10))}</span></div>
    </div>
    <div class="surface code-shell">
      <div class="code-bar"><div class="mono">${esc(f.path)}</div>${dualTabsHtml}</div>
      <div id="dual-pane" class="dual-pane">
        ${
          hasDual
            ? `<div id="dual-md" class="dual-md prose hidden">${renderSafeMarkdown(input.pairedLawMd!, {
                guildId: input.guildId,
                baseDir: input.pairedLawDir ?? fileDir,
              })}</div>`
            : ''
        }
        <div id="dual-code" class="code-scroll">
          ${
            isMd
              ? `<div class="prose md-pad">${renderSafeMarkdown(f.content, { guildId: input.guildId, baseDir: fileDir })}</div>`
              : `<table class="code-table"><tbody>${codeRows}</tbody></table>`
          }
        </div>
      </div>
    </div>
  `;

  return wrapUnifiedWorkspace({ treeHtml: renderUnifiedTreeHtml(input.guildId, input.tree, { kind: 'blob', path: f.path }), mainHtml });
}

export function renderChronicleWorkspaceView(input: {
  readonly guildId: string;
  readonly tree: WorkspaceTreeData;
  readonly selectedDoc: ChronicleRow | null;
}): string {
  const base = `/${esc(input.guildId)}`;
  if (!input.selectedDoc) {
    return wrapUnifiedWorkspace({
      treeHtml: renderUnifiedTreeHtml(input.guildId, input.tree, { kind: 'chronicle', docKey: '' }),
      mainHtml: `
        <div class="surface empty-card">
          <div class="empty-title">白書は現在準備中です</div>
          <p class="empty-body">公開ログからの初回編纂が完了すると、ここに現況白書と時代史が掲載されます。</p>
        </div>`,
    });
  }

  const doc = input.selectedDoc;
  const cleanedMd = doc.content_md.replace(/^\s*#\s+([^\n]+)\n+/, (full, h1) => (String(h1).trim() === doc.title.trim() ? '' : full));
  const rendered = renderSafeMarkdownWithToc(cleanedMd, { guildId: input.guildId });

  const tocHtml =
    rendered.headings.length > 0
      ? `<div class="side-group"><div class="side-label">目次</div><ul class="toc-list">${rendered.headings
          .map((h) => `<li><a class="toc-link${h.level === 3 ? ' toc-link-sub' : ''}" href="#${esc(h.id)}">${esc(h.text)}</a></li>`)
          .join('')}</ul></div>`
      : undefined;

  const mainHtml = `
    <div class="crumb-bar">
      <div class="crumb-path"><a href="${base}">Sakana</a><span>/</span><span>白書・歴史</span><span>/</span><span class="crumb-current">${esc(doc.title)}</span></div>
    </div>
    <article class="surface article-paper">
      <div class="article-meta"><span class="pill">${esc(docKindLabel(doc.kind))}</span><span class="faint mono">v${doc.version}</span><span class="faint">${formatJst(doc.updated_at_ms)}</span></div>
      <h1>${esc(doc.title)}</h1>
      <div class="prose">${rendered.html}</div>
    </article>
  `;

  return wrapUnifiedWorkspace({ treeHtml: renderUnifiedTreeHtml(input.guildId, input.tree, { kind: 'chronicle', docKey: doc.doc_key }), mainHtml, tocHtml });
}

export function renderAuditWorkspaceView(input: {
  readonly guildId: string;
  readonly tree: WorkspaceTreeData;
  readonly auditBlocks: readonly AuditRow[];
}): string {
  const base = `/${esc(input.guildId)}`;
  const rowsHtml =
    input.auditBlocks.length > 0
      ? input.auditBlocks
          .map(
            (b) => `<tr>
              <td class="mono num">#${b.seq}</td>
              <td><span class="audit-ev">${esc(auditEventLabel(b.event_type))}</span></td>
              <td class="muted">${esc(summarizeAuditPayload(b))}</td>
              <td class="muted num">${formatJst(b.created_at_ms)}</td>
              <td class="mono faint" title="${esc(b.entry_hash)}">${esc(b.entry_hash.slice(0, 12))}…</td>
            </tr>`,
          )
          .join('')
      : '<tr><td colspan="5" class="muted">監査記録はまだありません。</td></tr>';

  const mainHtml = `
    <div class="crumb-bar">
      <div class="crumb-path"><a href="${base}">Sakana</a><span>/</span><span class="crumb-current">監査ログ</span></div>
    </div>
    <div id="verify-banner" class="surface verify-card">
      <div>
        <div id="verify-status-text" class="verify-title">SHA-256 監査ハッシュ連鎖をブラウザで検証できます</div>
        <p class="muted mt-xs">Web Crypto API を使い、サーバーに依存せず全ブロックの整合性を再計算します。</p>
      </div>
      <button type="button" id="verify-chain-btn" class="btn btn-sm">SHA-256 を検証</button>
    </div>
    <div class="surface table-wrap mt-md">
      <table class="data-table">
        <thead><tr><th>Seq</th><th>イベント</th><th>概要</th><th>日時</th><th>SHA-256</th></tr></thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>
  `;

  return wrapUnifiedWorkspace({ treeHtml: renderUnifiedTreeHtml(input.guildId, input.tree, { kind: 'audit' }), mainHtml });
}
