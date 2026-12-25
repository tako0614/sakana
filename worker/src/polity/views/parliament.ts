import { isPreVoteRejected } from '../../../../constitution/proposal-state.ts';
import type { Session } from '../auth.ts';
import type { KernelMeta } from '../layout.ts';
import { esc, formatJst, safeJsonParse } from '../security.ts';
import {
  approvalPill,
  computeDiffTotals,
  courtVerdictPill,
  courtVerdictText,
  flashErrorMessage,
  formatRemainingShort,
  ICON_BRANCH,
  ICON_CLOCK,
  ICON_COMMIT,
  ICON_EXTERNAL,
  isProposalActive,
  parseDiscordLinks,
  renderDiffBlocks,
  statusPill,
  tierLabel,
  tierPill,
  triggerLabel,
  type AnonymousBallotEvalRow,
  type CitizenEvalRow,
  type ExecutiveRunRow,
  type ProposalRow,
} from './shared.ts';

/**
 * Tab 1 Views (`worker/src/polity/views/parliament.ts`):
 * Git-Native PR Parliament (`/`, `/parliament`, and `/parliament/<proposalId>`).
 */

function renderApprovalMeter(approvalPct: number | undefined, compact = false): string {
  if (typeof approvalPct !== 'number' || !Number.isFinite(approvalPct)) return '';
  const clamped = Math.round(Math.max(0, Math.min(100, approvalPct)) * 10) / 10;
  const tone = clamped > 50 ? 'meter-ok' : clamped < 50 ? 'meter-danger' : 'meter-neutral';
  return `<div class="approval-meter${compact ? ' approval-meter-compact' : ''}">
    <div class="approval-meter-head">
      <span class="faint">市民開票</span>
      <strong class="num ${tone}-ink">賛成 ${clamped}%</strong>
    </div>
    <div class="meter-track-wrap">
      <progress class="meter-bar ${tone}" max="100" value="${clamped}"></progress>
      <span class="meter-threshold" aria-hidden="true" title="可決ライン 50%"></span>
    </div>
  </div>`;
}

function renderDeadlineChip(p: ProposalRow, nowMs: number): string {
  const st = String(p.status || '').toLowerCase();
  if ((st !== 'voting_window' && st !== 'enacted_post_veto') || !p.window_ends_at_ms) return '';
  const remaining = formatRemainingShort(p.window_ends_at_ms, nowMs);
  if (!remaining) return '';
  const labelPrefix = st === 'enacted_post_veto' ? '確定まで' : '投票締切';
  return `<span class="deadline-chip num" data-deadline-ms="${p.window_ends_at_ms}" data-deadline-prefix="${esc(labelPrefix)}" title="締切: ${formatJst(p.window_ends_at_ms)}">${ICON_CLOCK}<span>${esc(labelPrefix)} ${esc(remaining)}</span></span>`;
}

export function renderParliamentView(input: {
  readonly guildId: string;
  readonly kernel: KernelMeta;
  readonly proposals: readonly ProposalRow[];
  readonly executiveRuns: readonly ExecutiveRunRow[];
}): string {
  const base = `/${esc(input.guildId)}`;
  const nowMs = Date.now();
  const active = input.proposals.filter((p) => isProposalActive(p.status));
  const resolved = input.proposals.filter((p) => !isProposalActive(p.status) && !isPreVoteRejected(p.status));
  const internalRejected = input.proposals.filter((p) => isPreVoteRejected(p.status));

  const renderCardMeta = (p: ProposalRow, showMeter: boolean) => {
    const tally = safeJsonParse<{ approve?: number; reject?: number }>(p.tally_json, {});
    const score = safeJsonParse<{ approvalRatePct?: number; supportCount?: number; opposeCount?: number; abstainCount?: number }>(
      p.social_score_json,
      {},
    );
    const files = safeJsonParse<string[]>(p.changed_files_json, []);
    const diffTotals = computeDiffTotals(p.diff_text);
    const baseShort = (p.base_commit || '').slice(0, 7);
    const candShort = (p.candidate_commit || '').slice(0, 7);
    const gitRefHtml =
      baseShort && candShort
        ? `<span class="mono git-ref-inline">${ICON_COMMIT}${esc(baseShort)}..${esc(candShort)}</span>`
        : '';
    const diffStatHtml =
      diffTotals.additions > 0 || diffTotals.deletions > 0
        ? `<span class="diff-stats"><span class="stat-add">+${diffTotals.additions}</span><span class="stat-del">-${diffTotals.deletions}</span></span>`
        : '';
    const approvalText = typeof score.approvalRatePct === 'number' ? `賛成率 ${score.approvalRatePct}%` : null;

    return `${showMeter ? renderApprovalMeter(score.approvalRatePct, true) : ''}
    <div class="prop-meta">
      ${tierPill(p.tier)}
      ${gitRefHtml}
      ${diffStatHtml}
      <span>テスト ${p.test_passed ? '通過' : '失敗'}</span>
      <span>違憲審査 ${esc(courtVerdictText(p))}</span>
      ${!showMeter && approvalText ? `<span class="num">${esc(approvalText)}</span>` : ''}
      <span class="num">Observer 賛成 ${tally.approve ?? 0} / 反対 ${tally.reject ?? 0}</span>
      ${files.length > 0 ? `<span class="num">${files.length} ファイル</span>` : ''}
      <span>${formatJst(p.created_at_ms)}</span>
    </div>`;
  };

  const renderProposalRow = (p: ProposalRow, bucket: 'active' | 'resolved' | 'rejected') => {
    const searchHaystack = `${p.title} ${p.summary} ${p.proposal_id} ${p.tier} ${p.status}`.toLowerCase();
    const isCard = bucket === 'active';
    const deadlineChip = isCard ? renderDeadlineChip(p, nowMs) : '';
    return `<a class="${isCard ? 'prop-card prop-card-active' : 'list-row'}" data-proposal-item data-bucket="${bucket}" data-search="${esc(searchHaystack)}" href="${base}/parliament/${esc(p.proposal_id)}">
      <div class="prop-top">
        <span class="prop-title">${esc(p.title)}</span>
        <div class="repo-meta">${deadlineChip}${statusPill(p.status, p.tier)}</div>
      </div>
      <div class="prop-summary">${esc(p.summary)}</div>
      ${renderCardMeta(p, isCard)}
    </a>`;
  };

  const activeSectionHtml =
    active.length > 0
      ? `<section class="block" data-bucket-section="active">
          <div class="block-head"><h2>審議・投票中の議案</h2><span class="muted num">${active.length}件</span></div>
          <div class="card-stack">${active.map((p) => renderProposalRow(p, 'active')).join('')}</div>
        </section>`
      : `<section class="block" data-bucket-section="active">
          <div class="block-head"><h2>審議・投票中の議案</h2><span class="muted num">0件</span></div>
          <div class="surface empty-card">
            <div class="empty-title">現在、審議・投票中の議案はありません</div>
            <p class="empty-body">定期審議で法・警察ルール・機能の改正が必要と判断されると、Git パッチ起草・自動テスト・違憲審査・市民開票（1人1票）を経てここに上程されます。</p>
          </div>
        </section>`;

  const historyHtml =
    resolved.length > 0
      ? `<section class="block" data-bucket-section="resolved">
          <div class="block-head"><h2>成立・確定・取消された議案履歴</h2><span class="muted num">${resolved.length}件</span></div>
          <div class="surface list-surface">${resolved.map((p) => renderProposalRow(p, 'resolved')).join('')}</div>
        </section>`
      : '';

  const rejectedHtml =
    internalRejected.length > 0
      ? `<section class="block" data-bucket-section="rejected">
          <details class="surface fold-card" id="rejected-proposals-fold">
            <summary>投票前の審査（自動テスト・違憲審査・市民開票）で不成立となった議案を見る（${internalRejected.length}件）</summary>
            <div class="fold-list">${internalRejected.map((p) => renderProposalRow(p, 'rejected')).join('')}</div>
          </details>
        </section>`
      : '';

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

  const headShort = (input.kernel.activeCommit || 'genesis').slice(0, 7);
  const headLabel = input.kernel.activeVersion ? `${input.kernel.activeVersion} · ${headShort}` : headShort;

  return `
    <div class="wrap-home">
      <div class="page-header">
        <div class="page-header-top">
          <h1>議会</h1>
          <a class="git-ref-pill mono" href="${base}/commits" title="稼働中の法リポジトリ Git 履歴を見る">${ICON_BRANCH}<span>${esc(input.kernel.gitBranch || 'polity-active')}</span><span>${esc(headLabel)}</span></a>
        </div>
        <p class="page-lead">法改正案（Git PR）の審議・市民開票（1人1票）・Observer 確認と成立履歴を確認できます。</p>
      </div>

      ${
        input.proposals.length > 0
          ? `<div class="filter-bar">
              <div class="filter-pills" role="tablist" aria-label="議案フィルタ">
                <button type="button" class="filter-pill active" data-prop-filter="all">すべて <span class="num">${input.proposals.length}</span></button>
                <button type="button" class="filter-pill" data-prop-filter="active">審議・投票中 <span class="num">${active.length}</span></button>
                <button type="button" class="filter-pill" data-prop-filter="resolved">成立・確定 <span class="num">${resolved.length}</span></button>
                <button type="button" class="filter-pill" data-prop-filter="rejected">不成立 <span class="num">${internalRejected.length}</span></button>
              </div>
              <input type="search" id="proposal-search-input" class="filter-search" placeholder="議案を検索…" aria-label="議案を検索">
            </div>`
          : ''
      }

      ${activeSectionHtml}
      ${historyHtml}
      ${rejectedHtml}
      <div id="proposal-filter-empty" class="surface empty-card mt-md hidden">
        <div class="empty-title">条件に一致する議案はありません</div>
      </div>
      ${sessionsFoldHtml}
    </div>
  `;
}

export function renderProposalDetailView(input: {
  readonly guildId: string;
  readonly kernel: KernelMeta;
  readonly proposal: ProposalRow;
  readonly session: Session | null;
  readonly isObserver: boolean;
  readonly myEval: CitizenEvalRow | null;
  readonly anonEvals?: readonly AnonymousBallotEvalRow[];
  readonly myVoteChoice?: 'approve' | 'reject' | 'rollback' | null;
  readonly voted?: boolean;
  readonly errorCode?: string;
  readonly returnTo: string;
}): string {
  const base = `/${esc(input.guildId)}`;
  const p = input.proposal;
  const nowMs = Date.now();
  const propStatus = String(p.status || '').toLowerCase();
  const canVote = isProposalActive(propStatus) && propStatus !== 'rollback_conflict';
  const isPostVetoWindow = propStatus === 'enacted_post_veto';
  const score = safeJsonParse<{
    totalActiveCitizens?: number;
    approvalRatePct?: number;
    supportCount?: number;
    opposeCount?: number;
    neutralCount?: number;
    abstainCount?: number;
    strongOpposeCount?: number;
  }>(p.social_score_json, {});
  const tally = safeJsonParse<{ approve?: number; reject?: number }>(p.tally_json, {});
  const discordLinks = parseDiscordLinks(p.discord_links_json);
  const diffTotals = computeDiffTotals(p.diff_text);
  const loginUrl = `/${encodeURIComponent(input.guildId)}/login?next=${encodeURIComponent(input.returnTo)}`;
  const errMsg = flashErrorMessage(input.errorCode);
  const deadlineChip = renderDeadlineChip(p, nowMs);

  const isEnactedOrFinal = propStatus === 'finalized' || propStatus === 'enacted_post_veto' || propStatus === 'enacted';
  const candShort = (p.candidate_commit || 'pending').slice(0, 7);
  const commitRefEl =
    p.candidate_commit && isEnactedOrFinal
      ? `<a class="mono git-ref-pill" href="${base}/commit/${esc(p.candidate_commit)}">${ICON_COMMIT}<span>${esc((p.base_commit || '').slice(0, 7))} → ${esc(candShort)}</span></a>`
      : `<span class="mono git-ref-pill">${ICON_COMMIT}<span>${esc((p.base_commit || '').slice(0, 7))} → ${esc(candShort)}</span></span>`;

  const discordButtons: string[] = [];
  if (discordLinks.parliamentThreadUrl) {
    discordButtons.push(`<a class="btn btn-secondary btn-sm" href="${esc(discordLinks.parliamentThreadUrl)}" target="_blank" rel="noopener noreferrer">#議会 スレッド ${ICON_EXTERNAL}</a>`);
  }
  if (discordLinks.voteMessageUrl) {
    discordButtons.push(`<a class="btn btn-secondary btn-sm" href="${esc(discordLinks.voteMessageUrl)}" target="_blank" rel="noopener noreferrer">#投票 カード ${ICON_EXTERNAL}</a>`);
  }
  if (discordLinks.courtThreadUrl) {
    discordButtons.push(`<a class="btn btn-secondary btn-sm" href="${esc(discordLinks.courtThreadUrl)}" target="_blank" rel="noopener noreferrer">#裁判所 判決 ${ICON_EXTERNAL}</a>`);
  }

  const testSummaryText = String(p.test_summary || '').trim();
  const testSummaryCard = testSummaryText
    ? `<details class="surface fold-card mt-md"${p.test_passed ? '' : ' open'}>
        <summary>自動テスト・安全検証の出力を見る（${p.test_passed ? '通過' : '失敗'}）</summary>
        <div class="fold-body">
          <pre class="md-code">${esc(testSummaryText)}</pre>
        </div>
      </details>`
    : '';

  const anonList = input.anonEvals ?? [];
  const relevantEvals = anonList.filter((e) => Number.isFinite(e.score) && e.score >= 0);
  const abstainEvals = anonList.filter((e) => !Number.isFinite(e.score) || e.score < 0);
  const renderAnonEvalRow = (e: AnonymousBallotEvalRow, idx: number): string => `<div class="exec-run-row">
    <div class="prop-top">
      <span class="muted num">匿名市民 #${idx + 1}</span>
      ${approvalPill(e.score)}
    </div>
    <div class="prop-summary">${esc(e.reason)}</div>
  </div>`;
  const anonBallotBreakdownCard =
    anonList.length > 0
      ? `<details class="surface fold-card mt-md">
          <summary>市民開票の判定理由を見る（匿名・全 ${anonList.length} 件：有効 ${relevantEvals.length} / 棄権 ${abstainEvals.length}）</summary>
          <div class="fold-list">
            ${
              relevantEvals.length > 0
                ? relevantEvals.map((e, i) => renderAnonEvalRow(e, i)).join('')
                : '<div class="exec-run-row"><div class="prop-summary muted">有効票（方向性との関連あり）はありませんでした。</div></div>'
            }
            ${
              abstainEvals.length > 0
                ? `<div class="exec-run-row">
                    <details class="fold-card">
                      <summary>棄権の理由を見る（${abstainEvals.length} 件）</summary>
                      <div class="fold-list">${abstainEvals.map((e, i) => renderAnonEvalRow(e, relevantEvals.length + i)).join('')}</div>
                    </details>
                  </div>`
                : ''
            }
          </div>
        </details>`
      : '';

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

  const myVoteLabel =
    input.myVoteChoice === 'approve'
      ? isPostVetoWindow
        ? '維持（賛成）'
        : '賛成'
      : input.myVoteChoice === 'rollback'
        ? '事後ロールバック要請'
        : input.myVoteChoice === 'reject'
          ? '反対'
          : null;

  const observerCard =
    input.session && input.isObserver
      ? `<div class="surface surface-pad-sm" id="observer-vote-panel" data-proposal-id="${esc(p.proposal_id)}" data-updated-at="${Number(p.updated_at_ms || 0)}" data-voted="${input.voted ? '1' : '0'}">
          <div class="prop-top">
            <h3>Observer 投票</h3>
            <span class="muted num" id="observer-tally-live">賛成 ${tally.approve ?? 0} / 反対 ${tally.reject ?? 0}</span>
          </div>
          ${myVoteLabel ? `<div class="mt-xs"><span class="pill pill-accent">あなたの記録票: ${esc(myVoteLabel)}</span></div>` : ''}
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
                        ? '<button type="submit" name="choice" value="rollback" class="btn btn-danger btn-sm" data-confirm="この改正案の事後ロールバックを要請しますか？過半数に達すると稼働中のコードが自動差し戻しされます。">事後ロールバックを要請</button>'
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
      <a class="back-link" href="${base}">← 議会に戻る</a>
      <div class="page-header">
        <div class="page-header-top"><h1>${esc(p.title)}</h1><div class="repo-meta">${deadlineChip}${statusPill(p.status, p.tier)}</div></div>
        <p class="page-lead">${esc(p.summary)}</p>
        <div class="prop-meta">
          ${commitRefEl}
          <span>${esc(tierLabel(p.tier))}</span>
          ${diffTotals.files > 0 ? `<span class="diff-stats"><span class="stat-add">+${diffTotals.additions}</span><span class="stat-del">-${diffTotals.deletions}</span></span>` : ''}
          <span>${formatJst(p.created_at_ms)}</span>
        </div>
        ${discordButtons.length > 0 ? `<div class="btn-row mt-sm">${discordButtons.join('')}</div>` : ''}
      </div>
      ${errMsg ? `<div class="notice fail">${esc(errMsg)}</div>` : ''}
      ${input.voted ? '<div class="notice ok" id="vote-poll-status">Observer 投票を記録しました。ホストへ同期され次第、集計が自動で更新されます。</div>' : ''}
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
          ${testSummaryCard}
          ${anonBallotBreakdownCard}
          <section class="${p.court_notes || testSummaryText || anonList.length > 0 ? 'mt-md' : ''}">
            <div class="block-head"><h2>変更差分</h2></div>
            ${renderDiffBlocks(base, p.diff_text, { showFileIndex: true })}
          </section>
        </div>
        <aside class="review-aside">
          <div class="surface surface-pad-sm">
            <h3>検証・開票ステータス</h3>
            ${renderApprovalMeter(score.approvalRatePct)}
            <ul class="check-list">
              <li><span class="check-label">自動テスト・安全検証</span><span class="check-val">${p.test_passed ? '<span class="pill pill-ok">通過</span>' : '<span class="pill pill-danger">失敗</span>'}</span></li>
              <li><span class="check-label">違憲審査</span><span class="check-val">${courtVerdictPill(p)}</span></li>
              <li><span class="check-label">市民開票内訳</span><span class="check-val num">賛成 ${score.supportCount ?? 0}${(score.neutralCount ?? 0) > 0 ? ` / 中立 ${score.neutralCount}` : ''} / 反対 ${score.opposeCount ?? 0} / 棄権 ${score.abstainCount ?? 0}</span></li>
              ${typeof score.totalActiveCitizens === 'number' && score.totalActiveCitizens > 0 ? `<li><span class="check-label">開票対象アクティブ市民</span><span class="check-val num">${score.totalActiveCitizens}名</span></li>` : ''}
              ${(score.strongOpposeCount ?? 0) > 0 ? `<li><span class="check-label">強い反対（15%以下）</span><span class="check-val"><span class="pill pill-danger num">${score.strongOpposeCount}名</span></span></li>` : ''}
              <li><span class="check-label">Observer 投票</span><span class="check-val num" id="observer-tally-summary">賛成 ${tally.approve ?? 0} / 反対 ${tally.reject ?? 0}</span></li>
            </ul>
          </div>
          ${myEvalCard}
          ${observerCard}
        </aside>
      </div>
    </div>
  `;
}
