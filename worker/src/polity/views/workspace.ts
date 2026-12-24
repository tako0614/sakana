import { esc, formatJst, renderSafeMarkdown, renderSafeMarkdownWithToc } from '../security.ts';
import {
  docKindLabel,
  renderUnifiedTreeHtml,
  tierPill,
  wrapUnifiedWorkspace,
  type AuditRow,
  type ChronicleRow,
  type CodeFileRow,
  type ExecutiveRunRow,
  type WorkspaceTreeData,
} from './shared.ts';

/**
 * Tab 1 Workspace Views (`worker/src/polity/views/workspace.ts`):
 * Code Blob Explorer, Chronicle Whitepaper, Audit Chain, and 国会記録 (`/records`).
 */

export function renderCodeBlobView(input: {
  readonly guildId: string;
  readonly tree: WorkspaceTreeData;
  readonly selectedFile: CodeFileRow | null;
  readonly pairedLawMd: string | null;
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
        ${hasDual ? `<div id="dual-md" class="dual-md prose hidden">${renderSafeMarkdown(input.pairedLawMd!)}</div>` : ''}
        <div id="dual-code" class="code-scroll">
          ${isMd ? `<div class="prose md-pad">${renderSafeMarkdown(f.content)}</div>` : `<table class="code-table"><tbody>${codeRows}</tbody></table>`}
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
  const rendered = renderSafeMarkdownWithToc(cleanedMd);

  const tocHtml =
    rendered.headings.length > 0
      ? `<div class="side-group"><div class="side-label">目次</div><ul class="toc-list">${rendered.headings
          .map((h) => `<li><a class="toc-link${h.level === 3 ? ' toc-link-sub' : ''}" href="#${esc(h.id)}">${esc(h.text)}</a></li>`)
          .join('')}</ul></div>`
      : undefined;

  const mainHtml = `
    <div class="crumb-bar">
      <div class="crumb-path"><a href="${base}">Sakana</a><span>/</span><span class="mono">chronicle</span><span>/</span><span class="crumb-current">${esc(doc.title)}</span></div>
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
              <td class="mono">#${b.seq}</td>
              <td><code>${esc(b.event_type)}</code></td>
              <td class="muted num">${formatJst(b.created_at_ms)}</td>
              <td class="mono muted">${b.new_commit ? `${esc((b.old_commit || '—').slice(0, 7))} → ${esc(b.new_commit.slice(0, 7))}` : '—'}</td>
              <td class="mono">${esc(b.entry_hash.slice(0, 16))}…</td>
            </tr>`,
          )
          .join('')
      : '<tr><td colspan="5" class="muted">監査記録はまだありません。</td></tr>';

  const mainHtml = `
    <div class="crumb-bar">
      <div class="crumb-path"><a href="${base}">Sakana</a><span>/</span><span class="crumb-current mono">audit</span></div>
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
        <thead><tr><th>Seq</th><th>イベント</th><th>日時</th><th>コミット</th><th>SHA-256</th></tr></thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>
  `;

  return wrapUnifiedWorkspace({ treeHtml: renderUnifiedTreeHtml(input.guildId, input.tree, { kind: 'audit' }), mainHtml });
}

export function renderRecordsWorkspaceView(input: {
  readonly guildId: string;
  readonly tree: WorkspaceTreeData;
  readonly executiveRuns: readonly ExecutiveRunRow[];
  readonly isObserver: boolean;
  readonly vetoed?: boolean;
}): string {
  const base = `/${esc(input.guildId)}`;
  const listHtml =
    input.executiveRuns.length > 0
      ? `<div class="surface list-surface">
          ${input.executiveRuns
            .map((run) => {
              const actions = JSON.parse(run.actions_json || '[]') as Array<{
                tool?: string;
                target?: string;
                ok?: boolean;
                detail?: string;
                undo?: unknown;
                reverted?: boolean;
              }>;
              const proposalIds = new Set<string>();
              if (run.initiated_proposal_id) proposalIds.add(run.initiated_proposal_id);
              for (const a of actions) {
                if (a.tool === 'legislate_amendment' && typeof a.target === 'string' && a.target.trim()) {
                  proposalIds.add(a.target.trim());
                }
              }
              const proposalLinksHtml =
                proposalIds.size > 0
                  ? `<div class="mt-xs btn-row">${[...proposalIds]
                      .map((pid, idx) => `<a class="quiet-link" href="${base}/changes/${esc(pid)}">起草された改正案${proposalIds.size > 1 ? ` #${idx + 1}` : ''}を見る →</a>`)
                      .join('')}</div>`
                  : '';
              const vetoTally = JSON.parse(run.veto_tally_json || '{"approve":0,"reject":0}') as { approve?: number; reject?: number };
              const hasReversible = actions.some((a) => Boolean(a.undo));
              const isReverted = run.status === 'vetoed_reverted';
              const statusBadge = isReverted
                ? '<span class="pill pill-warn">拒否・取消済み</span>'
                : run.status === 'failed'
                  ? '<span class="pill pill-danger">エラー</span>'
                  : run.status === 'running'
                    ? '<span class="pill pill-accent">実行中</span>'
                    : '<span class="pill pill-ok">完了</span>';
              const renderActionLi = (a: (typeof actions)[number]) =>
                `<li><code>${esc(a.tool)}</code> ${a.reverted ? '<span class="muted">[取消済]</span> ' : ''}${esc(a.detail ?? '')}</li>`;
              const actionsHtml =
                actions.length > 0
                  ? `<ul class="exec-actions">${actions.slice(0, 6).map(renderActionLi).join('')}</ul>${
                      actions.length > 6
                        ? `<details class="mt-xs"><summary class="faint">ほか ${actions.length - 6} 件の措置を表示</summary><ul class="exec-actions mt-xs">${actions.slice(6).map(renderActionLi).join('')}</ul></details>`
                        : ''
                    }`
                  : '';
              const vetoFormHtml =
                input.isObserver && hasReversible && !isReverted
                  ? `<form method="POST" action="${base}/executive/${esc(run.run_id)}/veto" class="btn-row mt-sm">
                      <button type="submit" name="choice" value="approve" class="btn btn-secondary btn-sm">維持 (+${vetoTally.approve ?? 0})</button>
                      <button type="submit" name="choice" value="veto" class="btn btn-danger btn-sm">拒否・取消 (-${vetoTally.reject ?? 0})</button>
                    </form>`
                  : hasReversible
                    ? `<div class="faint mt-xs num">Observer拒否権: 維持 ${vetoTally.approve ?? 0} / 拒否 ${vetoTally.reject ?? 0}</div>`
                    : '';

              return `<div class="exec-run-row">
                <div class="prop-top">
                  <div><code class="mono">${esc(run.trigger_id)}</code><span class="muted ml-xs">${esc(run.trigger_reason)}</span></div>
                  <div class="repo-meta">${statusBadge}<span class="faint num">${formatJst(run.started_at_ms)}</span></div>
                </div>
                <div class="prop-summary">${esc(run.summary)}</div>
                ${actionsHtml}
                ${proposalLinksHtml}
                ${vetoFormHtml}
              </div>`;
            })
            .join('')}
        </div>`
      : '<div class="surface surface-pad muted">まだ定期統治サイクルの記録はありません。</div>';

  const mainHtml = `
    <div class="crumb-bar">
      <div class="crumb-path"><a href="${base}">Sakana</a><span>/</span><span class="crumb-current">国会記録</span></div>
      <div class="repo-meta"><span class="faint num">全 ${input.executiveRuns.length} 件</span></div>
    </div>
    <div class="surface verify-card">
      <div>
        <div class="verify-title">国会記録</div>
        <p class="muted mt-xs">定期統治サイクルの調査・実施履歴です。コード改正案・投票は「改正」タブに分離されています。</p>
      </div>
    </div>
    ${input.vetoed ? '<div class="notice ok mt-md">Observer 拒否権の意思表示を記録しました。ホストへ同期後、反対が賛成を上回ると自動的に取り消されます。</div>' : ''}
    <div class="mt-md">${listHtml}</div>
  `;

  return wrapUnifiedWorkspace({ treeHtml: renderUnifiedTreeHtml(input.guildId, input.tree, { kind: 'records' }), mainHtml });
}
