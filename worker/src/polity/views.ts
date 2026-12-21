import type { Session } from '../wiki/types.ts';
import { esc, formatJst, renderSafeMarkdown, renderSafeMarkdownWithToc } from './security.ts';

export interface CharterMeta {
  readonly version: string;
  readonly activeCommit?: string;
  readonly canonicalLawModel?: { readonly provider: string; readonly model: string };
  readonly maxCitizenContextChars?: number;
  readonly articles?: readonly { readonly article: number; readonly title: string; readonly text: string }[];
  readonly markdown?: string;
}

export interface LawModuleMeta {
  readonly domain: string;
  readonly category: 'organ' | 'society' | 'rule';
  readonly title: string;
  readonly version: string;
  readonly tier?: string;
  readonly statuteSummary: string;
  readonly capabilities: readonly string[];
  readonly dependsOn?: readonly string[];
  readonly lawMd?: string;
}

export interface CodeFileRow {
  readonly path: string;
  readonly commit_sha: string;
  readonly tier: string;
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

export interface ChronicleRow {
  readonly doc_key: string;
  readonly kind: string;
  readonly title: string;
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

const CLOSED_STATUSES = new Set(['enacted', 'rejected', 'rolled_back', 'expired', 'failed']);

export function isProposalActive(status: string): boolean {
  return !CLOSED_STATUSES.has(String(status || '').toLowerCase());
}

function tierLabel(tier: string): string {
  if (tier === 'constitutional') return '憲法改正';
  if (tier === 'restricted') return '制限法 (事前24h)';
  if (tier === 'forbidden') return '改変不可';
  return '通常法 (事後72h)';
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
      const canLink = f.path.startsWith('constitution/') || f.path.startsWith('laws/');
      const titleEl = canLink
        ? `<a class="mono" href="${base}/code/${esc(f.path)}">${esc(f.path)}</a>`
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
 * Screen 1: ホーム (`/<guildId>`)
 * Optimized for member orientation & immediate primary action.
 * Technical metadata and internal system modules stay cleanly out of the way.
 */
export function renderHomeView(input: {
  readonly guildId: string;
  readonly charter: CharterMeta | null;
  readonly modules: readonly LawModuleMeta[];
  readonly proposals: readonly ProposalRow[];
  readonly session: Session | null;
  readonly myContextChars: number;
}): string {
  const base = `/${esc(input.guildId)}`;
  const maxChars = input.charter?.maxCitizenContextChars ?? 2000;
  const ruleModules = input.modules.filter((m) => m.category === 'rule');
  const activeProposals = input.proposals.filter((p) => isProposalActive(p.status));

  let heroActionHtml = '';
  if (input.session && input.myContextChars > 0) {
    heroActionHtml = `
      <div class="hero-slot-status">
        <strong>${esc(input.session.name)}</strong> さんの枠は記入済みです（<span class="num">${input.myContextChars}</span> / ${maxChars} 文字）
      </div>
      <div class="hero-cta-group">
        <a class="btn" href="${base}/context">自分の枠を編集</a>
      </div>`;
  } else if (input.session) {
    heroActionHtml = `
      <div class="hero-slot-status">
        <strong>${esc(input.session.name)}</strong> さんの枠はまだ空です。未記入は賛成とみなされず、未知のまま残ります。
      </div>
      <div class="hero-cta-group">
        <a class="btn" href="${base}/context">自分の枠を書く</a>
      </div>`;
  } else {
    heroActionHtml = `
      <div class="hero-slot-status">
        全員に等しく ${maxChars} 文字の枠が用意されています。
      </div>
      <div class="hero-cta-group">
        <a class="btn" href="${base}/context">自分の枠を書く</a>
        <a class="btn btn-secondary" href="#constitution">憲法の原則を見る</a>
      </div>`;
  }

  const activeProposalsSection =
    activeProposals.length > 0
      ? `<section class="block">
          <div class="block-head">
            <h2>進行中の改正</h2>
            <a class="quiet-link" href="${base}/changes">すべて見る →</a>
          </div>
          <div class="card-stack">
            ${activeProposals
              .slice(0, 5)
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
      : `<section class="block">
          <div class="status-strip">
            <span>現在、進行中の改正案はありません。</span>
            <a class="quiet-link" href="${base}/changes">${input.proposals.length > 0 ? `過去の改正履歴 (${input.proposals.length}件) →` : '改正の仕組みを見る →'}</a>
          </div>
        </section>`;

  const rulesSectionHtml =
    ruleModules.length > 0
      ? `<div class="surface list-surface">
          ${ruleModules
            .map(
              (m) => `<a class="list-row" href="${base}/code/laws/${esc(m.domain)}/index.ts">
                <div class="prop-top">
                  <span class="prop-title">${esc(m.title)}</span>
                  <span class="quiet-link">根拠コード →</span>
                </div>
                <div class="prop-summary">${esc(m.statuteSummary)}</div>
              </a>`,
            )
            .join('')}
        </div>`
      : `<div class="surface empty-card">
          <div class="empty-title">いま個別に制定されたルールはありません</div>
          <p class="empty-body">まだ制定されていません。メンバーの「自分の枠」や日々の会話から本当に必要になったものだけが、透明な手続きを経てルールとして追加されます。</p>
        </div>`;

  const articles = input.charter?.articles ?? [];
  const constitutionHtml =
    articles.length > 0
      ? `<div class="surface accordion">
          ${articles
            .map(
              (a) => `<details class="article-row">
                <summary>
                  <span class="article-num">第${a.article}条</span>
                  <span class="article-name">${esc(a.title)}</span>
                  <span class="chevron" aria-hidden="true"></span>
                </summary>
                <div class="article-text">${esc(a.text)}</div>
              </details>`,
            )
            .join('')}
        </div>`
      : `<div class="surface surface-pad prose">${renderSafeMarkdown(input.charter?.markdown ?? '')}</div>`;

  return `
    <div class="wrap-home">
      <section class="surface hero-card">
        <h1>みんなの意思で動くルール</h1>
        <p class="hero-lead">このサーバーでは、メンバー全員が同じ大きさの「枠」に考えを書けます。ルールや仕組みは、その声と日々のやり取りをもとに少しずつ見直されます。</p>
        <div class="hero-action">${heroActionHtml}</div>
      </section>

      ${activeProposalsSection}

      <section id="rules" class="block">
        <div class="block-head">
          <h2>いまのルール</h2>
          <span class="muted num">${ruleModules.length}件</span>
        </div>
        ${rulesSectionHtml}
      </section>

      <section id="constitution" class="block">
        <div class="block-head">
          <h2>憲法の基本原則</h2>
          <a class="quiet-link" href="${base}/code/constitution/charter.ts">原文コードを読む →</a>
        </div>
        ${constitutionHtml}
      </section>

      <div class="help-strip">
        <span>ルールや仕組みについて分からないことがあれば、Discord で <code>@Vexちゃん</code> にそのまま質問できます。</span>
        <a class="quiet-link" href="${base}/chronicle">白書を読む →</a>
      </div>
    </div>
  `;
}

/**
 * Screen 2: 改正一覧 (`/<guildId>/changes`)
 * Optimized solely for tracking proposals & governance decisions.
 */
export function renderChangesView(input: {
  readonly guildId: string;
  readonly proposals: readonly ProposalRow[];
}): string {
  const base = `/${esc(input.guildId)}`;
  const active = input.proposals.filter((p) => isProposalActive(p.status));
  const history = input.proposals.filter((p) => !isProposalActive(p.status));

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

  if (input.proposals.length === 0) {
    return `
      <div class="wrap-home">
        <div class="page-header">
          <h1>改正</h1>
          <p class="page-lead">ルールや仕組みの変更提案と、テスト・審査・確認の履歴です。</p>
        </div>

        <div class="surface surface-pad">
          <div class="empty-title">まだ改正案は提出されていません</div>
          <p class="empty-body">メンバーの「自分の枠」と日々のログから見直しが必要になったとき、以下の手順で変更案が作られます。</p>
          <div class="steps-grid">
            <div class="step-box">
              <div class="step-num">STEP 01</div>
              <div class="step-title">起案と差分作成</div>
              <div class="step-desc">白書とメンバーの枠をもとに、具体的なコード変更案を作成します。</div>
            </div>
            <div class="step-box">
              <div class="step-num">STEP 02</div>
              <div class="step-title">自動テストと審査</div>
              <div class="step-desc">動作確認・セキュリティ検査・憲法審査・市民影響評価を通します。</div>
            </div>
            <div class="step-box">
              <div class="step-num">STEP 03</div>
              <div class="step-title">公開と Observer 確認</div>
              <div class="step-desc">差分をすべて公開し、必要に応じて本人上書きや拒否権が働きます。</div>
            </div>
          </div>
          <div class="hero-cta-group mt-md">
            <a class="btn btn-sm" href="${base}/context">自分の枠を書く</a>
            <a class="btn btn-secondary btn-sm" href="${base}/chronicle">白書を読む</a>
          </div>
        </div>
      </div>
    `;
  }

  return `
    <div class="wrap-home">
      <div class="page-header">
        <h1>改正</h1>
        <p class="page-lead">ルールや仕組みの変更提案と、テスト・審査・確認の履歴です。</p>
      </div>

      ${
        active.length > 0
          ? `<section class="block">
              <div class="block-head">
                <h2>進行中</h2>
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
      }

      ${
        history.length > 0
          ? `<section class="block">
              <div class="block-head">
                <h2>過去の履歴</h2>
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
      }
    </div>
  `;
}

/**
 * Screen 2b: 改正詳細 (`/<guildId>/changes/<id>`)
 * Optimized 2-column decision view:
 *   Left  = Summary, Court Notes & File-by-file Diff
 *   Right = Sticky Verification Steps, Personal Override & Observer Voting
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
  const loginUrl = `/auth/login?g=${encodeURIComponent(input.guildId)}&next=${encodeURIComponent(input.returnTo)}`;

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
 * Screen 3: 自分の枠 (`/<guildId>/context`)
 * Optimized calm, distraction-free personal writing space for C(u).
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
  const loginUrl = `/auth/login?g=${encodeURIComponent(input.guildId)}&next=${encodeURIComponent(input.returnTo)}`;

  if (!input.session) {
    return `
      <div class="wrap-writing">
        <div class="page-header">
          <h1>自分の枠</h1>
          <p class="page-lead">このサーバーに望む雰囲気やルールへの考えを、あなたの言葉でそのまま置いておける場所です。</p>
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
        <p class="page-lead">ここに書いた内容は、今後のルールづくりや改正案の評価に使われます。本人の編集・削除が常に最優先されます。</p>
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
          placeholder="このサーバーに望む雰囲気、大事にしたい自由、避けてほしい振る舞いなどを自由に書いてください。"
        >${esc(humanText)}</textarea>

        <div class="prompt-strip">
          <span class="prompt-label">書くヒント:</span>
          <button type="button" class="prompt-chip" data-insert="【雰囲気・居心地】\n">雰囲気・居心地</button>
          <button type="button" class="prompt-chip" data-insert="【避けてほしいこと】\n">避けてほしいこと</button>
          <button type="button" class="prompt-chip" data-insert="【残したい自由・文化】\n">残したい自由・文化</button>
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

/**
 * Screen 4: 白書 (`/<guildId>/chronicle` & `/<guildId>/chronicle/<docKey>`)
 * Dedicated 2-column long-form reading experience with sticky document switcher & auto TOC.
 */
export function renderChronicleView(input: {
  readonly guildId: string;
  readonly docs: readonly ChronicleRow[];
  readonly selectedDoc: ChronicleRow | null;
}): string {
  const base = `/${esc(input.guildId)}`;

  if (!input.selectedDoc || input.docs.length === 0) {
    return `
      <div class="wrap-home">
        <div class="page-header">
          <h1>白書</h1>
          <p class="page-lead">公開ログから編纂されたコミュニティの現況と歴史の記録です。</p>
        </div>
        <div class="surface empty-card">
          <div class="empty-title">白書は現在準備中です</div>
          <p class="empty-body">初回の白書編纂が完了すると、ここに現況白書と時代史が掲載されます。</p>
        </div>
      </div>
    `;
  }

  const doc = input.selectedDoc;
  // Strip redundant leading `# <same title>` heading so the title does not duplicate the article header
  const cleanedMd = doc.content_md.replace(/^\s*#\s+([^\n]+)\n+/, (full, h1) =>
    String(h1).trim() === doc.title.trim() ? '' : full,
  );
  const rendered = renderSafeMarkdownWithToc(cleanedMd);
  const whitepapers = input.docs.filter((d) => d.kind === 'whitepaper');
  const otherDocs = input.docs.filter((d) => d.kind !== 'whitepaper');

  const renderDocLinks = (items: readonly ChronicleRow[]) =>
    items
      .map((d) => {
        const isActive = d.doc_key === doc.doc_key;
        const href = `${base}/chronicle/${encodeURIComponent(d.doc_key)}`;
        return `<li><a class="doc-link${isActive ? ' active' : ''}" href="${href}">${esc(d.title)}</a></li>`;
      })
      .join('');

  const hasToc = rendered.headings.length > 0;
  const tocHtml = hasToc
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
    : '';

  const docSwitcherHtml = `
    ${
      whitepapers.length > 0
        ? `<div class="side-group">
            <div class="side-label">現況白書</div>
            <ul class="doc-list">${renderDocLinks(whitepapers)}</ul>
          </div>`
        : ''
    }
    ${
      otherDocs.length > 0
        ? `<div class="side-group">
            <div class="side-label">時代史・資料 (${otherDocs.length})</div>
            <ul class="doc-list">${renderDocLinks(otherDocs)}</ul>
          </div>`
        : ''
    }
  `;

  return `
    <div class="wrap-reading">
      <details class="surface toc-mobile">
        <summary>文書切替・目次を開く</summary>
        <div class="toc-mobile-body">
          ${docSwitcherHtml}
          ${tocHtml}
        </div>
      </details>

      <div class="reading-grid${hasToc ? ' reading-grid-toc' : ''}">
        <aside class="reading-sidebar" aria-label="収録文書">
          ${docSwitcherHtml}
        </aside>

        <article class="surface article-paper">
          <div class="article-meta">
            <span class="pill">${esc(docKindLabel(doc.kind))}</span>
            <span class="faint mono">v${doc.version}</span>
            <span class="faint">${formatJst(doc.updated_at_ms)}</span>
          </div>
          <h1>${esc(doc.title)}</h1>
          <div class="prose">${rendered.html}</div>
        </article>

        ${
          hasToc
            ? `<aside class="reading-toc" aria-label="目次">
                ${tocHtml}
              </aside>`
            : ''
        }
      </div>
    </div>
  `;
}

/**
 * Screen 5: 公開コード (`/<guildId>/code` & `/<guildId>/code/<path>`)
 * Wide transparency view enforcing strict 2B scope (`constitution/**` and `laws/**` ONLY).
 */
export function renderCodeView(input: {
  readonly guildId: string;
  readonly files: readonly CodeFileRow[];
  readonly selectedFile: CodeFileRow | null;
  readonly pairedLawMd: string | null;
}): string {
  const base = `/${esc(input.guildId)}`;
  const groups: Array<{ title: string; items: CodeFileRow[] }> = [
    { title: '憲法 (constitution)', items: input.files.filter((f) => f.path.startsWith('constitution/')) },
    { title: 'ルール (laws/rules)', items: input.files.filter((f) => f.path.startsWith('laws/rules/')) },
    { title: '統治機構 (laws/organs)', items: input.files.filter((f) => f.path.startsWith('laws/organs/')) },
    { title: '社会基盤 (laws/society)', items: input.files.filter((f) => f.path.startsWith('laws/society/')) },
    {
      title: 'その他 (laws)',
      items: input.files.filter(
        (f) =>
          f.path.startsWith('laws/') &&
          !f.path.startsWith('laws/rules/') &&
          !f.path.startsWith('laws/organs/') &&
          !f.path.startsWith('laws/society/'),
      ),
    },
  ].filter((g) => g.items.length > 0);

  const sidebarHtml = groups
    .map(
      (g) => `<div class="tree-group">${esc(g.title)}</div>${g.items
        .map((f) => {
          const short = f.path.replace(/^(?:constitution|laws\/(?:organs|rules|society))\//, '');
          const isActive = input.selectedFile?.path === f.path;
          return `<a class="tree-link${isActive ? ' active' : ''}" href="${base}/code/${esc(f.path)}">${esc(short)}</a>`;
        })
        .join('')}`,
    )
    .join('');

  let mainHtml = '<div class="surface surface-pad muted">左のファイル一覧から選択してください。</div>';
  if (input.selectedFile) {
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
          <button type="button" class="dual-tab active" data-dual="split">並列</button>
          <button type="button" class="dual-tab" data-dual="code">コード</button>
          <button type="button" class="dual-tab" data-dual="md">概要</button>
        </div>`
      : '';

    mainHtml = `
      <div class="surface code-shell">
        <div class="code-bar">
          <div class="mono">${esc(f.path)} <span class="muted ml-xs num">${lines.length}行 · ${esc(tierLabel(f.tier))}</span></div>
          ${dualTabsHtml}
        </div>
        <div id="dual-pane" class="dual-pane${hasDual ? ' split' : ''}">
          ${hasDual ? `<div id="dual-md" class="dual-md prose">${renderSafeMarkdown(input.pairedLawMd!)}</div>` : ''}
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
  }

  return `
    <div class="wrap-code">
      <a class="back-link" href="${base}">← ホームへ戻る</a>
      <div class="page-header">
        <div class="page-header-top">
          <h1>憲法・公開コード</h1>
          <span class="pill num">${input.files.length} ファイル公開中</span>
        </div>
        <p class="page-lead">現在稼働している <code>constitution/**</code> および <code>laws/**</code> の全ソースコードをそのまま閲覧できます（<code>host/**</code> は非公開）。</p>
      </div>
      <div class="code-layout">
        <aside class="surface file-tree" aria-label="公開ファイル">${sidebarHtml || '<p class="muted">同期待機中</p>'}</aside>
        <section>${mainHtml}</section>
      </div>
    </div>
  `;
}

/**
 * Screen 6: 監査ログ (`/<guildId>/audit`)
 * Dedicated cryptographic SHA-256 chain verification view.
 */
export function renderAuditView(input: {
  readonly guildId: string;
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

  return `
    <div class="wrap-home">
      <a class="back-link" href="${base}">← ホームへ戻る</a>
      <div class="page-header">
        <h1>監査ログ</h1>
        <p class="page-lead">憲法・法の変更イベントを SHA-256 ハッシュ連鎖で記録しています。ブラウザ上で直接、改ざんがないか検証できます。</p>
      </div>

      <div id="verify-banner" class="surface verify-card">
        <div>
          <div id="verify-status-text" class="verify-title">ハッシュ連鎖の整合性をブラウザで検証できます</div>
          <p class="muted mt-xs">Web Crypto API を使い、サーバーに依存せず全ブロックの SHA-256 を再計算します。</p>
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
    </div>
  `;
}
