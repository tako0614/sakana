import { stabilityText } from '../../../../laws/governance/approval-display.ts';
import { isPreVoteRejected } from '../../../../constitution/proposal-state.ts';
import { acceptsObserverVote, type Participation } from '../participation.ts';
import type { Session } from '../auth.ts';
import type { KernelMeta } from '../layout.ts';
import { esc, formatJst, safeJsonParse } from '../security.ts';
import {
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
  type DeliberationMeta,
  type ExecutiveRunRow,
  type ProposalRow,
} from './shared.ts';

/**
 * Tab 1 Views (`worker/src/polity/views/parliament.ts`):
 * Parliament (`/`, `/parliament`, and `/parliament/<proposalId>`).
 */

function readSocialScore(raw: string) {
  const score = safeJsonParse<{ approvalRatePct?: number; impactBrief?: string; totalActiveCitizens?: number; consistencyChecksPassed?: boolean; decision?: string; policyRationale?: Record<string, unknown> }>(raw, {});
  const pct = score.approvalRatePct;
  const valid = score.decision !== 'incomplete' && score.consistencyChecksPassed !== false && score.totalActiveCitizens !== 0 &&
    !('relevantWeight' in score || 'abstainCount' in score || 'supportCount' in score) &&
    typeof pct === 'number' && Number.isFinite(pct) && pct >= 0 && pct <= 100;
  const rationale: Record<string, string> = {};
  for (const key of ['issue', 'currentState', 'proposedChange', 'expectedBurden', 'observableResult']) {
    const value = score.policyRationale?.[key];
    if (typeof value === 'string' && value.trim()) rationale[key] = value.trim().slice(0, 500);
  }
  return { impactBrief: score.impactBrief, approvalRatePct: valid ? pct : undefined, policyRationale: rationale, stability: stabilityText(score) };
}

function renderApprovalMeter(approvalPct: number | undefined, compact = false): string {
  if (typeof approvalPct !== 'number' || !Number.isFinite(approvalPct)) return '';
  const clamped = Math.max(0, Math.min(100, approvalPct));
  return `<div class="approval-meter${compact ? ' approval-meter-compact' : ''}">
    <div class="approval-meter-head">
      <span class="faint">平均適合度（全員の単純平均、50%は中立）</span>
      <strong class="num">${clamped}%</strong>
    </div>
    <div class="meter-track-wrap">
      <progress class="meter-bar meter-neutral" max="100" value="${clamped}"></progress>
      <span class="meter-threshold" aria-hidden="true" title="中立 50%"></span>
    </div>
  </div>`;
}

type ProposalSummary = Pick<ProposalRow, 'proposal_id' | 'tier' | 'status' | 'title' | 'summary' |
  'social_score_json' | 'window_ends_at_ms' | 'created_at_ms'>;

function renderDeadlineChip(p: ProposalSummary, nowMs: number): string {
  const st = String(p.status || '').toLowerCase();
  if ((st !== 'voting_window' && st !== 'enacted_post_veto') || !p.window_ends_at_ms) return '';
  const remaining = formatRemainingShort(p.window_ends_at_ms, nowMs);
  if (!remaining) return '';
  const labelPrefix = st === 'enacted_post_veto' && p.tier === 'ordinary' ? '確定まで' : '締切';
  return `<span class="deadline-chip num" data-deadline-ms="${p.window_ends_at_ms}" data-deadline-prefix="${esc(labelPrefix)}" title="${formatJst(p.window_ends_at_ms)}">${ICON_CLOCK}<span>${esc(labelPrefix)} ${esc(remaining)}</span></span>`;
}

function participationLine(): string {
  return '定期審議は12時間ごとに行います。自動投票の停止・再開は、Discord の #ルール「自動投票」投稿から切り替えできます。';
}

function personalCaseNotice(base: string, state?: Participation | null): string {
  if (!state?.case_id) return '';
  const id = encodeURIComponent(state.case_id);
  const defense = state.status === 'awaiting_defense';
  const deadline = defense && state.defense_deadline_ms ? `弁明期限　${formatJst(state.defense_deadline_ms)}（日本時間）` : '';
  return `<a class="case-shortcut" href="${base}/court?case=${id}#case-${id}">
    <span><strong>${defense ? '裁判の前に事情を説明できます' : '異議を申し立てられる案件があります'}</strong>
    ${deadline ? `<span class="muted">${deadline}</span>` : ''}</span>
    <span class="quiet-link">案件を確認する →</span>
  </a>`;
}

export function renderParliamentView(input: {
  readonly guildId: string;
  readonly kernel: KernelMeta;
  readonly participation?: Participation | null;
  readonly proposals: readonly ProposalSummary[];
  readonly executiveRuns: readonly ExecutiveRunRow[];
  readonly openDeliberations?: readonly DeliberationMeta[];
}): string {
  const base = `/${esc(input.guildId)}`;
  const nowMs = Date.now();
  const openDelibs = (input.openDeliberations ?? []).filter((d) => d.closesAtMs > nowMs);
  const active = input.proposals.filter((p) => isProposalActive(p.status));
  const resolved = input.proposals.filter((p) => !isProposalActive(p.status) && !isPreVoteRejected(p.status));
  const internalRejected = input.proposals.filter((p) => isPreVoteRejected(p.status));

  const renderProposalRow = (p: ProposalSummary, bucket: 'active' | 'resolved' | 'rejected') => {
    const score = readSocialScore(p.social_score_json);
    const brief = typeof score.impactBrief === 'string' ? score.impactBrief.trim() : '';
    const searchHaystack = `${brief} ${p.title} ${p.summary} ${p.proposal_id} ${p.tier} ${p.status}`.toLowerCase();
    const isCard = bucket === 'active';
    const deadlineChip = isCard ? renderDeadlineChip(p, nowMs) : '';
    return `<a class="${isCard ? 'prop-card' : 'list-row'}" data-proposal-item data-bucket="${bucket}" data-search="${esc(searchHaystack)}" href="${base}/parliament/${esc(p.proposal_id)}">
      <div class="prop-top">
        <span class="prop-title">${esc(p.title)}</span>
        <div class="repo-meta">${deadlineChip}${statusPill(p.status, p.tier)}</div>
      </div>
      <div class="prop-summary prop-summary-clamp">${esc(brief || p.summary)}</div>
      <div class="prop-meta">
        <span>${esc(tierShortLabel(p.tier))}</span>
        ${typeof score.approvalRatePct === 'number' ? `<span class="num">平均適合度 ${score.approvalRatePct}%</span>` : ''}
        <span>${formatJst(p.created_at_ms)}</span>
      </div>
    </a>`;
  };

  const deliberationsSectionHtml =
    openDelibs.length > 0
      ? `<section class="block">
          <div class="block-head"><h2>意見を募集中</h2><span class="muted num">${openDelibs.length}件</span></div>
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
                      ? `<div class="mt-sm"><a class="quiet-link" href="${esc(d.threadUrl)}" target="_blank" rel="noopener noreferrer">Discordで意見を書く ${ICON_EXTERNAL}</a></div>`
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
        <h1>話し合い</h1>
        <p class="page-lead">${participationLine()}</p>
      </div>

      ${personalCaseNotice(base, input.participation)}
      ${deliberationsSectionHtml}

      ${
        input.proposals.length >= 3
          ? `<div class="filter-bar">
              <div class="filter-pills" role="tablist" aria-label="議案フィルタ">
                <button type="button" role="tab" aria-selected="true" class="filter-pill active" data-prop-filter="all">すべて <span class="num">${input.proposals.length}</span></button>
                <button type="button" role="tab" aria-selected="false" class="filter-pill" data-prop-filter="active">審議中 <span class="num">${active.length}</span></button>
                <button type="button" role="tab" aria-selected="false" class="filter-pill" data-prop-filter="resolved">審議終了 <span class="num">${resolved.length}</span></button>
                <button type="button" role="tab" aria-selected="false" class="filter-pill" data-prop-filter="rejected">投票前に終了 <span class="num">${internalRejected.length}</span></button>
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
  readonly myVoteChoice?: 'approve' | 'reject' | 'rollback' | null;
  readonly voted?: boolean;
  readonly errorCode?: string;
  readonly returnTo: string;
}): string {
  const base = `/${esc(input.guildId)}`;
  const p = input.proposal;
  const nowMs = Date.now();
  const propStatus = String(p.status || '').toLowerCase();
  const canVote = acceptsObserverVote(p, nowMs);
  const isPostVetoWindow = propStatus === 'enacted_post_veto';
  const score = readSocialScore(p.social_score_json);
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
    discordButtons.push(`<a class="btn btn-secondary btn-sm" href="${esc(discordLinks.parliamentThreadUrl)}" target="_blank" rel="noopener noreferrer">Discordで話し合いを見る ${ICON_EXTERNAL}</a>`);
  }
  if (discordLinks.voteMessageUrl) {
    discordButtons.push(`<a class="btn btn-secondary btn-sm" href="${esc(discordLinks.voteMessageUrl)}" target="_blank" rel="noopener noreferrer">#投票 カード ${ICON_EXTERNAL}</a>`);
  }
  if (discordLinks.courtThreadUrl) {
    discordButtons.push(`<a class="btn btn-secondary btn-sm" href="${esc(discordLinks.courtThreadUrl)}" target="_blank" rel="noopener noreferrer">#裁判所 ${ICON_EXTERNAL}</a>`);
  }

  const impactBriefText = typeof score.impactBrief === 'string' ? score.impactBrief.trim() : '';
  const policyRationale = score.policyRationale ?? {};
  const testSummaryText = String(p.test_summary || '').trim();
  // Unified Region 1 (Main): Summary, Independent Assessment, and flat detail folds (zero nested <details>)
  const summarySections: string[] = [];
  if (impactBriefText) {
    summarySections.push(`<div>
      <h3>この改正で変わること</h3>
      <p class="mt-xs impact-brief-body">${esc(impactBriefText)}</p>
    </div>`);
  }
  const rationaleFields: Array<[string, string]> = [
    ['issue', '課題'], ['currentState', '現状'], ['proposedChange', '提案する変更'],
    ['expectedBurden', '予想する負担'], ['observableResult', '観測する結果'],
  ];
  const rationaleHtml = rationaleFields.flatMap(([key, label]) => {
    const value = policyRationale[key];
    return value ? [`<div><h3>${label}</h3><p class="mt-xs">${esc(value)}</p></div>`] : [];
  }).join('');
  if (rationaleHtml) summarySections.push(`<div class="${summarySections.length ? 'card-divider' : ''}"><h3>AIの提案理由</h3>${rationaleHtml}</div>`);
  if (p.court_notes) {
    summarySections.push(`<div class="${summarySections.length > 0 ? 'card-divider' : ''}">
      <div class="prop-top"><h3>独立法案評価</h3>${courtVerdictPill(p)}</div>
      <p class="mt-xs">${esc(p.court_notes)}</p>
    </div>`);
  }
  const summaryPaperHtml =
    summarySections.length > 0 ? `<div class="surface surface-pad-sm">${summarySections.join('')}</div>` : '';

  const statusGuidance = propStatus === 'mandate_held'
    ? `<div class="notice warn">自動施行を保留しました。${policyRationale.issue ? ` 論点: ${esc(policyRationale.issue)}` : ' 評価の安定性が成立条件に届きませんでした。'} 話し合いで確認できます。${discordLinks.parliamentThreadUrl ? ` <a href="${esc(discordLinks.parliamentThreadUrl)}" target="_blank" rel="noopener noreferrer">既存の話し合いを見る</a>` : ''}</div>`
    : propStatus === 'review_pending'
      ? '<div class="notice warn">審査が未完了です。再試行可能で、承認されるまで投票は始まりません。</div>'
      : propStatus === 'stale_conflict'
        ? '<div class="notice warn">基点の変更と競合しました。この案は終了しており、再試行や投票はありません。</div>'
        : '';

  const flatDetailFolds: string[] = [];
  if (testSummaryText) {
    flatDetailFolds.push(`<details class="surface fold-card mt-sm"${p.test_passed ? '' : ' open'}>
      <summary>自動テスト結果（${p.test_passed ? '通過' : '失敗'}）</summary>
      <div class="fold-body"><pre class="md-code">${esc(testSummaryText)}</pre></div>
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

  const earlyEligible = p.tier === 'restricted' || p.tier === 'constitutional';
  const timing = isPostVetoWindow
    ? '先行適用後も当初の締切（投票開始から24時間）まで投票を続けます。反対多数になれば途中でも元に戻します。'
    : 'Observer 2人以上が賛成し、賛成が反対を上回ると先行適用します。';
  const outcome = p.tier === 'constitutional'
    ? isPostVetoWindow ? '締切時に賛成多数でなければ、同数・無投票でも元に戻します。' : '締切時に賛成多数でのみ成立します。'
    : isPostVetoWindow ? '締切時に同数でも確定します。' : '締切時に反対多数でなければ成立します。';
  const tierRuleText = !canVote ? '' : earlyEligible ? timing + outcome
    : p.tier === 'ordinary' ? '通常改正は適用後72時間以内に反対が賛成を上回ると元に戻します。' : '';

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
                  <p class="muted">投票は変更できます。各Observerの最新の有効票だけを数えます。</p>
                  <div class="btn-row">
                    <button type="submit" name="choice" value="approve" class="btn btn-sm${input.myVoteChoice === 'approve' ? ' btn-chosen' : ''}">${isPostVetoWindow ? 'このまま維持' : '賛成'}</button>
                    ${
                      isPostVetoWindow
                        ? `<button type="submit" name="choice" value="rollback" class="btn btn-danger btn-sm${input.myVoteChoice === 'rollback' || input.myVoteChoice === 'reject' ? ' btn-chosen' : ''}" data-confirm="この改正案を元に戻す要請を出しますか？反対が賛成を上回ると元に戻します。">元に戻す要請</button>`
                        : `<button type="submit" name="choice" value="reject" class="btn btn-danger btn-sm${input.myVoteChoice === 'reject' ? ' btn-chosen' : ''}">反対</button>`
                    }
                  </div>
                </form>`
              : propStatus === 'rollback_conflict'
                ? '<p class="muted mt-xs">自動差し戻しで競合が発生したため手動確認が必要です。</p>'
                : '<p class="faint mt-xs">現在、投票は受け付けていません。</p>'
          }
        </div>`
      : '';

  const personalReview = `<div class="surface surface-pad-sm">
    <h3>自分の適合度評価</h3>
    <p class="muted mt-xs">Discordの「議案の詳細」で、自分の評価と根拠を確認し、訂正を求められます。本人だけに表示されます。</p>
  </div>`;

  return `
    <div class="wrap-wide">
      <a class="back-link" href="${base}">← 話し合いに戻る</a>
      <div class="page-header">
        <div class="page-header-top"><h1>${esc(p.title)}</h1><div class="repo-meta">${deadlineChip}${statusPill(p.status, p.tier)}</div></div>
        <p class="page-lead">${esc(p.summary)}</p>
        <div class="prop-meta">
          <span>${esc(tierLabel(p.tier))}</span>
          <span>${formatJst(p.created_at_ms)}</span>
        </div>
        ${discordButtons.length > 0 ? `<div class="btn-row mt-sm">${discordButtons.join('')}</div>` : ''}
      </div>
      ${errMsg ? `<div class="notice fail">${esc(errMsg)}</div>` : ''}
      ${statusGuidance}
      ${input.voted ? '<div class="notice ok" id="vote-poll-status">投票を記録しました。まもなく集計に反映されます。</div>' : ''}
      <div class="review-grid">
        <div class="review-main">
          ${summaryPaperHtml}
          ${flatDetailFolds.join('')}
          <details class="surface fold-card mt-sm" id="proposal-diff">
            <summary>変更差分（${diffTotals.files} ファイル）</summary>
            <div class="fold-body">
            ${commitRefEl}
            ${renderDiffBlocks(base, p.diff_text, { showFileIndex: true, defaultCollapseOver: 2 })}
            </div>
          </details>
        </div>
        <aside class="review-aside">
          <div class="surface surface-pad-sm">
            <h3>開票・審査</h3>
            ${renderApprovalMeter(score.approvalRatePct)}
            ${score.stability ? `<p class="muted mt-xs">${esc(score.stability)}</p>` : ''}
            <ul class="check-list">
              <li><span class="check-label">自動テスト</span><span class="check-val">${p.test_passed ? '<span class="pill pill-ok">通過</span>' : propStatus === 'review_pending' ? '<span class="pill">確認待ち</span>' : '<span class="pill pill-danger">失敗</span>'}</span></li>
              <li><span class="check-label">独立法案評価</span><span class="check-val">${courtVerdictPill(p)}</span></li>
              <li><span class="check-label">Observer</span><span class="check-val num" id="observer-tally-summary">${input.voted ? '同期中…' : `賛成 ${tally.approve ?? 0} / 反対 ${tally.reject ?? 0}`}</span></li>
            </ul>
            ${tierRuleText ? `<p class="faint mt-sm">${esc(tierRuleText)}</p>` : ''}
            ${observerActionHtml}
          </div>
          ${personalReview}
        </aside>
      </div>
    </div>
  `;
}
