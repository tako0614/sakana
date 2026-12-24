import type { Session } from '../../wiki/types.ts';
import { esc, formatJst } from '../security.ts';
import {
  isProposalActive,
  renderDiffBlocks,
  scorePill,
  statusPill,
  tierLabel,
  type CitizenEvalRow,
  type ProposalRow,
} from './shared.ts';

/**
 * Tab 2 Views (`worker/src/polity/views/changes.ts`):
 * Strictly code amendment proposals & voting (`/changes` and `/changes/<id>`).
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
            <div class="prop-top"><span class="prop-title">${esc(p.title)}</span>${statusPill(p.status)}</div>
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
                <div class="block-head"><h2>進行中の改正案</h2><span class="muted num">${active.length}件</span></div>
                <div class="card-stack">
                  ${active
                    .map(
                      (p) => `<a class="prop-card prop-card-active" href="${base}/changes/${esc(p.proposal_id)}">
                        <div class="prop-top"><span class="prop-title">${esc(p.title)}</span>${statusPill(p.status)}</div>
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
                <div class="block-head"><h2>成立・確定・取消された改正履歴</h2><span class="muted num">${resolved.length}件</span></div>
                ${renderListRows(resolved)}
              </section>`
            : ''
        }${
          internalRejected.length > 0
            ? `<section class="block">
                <details class="surface fold-card">
                  <summary>投票前に内部審査（テスト・違憲審査・市民開票）で却下された案を見る（${internalRejected.length}件）</summary>
                  <div class="fold-body">${renderListRows(internalRejected)}</div>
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

export function renderProposalDetailView(input: {
  readonly guildId: string;
  readonly proposal: ProposalRow;
  readonly session: Session | null;
  readonly isObserver: boolean;
  readonly myEval: CitizenEvalRow | null;
  readonly voted?: boolean;
  readonly overridden?: boolean;
  readonly returnTo: string;
}): string {
  const base = `/${esc(input.guildId)}`;
  const p = input.proposal;
  const active = isProposalActive(p.status);
  const score = JSON.parse(p.social_score_json || '{}') as {
    netScore?: number;
    meanScore?: number;
    supportCount?: number;
    opposeCount?: number;
    severeHarmCount?: number;
  };
  const tally = JSON.parse(p.tally_json || '{}') as { approve?: number; reject?: number };
  const loginUrl = `/${encodeURIComponent(input.guildId)}/login?next=${encodeURIComponent(input.returnTo)}`;
  const currentScore = input.myEval ? Math.max(-2, Math.min(2, Math.round(Number(input.myEval.score) || 0))) : 0;
  const existingReason = input.myEval?.overridden_by_human ? input.myEval.reason : '';

  const scoreOption = (val: number, label: string) =>
    `<option value="${val}"${currentScore === val ? ' selected' : ''}>${label}</option>`;

  const myEvalCard = input.session
    ? `<div class="surface surface-pad-sm">
        <h3>自分の評価</h3>
        ${
          input.myEval
            ? `<div class="mt-sm">
                <div class="prop-top">${scorePill(input.myEval.score)}<span class="faint">${input.myEval.overridden_by_human ? '本人上書き済み' : '枠からの自動評価'}</span></div>
                <p class="muted mt-xs">${esc(input.myEval.reason)}</p>
              </div>`
            : '<p class="muted mt-xs">この案への個別評価はまだありません。必要なら下から直接指定できます。</p>'
        }
        ${
          active
            ? `<form method="POST" action="${base}/changes/${esc(p.proposal_id)}/override" class="field-stack">
                <select name="score" class="select" aria-label="評価スコア">
                  ${scoreOption(2, '+2 強く賛成')}
                  ${scoreOption(1, '+1 賛成寄り')}
                  ${scoreOption(0, '0 中立')}
                  ${scoreOption(-1, '-1 反対寄り')}
                  ${scoreOption(-2, '-2 強く反対')}
                </select>
                <input type="text" name="reason" class="input" value="${esc(existingReason)}" placeholder="理由（任意・300字以内）" maxlength="300">
                <button type="submit" class="btn btn-sm btn-block">評価を上書き</button>
              </form>`
            : '<p class="faint mt-sm">この改正案は終了しているため、評価の上書きは締め切られています。</p>'
        }
      </div>`
    : `<div class="surface surface-pad-sm">
        <h3>自分の評価</h3>
        <p class="muted mt-xs">Discord でログインすると、自分の枠に対する評価を確認したり、直接スコアを上書きできます。</p>
        <div class="mt-sm"><a class="btn btn-secondary btn-sm btn-block" href="${esc(loginUrl)}">Discord でログイン</a></div>
      </div>`;

  const observerCard =
    input.session && input.isObserver
      ? `<div class="surface surface-pad-sm">
          <div class="prop-top"><h3>Observer 確認</h3><span class="muted num">+${tally.approve ?? 0} / -${tally.reject ?? 0}</span></div>
          ${
            active
              ? `<p class="muted mt-xs">${p.tier === 'constitutional' ? '憲法改正には明示的多数決（賛成 > 反対）が必要です。' : '反対が賛成を上回ると却下・ロールバックされ、無投票は可決となります。'}</p>
                <form method="POST" action="${base}/changes/${esc(p.proposal_id)}/vote" class="field-stack">
                  <div class="btn-row">
                    <button type="submit" name="choice" value="approve" class="btn btn-sm">賛成 / 維持</button>
                    <button type="submit" name="choice" value="reject" class="btn btn-danger btn-sm">反対</button>
                  </div>
                  <button type="submit" name="choice" value="rollback" class="btn btn-secondary btn-sm btn-block">事後ロールバックを要請</button>
                </form>`
              : '<p class="faint mt-xs">この改正案は終了しているため、Observer 投票は締め切られています。</p>'
          }
        </div>`
      : '';

  return `
    <div class="wrap-wide">
      <a class="back-link" href="${base}/changes">← 改正一覧に戻る</a>
      <div class="page-header">
        <div class="page-header-top"><h1>${esc(p.title)}</h1>${statusPill(p.status)}</div>
        <p class="page-lead">${esc(p.summary)}</p>
        <div class="prop-meta">
          <span>${esc(tierLabel(p.tier))}</span>
          <span>${formatJst(p.created_at_ms)}</span>
          <span class="mono">${esc((p.base_commit || '').slice(0, 7))} → ${esc((p.candidate_commit || 'pending').slice(0, 7))}</span>
        </div>
      </div>
      ${input.voted ? '<div class="notice ok">Observer 投票を記録しました。ホストへ同期され次第、開票・確認結果に反映されます。</div>' : ''}
      ${input.overridden ? '<div class="notice ok">自分の直接評価を保存しました。ホストへ同期後、市民開票へ即時反映されます。</div>' : ''}
      <div class="review-grid">
        <div>
          ${p.court_notes ? `<div class="surface surface-pad-sm"><h3>憲法審査の所見</h3><p class="mt-xs">${esc(p.court_notes)}</p></div>` : ''}
          <section class="${p.court_notes ? 'mt-md' : ''}">
            <div class="block-head"><h2>変更差分</h2></div>
            ${renderDiffBlocks(base, p.diff_text)}
          </section>
        </div>
        <aside class="review-aside">
          <div class="surface surface-pad-sm">
            <h3>検証ステータス</h3>
            <ul class="check-list">
              <li><span class="check-label">自動テスト・安全検証</span><span class="check-val">${p.test_passed ? '<span class="pill pill-ok">通過</span>' : '<span class="pill pill-danger">失敗</span>'}</span></li>
              <li><span class="check-label">憲法適合審査</span><span class="check-val">${p.court_approved ? '<span class="pill pill-ok">適合</span>' : '<span class="pill pill-danger">却下</span>'}</span></li>
              <li><span class="check-label">市民開票 Score(Δ)</span><span class="check-val num">${typeof score.netScore === 'number' ? (score.netScore > 0 ? `+${score.netScore}` : `${score.netScore}`) : (score.meanScore ?? '—')} (+${score.supportCount ?? 0} / -${score.opposeCount ?? 0})</span></li>
              ${(score.severeHarmCount ?? 0) > 0 ? `<li><span class="check-label">深刻な不利益の検出</span><span class="check-val"><span class="pill pill-danger num">${score.severeHarmCount}件</span></span></li>` : ''}
              <li><span class="check-label">Observer 投票</span><span class="check-val num">賛成 ${tally.approve ?? 0} / 反対 ${tally.reject ?? 0}</span></li>
            </ul>
          </div>
          ${myEvalCard}
          ${observerCard}
        </aside>
      </div>
    </div>
  `;
}
