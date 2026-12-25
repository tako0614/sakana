import { isPreVoteRejected } from '../../../../constitution/proposal-state.ts';
import type { Session } from '../auth.ts';
import { esc, formatJst, safeJsonParse } from '../security.ts';
import {
  approvalPill,
  courtVerdictPill,
  courtVerdictText,
  flashErrorMessage,
  isProposalActive,
  renderDiffBlocks,
  statusPill,
  tierLabel,
  triggerLabel,
  type CitizenEvalRow,
  type ExecutiveRunRow,
  type ProposalRow,
} from './shared.ts';

/**
 * Tab 2 Views (`worker/src/polity/views/parliament.ts`):
 * Web Parliament Chamber (`/parliament` and `/parliament/<proposalId>`).
 */

export function renderParliamentView(input: {
  readonly guildId: string;
  readonly proposals: readonly ProposalRow[];
  readonly executiveRuns: readonly ExecutiveRunRow[];
}): string {
  const base = `/${esc(input.guildId)}`;
  const active = input.proposals.filter((p) => isProposalActive(p.status));
  const resolved = input.proposals.filter((p) => !isProposalActive(p.status) && !isPreVoteRejected(p.status));
  const internalRejected = input.proposals.filter((p) => isPreVoteRejected(p.status));

  const renderRowMeta = (p: ProposalRow) => {
    const tally = safeJsonParse<{ approve?: number; reject?: number }>(p.tally_json, {});
    const score = safeJsonParse<{ approvalRatePct?: number }>(p.social_score_json, {});
    const files = safeJsonParse<string[]>(p.changed_files_json, []);
    const approvalText = typeof score.approvalRatePct === 'number' ? `賛成率 ${score.approvalRatePct}%` : null;
    return `<div class="prop-meta">
      <span>${esc(tierLabel(p.tier))}</span>
      <span>テスト ${p.test_passed ? '通過' : '失敗'}</span>
      <span>違憲審査 ${esc(courtVerdictText(p))}</span>
      ${approvalText ? `<span class="num">${esc(approvalText)}</span>` : ''}
      <span>Observer 賛成 ${tally.approve ?? 0} / 反対 ${tally.reject ?? 0}</span>
      ${files.length > 0 ? `<span class="num">${files.length} ファイル</span>` : ''}
      <span>${formatJst(p.created_at_ms)}</span>
    </div>`;
  };

  const renderProposalListItems = (items: readonly ProposalRow[]) =>
    items
      .map(
        (p) => `<a class="list-row" href="${base}/parliament/${esc(p.proposal_id)}">
          <div class="prop-top"><span class="prop-title">${esc(p.title)}</span>${statusPill(p.status, p.tier)}</div>
          <div class="prop-summary">${esc(p.summary)}</div>
          ${renderRowMeta(p)}
        </a>`,
      )
      .join('');

  const activeSectionHtml =
    active.length > 0
      ? `<section class="block">
          <div class="block-head"><h2>審議・投票中の議案</h2><span class="muted num">${active.length}件</span></div>
          <div class="card-stack">
            ${active
              .map(
                (p) => `<a class="prop-card prop-card-active" href="${base}/parliament/${esc(p.proposal_id)}">
                  <div class="prop-top"><span class="prop-title">${esc(p.title)}</span>${statusPill(p.status, p.tier)}</div>
                  <div class="prop-summary">${esc(p.summary)}</div>
                  ${renderRowMeta(p)}
                </a>`,
              )
              .join('')}
          </div>
        </section>`
      : `<section class="block">
          <div class="block-head"><h2>審議・投票中の議案</h2><span class="muted num">0件</span></div>
          <div class="surface empty-card">
            <div class="empty-title">現在、審議・投票中の議案はありません</div>
            <p class="empty-body">定期審議で法・警察ルール・機能の改正が必要と判断されると、自動テスト・違憲審査・市民開票（1人1票）を経てここに上程されます。</p>
          </div>
        </section>`;

  const sessionsFoldHtml =
    input.executiveRuns.length > 0
      ? `<section class="block" id="sessions">
          <details class="surface fold-card">
            <summary>定期審議の実行ログを見る（${input.executiveRuns.length}件）</summary>
            <div class="fold-list">
              ${input.executiveRuns
                .map((run) => {
                  const actions = safeJsonParse<Array<{ tool?: string; target?: string }>>(run.actions_json, []);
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
                          .map((pid, idx) => `<a class="quiet-link" href="${base}/parliament/${esc(pid)}">起草された議案${proposalIds.size > 1 ? ` #${idx + 1}` : ''}を見る →</a>`)
                          .join('')}</div>`
                      : '';
                  const statusBadge =
                    run.status === 'failed'
                      ? '<span class="pill pill-danger">エラー</span>'
                      : run.status === 'running'
                        ? '<span class="pill pill-accent">審議中</span>'
                        : '<span class="pill pill-ok">完了</span>';

                  return `<div class="exec-run-row">
                    <div class="prop-top">
                      <div><span class="pill">${esc(triggerLabel(run.trigger_id))}</span><span class="muted ml-xs">${esc(run.trigger_reason)}</span></div>
                      <div class="repo-meta">${statusBadge}<span class="faint num">${formatJst(run.started_at_ms)}</span></div>
                    </div>
                    <div class="prop-summary">${esc(run.summary)}</div>
                    ${proposalLinksHtml}
                  </div>`;
                })
                .join('')}
            </div>
          </details>
        </section>`
      : '';

  const historyHtml =
    resolved.length > 0
      ? `<section class="block">
          <div class="block-head"><h2>成立・確定・取消された議案履歴</h2><span class="muted num">${resolved.length}件</span></div>
          <div class="surface list-surface">${renderProposalListItems(resolved)}</div>
        </section>`
      : '';

  const rejectedHtml =
    internalRejected.length > 0
      ? `<section class="block">
          <details class="surface fold-card">
            <summary>投票前の審査（自動テスト・違憲審査・市民開票）で不成立となった議案を見る（${internalRejected.length}件）</summary>
            <div class="fold-list">${renderProposalListItems(internalRejected)}</div>
          </details>
        </section>`
      : '';

  return `
    <div class="wrap-home">
      <div class="page-header">
        <h1>議会</h1>
        <p class="page-lead">法改正案の審議・市民開票（1人1票）・Observer 確認と成立履歴を確認できます。</p>
      </div>
      ${activeSectionHtml}
      ${historyHtml}
      ${rejectedHtml}
      ${sessionsFoldHtml}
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
  readonly errorCode?: string;
  readonly returnTo: string;
}): string {
  const base = `/${esc(input.guildId)}`;
  const p = input.proposal;
  const propStatus = String(p.status || '').toLowerCase();
  const canVote = isProposalActive(propStatus) && propStatus !== 'rollback_conflict';
  const isPostVetoWindow = propStatus === 'enacted_post_veto';
  const score = safeJsonParse<{
    approvalRatePct?: number;
    supportCount?: number;
    opposeCount?: number;
    abstainCount?: number;
    strongOpposeCount?: number;
  }>(p.social_score_json, {});
  const tally = safeJsonParse<{ approve?: number; reject?: number }>(p.tally_json, {});
  const loginUrl = `/${encodeURIComponent(input.guildId)}/login?next=${encodeURIComponent(input.returnTo)}`;
  const errMsg = flashErrorMessage(input.errorCode);

  const myEvalCard = input.session
    ? `<div class="surface surface-pad-sm">
        <h3>あなたのコンテキストからの評価</h3>
        ${
          input.myEval
            ? `<div class="mt-sm">
                <div class="prop-top">${approvalPill(input.myEval.score)}<span class="faint">あなたのコンテキストから算出</span></div>
                <p class="muted mt-xs">${esc(input.myEval.reason)}</p>
              </div>`
            : '<p class="muted mt-xs">この議案に対するあなたのコンテキストからの評価記録はまだありません（棄権または未評価）。</p>'
        }
        <p class="faint mt-sm">解釈が意図と異なる場合は、今後の採決に反映されるようコンテキストを更新してください。</p>
        <div class="mt-sm"><a class="btn btn-secondary btn-sm btn-block" href="${base}/context">コンテキストを確認・編集する</a></div>
      </div>`
    : `<div class="surface surface-pad-sm">
        <h3>あなたのコンテキストからの評価</h3>
        <p class="muted mt-xs">Discord でログインすると、あなたのコンテキストがこの議案にどう反応したか確認できます。</p>
        <div class="mt-sm"><a class="btn btn-secondary btn-sm btn-block" href="${esc(loginUrl)}">Discord でログイン</a></div>
      </div>`;

  const observerCard =
    input.session && input.isObserver
      ? `<div class="surface surface-pad-sm">
          <div class="prop-top"><h3>Observer 投票</h3><span class="muted num">賛成 ${tally.approve ?? 0} / 反対 ${tally.reject ?? 0}</span></div>
          ${
            canVote
              ? `<p class="muted mt-xs">${
                  p.tier === 'constitutional'
                    ? '憲法改正には明示的多数決（賛成 > 反対）が必要です。'
                    : isPostVetoWindow
                      ? '72時間の事後ロールバック受付中です。反対が賛成を上回ると差し戻されます。'
                      : '反対が賛成を上回ると否決され、無投票は可決となります。'
                }</p>
                <form method="POST" action="${base}/parliament/${esc(p.proposal_id)}/vote" class="field-stack">
                  <div class="btn-row">
                    <button type="submit" name="choice" value="approve" class="btn btn-sm">${isPostVetoWindow ? '維持（賛成）' : '賛成'}</button>
                    ${
                      isPostVetoWindow
                        ? '<button type="submit" name="choice" value="rollback" class="btn btn-danger btn-sm">事後ロールバックを要請</button>'
                        : '<button type="submit" name="choice" value="reject" class="btn btn-danger btn-sm">反対</button>'
                    }
                  </div>
                </form>`
              : propStatus === 'rollback_conflict'
                ? '<p class="muted mt-xs">自動差し戻しで差分競合が発生したため、手動での確認が必要です。</p>'
                : '<p class="faint mt-xs">この議案は終了しているため、投票は締め切られています。</p>'
          }
        </div>`
      : '';

  return `
    <div class="wrap-wide">
      <a class="back-link" href="${base}/parliament">← 議会に戻る</a>
      <div class="page-header">
        <div class="page-header-top"><h1>${esc(p.title)}</h1>${statusPill(p.status, p.tier)}</div>
        <p class="page-lead">${esc(p.summary)}</p>
        <div class="prop-meta">
          <span>${esc(tierLabel(p.tier))}</span>
          <span>${formatJst(p.created_at_ms)}</span>
          <span class="mono">${esc((p.base_commit || '').slice(0, 7))} → ${esc((p.candidate_commit || 'pending').slice(0, 7))}</span>
        </div>
      </div>
      ${errMsg ? `<div class="notice fail">${esc(errMsg)}</div>` : ''}
      ${input.voted ? '<div class="notice ok">Observer 投票を記録しました。ホストへ同期され次第、集計と状態に反映されます。</div>' : ''}
      <div class="review-grid">
        <div>
          ${
            p.court_notes
              ? `<div class="surface surface-pad-sm">
                  <div class="prop-top"><h3>違憲審査の意見</h3><a class="quiet-link" href="${base}/court">裁判所で見る →</a></div>
                  <p class="mt-xs">${esc(p.court_notes)}</p>
                </div>`
              : ''
          }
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
              <li><span class="check-label">違憲審査</span><span class="check-val">${courtVerdictPill(p)}</span></li>
              <li><span class="check-label">市民賛成率（50%超可決）</span><span class="check-val num">${typeof score.approvalRatePct === 'number' ? `${score.approvalRatePct}%` : '—'} (賛成 ${score.supportCount ?? 0} / 反対 ${score.opposeCount ?? 0} / 棄権 ${score.abstainCount ?? 0})</span></li>
              ${(score.strongOpposeCount ?? 0) > 0 ? `<li><span class="check-label">強い反対（15%以下）</span><span class="check-val"><span class="pill pill-danger num">${score.strongOpposeCount}名</span></span></li>` : ''}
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
