import { isPreVoteRejected } from '../../../../constitution/proposal-state.ts';
import type { Session } from '../auth.ts';
import type { KernelMeta } from '../layout.ts';
import { esc, formatJst, safeJsonParse } from '../security.ts';
import {
  approvalPill,
  computeDiffTotals,
  courtVerdictPill,
  flashErrorMessage,
  formatRemainingShort,
  ICON_CLOCK,
  ICON_COMMIT,
  ICON_EXTERNAL,
  isProposalActive,
  parseDiscordLinks,
  renderDiffBlocks,
  statusPill,
  tierLabel,
  tierShortLabel,
  triggerLabel,
  type AnonymousBallotEvalRow,
  type CitizenEvalRow,
  type DeliberationMeta,
  type ExecutiveRunRow,
  type ProposalRow,
} from './shared.ts';

/**
 * Tab 1 Views (`worker/src/polity/views/parliament.ts`):
 * Parliament (`/`, `/parliament`, and `/parliament/<proposalId>`).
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
  const labelPrefix = st === 'enacted_post_veto' ? '確定まで' : '締切';
  return `<span class="deadline-chip num" data-deadline-ms="${p.window_ends_at_ms}" data-deadline-prefix="${esc(labelPrefix)}" title="${formatJst(p.window_ends_at_ms)}">${ICON_CLOCK}<span>${esc(labelPrefix)} ${esc(remaining)}</span></span>`;
}

export function renderParliamentView(input: {
  readonly guildId: string;
  readonly kernel: KernelMeta;
  readonly proposals: readonly ProposalRow[];
  readonly executiveRuns: readonly ExecutiveRunRow[];
  readonly openDeliberations?: readonly DeliberationMeta[];
}): string {
  const base = `/${esc(input.guildId)}`;
  const nowMs = Date.now();
  const openDelibs = input.openDeliberations ?? [];
  const active = input.proposals.filter((p) => isProposalActive(p.status));
  const resolved = input.proposals.filter((p) => !isProposalActive(p.status) && !isPreVoteRejected(p.status));
  const internalRejected = input.proposals.filter((p) => isPreVoteRejected(p.status));

  const renderCardMeta = (p: ProposalRow, showMeter: boolean) => {
    const tally = safeJsonParse<{ approve?: number; reject?: number }>(p.tally_json, {});
    const score = safeJsonParse<{ approvalRatePct?: number }>(p.social_score_json, {});
    const diffTotals = computeDiffTotals(p.diff_text);
    const diffStatHtml =
      diffTotals.additions > 0 || diffTotals.deletions > 0
        ? `<span class="diff-stats"><span class="stat-add">+${diffTotals.additions}</span><span class="stat-del">-${diffTotals.deletions}</span></span>`
        : '';
    const approvalText = typeof score.approvalRatePct === 'number' ? `賛成 ${score.approvalRatePct}%` : null;

    return `${showMeter ? renderApprovalMeter(score.approvalRatePct, true) : ''}
    <div class="prop-meta">
      <span>${esc(tierShortLabel(p.tier))}</span>
      ${diffStatHtml}
      ${!showMeter && approvalText ? `<span class="num">${esc(approvalText)}</span>` : ''}
      <span class="num">Observer ${tally.approve ?? 0}/${tally.reject ?? 0}</span>
      <span>${formatJst(p.created_at_ms)}</span>
    </div>`;
  };

  const renderProposalRow = (p: ProposalRow, bucket: 'active' | 'resolved' | 'rejected') => {
    const searchHaystack = `${p.title} ${p.summary} ${p.proposal_id} ${p.tier} ${p.status}`.toLowerCase();
    const isCard = bucket === 'active';
    const deadlineChip = isCard ? renderDeadlineChip(p, nowMs) : '';
    return `<a class="${isCard ? 'prop-card' : 'list-row'}" data-proposal-item data-bucket="${bucket}" data-search="${esc(searchHaystack)}" href="${base}/parliament/${esc(p.proposal_id)}">
      <div class="prop-top">
        <span class="prop-title">${esc(p.title)}</span>
        <div class="repo-meta">${deadlineChip}${statusPill(p.status, p.tier)}</div>
      </div>
      <div class="prop-summary prop-summary-clamp">${esc(p.summary)}</div>
      ${renderCardMeta(p, isCard)}
    </a>`;
  };

  const deliberationsSectionHtml =
    openDelibs.length > 0
      ? `<section class="block">
          <div class="block-head"><h2>意見募集中（#議会）</h2><span class="muted num">${openDelibs.length}件</span></div>
          <div class="card-stack">
            ${openDelibs
              .map((d) => {
                const rem = formatRemainingShort(d.closesAtMs, nowMs);
                return `<div class="surface surface-pad-sm">
                  <div class="prop-top">
                    <span class="prop-title">${esc(d.title)}</span>
                    <div class="repo-meta">
                      ${rem ? `<span class="deadline-chip num" data-deadline-ms="${d.closesAtMs}" data-deadline-prefix="締切">${ICON_CLOCK}<span>締切 ${esc(rem)}</span></span>` : ''}
                      <span class="pill pill-accent">議論中</span>
                    </div>
                  </div>
                  <p class="prop-summary prop-summary-clamp">${esc(d.topicSummary)}</p>
                  ${
                    d.threadUrl
                      ? `<div class="mt-sm"><a class="quiet-link" href="${esc(d.threadUrl)}" target="_blank" rel="noopener noreferrer">#議会 で参加する ${ICON_EXTERNAL}</a></div>`
                      : ''
                  }
                </div>`;
              })
              .join('')}
          </div>
        </section>`
      : '';

  const activeSectionHtml =
    active.length > 0
      ? `<section class="block" data-bucket-section="active">
          <div class="block-head"><h2>審議中の議案</h2><span class="muted num">${active.length}件</span></div>
          <div class="card-stack">${active.map((p) => renderProposalRow(p, 'active')).join('')}</div>
        </section>`
      : `<section class="block" data-bucket-section="active">
          <div class="block-head"><h2>審議中の議案</h2></div>
          <div class="surface surface-pad-sm muted">現在、審議中の議案はありません。</div>
        </section>`;

  const historyHtml =
    resolved.length > 0
      ? `<section class="block" data-bucket-section="resolved">
          <div class="block-head"><h2>これまでの議案</h2><span class="muted num">${resolved.length}件</span></div>
          <div class="surface list-surface">${resolved.map((p) => renderProposalRow(p, 'resolved')).join('')}</div>
        </section>`
      : '';

  const rejectedHtml =
    internalRejected.length > 0
      ? `<section class="block" data-bucket-section="rejected">
          <details class="surface fold-card" id="rejected-proposals-fold">
            <summary>投票前に不成立となった議案（${internalRejected.length}件）</summary>
            <div class="fold-list">${internalRejected.map((p) => renderProposalRow(p, 'rejected')).join('')}</div>
          </details>
        </section>`
      : '';

  const sessionsFoldHtml =
    input.executiveRuns.length > 0
      ? `<section class="block" id="sessions">
          <details class="surface fold-card">
            <summary>定期審議の履歴（${input.executiveRuns.length}件）</summary>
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
                          .map((pid, idx) => `<a class="quiet-link" href="${base}/parliament/${esc(pid)}">議案${proposalIds.size > 1 ? ` #${idx + 1}` : ''}を見る →</a>`)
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

  return `
    <div class="wrap-home">
      <div class="page-header">
        <h1>議会</h1>
        <p class="page-lead">ルールや機能の改正案と採決結果です。</p>
      </div>

      ${deliberationsSectionHtml}

      ${
        input.proposals.length >= 3
          ? `<div class="filter-bar">
              <div class="filter-pills" role="tablist" aria-label="議案フィルタ">
                <button type="button" role="tab" aria-selected="true" class="filter-pill active" data-prop-filter="all">すべて <span class="num">${input.proposals.length}</span></button>
                <button type="button" role="tab" aria-selected="false" class="filter-pill" data-prop-filter="active">審議中 <span class="num">${active.length}</span></button>
                <button type="button" role="tab" aria-selected="false" class="filter-pill" data-prop-filter="resolved">成立・確定 <span class="num">${resolved.length}</span></button>
                <button type="button" role="tab" aria-selected="false" class="filter-pill" data-prop-filter="rejected">不成立 <span class="num">${internalRejected.length}</span></button>
              </div>
              <input type="search" id="proposal-search-input" class="filter-search" placeholder="議案を検索…" aria-label="議案を検索">
            </div>`
          : ''
      }

      ${activeSectionHtml}
      ${historyHtml}
      ${rejectedHtml}
      <div id="proposal-filter-empty" class="surface surface-pad-sm muted mt-md hidden">条件に一致する議案はありません。</div>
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
    impactBrief?: string;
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
    discordButtons.push(`<a class="btn btn-secondary btn-sm" href="${esc(discordLinks.courtThreadUrl)}" target="_blank" rel="noopener noreferrer">#裁判所 ${ICON_EXTERNAL}</a>`);
  }

  const impactBriefText = typeof score.impactBrief === 'string' ? score.impactBrief.trim() : '';
  const testSummaryText = String(p.test_summary || '').trim();
  const anonList = input.anonEvals ?? [];
  const isLowWeightEval = (e: AnonymousBallotEvalRow) =>
    Number.isFinite(e.score) && e.score >= 0 && typeof e.weight === 'number' && Number.isFinite(e.weight) && e.weight < 0.2;
  const relevantEvals = anonList.filter((e) => Number.isFinite(e.score) && e.score >= 0 && !isLowWeightEval(e));
  const lowWeightEvals = anonList.filter(isLowWeightEval);
  const abstainEvals = anonList.filter((e) => !Number.isFinite(e.score) || e.score < 0);

  const renderAnonEvalRow = (e: AnonymousBallotEvalRow, idx: number): string => `<div class="exec-run-row">
    <div class="prop-top">
      <span class="muted num">匿名 #${idx + 1}</span>
      ${approvalPill(e.score, e.weight)}
    </div>
    <div class="prop-summary">${esc(e.reason)}</div>
  </div>`;

  // Unified Region 1 (Main): Summary, Independent Assessment, and flat detail folds (zero nested <details>)
  const summarySections: string[] = [];
  if (impactBriefText) {
    summarySections.push(`<div>
      <h3>この改正で変わること</h3>
      <p class="mt-xs impact-brief-body">${esc(impactBriefText)}</p>
    </div>`);
  }
  if (p.court_notes) {
    summarySections.push(`<div class="${summarySections.length > 0 ? 'card-divider' : ''}">
      <div class="prop-top"><h3>独立法案評価</h3>${courtVerdictPill(p)}</div>
      <p class="mt-xs">${esc(p.court_notes)}</p>
    </div>`);
  }
  const summaryPaperHtml =
    summarySections.length > 0 ? `<div class="surface surface-pad-sm">${summarySections.join('')}</div>` : '';

  const flatDetailFolds: string[] = [];
  if (testSummaryText) {
    flatDetailFolds.push(`<details class="surface fold-card mt-sm"${p.test_passed ? '' : ' open'}>
      <summary>自動テスト結果（${p.test_passed ? '通過' : '失敗'}）</summary>
      <div class="fold-body"><pre class="md-code">${esc(testSummaryText)}</pre></div>
    </details>`);
  }
  if (anonList.length > 0) {
    const orderedEvals = [...relevantEvals, ...lowWeightEvals, ...abstainEvals];
    flatDetailFolds.push(`<details class="surface fold-card mt-sm">
      <summary>市民開票の理由（匿名・${anonList.length}件：有効 ${relevantEvals.length}${lowWeightEvals.length > 0 ? ` / 関連薄 ${lowWeightEvals.length}` : ''} / 棄権 ${abstainEvals.length}）</summary>
      <div class="fold-list">${orderedEvals.map((e, i) => renderAnonEvalRow(e, i)).join('')}</div>
    </details>`);
  }

  const myVoteLabel =
    input.myVoteChoice === 'approve'
      ? isPostVetoWindow
        ? 'このまま維持'
        : '賛成'
      : input.myVoteChoice === 'rollback'
        ? '元に戻す要請'
        : input.myVoteChoice === 'reject'
          ? '反対'
          : null;

  const tierRuleText =
    p.tier === 'constitutional'
      ? '憲法改正：24時間以内に Observer の賛成が反対を上回れば成立（無投票は否決）。'
      : isPostVetoWindow || p.tier === 'ordinary'
        ? '通常改正：適用済み。72時間以内に反対が賛成を上回らなければ確定。'
        : '重要改正：24時間以内に反対が賛成を上回らなければ成立。';

  // Unified Sidebar Region 1: Ballot + Checks + Observer Vote
  const observerActionHtml =
    input.session && input.isObserver
      ? `<div class="card-divider" id="observer-vote-panel" data-proposal-id="${esc(p.proposal_id)}" data-updated-at="${Number(p.updated_at_ms || 0)}" data-voted="${input.voted ? '1' : '0'}">
          <div class="prop-top">
            <h3>Observer 投票</h3>
            ${myVoteLabel ? `<span class="pill pill-accent">${esc(myVoteLabel)}</span>` : ''}
          </div>
          ${
            canVote
              ? `<form method="POST" action="${base}/parliament/${esc(p.proposal_id)}/vote" class="mt-sm">
                  <div class="btn-row">
                    <button type="submit" name="choice" value="approve" class="btn btn-sm${input.myVoteChoice === 'approve' ? ' btn-chosen' : ''}">${isPostVetoWindow ? 'このまま維持' : '賛成'}</button>
                    ${
                      isPostVetoWindow
                        ? `<button type="submit" name="choice" value="rollback" class="btn btn-danger btn-sm${input.myVoteChoice === 'rollback' ? ' btn-chosen' : ''}" data-confirm="この改正案を元に戻す要請を出しますか？過半数に達すると自動で差し戻されます。">元に戻す要請</button>`
                        : `<button type="submit" name="choice" value="reject" class="btn btn-danger btn-sm${input.myVoteChoice === 'reject' ? ' btn-chosen' : ''}">反対</button>`
                    }
                  </div>
                </form>`
              : propStatus === 'rollback_conflict'
                ? '<p class="muted mt-xs">自動差し戻しで競合が発生したため手動確認が必要です。</p>'
                : '<p class="faint mt-xs">投票は締め切られています。</p>'
          }
        </div>`
      : '';

  // Unified Sidebar Region 2: Compact My-Eval Card
  const myEvalCard = input.session
    ? `<div class="surface surface-pad-sm">
        <div class="prop-top">
          <h3>自分の評価</h3>
          ${input.myEval ? approvalPill(input.myEval.score, input.myEval.weight) : '<span class="pill">未評価</span>'}
        </div>
        ${
          input.myEval
            ? `<p class="muted mt-xs">${esc(input.myEval.reason)}</p>`
            : '<p class="muted mt-xs">この議案に対する評価記録はありません。</p>'
        }
        <div class="mt-sm"><a class="quiet-link" href="${base}/context">マイ方針を編集する →</a></div>
      </div>`
    : `<div class="surface surface-pad-sm">
        <h3>自分の評価</h3>
        <p class="muted mt-xs">ログインすると、あなたのマイ方針がこの議案にどう反応したか確認できます。</p>
        <div class="mt-sm"><a class="btn btn-secondary btn-sm btn-block" href="${esc(loginUrl)}">Discord でログイン</a></div>
      </div>`;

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
      ${input.voted ? '<div class="notice ok" id="vote-poll-status">投票を記録しました。まもなく集計に反映されます。</div>' : ''}
      <div class="review-grid">
        <div class="review-main">
          ${summaryPaperHtml}
          ${flatDetailFolds.join('')}
          <section class="${summaryPaperHtml || flatDetailFolds.length > 0 ? 'mt-md' : ''}">
            <div class="block-head"><h2>変更差分</h2><span class="faint num">${diffTotals.files} ファイル</span></div>
            ${renderDiffBlocks(base, p.diff_text, { showFileIndex: true, defaultCollapseOver: 2 })}
          </section>
        </div>
        <aside class="review-aside">
          <div class="surface surface-pad-sm">
            <h3>開票・審査</h3>
            ${renderApprovalMeter(score.approvalRatePct)}
            <ul class="check-list">
              <li><span class="check-label">自動テスト</span><span class="check-val">${p.test_passed ? '<span class="pill pill-ok">通過</span>' : '<span class="pill pill-danger">失敗</span>'}</span></li>
              <li><span class="check-label">独立法案評価</span><span class="check-val">${courtVerdictPill(p)}</span></li>
              <li><span class="check-label">市民開票</span><span class="check-val num">賛成 ${score.supportCount ?? 0}${(score.neutralCount ?? 0) > 0 ? ` / 中立 ${score.neutralCount}` : ''} / 反対 ${score.opposeCount ?? 0} / 棄権 ${score.abstainCount ?? 0}</span></li>
              ${(score.strongOpposeCount ?? 0) > 0 ? `<li><span class="check-label">強い反対</span><span class="check-val"><span class="pill pill-danger num">${score.strongOpposeCount}名</span></span></li>` : ''}
              <li><span class="check-label">Observer</span><span class="check-val num" id="observer-tally-summary">${input.voted ? '同期中…' : `賛成 ${tally.approve ?? 0} / 反対 ${tally.reject ?? 0}`}</span></li>
            </ul>
            <p class="faint mt-sm">${esc(tierRuleText)}</p>
            ${observerActionHtml}
          </div>
          ${myEvalCard}
        </aside>
      </div>
    </div>
  `;
}
