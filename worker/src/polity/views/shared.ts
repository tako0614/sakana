import { isProposalActive } from '../../../../constitution/proposal-state.ts';
import type { KernelMeta } from '../layout.ts';
import { esc, safeJsonParse } from '../security.ts';

export { isProposalActive };

/**
 * Shared Polity View Contracts, Minimal SVG Icons, Badges, Diff Renderer & Git-Native Workspace Shell.
 */

export interface CharterMeta {
  readonly version: string;
  readonly activeVersion?: string;
  readonly gitBranch?: string;
  readonly gitCommitCount?: number;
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

export interface TelemetryMeta {
  readonly activeCommit?: string;
  readonly loadedDomains?: number;
  readonly contextStats?: {
    readonly humanCount?: number;
    readonly autoDraftCount?: number;
    readonly deletedUnknownCount?: number;
    readonly activeVoterCount?: number;
  };
}

export interface CodeFileSummary {
  readonly path: string;
  readonly tier: string;
  readonly size_bytes?: number;
}

export interface CodeFileRow extends CodeFileSummary {
  readonly commit_sha: string;
  readonly sha256: string;
  readonly size_bytes: number;
  readonly content: string;
  readonly updated_at_ms: number;
}

export interface CodeSearchHit {
  readonly path: string;
  readonly tier: string;
  readonly pathMatched: boolean;
  readonly matches: readonly { readonly line: number; readonly text: string }[];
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
  readonly window_ends_at_ms?: number | null;
  readonly discord_links_json?: string;
  readonly created_at_ms: number;
  readonly updated_at_ms: number;
}

export interface GitCommitRow {
  readonly sha: string;
  readonly parent_sha: string | null;
  readonly tag_name: string | null;
  readonly subject: string;
  readonly body: string;
  readonly author_name: string;
  readonly committed_at_ms: number;
  readonly files_json: string;
  readonly diff_text: string;
  readonly proposal_id: string | null;
}

export interface CourtPetitionRow {
  readonly petition_id: string;
  readonly petitioner_user_id: string;
  readonly subject: string;
  readonly reason: string;
  readonly verdict: string;
  readonly tag_name: string;
  readonly summary: string;
  readonly notes: string;
  readonly remediation_paths_json: string;
  readonly remediation_pending: number;
  readonly thread_url: string | null;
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
  readonly court_thread_url?: string | null;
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

/* ---------- Crisp Inline SVG Icons (16px, stroke=1.7, zero external deps) ---------- */
export const ICON_FOLDER =
  '<svg class="ico ico-folder" viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"><path fill="currentColor" d="M1.75 2.5A1.75 1.75 0 0 0 0 4.25v8.5C0 13.716.784 14.5 1.75 14.5h12.5A1.75 1.75 0 0 0 16 12.75v-6.5A1.75 1.75 0 0 0 14.25 4.5H7.5a.25.25 0 0 1-.2-.1l-.9-1.2C6.07 2.76 5.55 2.5 5 2.5H1.75Z"/></svg>';
export const ICON_FILE =
  '<svg class="ico ico-file" viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"><path fill="currentColor" d="M2 1.75C2 .784 2.784 0 3.75 0h6.586c.464 0 .909.184 1.237.513l2.914 2.914c.329.328.513.773.513 1.237v9.586A1.75 1.75 0 0 1 13.25 16h-9.5A1.75 1.75 0 0 1 2 14.25Zm1.75-.25a.25.25 0 0 0-.25.25v12.5c0 .138.112.25.25.25h9.5a.25.25 0 0 0 .25-.25V6h-2.75A1.75 1.75 0 0 1 9 4.25V1.5Zm6.75.062V4.25c0 .138.112.25.25.25h2.688l-.011-.013-2.914-2.914-.013-.011Z"/></svg>';
export const ICON_BRANCH =
  '<svg class="ico" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M9.5 3.25a2.25 2.25 0 1 1 3 2.122V6A2.5 2.5 0 0 1 10 8.5H6a1 1 0 0 0-1 1v1.128a2.251 2.251 0 1 1-1.5 0V5.372a2.25 2.25 0 1 1 1.5 0v1.836A2.493 2.493 0 0 1 6 7h4a1 1 0 0 0 1-1v-.628A2.25 2.25 0 0 1 9.5 3.25Zm-6 0a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0Zm8.25-.75a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5ZM4.25 12a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Z"/></svg>';
export const ICON_COMMIT =
  '<svg class="ico" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M11.93 8.5a4.002 4.002 0 0 1-7.86 0H.75a.75.75 0 0 1 0-1.5h3.32a4.002 4.002 0 0 1 7.86 0h3.32a.75.75 0 0 1 0 1.5Zm-1.43-.75a2.5 2.5 0 1 0-5 0 2.5 2.5 0 0 0 5 0Z"/></svg>';
export const ICON_CLOCK =
  '<svg class="ico" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path fill="currentColor" d="M8 0a8 8 0 1 1 0 16A8 8 0 0 1 8 0ZM1.5 8a6.5 6.5 0 1 0 13 0 6.5 6.5 0 0 0-13 0Zm7-3.25v2.992l2.028.812a.75.75 0 0 1-.557 1.392l-2.5-1A.751.751 0 0 1 7 8.25v-3.5a.75.75 0 0 1 1.5 0Z"/></svg>';
export const ICON_EXTERNAL =
  '<svg class="ico" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path fill="currentColor" d="M3.75 2h3.5a.75.75 0 0 1 0 1.5h-3.5a.25.25 0 0 0-.25.25v8.5c0 .138.112.25.25.25h8.5a.25.25 0 0 0 .25-.25v-3.5a.75.75 0 0 1 1.5 0v3.5A1.75 1.75 0 0 1 12.25 14h-8.5A1.75 1.75 0 0 1 2 12.25v-8.5C2 2.784 2.784 2 3.75 2Zm6.854-1h4.146a.25.25 0 0 1 .25.25v4.146a.25.25 0 0 1-.427.177L13.03 4.03 9.28 7.78a.751.751 0 0 1-1.042-.018.751.751 0 0 1-.018-1.042l3.75-3.75-1.543-1.543A.25.25 0 0 1 10.604 1Z"/></svg>';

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
    case 'petition_cooldown':
      return '違憲審査の申立ては 10 分に 1 回までです。少し待ってから再度お試しください。';
    case 'empty_petition':
      return '違憲審査の対象と理由を両方入力してください。';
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

export function formatBytes(bytes: number | undefined): string {
  const n = Number(bytes ?? 0);
  if (!Number.isFinite(n) || n <= 0) return '—';
  if (n < 1024) return `${n} B`;
  return `${(n / 1024).toFixed(1)} KB`;
}

export function formatRemainingShort(deadlineMs: number | null | undefined, nowMs = Date.now()): string | null {
  if (!deadlineMs || !Number.isFinite(deadlineMs) || deadlineMs <= 0) return null;
  const diff = deadlineMs - nowMs;
  if (diff <= 0) return '締切処理待ち';
  const totalMin = Math.ceil(diff / 60_000);
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) return `あと ${days}日 ${hours}時間`;
  if (hours > 0) return `あと ${hours}時間 ${mins}分`;
  return `あと ${mins}分`;
}

export function tierLabel(tier: string): string {
  if (tier === 'constitutional') return 'Tier 3 · 憲法（24時間投票・過半数承認）';
  if (tier === 'restricted') return 'Tier 2 · 重要改正（24時間事前投票）';
  if (tier === 'forbidden') return '編集禁止領域';
  return 'Tier 1 · 通常改正（72時間ロールバック受付）';
}

export function tierPill(tier: string): string {
  if (tier === 'constitutional') return '<span class="pill pill-accent">Tier 3 憲法</span>';
  if (tier === 'restricted') return '<span class="pill pill-warn">Tier 2 重要</span>';
  if (tier === 'forbidden') return '<span class="pill pill-danger">物理層</span>';
  return '<span class="pill">Tier 1 通常</span>';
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

export function petitionVerdictPill(verdict: string, tagName?: string): string {
  const v = String(verdict || '').toLowerCase();
  if (v === 'constitutional') return `<span class="pill pill-ok">${esc(tagName || '合憲')}</span>`;
  if (v === 'unconstitutional') return `<span class="pill pill-danger">${esc(tagName || '違憲')}</span>`;
  if (v === 'pending') return `<span class="pill pill-accent">${esc(tagName || '審理中')}</span>`;
  if (v === 'dismissed') return `<span class="pill">${esc(tagName || '棄却')}</span>`;
  return `<span class="pill pill-warn">${esc(tagName || '判断不能')}</span>`;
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

export interface ParsedDiffFile {
  readonly id: string;
  readonly path: string;
  readonly additions: number;
  readonly deletions: number;
  readonly lines: readonly string[];
}

export function parseUnifiedDiff(diffText: string): ParsedDiffFile[] {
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
    return [{ id: 'diff-file-0', path: '変更差分', additions, deletions, lines }];
  }
  return chunks.map((chunk, idx) => {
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
    return { id: `diff-file-${idx}`, path, additions, deletions, lines };
  });
}

export function computeDiffTotals(diffText: string): { readonly files: number; readonly additions: number; readonly deletions: number } {
  const parsed = parseUnifiedDiff(diffText);
  let additions = 0;
  let deletions = 0;
  for (const f of parsed) {
    additions += f.additions;
    deletions += f.deletions;
  }
  return { files: parsed.length, additions, deletions };
}

export function renderDiffBlocks(
  base: string,
  diffText: string,
  options: { readonly showFileIndex?: boolean } = {},
): string {
  const files = parseUnifiedDiff(diffText);
  if (files.length === 0) return '<div class="surface surface-pad-sm muted">差分はまだありません。</div>';

  const totalAdd = files.reduce((acc, f) => acc + f.additions, 0);
  const totalDel = files.reduce((acc, f) => acc + f.deletions, 0);

  const indexHtml =
    options.showFileIndex && files.length > 1
      ? `<div class="surface diff-index">
          <div class="diff-index-head">
            <span class="num"><strong>${files.length}</strong> ファイル変更（<span class="stat-add">+${totalAdd}</span> <span class="stat-del">-${totalDel}</span>）</span>
            <div class="btn-row">
              <button type="button" class="text-btn" data-diff-toggle="expand">すべて展開</button>
              <span class="faint">·</span>
              <button type="button" class="text-btn" data-diff-toggle="collapse">すべて折りたたむ</button>
            </div>
          </div>
          <ul class="diff-index-list">
            ${files
              .map(
                (f) => `<li>
                  <a class="mono" href="#${esc(f.id)}">${esc(f.path)}</a>
                  <span class="diff-stats"><span class="stat-add">+${f.additions}</span><span class="stat-del">-${f.deletions}</span></span>
                </li>`,
              )
              .join('')}
          </ul>
        </div>`
      : '';

  const cardsHtml = files
    .map((f) => {
      const canLink = f.path.startsWith('constitution/') || f.path.startsWith('laws/') || f.path.startsWith('worker/src/polity/');
      const blobLink = canLink
        ? `<a class="quiet-link" href="${base}/blob/${esc(f.path)}">ファイルを見る</a>`
        : '';
      const bodyHtml = f.lines
        .map((line) => {
          let cls = 'diff-line';
          if (line.startsWith('+') && !line.startsWith('+++')) cls += ' diff-add';
          else if (line.startsWith('-') && !line.startsWith('---')) cls += ' diff-del';
          else if (line.startsWith('@@') || line.startsWith('diff --git')) cls += ' diff-hunk';
          return `<div class="${cls}">${esc(line)}</div>`;
        })
        .join('');
      return `<details class="diff-card" id="${esc(f.id)}" open>
        <summary class="diff-head">
          <span class="diff-file-title mono">${esc(f.path)}</span>
          <div class="diff-head-right">
            <span class="diff-stats"><span class="stat-add">+${f.additions}</span><span class="stat-del">-${f.deletions}</span></span>
            ${blobLink}
          </div>
        </summary>
        <div class="diff-body">${bodyHtml}</div>
      </details>`;
    })
    .join('');

  return `${indexHtml}${cardsHtml}`;
}

export function renderClickableBreadcrumbs(base: string, relPath: string, isFile: boolean): string {
  const clean = relPath.replace(/^\/+|\/+$/g, '');
  if (!clean) {
    return `<div class="crumb-path"><span class="crumb-current mono">sakana-evex</span></div>`;
  }
  const segs = clean.split('/');
  const parts: string[] = [`<a class="mono" href="${base}/code">sakana-evex</a>`];
  for (let i = 0; i < segs.length; i += 1) {
    const seg = segs[i]!;
    const isLast = i === segs.length - 1;
    const prefix = segs.slice(0, i + 1).join('/');
    parts.push('<span>/</span>');
    if (isLast && isFile) {
      parts.push(`<span class="crumb-current mono">${esc(seg)}</span>`);
    } else if (isLast) {
      parts.push(`<span class="crumb-current mono">${esc(seg)}</span>`);
    } else {
      parts.push(`<a class="mono" href="${base}/tree/${esc(prefix)}">${esc(seg)}</a>`);
    }
  }
  return `<div class="crumb-path">${parts.join('')}</div>`;
}

export type RepoSubTab = 'files' | 'commits' | 'chronicle' | 'audit' | 'search';

export function renderRepoHeaderBar(
  guildId: string,
  kernel: KernelMeta,
  activeSubTab: RepoSubTab,
  searchQuery = '',
): string {
  const base = `/${esc(guildId)}`;
  const branch = kernel.gitBranch || 'polity-active';
  const shortSha = (kernel.activeCommit || 'genesis').slice(0, 7);
  const tagText = kernel.activeVersion ? ` · ${kernel.activeVersion}` : '';
  const commitCountText = typeof kernel.gitCommitCount === 'number' && kernel.gitCommitCount > 0 ? ` (${kernel.gitCommitCount})` : '';
  const repoUrl =
    kernel.publicRepoUrl && /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(kernel.publicRepoUrl)
      ? kernel.publicRepoUrl
      : null;

  const subTabs: Array<{ id: RepoSubTab; label: string; href: string }> = [
    { id: 'files', label: 'ファイル', href: `${base}/code` },
    { id: 'commits', label: `コミット${commitCountText}`, href: `${base}/commits` },
    { id: 'chronicle', label: '白書・歴史', href: `${base}/chronicle` },
    { id: 'audit', label: '監査ログ', href: `${base}/audit` },
  ];

  return `
    <div class="repo-header surface">
      <div class="repo-header-top">
        <div class="repo-ident">
          <span class="git-ref-pill mono" title="稼働中の Git ブランチ・バージョン・HEAD">${ICON_BRANCH}<span>${esc(branch)}${esc(tagText)}</span><span class="faint">${esc(shortSha)}</span></span>
          ${
            repoUrl
              ? `<a class="quiet-link repo-ext-link" href="${esc(kernel.activeVersion ? `${repoUrl}/tree/${encodeURIComponent(kernel.activeVersion)}` : repoUrl)}" target="_blank" rel="noopener noreferrer">GitHub ${ICON_EXTERNAL}</a>`
              : ''
          }
        </div>
        <form method="GET" action="${base}/search" class="repo-search-form" role="search">
          <input
            type="search"
            id="repo-search-input"
            name="q"
            class="repo-search-input"
            value="${esc(searchQuery)}"
            placeholder="ファイル・コードを検索（/）"
            aria-label="ファイル・コードを検索"
          >
        </form>
      </div>
      <div class="repo-subtabs" role="navigation" aria-label="コードリポジトリメニュー">
        ${subTabs
          .map(
            (t) =>
              `<a class="repo-subtab${activeSubTab === t.id ? ' active' : ''}" href="${t.href}">${esc(t.label)}</a>`,
          )
          .join('')}
      </div>
    </div>
  `;
}

export function renderUnifiedTreeHtml(
  guildId: string,
  tree: WorkspaceTreeData,
  active:
    | { kind: 'tree'; dirPath: string }
    | { kind: 'blob'; path: string }
    | { kind: 'commits' }
    | { kind: 'search' }
    | { kind: 'chronicle'; docKey: string }
    | { kind: 'audit' },
): string {
  const base = `/${esc(guildId)}`;
  const constitutionFiles = tree.files.filter((f) => f.path.startsWith('constitution/'));
  const lawFiles = tree.files.filter((f) => f.path.startsWith('laws/'));
  const webFiles = tree.files.filter((f) => f.path.startsWith('worker/src/polity/'));

  const activePath =
    active.kind === 'blob' ? active.path : active.kind === 'tree' ? active.dirPath : '';
  const openConstitution = activePath === 'constitution' || activePath.startsWith('constitution/');
  const openLaws = activePath === 'laws' || activePath.startsWith('laws/');
  const openWeb = activePath === 'worker/src/polity' || activePath.startsWith('worker/src/polity/');
  const openChronicle = active.kind === 'chronicle';

  const renderFileLinks = (items: readonly CodeFileSummary[], stripPrefix: string) =>
    items
      .map((f) => {
        const short = f.path.startsWith(stripPrefix) ? f.path.slice(stripPrefix.length) : f.path;
        const isActive = active.kind === 'blob' && active.path === f.path;
        return `<a class="tree-link tree-file${isActive ? ' active' : ''}" data-tree-path="${esc(f.path.toLowerCase())}" href="${base}/blob/${esc(f.path)}" title="${esc(f.path)}">${esc(short)}</a>`;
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
        const folderPath = fullPrefix.replace(/\/$/, '');
        const isGroupOpen = activePath === folderPath || activePath.startsWith(fullPrefix);
        return `<details class="tree-folder"${isGroupOpen ? ' open' : ''}>
          <summary><span>${esc(prefix)}</span><span class="faint num">${list.length}</span></summary>
          <div class="tree-children">${renderFileLinks(list, fullPrefix)}</div>
        </details>`;
      })
      .join('');
    return `${renderFileLinks(rootFiles, 'laws/')}${groupHtml}`;
  };

  const hasConstitutionMd = tree.files.some((f) => f.path === 'constitution/CONSTITUTION.md');
  const hasCharter = tree.files.some((f) => f.path === 'constitution/charter.ts');
  const hasPoliceRules = tree.files.some((f) => f.path === 'laws/police/rules.ts');

  return `
    <div class="tree-filter-wrap">
      <input type="search" class="tree-filter-input" placeholder="ファイル絞り込み…" aria-label="ツリー内のファイルを絞り込む">
    </div>

    ${
      hasConstitutionMd || hasCharter || hasPoliceRules
        ? `<div class="tree-section">
            <a class="tree-root-link${active.kind === 'tree' && active.dirPath === '' ? ' active' : ''}" href="${base}/code"><span>リポジトリ概要</span><span class="faint mono">/</span></a>
            ${hasConstitutionMd ? `<a class="tree-root-link${active.kind === 'blob' && active.path === 'constitution/CONSTITUTION.md' ? ' active' : ''}" href="${base}/blob/constitution/CONSTITUTION.md"><span>憲法本文</span><span class="faint mono">md</span></a>` : ''}
            ${hasCharter ? `<a class="tree-root-link${active.kind === 'blob' && active.path === 'constitution/charter.ts' ? ' active' : ''}" href="${base}/blob/constitution/charter.ts"><span>憲法コード</span><span class="faint mono">ts</span></a>` : ''}
            ${hasPoliceRules ? `<a class="tree-root-link${active.kind === 'blob' && active.path === 'laws/police/rules.ts' ? ' active' : ''}" href="${base}/blob/laws/police/rules.ts"><span>警察ルール</span><span class="faint mono">ts</span></a>` : ''}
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
      <a class="tree-root-link${active.kind === 'commits' ? ' active' : ''}" href="${base}/commits"><span>コミット履歴</span><span class="faint mono">git</span></a>
      <a class="tree-root-link${active.kind === 'audit' ? ' active' : ''}" href="${base}/audit"><span>監査ログ</span><span class="faint mono">SHA-256</span></a>
    </div>
  `;
}

export function wrapUnifiedWorkspace(input: {
  readonly guildId: string;
  readonly kernel: KernelMeta;
  readonly activeSubTab: RepoSubTab;
  readonly searchQuery?: string;
  readonly treeHtml: string;
  readonly mainHtml: string;
  readonly tocHtml?: string;
}): string {
  const hasToc = Boolean(input.tocHtml);
  return `
    <div class="wrap-code">
      ${renderRepoHeaderBar(input.guildId, input.kernel, input.activeSubTab, input.searchQuery)}
      <details class="surface toc-mobile mt-sm">
        <summary>ファイル・白書・監査ツリーを開く</summary>
        <div class="toc-mobile-body">${input.treeHtml}${input.tocHtml ?? ''}</div>
      </details>
      <div class="workspace-grid mt-md${hasToc ? ' workspace-grid-toc' : ''}">
        <aside class="surface workspace-tree" aria-label="稼働コードツリー">${input.treeHtml}</aside>
        <div class="workspace-main">
          ${hasToc ? `<details class="surface toc-tablet"><summary>目次</summary><div class="toc-mobile-body">${input.tocHtml}</div></details>` : ''}
          ${input.mainHtml}
        </div>
        ${hasToc ? `<aside class="reading-toc" aria-label="目次">${input.tocHtml}</aside>` : ''}
      </div>
    </div>
  `;
}

export function parseDiscordLinks(raw: string | undefined): {
  readonly parliamentThreadUrl?: string;
  readonly courtThreadUrl?: string;
  readonly voteMessageUrl?: string;
} {
  const parsed = safeJsonParse<Record<string, unknown>>(raw ?? '{}', {});
  const okUrl = (v: unknown): string | undefined =>
    typeof v === 'string' && v.startsWith('https://discord.com/channels/') ? v : undefined;
  return {
    parliamentThreadUrl: okUrl(parsed.parliamentThreadUrl),
    courtThreadUrl: okUrl(parsed.courtThreadUrl),
    voteMessageUrl: okUrl(parsed.voteMessageUrl),
  };
}
