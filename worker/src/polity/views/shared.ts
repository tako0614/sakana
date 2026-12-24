import { isProposalActive } from '../../../../constitution/proposal-state.ts';
import { esc } from '../security.ts';

export { isProposalActive };

/**
 * Shared Polity View Row Contracts, Badges, Diff Renderer & Workspace Tree (`worker/src/polity/views/shared.ts`).
 */

export interface CharterMeta {
  readonly version: string;
  readonly activeVersion?: string;
  readonly publicRepoUrl?: string;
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
  /** Approval percentage in [0, 100], or < 0 when irrelevant (abstention). */
  readonly score: number;
  readonly reason: string;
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

export interface PoliceCaseRow {
  readonly case_id: string;
  readonly rule_id: string;
  readonly status: string;
  readonly severity: string;
  readonly evidence_summary: string;
  readonly defense_text: string | null;
  readonly verdict_reason: string;
  readonly active_sanction_summary: string;
  readonly active_sanction_expires_at_ms: number | null;
  readonly created_at_ms: number;
  readonly updated_at_ms: number;
}

export interface PoliceCaseStatRow {
  readonly rule_id: string;
  readonly status: string;
  readonly cnt: number;
}

export interface WorkspaceTreeData {
  readonly files: readonly CodeFileSummary[];
  readonly docs: readonly ChronicleSummary[];
}

export function tierLabel(tier: string): string {
  if (tier === 'constitutional') return 'Tier 3 · 憲法';
  if (tier === 'restricted') return 'Tier 2 · 制限法 (事前24h)';
  if (tier === 'forbidden') return '改変不可';
  return 'Tier 1 · 通常法 (事後72h)';
}

export function tierPill(tier: string): string {
  if (tier === 'constitutional') return '<span class="pill pill-accent">Tier 3 憲法</span>';
  if (tier === 'restricted') return '<span class="pill pill-warn">Tier 2 制限法</span>';
  if (tier === 'forbidden') return '<span class="pill pill-danger">物理層</span>';
  return '<span class="pill">Tier 1 通常法</span>';
}

export function statusPill(status: string): string {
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
  if (s === 'rollback_conflict') return '<span class="pill pill-danger">ロールバック競合（要確認）</span>';
  if (s === 'expired') return '<span class="pill">期限終了</span>';
  return `<span class="pill pill-accent">${esc(status || '審査中')}</span>`;
}

export function approvalPill(approvalPct: number | null): string {
  if (approvalPct === null || !Number.isFinite(approvalPct) || approvalPct < 0) {
    return '<span class="pill">無関係（棄権）</span>';
  }
  const pct = Math.round(Math.max(0, Math.min(100, approvalPct)) * 10) / 10;
  if (pct > 50) return `<span class="pill pill-ok num">賛成 ${pct}%</span>`;
  if (pct < 50) return `<span class="pill pill-danger num">賛成 ${pct}%</span>`;
  return '<span class="pill num">中立 50%</span>';
}

export function caseStatusPill(status: string, hasDefense = false): string {
  const s = String(status || '').toLowerCase();
  if (s === 'acquitted') return '<span class="pill pill-ok">無罪・処罰取消</span>';
  if (s === 'sanctioned') {
    return hasDefense
      ? '<span class="pill pill-danger">違反確定（異議棄却）</span>'
      : '<span class="pill pill-danger">違反・処罰済</span>';
  }
  if (s === 'adjudicating') return '<span class="pill pill-warn">再審中</span>';
  if (s === 'awaiting_defense') return '<span class="pill pill-accent">違反・異議受付中</span>';
  if (s === 'revoked') return '<span class="pill">取消済</span>';
  return `<span class="pill">${esc(status)}</span>`;
}

export function severityLabel(severity: string): string {
  if (severity === 'high') return '重大';
  if (severity === 'low') return '軽微';
  return '通常';
}

export function docKindLabel(kind: string): string {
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

export function renderDiffBlocks(base: string, diffText: string): string {
  const files = parseUnifiedDiff(diffText);
  if (files.length === 0) return '<div class="surface surface-pad-sm muted">差分はまだありません。</div>';
  return files
    .map((f) => {
      const canLink = f.path.startsWith('constitution/') || f.path.startsWith('laws/') || f.path.startsWith('worker/src/polity/');
      const titleEl = canLink ? `<a class="mono" href="${base}/blob/${esc(f.path)}">${esc(f.path)}</a>` : `<span class="mono">${esc(f.path)}</span>`;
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
          <div class="diff-stats"><span class="stat-add">+${f.additions}</span><span class="stat-del">-${f.deletions}</span></div>
        </div>
        <div class="diff-body">${bodyHtml}</div>
      </div>`;
    })
    .join('');
}

export function renderUnifiedTreeHtml(
  guildId: string,
  tree: WorkspaceTreeData,
  active: { kind: 'blob'; path: string } | { kind: 'chronicle'; docKey: string } | { kind: 'audit' },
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

  const renderNestedLawTree = (items: readonly CodeFileSummary[]): string => {
    if (items.length === 0) return '<span class="faint">同期待機中</span>';
    const rootFiles: CodeFileSummary[] = [];
    const groups = new Map<string, CodeFileSummary[]>();
    for (const f of items) {
      const rel = f.path.startsWith('laws/') ? f.path.slice(5) : f.path;
      const parts = rel.split('/');
      if (parts.length === 1) {
        rootFiles.push(f);
        continue;
      }
      const groupKey = parts[0] === 'society' && parts.length >= 3 ? `society/${parts[1]}/` : `${parts[0]}/`;
      const list = groups.get(groupKey) ?? [];
      list.push(f);
      groups.set(groupKey, list);
    }
    const groupHtml = [...groups.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([prefix, list]) => {
        const fullPrefix = `laws/${prefix}`;
        const isGroupOpen = active.kind === 'blob' && active.path.startsWith(fullPrefix);
        return `<details class="tree-folder"${isGroupOpen ? ' open' : ''}>
          <summary><span>${esc(prefix)}</span><span class="faint num">${list.length}</span></summary>
          <div class="tree-children">${renderFileLinks(list, fullPrefix)}</div>
        </details>`;
      })
      .join('');
    return `${renderFileLinks(rootFiles, 'laws/')}${groupHtml}`;
  };

  const hasPoliceRules = tree.files.some((f) => f.path === 'laws/police/rules.ts');
  const hasCharter = tree.files.some((f) => f.path === 'constitution/charter.ts');

  return `
    <div class="tree-section">
      ${hasCharter ? `<a class="tree-root-link${active.kind === 'blob' && active.path === 'constitution/charter.ts' ? ' active' : ''}" href="${base}/blob/constitution/charter.ts"><span>現行憲法</span><span class="faint">charter</span></a>` : ''}
      ${hasPoliceRules ? `<a class="tree-root-link${active.kind === 'blob' && active.path === 'laws/police/rules.ts' ? ' active' : ''}" href="${base}/blob/laws/police/rules.ts"><span>警察・禁止条件</span><span class="faint">rules</span></a>` : ''}
      <a class="tree-root-link" href="${base}/parliament"><span>国会</span><span class="faint">議案・記録</span></a>
      <a class="tree-root-link" href="${base}/court"><span>裁判所</span><span class="faint">審査・弁明</span></a>
      <a class="tree-root-link" href="${base}/context"><span>コンテキスト</span></a>
    </div>

    <div class="tree-section">
      <details class="tree-folder"${openConstitution ? ' open' : ''}>
        <summary><span>constitution/</span><span class="faint num">${constitutionFiles.length}</span></summary>
        <div class="tree-children">${renderFileLinks(constitutionFiles, 'constitution/') || '<span class="faint">同期待機中</span>'}</div>
      </details>
    </div>

    <div class="tree-section">
      <details class="tree-folder"${openLaws ? ' open' : ''}>
        <summary><span>laws/</span><span class="faint num">${lawFiles.length}</span></summary>
        <div class="tree-children">${renderNestedLawTree(lawFiles)}</div>
      </details>
    </div>

    ${
      webFiles.length > 0
        ? `<div class="tree-section">
            <details class="tree-folder"${openWeb ? ' open' : ''}>
              <summary><span>worker/src/polity/</span><span class="faint num">${webFiles.length}</span></summary>
              <div class="tree-children">${renderFileLinks(webFiles, 'worker/src/polity/')}</div>
            </details>
          </div>`
        : ''
    }

    <div class="tree-section">
      <details class="tree-folder"${openChronicle ? ' open' : ''}>
        <summary><span>chronicle/</span><span class="faint num">${tree.docs.length}</span></summary>
        <div class="tree-children">${renderDocLinks(tree.docs) || '<span class="faint">準備中</span>'}</div>
      </details>
    </div>

    <div class="tree-section">
      <a class="tree-root-link${active.kind === 'audit' ? ' active' : ''}" href="${base}/audit"><span class="mono">audit</span><span class="faint">SHA-256</span></a>
    </div>
  `;
}

export function wrapUnifiedWorkspace(input: { readonly treeHtml: string; readonly mainHtml: string; readonly tocHtml?: string }): string {
  const hasToc = Boolean(input.tocHtml);
  return `
    <div class="wrap-code">
      <details class="surface toc-mobile">
        <summary>コード・白書・記録ツリーを開く</summary>
        <div class="toc-mobile-body">${input.treeHtml}${input.tocHtml ?? ''}</div>
      </details>
      <div class="workspace-grid${hasToc ? ' workspace-grid-toc' : ''}">
        <aside class="surface workspace-tree" aria-label="稼働コードツリー">${input.treeHtml}</aside>
        <div>${input.mainHtml}</div>
        ${hasToc ? `<aside class="reading-toc" aria-label="目次">${input.tocHtml}</aside>` : ''}
      </div>
    </div>
  `;
}
