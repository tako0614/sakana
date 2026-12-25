import { isProposalActive } from '../../../../constitution/proposal-state.ts';
import { esc } from '../security.ts';

export { isProposalActive };

/**
 * Shared Polity View Row Contracts, Human-Readable Labels, Badges, Diff Renderer & Workspace Tree.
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

const RULE_NAME_MAP: Readonly<Record<string, string>> = {
  'police/banned-word': '禁止語句',
  'police/short-burst-flood': '短時間連投（スパム）',
  'police/duplicate-spam': '同一内容の連続投稿',
  'police/mass-mention-abuse': '全体メンション乱用',
  'police/harassment-or-threat': '誹謗中傷・脅迫・攻撃行為',
  'police/self-harm-or-overdose': '自傷・過量摂取（OD）の助長・実行',
  'police/patrol-harassment': '巡回検知（ハラスメント・攻撃行為）',
  'police/patrol-spam': '巡回検知（スパム・荒らし）',
  'police/patrol-attack': '巡回検知（攻撃行為の手配・扇動）',
  'police/patrol-od': '巡回検知（OD・薬物乱用の助長）',
  'police/patrol-injection': '巡回検知（AI への不正指示）',
  'police/member-report': 'メンバー通報による規約違反',
  'police/user-report': 'メンバー通報による規約違反',
};

export function ruleNameLabel(ruleId: string): string {
  const key = String(ruleId ?? '').trim();
  if (!key) return 'ルール違反';
  return RULE_NAME_MAP[key] ?? key.replace(/^police\//, '');
}

const AUDIT_EVENT_MAP: Readonly<Record<string, string>> = {
  proposal_created: '議案を起草',
  proposal_enacted: '改正案を施行',
  proposal_rolled_back: '改正案をロールバック',
  proposal_rollback_conflict: 'ロールバック競合',
  proposal_draft_aborted: '起草を中止',
  court_patch_review: '違憲審査を実施',
  court_petition_adjudicated: '市民の違憲申立てに判決',
  governance_cycle_completed: '定期審議を完了',
  rule_case_filed: 'ルール違反を案件化',
  rule_case_adjudicated: '異議申し立てを再審',
  sanction_applied: '処分を適用',
  sanction_apply_failed: '処分の適用に失敗',
  sanction_revoked: '処分を解除',
  police_patrol_completed: '巡回パトロールで対処',
  police_severe_escalation: '重大違反を Observer へ通知',
  prompt_injection_flagged: '不正指示パターンを検知',
  prompt_injection_quarantined: '不正指示コンテキストを隔離評価',
  law_circuit_tripped: '法モジュールの安全遮断が作動',
  departed_member_web_action_ignored: '脱退メンバーの操作を無視',
  unhandled_rejection: '未処理例外を記録',
};

export function auditEventLabel(eventType: string): string {
  return AUDIT_EVENT_MAP[eventType] ?? eventType;
}

export function triggerLabel(triggerId: string): string {
  switch (triggerId) {
    case 'periodic_governance_cycle':
    case 'periodic_cycle':
    case 'scheduled':
      return '定期審議';
    case 'manual_command':
    case 'manual_govern_request':
    case 'observer_manual':
    case 'manual':
      return '手動実行';
    case 'court_remediation':
      return '違憲判断に伴う是正';
    default:
      return triggerId || '定期審議';
  }
}

export function flashErrorMessage(code: string | undefined): string | null {
  switch (code) {
    case 'rate_limit':
      return '短時間に送信が集中したため一時的に制限されています。少し待ってから再度お試しください。';
    case 'auto_cooldown':
      return '公開発言の反映は 5 分に 1 回までです。少し待ってから再度お試しください。';
    case 'closed':
      return 'この議案はすでに終了しているため投票できません。';
    case 'invalid_choice':
      return '現在の議案状態では選択できない操作です。';
    case 'appeal_closed':
      return 'この案件はすでに再審済み・確定済み、または異議申し立て期限（7日）を過ぎています。';
    case 'empty_defense':
      return '異議申し立ての内容を入力してください。';
    default:
      return null;
  }
}

export function tierLabel(tier: string): string {
  if (tier === 'constitutional') return 'Tier 3 · 憲法（24時間投票・過半数承認）';
  if (tier === 'restricted') return 'Tier 2 · 重要改正（24時間事前投票）';
  if (tier === 'forbidden') return '編集禁止領域';
  return 'Tier 1 · 通常改正（72時間ロールバック受付）';
}

export function tierPill(tier: string): string {
  if (tier === 'constitutional') return '<span class="pill pill-accent">Tier 3 憲法</span>';
  if (tier === 'restricted') return '<span class="pill pill-warn">Tier 2 重要改正</span>';
  if (tier === 'forbidden') return '<span class="pill pill-danger">物理層</span>';
  return '<span class="pill">Tier 1 通常改正</span>';
}

export function statusPill(status: string, tier?: string): string {
  const s = String(status || '').toLowerCase();
  if (s === 'finalized' || s === 'enacted') return '<span class="pill pill-ok">成立・確定</span>';
  if (s === 'enacted_post_veto' || s === 'objection_window') return '<span class="pill pill-ok">施行済み（ロールバック受付中）</span>';
  if (s === 'voting_window' || s === 'voting' || s === 'awaiting_observer') {
    return tier === 'constitutional'
      ? '<span class="pill pill-accent">憲法改正投票中</span>'
      : '<span class="pill pill-accent">投票受付中</span>';
  }
  if (s === 'proposed' || s === 'reviewed_approved' || s === 'awaiting_watchdog') {
    return '<span class="pill pill-accent">反映準備中</span>';
  }
  if (s === 'ballot_rejected') return '<span class="pill pill-danger">開票否決</span>';
  if (s === 'court_rejected') return '<span class="pill pill-danger">違憲審査却下</span>';
  if (s === 'sandbox_failed') return '<span class="pill pill-danger">自動検証失敗</span>';
  if (s === 'stale_conflict') return '<span class="pill pill-warn">差分競合</span>';
  if (s === 'forbidden') return '<span class="pill pill-danger">編集禁止領域</span>';
  if (s === 'rejected' || s === 'failed') return '<span class="pill pill-danger">否決</span>';
  if (s === 'rolled_back' || s === 'boot_rollback') return '<span class="pill pill-warn">ロールバック</span>';
  if (s === 'rollback_conflict') return '<span class="pill pill-danger">ロールバック要確認</span>';
  if (s === 'expired') return '<span class="pill">期限終了</span>';
  return `<span class="pill pill-accent">${esc(status || '審査中')}</span>`;
}

export function courtVerdictPill(p: Pick<ProposalRow, 'status' | 'court_approved' | 'court_notes'>): string {
  const s = String(p.status || '').toLowerCase();
  if (s === 'sandbox_failed' || s === 'forbidden') return '<span class="pill">未審査</span>';
  if (p.court_approved) return '<span class="pill pill-ok">合憲</span>';
  if (s === 'court_rejected' || String(p.court_notes || '').trim().length > 0) {
    return '<span class="pill pill-danger">違憲・却下</span>';
  }
  return '<span class="pill">審査待ち</span>';
}

export function courtVerdictText(p: Pick<ProposalRow, 'status' | 'court_approved' | 'court_notes'>): string {
  const s = String(p.status || '').toLowerCase();
  if (s === 'sandbox_failed' || s === 'forbidden') return '未審査';
  if (p.court_approved) return '合憲';
  if (s === 'court_rejected' || String(p.court_notes || '').trim().length > 0) return '違憲・却下';
  return '審査待ち';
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
  if (s === 'acquitted') return '<span class="pill pill-ok">処分取消（違反なし）</span>';
  if (s === 'sanctioned') {
    return hasDefense
      ? '<span class="pill pill-danger">処分確定</span>'
      : '<span class="pill pill-danger">処分適用中</span>';
  }
  if (s === 'adjudicating') return '<span class="pill pill-warn">再審中</span>';
  if (s === 'awaiting_defense') return '<span class="pill pill-accent">異議受付中</span>';
  if (s === 'revoked') return '<span class="pill">取消済み</span>';
  return `<span class="pill">${esc(status)}</span>`;
}

export function severityLabel(severity: string): string {
  if (severity === 'high') return '重大';
  if (severity === 'low') return '軽度';
  return '中程度';
}

export function docKindLabel(kind: string): string {
  if (kind === 'whitepaper') return '現況白書';
  if (kind === 'epoch') return '時代史';
  if (kind === 'dossier' || kind === 'topic') return 'トピック資料';
  if (kind === 'sunset' || kind === 'sunset_review') return '定期見直し';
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
  const hasRuleGuide = tree.files.some((f) => f.path === 'laws/governance/rule-guide.ts');

  return `
    ${
      hasCharter || hasPoliceRules || hasRuleGuide
        ? `<div class="tree-section">
            ${hasCharter ? `<a class="tree-root-link${active.kind === 'blob' && active.path === 'constitution/charter.ts' ? ' active' : ''}" href="${base}/blob/constitution/charter.ts"><span>現行憲法</span><span class="faint mono">charter</span></a>` : ''}
            ${hasRuleGuide ? `<a class="tree-root-link${active.kind === 'blob' && active.path === 'laws/governance/rule-guide.ts' ? ' active' : ''}" href="${base}/blob/laws/governance/rule-guide.ts"><span>かんたんルール</span><span class="faint mono">guide</span></a>` : ''}
            ${hasPoliceRules ? `<a class="tree-root-link${active.kind === 'blob' && active.path === 'laws/police/rules.ts' ? ' active' : ''}" href="${base}/blob/laws/police/rules.ts"><span>警察ルール</span><span class="faint mono">rules</span></a>` : ''}
          </div>`
        : ''
    }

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
        <summary><span>白書・歴史</span><span class="faint num">${tree.docs.length}</span></summary>
        <div class="tree-children">${renderDocLinks(tree.docs) || '<span class="faint">準備中</span>'}</div>
      </details>
    </div>

    <div class="tree-section">
      <a class="tree-root-link${active.kind === 'audit' ? ' active' : ''}" href="${base}/audit"><span>監査ログ</span><span class="faint mono">SHA-256</span></a>
    </div>
  `;
}

export function wrapUnifiedWorkspace(input: { readonly treeHtml: string; readonly mainHtml: string; readonly tocHtml?: string }): string {
  const hasToc = Boolean(input.tocHtml);
  return `
    <div class="wrap-code">
      <details class="surface toc-mobile">
        <summary>コード・白書・監査ツリーを開く</summary>
        <div class="toc-mobile-body">${input.treeHtml}${input.tocHtml ?? ''}</div>
      </details>
      <div class="workspace-grid${hasToc ? ' workspace-grid-toc' : ''}">
        <aside class="surface workspace-tree" aria-label="稼働コードツリー">${input.treeHtml}</aside>
        <div>
          ${hasToc ? `<details class="surface toc-tablet"><summary>目次</summary><div class="toc-mobile-body">${input.tocHtml}</div></details>` : ''}
          ${input.mainHtml}
        </div>
        ${hasToc ? `<aside class="reading-toc" aria-label="目次">${input.tocHtml}</aside>` : ''}
      </div>
    </div>
  `;
}
