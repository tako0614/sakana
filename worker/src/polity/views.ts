import type { Session } from '../wiki/types.ts';
import { esc, formatJst, renderSafeMarkdown, renderSafeMarkdownWithToc } from './security.ts';

export interface CharterMeta {
  readonly version: string;
  readonly activeCommit?: string;
  readonly canonicalLawModel?: { readonly provider: string; readonly model: string };
  readonly maxCitizenContextChars?: number;
  readonly ordinaryPostVetoWindowMs?: number;
  readonly restrictedPreVetoWindowMs?: number;
  readonly constitutionalApprovalWindowMs?: number;
  readonly constitutionalProtectedPaths?: readonly string[];
  readonly forbiddenPatchPrefixes?: readonly string[];
}

export interface LawModuleMeta {
  readonly domain: string;
  readonly title: string;
  readonly version: string;
  readonly tier?: string;
  readonly summary?: string;
  readonly statuteSummary?: string;
  readonly capabilities: readonly string[];
  readonly dependsOn?: readonly string[];
  readonly lawMd?: string;
}

export interface CodeFileSummary {
  readonly path: string;
  readonly tier: string;
}

export interface CodeFileRow extends CodeFileSummary {
  readonly commit_sha: string;
  readonly sha256: string;
  readonly size_bytes: number;
  readonly content: string;
  readonly updated_at_ms: number;
}

export interface ProposalRow {
  readonly proposal_id: string;
  readonly tier: string;
  readonly status: string;
  readonly title: string;
  readonly summary: string;
  readonly base_commit: string;
  readonly candidate_commit: string | null;
  readonly diff_text: string;
  readonly changed_files_json: string;
  readonly test_passed: number;
  readonly test_summary: string;
  readonly court_approved: number;
  readonly court_notes: string;
  readonly social_score_json: string;
  readonly tally_json: string;
  readonly created_at_ms: number;
  readonly updated_at_ms: number;
}

export interface ChronicleSummary {
  readonly doc_key: string;
  readonly kind: string;
  readonly title: string;
}

export interface ChronicleRow extends ChronicleSummary {
  readonly content_md: string;
  readonly version: number;
  readonly updated_at_ms: number;
}

export interface AuditRow {
  readonly seq: number;
  readonly guild_id: string | null;
  readonly created_at_ms: number;
  readonly event_type: string;
  readonly old_commit: string | null;
  readonly new_commit: string | null;
  readonly payload_json: string;
  readonly prev_hash: string;
  readonly entry_hash: string;
}

export interface CitizenEvalRow {
  readonly proposal_id: string;
  readonly score: number;
  readonly reason: string;
  readonly overridden_by_human: number;
  readonly updated_at_ms: number;
  readonly proposal_title?: string;
}

export interface ExecutiveRunRow {
  readonly run_id: string;
  readonly trigger_id: string;
  readonly trigger_reason: string;
  readonly status: string;
  readonly summary: string;
  readonly actions_json: string;
  readonly initiated_proposal_id: string | null;
  readonly veto_tally_json?: string;
  readonly started_at_ms: number;
  readonly finished_at_ms: number | null;
}

export interface WorkspaceTreeData {
  readonly files: readonly CodeFileSummary[];
  readonly docs: readonly ChronicleSummary[];
}

const CLOSED_STATUSES = new Set([
  'enacted',
  'finalized',
  'rejected',
  'rolled_back',
  'boot_rollback',
  'ballot_rejected',
  'court_rejected',
  'sandbox_failed',
  'forbidden',
  'stale_conflict',
  'expired',
  'failed',
]);

export function isProposalActive(status: string): boolean {
  return !CLOSED_STATUSES.has(String(status || '').toLowerCase());
}

function tierLabel(tier: string): string {
  if (tier === 'constitutional') return 'Tier 3 · 憲法';
  if (tier === 'restricted') return 'Tier 2 · 制限法 (事前24h)';
  if (tier === 'forbidden') return '改変不可';
  return 'Tier 1 · 通常法 (事後72h)';
}

function tierPill(tier: string): string {
  if (tier === 'constitutional') return '<span class="pill pill-accent">Tier 3 憲法</span>';
  if (tier === 'restricted') return '<span class="pill pill-warn">Tier 2 制限法</span>';
  if (tier === 'forbidden') return '<span class="pill pill-danger">物理層</span>';
  return '<span class="pill">Tier 1 通常法</span>';
}

function statusPill(status: string): string {
  const s = String(status || '').toLowerCase();
  if (s === 'finalized' || s === 'enacted') return '<span class="pill pill-ok">確定・施行済み</span>';
  if (s === 'enacted_post_veto' || s === 'objection_window') return '<span class="pill pill-ok">施行済み（事後拒否期間）</span>';
  if (s === 'voting_window' || s === 'voting' || s === 'awaiting_observer') return '<span class="pill pill-accent">事前拒否権期間</span>';
  if (s === 'ballot_rejected') return '<span class="pill pill-danger">開票否決</span>';
  if (s === 'court_rejected') return '<span class="pill pill-danger">違憲審査却下</span>';
  if (s === 'sandbox_failed') return '<span class="pill pill-danger">検証失敗</span>';
  if (s === 'stale_conflict') return '<span class="pill pill-warn">要再起草（競合）</span>';
  if (s === 'forbidden') return '<span class="pill pill-danger">物理層変更禁止</span>';
  if (s === 'rejected' || s === 'failed') return '<span class="pill pill-danger">却下</span>';
  if (s === 'rolled_back' || s === 'boot_rollback') return '<span class="pill pill-warn">ロールバック</span>';
  if (s === 'expired') return '<span class="pill">期限終了</span>';
  return `<span class="pill pill-accent">${esc(status || '審査中')}</span>`;
}

function scorePill(score: number): string {
  const label = `${score > 0 ? '+' : ''}${score}`;
  if (score > 0) return `<span class="pill pill-ok mono">${label}</span>`;
  if (score < 0) return `<span class="pill pill-danger mono">${label}</span>`;
  return `<span class="pill mono">${label}</span>`;
}

function docKindLabel(kind: string): string {
  if (kind === 'whitepaper') return '現況白書';
  if (kind === 'epoch') return '時代史';
  if (kind === 'dossier' || kind === 'topic') return 'トピック資料';
  if (kind === 'sunset' || kind === 'sunset_review') return 'サンセット検証';
  return '記録';
}

interface ParsedDiffFile {
  readonly path: string;
  readonly additions: number;
  readonly deletions: number;
  readonly lines: readonly string[];
}

function parseUnifiedDiff(diffText: string): ParsedDiffFile[] {
  const raw = String(diffText || '').trim();
  if (!raw) return [];
  const chunks = raw.split(/^diff --git /m).filter((c) => c.trim().length > 0);
  if (chunks.length === 1 && !raw.startsWith('diff --git ')) {
    const lines = raw.split('\n');
    let additions = 0;
    let deletions = 0;
    for (const l of lines) {
      if (l.startsWith('+') && !l.startsWith('+++')) additions += 1;
      else if (l.startsWith('-') && !l.startsWith('---')) deletions += 1;
    }
    return [{ path: '変更差分', additions, deletions, lines }];
  }
  return chunks.map((chunk) => {
    const full = `diff --git ${chunk}`;
    const lines = full.split('\n');
    const headMatch = lines[0]?.match(/^diff --git a\/(.+?) b\/(.+)$/);
    const path = headMatch?.[2] ?? '変更ファイル';
    let additions = 0;
    let deletions = 0;
    for (const l of lines) {
      if (l.startsWith('+') && !l.startsWith('+++')) additions += 1;
      else if (l.startsWith('-') && !l.startsWith('---')) deletions += 1;
    }
    return { path, additions, deletions, lines };
  });
}

function renderDiffBlocks(base: string, diffText: string): string {
  const files = parseUnifiedDiff(diffText);
  if (files.length === 0) {
    return '<div class="surface surface-pad-sm muted">差分はまだありません。</div>';
  }
  return files
    .map((f) => {
      const canLink =
        f.path.startsWith('constitution/') || f.path.startsWith('laws/') || f.path.startsWith('worker/src/polity/');
      const titleEl = canLink
        ? `<a class="mono" href="${base}/blob/${esc(f.path)}">${esc(f.path)}</a>`
        : `<span class="mono">${esc(f.path)}</span>`;
      const bodyHtml = f.lines
        .map((line) => {
          let cls = 'diff-line';
          if (line.startsWith('+') && !line.startsWith('+++')) cls += ' diff-add';
          else if (line.startsWith('-') && !line.startsWith('---')) cls += ' diff-del';
          else if (line.startsWith('@@') || line.startsWith('diff --git')) cls += ' diff-hunk';
          return `<div class="${cls}">${esc(line)}</div>`;
        })
        .join('');
      return `<div class="diff-card">
        <div class="diff-head">
          ${titleEl}
          <div class="diff-stats">
            <span class="stat-add">+${f.additions}</span>
            <span class="stat-del">-${f.deletions}</span>
          </div>
        </div>
        <div class="diff-body">${bodyHtml}</div>
      </div>`;
    })
    .join('');
}

/**
 * Unified Persistent Codebase Tree (`constitution/`, `laws/`, `worker/src/polity/`, `chronicle/`, `audit`).
 * Zero artificial separation between "Constitution prose", "Rules", and "Code".
 */
function renderUnifiedTreeHtml(
  guildId: string,
  tree: WorkspaceTreeData,
  active:
    | { kind: 'blob'; path: string }
    | { kind: 'chronicle'; docKey: string }
    | { kind: 'records' }
    | { kind: 'audit' },
): string {
  const base = `/${esc(guildId)}`;
  const constitutionFiles = tree.files.filter((f) => f.path.startsWith('constitution/'));
  const lawFiles = tree.files.filter((f) => f.path.startsWith('laws/'));
  const webFiles = tree.files.filter((f) => f.path.startsWith('worker/src/polity/'));

  const openConstitution = active.kind === 'blob' && active.path.startsWith('constitution/');
  const openLaws = active.kind === 'blob' && active.path.startsWith('laws/');
  const openWeb = active.kind === 'blob' && active.path.startsWith('worker/src/polity/');
  const openChronicle = active.kind === 'chronicle';

  const renderFileLinks = (items: readonly CodeFileSummary[], stripPrefix: string) =>
    items
      .map((f) => {
        const short = f.path.startsWith(stripPrefix) ? f.path.slice(stripPrefix.length) : f.path;
        const isActive = active.kind === 'blob' && active.path === f.path;
        return `<a class="tree-link tree-file${isActive ? ' active' : ''}" href="${base}/blob/${esc(f.path)}" title="${esc(f.path)}">${esc(short)}</a>`;
      })
      .join('');

  const renderDocLinks = (items: readonly ChronicleSummary[]) =>
    items
      .map((d) => {
        const isActive = active.kind === 'chronicle' && active.docKey === d.doc_key;
        return `<a class="tree-link${isActive ? ' active' : ''}" href="${base}/chronicle/${encodeURIComponent(d.doc_key)}">${esc(d.title)}</a>`;
      })
      .join('');

  return `
    <div class="tree-section">
      <details class="tree-folder"${openConstitution ? ' open' : ''}>
        <summary>
          <span>constitution/</span>
          <span class="faint num">${constitutionFiles.length}</span>
        </summary>
        <div class="tree-children">${renderFileLinks(constitutionFiles, 'constitution/') || '<span class="faint">同期待機中</span>'}</div>
      </details>
    </div>

    <div class="tree-section">
      <details class="tree-folder"${openLaws ? ' open' : ''}>
        <summary>
          <span>laws/</span>
          <span class="faint num">${lawFiles.length}</span>
        </summary>
        <div class="tree-children">${renderFileLinks(lawFiles, 'laws/') || '<span class="faint">同期待機中</span>'}</div>
      </details>
    </div>

    ${
      webFiles.length > 0
        ? `<div class="tree-section">
            <details class="tree-folder"${openWeb ? ' open' : ''}>
              <summary>
                <span>worker/src/polity/</span>
                <span class="faint num">${webFiles.length}</span>
              </summary>
              <div class="tree-children">${renderFileLinks(webFiles, 'worker/src/polity/')}</div>
            </details>
          </div>`
        : ''
    }

    <div class="tree-section">
      <details class="tree-folder"${openChronicle ? ' open' : ''}>
        <summary>
          <span>chronicle/</span>
          <span class="faint num">${tree.docs.length}</span>
        </summary>
        <div class="tree-children">${renderDocLinks(tree.docs) || '<span class="faint">準備中</span>'}</div>
      </details>
    </div>

    <div class="tree-section">
      <a class="tree-root-link${active.kind === 'records' ? ' active' : ''}" href="${base}/records">
        <span>国会記録</span>
      </a>
    </div>

    <div class="tree-section">
      <a class="tree-root-link${active.kind === 'audit' ? ' active' : ''}" href="${base}/audit">
        <span class="mono">audit</span>
        <span class="faint">SHA-256</span>
      </a>
    </div>
  `;
}

function wrapUnifiedWorkspace(input: {
  readonly treeHtml: string;
  readonly mainHtml: string;
  readonly tocHtml?: string;
}): string {
  const hasToc = Boolean(input.tocHtml);
  return `
    <div class="wrap-code">
      <details class="surface toc-mobile">
        <summary>コード・白書・記録ツリーを開く</summary>
        <div class="toc-mobile-body">
          ${input.treeHtml}
          ${input.tocHtml ?? ''}
        </div>
      </details>

      <div class="workspace-grid${hasToc ? ' workspace-grid-toc' : ''}">
        <aside class="surface workspace-tree" aria-label="稼働コードツリー">
          ${input.treeHtml}
        </aside>
        <div>${input.mainHtml}</div>
        ${hasToc ? `<aside class="reading-toc" aria-label="目次">${input.tocHtml}</aside>` : ''}
      </div>
    </div>
  `;
}

/**
 * Tab 1: コード閲覧 (`/<guildId>`, `/<guildId>/blob/<path>`, `/<guildId>/code/<path>`)
 * No redundant overview or parameter summary cards — the live executable code itself IS the view.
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
      <div class="crumb-path">
        <a href="${base}">Sakana</a>
        <span>/</span>
        ${crumbHtml}
      </div>
      <div class="repo-meta">
        ${tierPill(f.tier)}
        <span class="faint mono num">${lines.length}行</span>
        <span class="faint mono" title="SHA-256">${esc(f.sha256.slice(0, 10))}</span>
      </div>
    </div>

    <div class="surface code-shell">
      <div class="code-bar">
        <div class="mono">${esc(f.path)}</div>
        ${dualTabsHtml}
      </div>
      <div id="dual-pane" class="dual-pane">
        ${hasDual ? `<div id="dual-md" class="dual-md prose hidden">${renderSafeMarkdown(input.pairedLawMd!)}</div>` : ''}
        <div id="dual-code" class="code-scroll">
          ${
            isMd
              ? `<div class="prose md-pad">${renderSafeMarkdown(f.content)}</div>`
              : `<table class="code-table"><tbody>${codeRows}</tbody></table>`
          }
        </div>
      </div>
    </div>
  `;

  return wrapUnifiedWorkspace({
    treeHtml: renderUnifiedTreeHtml(input.guildId, input.tree, { kind: 'blob', path: f.path }),
    mainHtml,
  });
}

/**
 * Tab 1 (Chronicle): 白書・時代史 (`/<guildId>/chronicle` & `/<guildId>/chronicle/<docKey>`)
 * Rendered inside the exact same unified workspace, with right sticky TOC.
 */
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
  const cleanedMd = doc.content_md.replace(/^\s*#\s+([^\n]+)\n+/, (full, h1) =>
    String(h1).trim() === doc.title.trim() ? '' : full,
  );
  const rendered = renderSafeMarkdownWithToc(cleanedMd);

  const tocHtml =
    rendered.headings.length > 0
      ? `<div class="side-group">
          <div class="side-label">目次</div>
          <ul class="toc-list">
            ${rendered.headings
              .map(
                (h) => `<li><a class="toc-link${h.level === 3 ? ' toc-link-sub' : ''}" href="#${esc(h.id)}">${esc(h.text)}</a></li>`,
              )
              .join('')}
          </ul>
        </div>`
      : undefined;

  const mainHtml = `
    <div class="crumb-bar">
      <div class="crumb-path">
        <a href="${base}">Sakana</a>
        <span>/</span>
        <span class="mono">chronicle</span>
        <span>/</span>
        <span class="crumb-current">${esc(doc.title)}</span>
      </div>
    </div>
    <article class="surface article-paper">
      <div class="article-meta">
        <span class="pill">${esc(docKindLabel(doc.kind))}</span>
        <span class="faint mono">v${doc.version}</span>
        <span class="faint">${formatJst(doc.updated_at_ms)}</span>
      </div>
      <h1>${esc(doc.title)}</h1>
      <div class="prose">${rendered.html}</div>
    </article>
  `;

  return wrapUnifiedWorkspace({
    treeHtml: renderUnifiedTreeHtml(input.guildId, input.tree, { kind: 'chronicle', docKey: doc.doc_key }),
    mainHtml,
    tocHtml,
  });
}

/**
 * Tab 1 (Audit): 監査ログ (`/<guildId>/audit`)
 * Rendered inside the exact same unified workspace.
 */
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
      <div class="crumb-path">
        <a href="${base}">Sakana</a>
        <span>/</span>
        <span class="crumb-current mono">audit</span>
      </div>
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
        <thead>
          <tr>
            <th>Seq</th>
            <th>イベント</th>
            <th>日時</th>
            <th>コミット</th>
            <th>SHA-256</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>
  `;

  return wrapUnifiedWorkspace({
    treeHtml: renderUnifiedTreeHtml(input.guildId, input.tree, { kind: 'audit' }),
    mainHtml,
  });
}

/**
 * Tab 1 (Records): 国会記録 (`/<guildId>/records`)
 * Quiet dedicated archive for periodic governance batch runs & Observer veto undo controls,
 * kept completely separate from Tab 2 (`/changes` — voting/proposals only).
 */
export function renderRecordsWorkspaceView(input: {
  readonly guildId: string;
  readonly tree: WorkspaceTreeData;
  readonly executiveRuns: readonly ExecutiveRunRow[];
  readonly isObserver: boolean;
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
              const vetoTally = JSON.parse(run.veto_tally_json || '{"approve":0,"reject":0}') as {
                approve?: number;
                reject?: number;
              };
              const hasReversible = actions.some((a) => Boolean(a.undo));
              const isReverted = run.status === 'vetoed_reverted';
              const statusBadge = isReverted
                ? '<span class="pill pill-warn">拒否・取消済み</span>'
                : run.status === 'failed'
                  ? '<span class="pill pill-danger">エラー</span>'
                  : run.status === 'running'
                    ? '<span class="pill pill-accent">実行中</span>'
                    : '<span class="pill pill-ok">完了</span>';
              const actionsHtml =
                actions.length > 0
                  ? `<ul class="exec-actions">${actions
                      .slice(0, 6)
                      .map(
                        (a) =>
                          `<li><code>${esc(a.tool)}</code> ${a.reverted ? '<span class="muted">[取消済]</span> ' : ''}${esc(a.detail ?? '')}</li>`,
                      )
                      .join('')}</ul>`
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
                  <div>
                    <code class="mono">${esc(run.trigger_id)}</code>
                    <span class="muted ml-xs">${esc(run.trigger_reason)}</span>
                  </div>
                  <div class="repo-meta">
                    ${statusBadge}
                    <span class="faint num">${formatJst(run.started_at_ms)}</span>
                  </div>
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
      <div class="crumb-path">
        <a href="${base}">Sakana</a>
        <span>/</span>
        <span class="crumb-current">国会記録</span>
      </div>
      <div class="repo-meta">
        <span class="faint num">全 ${input.executiveRuns.length} 件</span>
      </div>
    </div>

    <div class="surface verify-card">
      <div>
        <div class="verify-title">国会記録</div>
        <p class="muted mt-xs">定期統治サイクルの調査・実施履歴です。コード改正案・投票は「改正」タブに分離されています。</p>
      </div>
    </div>

    <div class="mt-md">${listHtml}</div>
  `;

  return wrapUnifiedWorkspace({
    treeHtml: renderUnifiedTreeHtml(input.guildId, input.tree, { kind: 'records' }),
    mainHtml,
  });
}

/**
 * Tab 2: 改正 (`/<guildId>/changes`)
 * Strictly code amendment proposals & voting ONLY — zero autonomous run log clutter.
 */
export function renderChangesView(input: {
  readonly guildId: string;
  readonly proposals: readonly ProposalRow[];
}): string {
  const base = `/${esc(input.guildId)}`;
  const PRE_VOTE_REJECTED = new Set(['sandbox_failed', 'court_rejected', 'ballot_rejected', 'forbidden', 'stale_conflict']);
  const active = input.proposals.filter((p) => isProposalActive(p.status));
  const resolved = input.proposals.filter((p) => !isProposalActive(p.status) && !PRE_VOTE_REJECTED.has(p.status));
  const internalRejected = input.proposals.filter((p) => PRE_VOTE_REJECTED.has(p.status));

  const renderRowMeta = (p: ProposalRow) => {
    const tally = JSON.parse(p.tally_json || '{}') as { approve?: number; reject?: number };
    const files = JSON.parse(p.changed_files_json || '[]') as string[];
    return `<div class="prop-meta">
      <span>${esc(tierLabel(p.tier))}</span>
      <span>テスト ${p.test_passed ? '通過' : '失敗'}</span>
      <span>違憲審査 ${p.court_approved ? '適合' : '却下'}</span>
      <span>Observer拒否権 +${tally.approve ?? 0} / -${tally.reject ?? 0}</span>
      ${files.length > 0 ? `<span class="num">変更 ${files.length} ファイル</span>` : ''}
      <span>${formatJst(p.created_at_ms)}</span>
    </div>`;
  };

  const renderListRows = (items: readonly ProposalRow[]) =>
    `<div class="surface list-surface">
      ${items
        .map(
          (p) => `<a class="list-row" href="${base}/changes/${esc(p.proposal_id)}">
            <div class="prop-top">
              <span class="prop-title">${esc(p.title)}</span>
              ${statusPill(p.status)}
            </div>
            <div class="prop-summary">${esc(p.summary)}</div>
            ${renderRowMeta(p)}
          </a>`,
        )
        .join('')}
    </div>`;

  const proposalsBlock =
    input.proposals.length === 0
      ? `<section class="block">
          <div class="surface surface-pad">
            <div class="empty-title">まだ改正案は提出されていません</div>
            <p class="empty-body">定期統治サイクルで法・警察ルール・機能の改正が必要と判断されると、サンドボックス検証・違憲審査・市民最終開票を経てここに提出されます。</p>
          </div>
        </section>`
      : `${
          active.length > 0
            ? `<section class="block">
                <div class="block-head">
                  <h2>進行中の改正案</h2>
                  <span class="muted num">${active.length}件</span>
                </div>
                <div class="card-stack">
                  ${active
                    .map(
                      (p) => `<a class="prop-card prop-card-active" href="${base}/changes/${esc(p.proposal_id)}">
                        <div class="prop-top">
                          <span class="prop-title">${esc(p.title)}</span>
                          ${statusPill(p.status)}
                        </div>
                        <div class="prop-summary">${esc(p.summary)}</div>
                        ${renderRowMeta(p)}
                      </a>`,
                    )
                    .join('')}
                </div>
              </section>`
            : ''
        }${
          resolved.length > 0
            ? `<section class="block">
                <div class="block-head">
                  <h2>成立・確定・取消された改正履歴</h2>
                  <span class="muted num">${resolved.length}件</span>
                </div>
                ${renderListRows(resolved)}
              </section>`
            : ''
        }${
          internalRejected.length > 0
            ? `<section class="block">
                <details class="surface fold-card">
                  <summary>投票前に内部審査（テスト・違憲審査・市民開票）で却下された案を見る（${internalRejected.length}件）</summary>
                  <div class="fold-body">
                    ${renderListRows(internalRejected)}
                  </div>
                </details>
              </section>`
            : ''
        }`;

  return `
    <div class="wrap-home">
      <div class="page-header">
        <h1>改正</h1>
        <p class="page-lead">コード改正案の一覧と Observer 拒否権・市民評価の投票ページです。</p>
      </div>
      ${proposalsBlock}
    </div>
  `;
}

/**
 * Tab 2b: 改正詳細 (`/<guildId>/changes/<id>`)
 */
export function renderProposalDetailView(input: {
  readonly guildId: string;
  readonly proposal: ProposalRow;
  readonly session: Session | null;
  readonly isObserver: boolean;
  readonly myEval: CitizenEvalRow | null;
  readonly returnTo: string;
}): string {
  const base = `/${esc(input.guildId)}`;
  const p = input.proposal;
  const score = JSON.parse(p.social_score_json || '{}') as {
    totalActiveCitizens?: number;
    evaluatedCitizens?: number;
    netScore?: number;
    meanScore?: number;
    supportCount?: number;
    opposeCount?: number;
    neutralCount?: number;
    severeHarmCount?: number;
  };
  const tally = JSON.parse(p.tally_json || '{}') as { approve?: number; reject?: number };
  const loginUrl = `/${encodeURIComponent(input.guildId)}/login?next=${encodeURIComponent(input.returnTo)}`;

  const myEvalCard = input.session
    ? `<div class="surface surface-pad-sm">
        <h3>自分の評価</h3>
        ${
          input.myEval
            ? `<div class="mt-sm">
                <div class="prop-top">
                  ${scorePill(input.myEval.score)}
                  <span class="faint">${input.myEval.overridden_by_human ? '本人上書き済み' : '枠からの自動評価'}</span>
                </div>
                <p class="muted mt-xs">${esc(input.myEval.reason)}</p>
              </div>`
            : '<p class="muted mt-xs">この案への個別評価はまだありません。必要なら下から直接指定できます。</p>'
        }
        <form method="POST" action="${base}/changes/${esc(p.proposal_id)}/override" class="field-stack">
          <select name="score" class="select" aria-label="評価スコア">
            <option value="2">+2 強く賛成</option>
            <option value="1">+1 賛成寄り</option>
            <option value="0" selected>0 中立</option>
            <option value="-1">-1 反対寄り</option>
            <option value="-2">-2 強く反対</option>
          </select>
          <input type="text" name="reason" class="input" placeholder="理由（任意・300字以内）" maxlength="300">
          <button type="submit" class="btn btn-sm btn-block">評価を上書き</button>
        </form>
      </div>`
    : `<div class="surface surface-pad-sm">
        <h3>自分の評価</h3>
        <p class="muted mt-xs">Discord でログインすると、自分の枠に対する評価を確認したり、直接スコアを上書きできます。</p>
        <div class="mt-sm">
          <a class="btn btn-secondary btn-sm btn-block" href="${esc(loginUrl)}">Discord でログイン</a>
        </div>
      </div>`;

  const observerCard =
    input.session && input.isObserver
      ? `<div class="surface surface-pad-sm">
          <div class="prop-top">
            <h3>Observer 確認</h3>
            <span class="muted num">+${tally.approve ?? 0} / -${tally.reject ?? 0}</span>
          </div>
          <p class="muted mt-xs">${p.tier === 'constitutional' ? '憲法改正には明示的多数決（賛成 > 反対）が必要です。' : '反対が賛成を上回ると却下・ロールバックされ、無投票は可決となります。'}</p>
          <form method="POST" action="${base}/changes/${esc(p.proposal_id)}/vote" class="field-stack">
            <div class="btn-row">
              <button type="submit" name="choice" value="approve" class="btn btn-sm">賛成 / 維持</button>
              <button type="submit" name="choice" value="reject" class="btn btn-danger btn-sm">反対</button>
            </div>
            <button type="submit" name="choice" value="rollback" class="btn btn-secondary btn-sm btn-block">事後ロールバックを要請</button>
          </form>
        </div>`
      : '';

  return `
    <div class="wrap-wide">
      <a class="back-link" href="${base}/changes">← 改正一覧に戻る</a>

      <div class="page-header">
        <div class="page-header-top">
          <h1>${esc(p.title)}</h1>
          ${statusPill(p.status)}
        </div>
        <p class="page-lead">${esc(p.summary)}</p>
        <div class="prop-meta">
          <span>${esc(tierLabel(p.tier))}</span>
          <span>${formatJst(p.created_at_ms)}</span>
          <span class="mono">${esc((p.base_commit || '').slice(0, 7))} → ${esc((p.candidate_commit || 'pending').slice(0, 7))}</span>
        </div>
      </div>

      <div class="review-grid">
        <div>
          ${
            p.court_notes
              ? `<div class="surface surface-pad-sm">
                  <h3>憲法審査の所見</h3>
                  <p class="mt-xs">${esc(p.court_notes)}</p>
                </div>`
              : ''
          }
          <section class="${p.court_notes ? 'mt-md' : ''}">
            <div class="block-head">
              <h2>変更差分</h2>
            </div>
            ${renderDiffBlocks(base, p.diff_text)}
          </section>
        </div>

        <aside class="review-aside">
          <div class="surface surface-pad-sm">
            <h3>検証ステータス</h3>
            <ul class="check-list">
              <li>
                <span class="check-label">自動テスト・安全検証</span>
                <span class="check-val">${p.test_passed ? '<span class="pill pill-ok">通過</span>' : '<span class="pill pill-danger">失敗</span>'}</span>
              </li>
              <li>
                <span class="check-label">憲法適合審査</span>
                <span class="check-val">${p.court_approved ? '<span class="pill pill-ok">適合</span>' : '<span class="pill pill-danger">却下</span>'}</span>
              </li>
              <li>
                <span class="check-label">市民開票 Score(Δ)</span>
                <span class="check-val num">${typeof score.netScore === 'number' ? (score.netScore > 0 ? `+${score.netScore}` : `${score.netScore}`) : (score.meanScore ?? '—')} (+${score.supportCount ?? 0} / -${score.opposeCount ?? 0})</span>
              </li>
              ${
                (score.severeHarmCount ?? 0) > 0
                  ? `<li>
                      <span class="check-label">深刻な不利益の検出</span>
                      <span class="check-val"><span class="pill pill-danger num">${score.severeHarmCount}件</span></span>
                    </li>`
                  : ''
              }
              <li>
                <span class="check-label">Observer 投票</span>
                <span class="check-val num">賛成 ${tally.approve ?? 0} / 反対 ${tally.reject ?? 0}</span>
              </li>
            </ul>
          </div>

          ${myEvalCard}
          ${observerCard}
        </aside>
      </div>
    </div>
  `;
}

/**
 * Tab 3: 自分の枠 (`/<guildId>/context`)
 */
export function renderContextView(input: {
  readonly guildId: string;
  readonly session: Session | null;
  readonly row: { readonly human_text: string; readonly auto_draft: string; readonly max_chars: number; readonly updated_at_ms: number } | null;
  readonly charterMaxChars?: number;
  readonly myEvals: readonly CitizenEvalRow[];
  readonly saved: boolean;
  readonly returnTo: string;
}): string {
  const base = `/${esc(input.guildId)}`;
  const loginUrl = `/${encodeURIComponent(input.guildId)}/login?next=${encodeURIComponent(input.returnTo)}`;
  const liveMaxChars = input.charterMaxChars ?? input.row?.max_chars ?? 2000;
  const formattedLimit = liveMaxChars.toLocaleString('en-US');

  if (!input.session) {
    return `
      <div class="wrap-writing">
        <div class="page-header">
          <h1>自分の枠</h1>
          <p class="page-lead">このサーバーに望む雰囲気や仕組みへの考えを、あなたの言葉でそのまま置いておける場所です。</p>
        </div>

        <div class="surface login-preview">
          <div class="empty-title">メンバー全員に、同じ ${formattedLimit} 文字の枠があります</div>
          <ul class="preview-points">
            <li>
              <strong>全員等しい発言枠</strong>
              発言の多い人も静かな人も、等しく最大 ${formattedLimit} 文字で自分の考えを伝えられます。
            </li>
            <li>
              <strong>未記入は「賛成」とみなされません</strong>
              書かれていない余白は常に未知のまま扱われ、勝手に補完されることはありません。
            </li>
            <li>
              <strong>いつでも編集・削除できます</strong>
              書いた内容はいつでも書き換えたり、空に戻したりできます。本人の操作が常に最優先です。
            </li>
          </ul>
          <a class="btn" href="${esc(loginUrl)}">Discord でログインして書く</a>
        </div>
      </div>
    `;
  }

  const maxChars = liveMaxChars;
  const humanText = input.row?.human_text ?? '';
  const autoDraft = input.row?.auto_draft ?? '';

  const evalsHtml =
    input.myEvals.length > 0
      ? `<section class="block">
          <div class="block-head">
            <h2>改正案ごとの自分の評価</h2>
            <span class="muted num">${input.myEvals.length}件</span>
          </div>
          <div class="surface list-surface">
            ${input.myEvals
              .map(
                (e) => `<a class="list-row" href="${base}/changes/${esc(e.proposal_id)}">
                  <div class="prop-top">
                    <span class="prop-title">${esc(e.proposal_title || e.proposal_id)}</span>
                    ${scorePill(e.score)}
                  </div>
                  <div class="prop-summary">${esc(e.reason)}</div>
                </a>`,
              )
              .join('')}
          </div>
        </section>`
      : '';

  return `
    <div class="wrap-writing">
      <div class="page-header">
        <h1>自分の枠</h1>
        <p class="page-lead">ここに書いた内容は、今後の法コード改正の方向性と評価に直接使われます。本人の編集・削除が常に最優先されます。</p>
      </div>

      ${input.saved ? '<div class="notice ok">保存しました。署名付きで本体へ反映されます。</div>' : ''}

      <form method="POST" action="${base}/context" class="surface editor-card">
        <div class="editor-top">
          <div>
            <strong>${esc(input.session.name)}</strong>
            <span class="faint ml-xs">最終更新 ${formatJst(input.row?.updated_at_ms)}</span>
          </div>
          <span id="citizen-context-counter" class="muted mono">${humanText.length} / ${maxChars}</span>
        </div>

        <progress id="citizen-context-progress" class="char-progress" max="${maxChars}" value="${humanText.length}"></progress>

        <textarea
          id="citizen-context-input"
          class="editor-textarea"
          name="humanText"
          rows="11"
          maxlength="${maxChars}"
          placeholder="このサーバーに望む雰囲気、大事にしたい自由、避けてほしい振る舞いや欲しい仕組みを自由に書いてください。"
        >${esc(humanText)}</textarea>

        <div class="prompt-strip">
          <span class="prompt-label">書くヒント:</span>
          <button type="button" class="prompt-chip" data-insert="【雰囲気・居心地】\n">雰囲気・居心地</button>
          <button type="button" class="prompt-chip" data-insert="【避けてほしいこと】\n">避けてほしいこと</button>
          <button type="button" class="prompt-chip" data-insert="【残したい自由・仕組み】\n">残したい自由・仕組み</button>
        </div>

        <div class="editor-foot">
          <button type="submit" name="action" value="save" class="btn">保存する</button>
          <button type="submit" name="action" value="delete" class="btn btn-ghost">枠を空に戻す</button>
        </div>
      </form>

      ${
        autoDraft
          ? `<details class="surface fold-card mt-md">
              <summary>直近の公開発言から作られた参考下書きを見る</summary>
              <div class="fold-body">
                <p class="muted">あくまで参考用の下書きです。下のボタンでエディタへ取り込んで保存しない限り、投票・評価には反映されません。</p>
                <pre id="auto-draft-raw" class="md-code mt-sm">${esc(autoDraft)}</pre>
                <button type="button" id="adopt-auto-draft" class="btn btn-secondary btn-sm mt-sm">エディタへ取り込む</button>
              </div>
            </details>`
          : ''
      }

      ${evalsHtml}
    </div>
  `;
}
