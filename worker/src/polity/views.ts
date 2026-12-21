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

export interface CommunityPollRow {
  readonly poll_id: string;
  readonly channel_id: string | null;
  readonly message_id: string | null;
  readonly question: string;
  readonly options_json: string;
  readonly tally_json: string;
  readonly status: string;
  readonly created_by: string;
  readonly created_at_ms: number;
  readonly closes_at_ms: number;
}

export interface ExecutiveRunRow {
  readonly run_id: string;
  readonly trigger_id: string;
  readonly trigger_reason: string;
  readonly status: string;
  readonly summary: string;
  readonly actions_json: string;
  readonly initiated_proposal_id: string | null;
  readonly started_at_ms: number;
  readonly finished_at_ms: number | null;
}

export interface WorkspaceTreeData {
  readonly files: readonly CodeFileSummary[];
  readonly docs: readonly ChronicleSummary[];
}

const CLOSED_STATUSES = new Set(['enacted', 'rejected', 'rolled_back', 'expired', 'failed']);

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
  if (s === 'enacted') return '<span class="pill pill-ok">施行済み</span>';
  if (s === 'rejected' || s === 'failed') return '<span class="pill pill-danger">却下</span>';
  if (s === 'rolled_back') return '<span class="pill pill-warn">ロールバック</span>';
  if (s === 'expired') return '<span class="pill">期限終了</span>';
  if (s === 'voting' || s === 'awaiting_observer') return '<span class="pill pill-accent">確認・投票中</span>';
  if (s === 'objection_window') return '<span class="pill pill-warn">事後異議期間</span>';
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
  if (kind === 'topic') return 'トピック資料';
  if (kind === 'sunset') return 'サンセット検証';
  return '記録';
}

function hoursLabel(ms: number | undefined, fallbackHours: number): string {
  if (!ms || !Number.isFinite(ms)) return `${fallbackHours}h`;
  return `${Math.round(ms / 3_600_000)}h`;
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
    | { kind: 'overview' }
    | { kind: 'blob'; path: string }
    | { kind: 'chronicle'; docKey: string }
    | { kind: 'audit' },
): string {
  const base = `/${esc(guildId)}`;
  const constitutionFiles = tree.files.filter((f) => f.path.startsWith('constitution/'));
  const lawFiles = tree.files.filter((f) => f.path.startsWith('laws/'));
  const webFiles = tree.files.filter((f) => f.path.startsWith('worker/src/polity/'));

  const openConstitution = active.kind === 'overview' || (active.kind === 'blob' && active.path.startsWith('constitution/'));
  const openLaws = active.kind === 'overview' || (active.kind === 'blob' && active.path.startsWith('laws/'));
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
      <a class="tree-root-link${active.kind === 'overview' ? ' active' : ''}" href="${base}">
        <span>概要</span>
        <span class="faint mono num">${tree.files.length}</span>
      </a>
    </div>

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
        <summary>コード・白書・監査ツリーを開く</summary>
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
 * Tab 1 (Root): コード概要 (`/<guildId>`)
 * Single source of truth: the executable codebase IS the Constitution and Laws.
 */
export function renderCodeOverviewView(input: {
  readonly guildId: string;
  readonly charter: CharterMeta | null;
  readonly modules: readonly LawModuleMeta[];
  readonly proposals: readonly ProposalRow[];
  readonly tree: WorkspaceTreeData;
  readonly session: Session | null;
  readonly myContextChars: number;
}): string {
  const base = `/${esc(input.guildId)}`;
  const maxChars = input.charter?.maxCitizenContextChars ?? 2000;
  const modelLabel = input.charter?.canonicalLawModel
    ? `${input.charter.canonicalLawModel.provider}/${input.charter.canonicalLawModel.model}`
    : 'openai/gpt-6-luna';
  const activeProposals = input.proposals.filter((p) => isProposalActive(p.status));

  const constitutionCount = input.tree.files.filter((f) => f.path.startsWith('constitution/')).length;
  const lawsCount = input.tree.files.filter((f) => f.path.startsWith('laws/')).length;
  const webCount = input.tree.files.filter((f) => f.path.startsWith('worker/src/polity/')).length;

  let slotBarHtml = '';
  if (input.session && input.myContextChars > 0) {
    slotBarHtml = `
      <div class="hero-slot-status">
        <strong>${esc(input.session.name)}</strong> さんの枠は記入済みです（<span class="num">${input.myContextChars}</span> / ${maxChars} 文字）
      </div>
      <div class="hero-cta-group">
        <a class="btn btn-sm" href="${base}/context">自分の枠を編集</a>
      </div>`;
  } else if (input.session) {
    slotBarHtml = `
      <div class="hero-slot-status">
        <strong>${esc(input.session.name)}</strong> さんの枠はまだ空です（未記入は未知のまま残ります）。
      </div>
      <div class="hero-cta-group">
        <a class="btn btn-sm" href="${base}/context">自分の枠を書く</a>
      </div>`;
  } else {
    slotBarHtml = `
      <div class="hero-slot-status">
        コード改正の方向性は、メンバー全員が等しく持つ ${maxChars} 文字の枠 <code>C(u)</code> が定めます。
      </div>
      <div class="hero-cta-group">
        <a class="btn btn-sm" href="${base}/context">自分の枠を書く</a>
      </div>`;
  }

  const activeProposalHtml =
    activeProposals.length > 0
      ? `<section class="block">
          <div class="block-head">
            <h2>進行中の改正</h2>
            <a class="quiet-link" href="${base}/changes">すべて見る →</a>
          </div>
          <div class="card-stack">
            ${activeProposals
              .slice(0, 4)
              .map((p) => {
                const tally = JSON.parse(p.tally_json || '{}') as { approve?: number; reject?: number };
                return `<a class="prop-card prop-card-active" href="${base}/changes/${esc(p.proposal_id)}">
                  <div class="prop-top">
                    <span class="prop-title">${esc(p.title)}</span>
                    ${statusPill(p.status)}
                  </div>
                  <div class="prop-summary">${esc(p.summary)}</div>
                  <div class="prop-meta">
                    <span>${esc(tierLabel(p.tier))}</span>
                    <span>Observer +${tally.approve ?? 0} / -${tally.reject ?? 0}</span>
                    <span>${formatJst(p.created_at_ms)}</span>
                  </div>
                </a>`;
              })
              .join('')}
          </div>
        </section>`
      : `<div class="status-strip mt-md">
          <span>現在、審査・投票中の改正案はありません。</span>
          <a class="quiet-link" href="${base}/changes">${input.proposals.length > 0 ? `改正履歴 (${input.proposals.length}件) →` : '改正の流れを見る →'}</a>
        </div>`;

  const mainHtml = `
    <section class="surface hero-card">
      <h1>すべてがコードで動くサーバー</h1>
      <p class="hero-lead">このサーバーの憲法・仕組み・公開 Web UI は、別々の文書ではなく、いま稼働している 1 つの実行可能コードベースと単一の正本 AI 重みで定義されています。</p>
      <div class="hero-action">${slotBarHtml}</div>
    </section>

    ${activeProposalHtml}

    <section class="block">
      <div class="block-head">
        <h2>稼働中の憲法パラメータ</h2>
        <a class="quiet-link mono" href="${base}/blob/constitution/charter.ts">constitution/charter.ts →</a>
      </div>
      <div class="param-grid">
        <a class="param-box" href="${base}/blob/constitution/charter.ts">
          <div class="param-k">正本AI重み W</div>
          <div class="param-v">${esc(modelLabel)}</div>
        </a>
        <a class="param-box" href="${base}/blob/constitution/charter.ts">
          <div class="param-k">市民枠上限 B</div>
          <div class="param-v">${maxChars} 文字</div>
        </a>
        <a class="param-box" href="${base}/blob/constitution/amendment.ts">
          <div class="param-k">通常法 / 制限法</div>
          <div class="param-v">事後${hoursLabel(input.charter?.ordinaryPostVetoWindowMs, 72)} / 事前${hoursLabel(input.charter?.restrictedPreVetoWindowMs, 24)}</div>
        </a>
        <a class="param-box" href="${base}/blob/constitution/amendment.ts">
          <div class="param-k">憲法改正ゲート</div>
          <div class="param-v">事前${hoursLabel(input.charter?.constitutionalApprovalWindowMs, 24)}・明示多数決</div>
        </a>
      </div>
    </section>

    <section class="block">
      <div class="block-head">
        <h2>リポジトリ構成</h2>
        <span class="faint mono">host/** は物理層のため非公開</span>
      </div>
      <div class="surface list-surface">
        <a class="repo-row" href="${base}/blob/constitution/charter.ts">
          <span class="repo-path">constitution/</span>
          <span class="repo-desc">憲法カーネル本体（改正ゲート・実行カーネル・権限境界・定数）</span>
          <span class="repo-meta">${tierPill('constitutional')}<span class="faint mono num">${constitutionCount}</span></span>
        </a>
        <a class="repo-row" href="${base}/blob/laws/index.ts">
          <span class="repo-path">laws/</span>
          <span class="repo-desc">稼働中の全法モジュール（議会・司法・コンテキスト民主主義・社会機能）</span>
          <span class="repo-meta">${tierPill('ordinary')}<span class="faint mono num">${lawsCount}</span></span>
        </a>
        ${
          webCount > 0
            ? `<a class="repo-row" href="${base}/blob/worker/src/polity/router.ts">
                <span class="repo-path">worker/src/polity/</span>
                <span class="repo-desc">この公開 Web インターフェース自体の実行コード</span>
                <span class="repo-meta">${tierPill('restricted')}<span class="faint mono num">${webCount}</span></span>
              </a>`
            : ''
        }
        <a class="repo-row" href="${base}/chronicle">
          <span class="repo-path">chronicle/</span>
          <span class="repo-desc">公開ログから編纂された現況白書・時代史・トピック資料</span>
          <span class="repo-meta"><span class="pill">記録</span><span class="faint mono num">${input.tree.docs.length}</span></span>
        </a>
        <a class="repo-row" href="${base}/audit">
          <span class="repo-path">audit</span>
          <span class="repo-desc">憲法・法の全変更イベントの SHA-256 監査ハッシュ連鎖</span>
          <span class="repo-meta"><span class="pill">検証</span></span>
        </a>
      </div>
    </section>

    <section class="block">
      <div class="block-head">
        <h2>稼働中の法モジュール</h2>
        <span class="muted num">${input.modules.length} モジュール</span>
      </div>
      <div class="surface list-surface">
        ${
          input.modules.length > 0
            ? input.modules
                .map((m) => {
                  const desc = m.summary ?? m.statuteSummary ?? '';
                  return `<a class="module-row" href="${base}/blob/laws/${esc(m.domain)}/index.ts">
                    <div>
                      <span class="prop-title">${esc(m.title)}</span>
                      <span class="faint mono ml-xs">laws/${esc(m.domain)}</span>
                      <div class="prop-summary">${esc(desc)}</div>
                    </div>
                    <span class="quiet-link mono">index.ts →</span>
                  </a>`;
                })
                .join('')
            : '<div class="surface-pad-sm muted">モジュールの同期待機中です。</div>'
        }
      </div>
    </section>

    <div class="help-strip">
      <span>コードや仕組みについて疑問があれば、Discord で <code>@Vexちゃん</code> にそのまま質問できます。</span>
      <a class="quiet-link" href="${base}/chronicle">白書を読む →</a>
    </div>
  `;

  return wrapUnifiedWorkspace({
    treeHtml: renderUnifiedTreeHtml(input.guildId, input.tree, { kind: 'overview' }),
    mainHtml,
  });
}

/**
 * Tab 1 (Blob): コード閲覧 (`/<guildId>/blob/<path>` & `/<guildId>/code/<path>`)
 */
export function renderCodeBlobView(input: {
  readonly guildId: string;
  readonly tree: WorkspaceTreeData;
  readonly selectedFile: CodeFileRow;
  readonly pairedLawMd: string | null;
}): string {
  const base = `/${esc(input.guildId)}`;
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
 * Tab 2: 統治・改正 (`/<guildId>/changes`)
 * Unified governance surface: Code Amendments, Interactive Community Polls, and Executive Agent Activity Log.
 */
export function renderChangesView(input: {
  readonly guildId: string;
  readonly proposals: readonly ProposalRow[];
  readonly polls: readonly CommunityPollRow[];
  readonly myPollVotes: ReadonlyMap<string, number>;
  readonly executiveRuns: readonly ExecutiveRunRow[];
  readonly session: Session | null;
  readonly returnTo: string;
}): string {
  const base = `/${esc(input.guildId)}`;
  const active = input.proposals.filter((p) => isProposalActive(p.status));
  const history = input.proposals.filter((p) => !isProposalActive(p.status));
  const loginUrl = `/${encodeURIComponent(input.guildId)}/login?next=${encodeURIComponent(input.returnTo)}`;

  const renderRowMeta = (p: ProposalRow) => {
    const tally = JSON.parse(p.tally_json || '{}') as { approve?: number; reject?: number };
    const files = JSON.parse(p.changed_files_json || '[]') as string[];
    return `<div class="prop-meta">
      <span>${esc(tierLabel(p.tier))}</span>
      <span>テスト ${p.test_passed ? '通過' : '失敗'}</span>
      <span>憲法審査 ${p.court_approved ? '適合' : '却下'}</span>
      <span>Observer +${tally.approve ?? 0} / -${tally.reject ?? 0}</span>
      ${files.length > 0 ? `<span class="num">変更 ${files.length} ファイル</span>` : ''}
      <span>${formatJst(p.created_at_ms)}</span>
    </div>`;
  };

  const proposalsBlock =
    input.proposals.length === 0
      ? `<section class="block">
          <div class="block-head">
            <h2>コード改正案</h2>
            <span class="muted num">0件</span>
          </div>
          <div class="surface surface-pad">
            <div class="empty-title">まだ改正案は提出されていません</div>
            <p class="empty-body">トリガー検知または自律統治エージェントの調査により法整備が必要と判断されると、即座に以下の手順でコード変更案が作られます。</p>
            <div class="steps-grid">
              <div class="step-box">
                <div class="step-num">STEP 01</div>
                <div class="step-title">即時調査と Git Diff 起草</div>
                <div class="step-desc">自律行政と議会がサンドボックス上で実コードパッチを起草・検証します。</div>
              </div>
              <div class="step-box">
                <div class="step-num">STEP 02</div>
                <div class="step-title">自動テストと憲法審査</div>
                <div class="step-desc">型検査・静的セキュリティ検査・憲法ゲート・市民枠評価を通します。</div>
              </div>
              <div class="step-box">
                <div class="step-num">STEP 03</div>
                <div class="step-title">差分公開と Observer 確認</div>
                <div class="step-desc">全差分を公開し、本人の評価上書きや Observer 多数決ブレーキが働きます。</div>
              </div>
            </div>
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
          history.length > 0
            ? `<section class="block">
                <div class="block-head">
                  <h2>過去の改正履歴</h2>
                  <span class="muted num">${history.length}件</span>
                </div>
                <div class="surface list-surface">
                  ${history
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
                </div>
              </section>`
            : ''
        }`;

  const pollsBlock =
    input.polls.length > 0
      ? `<section class="block">
          <div class="block-head">
            <h2>住民投票・ポール</h2>
            <span class="muted num">${input.polls.length}件</span>
          </div>
          <div class="card-stack">
            ${input.polls
              .map((poll) => {
                const options = JSON.parse(poll.options_json || '[]') as string[];
                const tally = JSON.parse(poll.tally_json || '[]') as number[];
                const total = tally.reduce((a, b) => a + (Number(b) || 0), 0);
                const myChoice = input.myPollVotes.get(poll.poll_id);
                const isOpen = poll.status === 'open';
                const optsHtml = options
                  .map((opt, idx) => {
                    const count = Number(tally[idx] ?? 0);
                    const pct = total > 0 ? Math.round((count / total) * 100) : 0;
                    const chosen = myChoice === idx;
                    if (isOpen && input.session) {
                      return `<form method="POST" action="${base}/polls/${esc(poll.poll_id)}/vote" class="poll-opt-form">
                        <input type="hidden" name="optionIndex" value="${idx}">
                        <button type="submit" class="poll-opt-btn${chosen ? ' voted' : ''}">
                          <div class="poll-opt-top">
                            <span>${esc(opt)}${chosen ? '（投票済み）' : ''}</span>
                            <span class="mono muted num">${count}票 · ${pct}%</span>
                          </div>
                          <progress class="poll-bar" max="100" value="${pct}"></progress>
                        </button>
                      </form>`;
                    }
                    return `<div class="poll-opt-static${chosen ? ' voted' : ''}">
                      <div class="poll-opt-top">
                        <span>${esc(opt)}</span>
                        <span class="mono muted num">${count}票 · ${pct}%</span>
                      </div>
                      <progress class="poll-bar" max="100" value="${pct}"></progress>
                    </div>`;
                  })
                  .join('');

                return `<div class="surface surface-pad-sm">
                  <div class="prop-top">
                    <span class="prop-title">${esc(poll.question)}</span>
                    ${isOpen ? '<span class="pill pill-accent">受付中</span>' : '<span class="pill">終了</span>'}
                  </div>
                  <div class="prop-meta">
                    <span class="num">総投票数 ${total}票</span>
                    <span>締切 ${formatJst(poll.closes_at_ms)}</span>
                  </div>
                  <div class="poll-options mt-sm">${optsHtml}</div>
                  ${
                    isOpen && !input.session
                      ? `<p class="muted mt-sm"><a href="${esc(loginUrl)}">Discord でログイン</a>するとここから直接投票できます（Discord のボタンからも投票可能）。</p>`
                      : ''
                  }
                </div>`;
              })
              .join('')}
          </div>
        </section>`
      : `<section class="block">
          <div class="block-head">
            <h2>住民投票・ポール</h2>
            <span class="muted num">0件</span>
          </div>
          <div class="status-strip">
            <span>現在、開催中の住民投票はありません（Discord の <code>/poll</code> または自律統治エージェントから作成できます）。</span>
          </div>
        </section>`;

  const execRunsBlock = `<section class="block">
    <div class="block-head">
      <h2>自律統治ログ</h2>
      <span class="muted num">${input.executiveRuns.length}件</span>
    </div>
    ${
      input.executiveRuns.length > 0
        ? `<div class="surface list-surface">
            ${input.executiveRuns
              .map((run) => {
                const actions = JSON.parse(run.actions_json || '[]') as Array<{
                  tool?: string;
                  ok?: boolean;
                  detail?: string;
                }>;
                const actionsHtml =
                  actions.length > 0
                    ? `<ul class="exec-actions">${actions
                        .slice(0, 6)
                        .map((a) => `<li><code>${esc(a.tool)}</code> ${esc(a.detail ?? '')}</li>`)
                        .join('')}</ul>`
                    : '';
                return `<div class="exec-run-row">
                  <div class="prop-top">
                    <div>
                      <code class="mono">${esc(run.trigger_id)}</code>
                      <span class="muted ml-xs">${esc(run.trigger_reason)}</span>
                    </div>
                    <span class="faint num">${formatJst(run.started_at_ms)}</span>
                  </div>
                  <div class="prop-summary">${esc(run.summary)}</div>
                  ${actionsHtml}
                  ${
                    run.initiated_proposal_id
                      ? `<div class="mt-xs"><a class="quiet-link" href="${base}/changes/${esc(run.initiated_proposal_id)}">起草された改正案を見る →</a></div>`
                      : ''
                  }
                </div>`;
              })
              .join('')}
          </div>`
        : '<div class="status-strip"><span>トリガー検知・定期スイープによる自律統治ログがここに記録されます。</span></div>'
    }
  </section>`;

  return `
    <div class="wrap-home">
      <div class="page-header">
        <h1>統治・改正</h1>
        <p class="page-lead">コード改正案（Git diff・Observer 投票）、メンバー全員の住民投票、および自律統治エージェントの調査・実行ログです。</p>
      </div>
      ${proposalsBlock}
      ${pollsBlock}
      ${execRunsBlock}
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
    meanScore?: number;
    supportCount?: number;
    opposeCount?: number;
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
                <span class="check-label">市民コンテキスト評価</span>
                <span class="check-val num">${score.meanScore ?? '—'} (+${score.supportCount ?? 0} / -${score.opposeCount ?? 0})</span>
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
  readonly myEvals: readonly CitizenEvalRow[];
  readonly saved: boolean;
  readonly returnTo: string;
}): string {
  const base = `/${esc(input.guildId)}`;
  const loginUrl = `/${encodeURIComponent(input.guildId)}/login?next=${encodeURIComponent(input.returnTo)}`;

  if (!input.session) {
    return `
      <div class="wrap-writing">
        <div class="page-header">
          <h1>自分の枠</h1>
          <p class="page-lead">このサーバーに望む雰囲気や仕組みへの考えを、あなたの言葉でそのまま置いておける場所です。</p>
        </div>

        <div class="surface login-preview">
          <div class="empty-title">メンバー全員に、同じ 2,000 文字の枠があります</div>
          <ul class="preview-points">
            <li>
              <strong>全員等しい発言枠</strong>
              発言の多い人も静かな人も、等しく最大 2,000 文字で自分の考えを伝えられます。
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

  const maxChars = input.row?.max_chars ?? 2000;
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
                <p class="muted">あくまで参考用の下書きです。下のボタンでエディタへ取り込まない限り反映されません。</p>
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
