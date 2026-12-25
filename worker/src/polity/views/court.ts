import type { Session } from '../auth.ts';
import { esc, formatJst, safeJsonParse } from '../security.ts';
import {
  caseStatusPill,
  courtVerdictPill,
  flashErrorMessage,
  ICON_EXTERNAL,
  parseDiscordLinks,
  petitionVerdictPill,
  ruleNameLabel,
  severityLabel,
  statusPill,
  tierLabel,
  type CourtPetitionRow,
  type PoliceCaseRow,
  type PoliceCaseStatRow,
  type ProposalRow,
} from './shared.ts';

/**
 * Tab 2 View (`worker/src/polity/views/court.ts`):
 * Public Constitutional Court & Timeout-Safe Appeal Portal (`/<guildId>/court`).
 *  - Public citizen constitutional petitions + Web petition submission form.
 *  - Login-scoped personal police cases & 1-shot appeal form (zero PII leaked when logged out, zero IDOR).
 *  - Public legislative constitutional review log & anonymized enforcement stats.
 */

const APPEAL_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export function renderCourtView(input: {
  readonly guildId: string;
  readonly session: Session | null;
  readonly myCases: readonly PoliceCaseRow[];
  readonly petitions: readonly CourtPetitionRow[];
  readonly courtRulings: readonly ProposalRow[];
  readonly caseStats: readonly PoliceCaseStatRow[];
  readonly appealed?: boolean;
  readonly petitioned?: boolean;
  readonly errorCode?: string;
  readonly returnTo: string;
}): string {
  const base = `/${esc(input.guildId)}`;
  const loginUrl = `/${encodeURIComponent(input.guildId)}/login?next=${encodeURIComponent(input.returnTo)}`;
  const now = Date.now();
  const errMsg = flashErrorMessage(input.errorCode);

  const hasPendingAdjudication = input.myCases.some((c) => c.status === 'adjudicating');
  const latestCaseUpdatedAt = input.myCases.reduce((mx, c) => Math.max(mx, Number(c.updated_at_ms || 0)), 0);
  const hasPendingPetition = input.petitions.some((p) => p.verdict === 'pending');
  const latestPetitionUpdatedAt = input.petitions.reduce((mx, p) => Math.max(mx, Number(p.updated_at_ms || 0)), 0);

  // 1. Citizen Constitutional Review Petitions + Web Submission Form
  const petitionFormHtml = input.session
    ? `<details class="surface fold-card mb-md"${input.errorCode === 'empty_petition' ? ' open' : ''}>
        <summary>Web から違憲審査を申し立てる（審理と判決は #裁判所 に公開されます）</summary>
        <form method="POST" action="${base}/court/petitions" class="fold-body field-stack">
          <div>
            <label class="court-label" for="petition-subject">審査の対象（ルール・コード・運用など・120文字以内）</label>
            <input
              id="petition-subject"
              name="subject"
              type="text"
              class="text-input"
              maxlength="120"
              required
              placeholder="例: 連投判定ルールの適用範囲について"
            >
          </div>
          <div>
            <div class="prop-top">
              <label class="court-label" for="petition-reason">違憲・不当と考える理由（憲法条文との関係・具体的事情）</label>
              <span class="faint mono num" data-char-count-for="petition-reason">0 / 1500</span>
            </div>
            <textarea
              id="petition-reason"
              name="reason"
              class="court-textarea"
              rows="4"
              maxlength="1500"
              required
              placeholder="どのルール・運用が憲法のどの原則に反すると考えるか具体的に書いてください。違憲と判断された場合、次回議会で是正改正が検討されます。"
            ></textarea>
          </div>
          <div class="btn-row">
            <button type="submit" class="btn btn-sm">違憲審査を申し立てる</button>
            <span class="faint">提出後、公開スレッドが #裁判所 に作成され自動で審理されます（10分に1回まで）</span>
          </div>
        </form>
      </details>`
    : `<div class="surface surface-pad-sm mb-md">
        <div class="prop-top">
          <div>
            <strong>市民からの違憲審査申立て</strong>
            <p class="muted mt-xs">Discord でログインすると、現行ルールや運用について Web から直接違憲審査を申し立てできます。</p>
          </div>
          <a class="btn btn-secondary btn-sm" href="${esc(loginUrl)}">ログインして申し立てる</a>
        </div>
      </div>`;

  const petitionsListHtml =
    input.petitions.length > 0
      ? `<div class="card-stack">
          ${input.petitions
            .map((p) => {
              const paths = safeJsonParse<string[]>(p.remediation_paths_json, []);
              const remBadge =
                p.verdict === 'unconstitutional'
                  ? p.remediation_pending
                    ? '<span class="pill pill-warn">議会で是正待ち</span>'
                    : '<span class="pill pill-ok">議会で是正済み</span>'
                  : '';
              const pathsHtml =
                paths.length > 0
                  ? `<div class="btn-row mt-xs">${paths
                      .map((fp) => `<a class="mono code-chip" href="${base}/blob/${esc(fp)}">${esc(fp)}</a>`)
                      .join('')}</div>`
                  : '';
              return `<div class="surface surface-pad-sm">
                <div class="prop-top">
                  <span class="prop-title">${esc(p.subject)}</span>
                  <div class="repo-meta">
                    ${petitionVerdictPill(p.verdict, p.tag_name)}
                    ${remBadge}
                    <span class="faint num">${formatJst(p.created_at_ms)}</span>
                  </div>
                </div>
                ${p.summary ? `<p class="prop-summary">${esc(p.summary)}</p>` : ''}
                ${
                  p.notes || p.reason
                    ? `<details class="case-section">
                        <summary class="faint">申立て内容と判決理由を見る</summary>
                        ${p.reason ? `<div class="mt-xs"><span class="case-meta-label">申立て理由</span><p class="muted mt-xs">${esc(p.reason)}</p></div>` : ''}
                        ${p.notes ? `<div class="mt-sm"><span class="case-meta-label">判決理由</span><p class="muted mt-xs">${esc(p.notes)}</p></div>` : ''}
                      </details>`
                    : ''
                }
                ${pathsHtml}
                ${
                  p.thread_url
                    ? `<div class="mt-xs"><a class="quiet-link" href="${esc(p.thread_url)}" target="_blank" rel="noopener noreferrer">#裁判所 公開スレッドを見る ${ICON_EXTERNAL}</a></div>`
                    : ''
                }
              </div>`;
            })
            .join('')}
        </div>`
      : `<div class="surface empty-card">
          <div class="empty-title">市民からの違憲審査申立てはまだありません</div>
          <p class="empty-body">Discord の <code>#裁判所</code> または上のフォームから違憲審査を申し立てると、すべての判決と是正状況がここに公開されます。</p>
        </div>`;

  // 2. Login-scoped Personal Appeals (strictly `session.uid`)
  const personalSectionHtml = !input.session
    ? `<section class="block">
        <div class="block-head"><h2>自分の案件・異議申し立て</h2><span class="muted">ログインが必要</span></div>
        <div class="surface login-preview">
          <div class="empty-title">制限・隔離ロール適用中でも、ここから自分の処分を確認して異議申し立てできます</div>
          <ul class="preview-list">
            <li><strong>本人専用の手続き窓口</strong>Discord でログインすると、自分宛の処分案件と異議申し立てフォームが開きます（有期処分は7日以内・無期限隔離は1回までいつでも提出可能）。</li>
            <li><strong>公開裁判による透明な再審</strong>提出した異議申し立てと再審判決はサーバー内の <code>#裁判所</code> に公開され、誤検知と認められれば制裁ロールは即時解除されます。</li>
          </ul>
          <a class="btn" href="${esc(loginUrl)}">Discord でログインして確認する</a>
        </div>
      </section>`
    : `<section class="block" id="court-cases-panel" data-has-pending="${hasPendingAdjudication ? '1' : '0'}" data-updated-at="${latestCaseUpdatedAt}">
        <div class="block-head"><h2>自分の案件・異議申し立て（${esc(input.session.name)}）</h2><span class="muted num">${input.myCases.length}件</span></div>
        ${
          input.myCases.length === 0
            ? `<div class="surface empty-card">
                <div class="empty-title">現在、あなた宛の処分案件はありません</div>
                <p class="empty-body">ルール違反により制裁ロール処分を受けた場合は、Bot からの DM 通知と同時にここにも表示され、制限・隔離ロール適用中でも異議申し立てができます。</p>
              </div>`
            : `<div class="card-stack">
                ${input.myCases
                  .map((c) => {
                    const hasDefense = Boolean(c.defense_text && c.defense_text.trim().length > 0);
                    const isAdjudicating = c.status === 'adjudicating';
                    const isIndefiniteActive = Boolean(
                      c.active_sanction_summary && c.active_sanction_expires_at_ms === 0,
                    );
                    const withinWindow = now - Number(c.created_at_ms || 0) <= APPEAL_WINDOW_MS;
                    const canAppeal =
                      (c.status === 'sanctioned' || c.status === 'awaiting_defense') &&
                      !hasDefense &&
                      (withinWindow || isIndefiniteActive);
                    const hasActiveSanction = Boolean(
                      c.active_sanction_summary &&
                        (c.active_sanction_expires_at_ms === 0 ||
                          c.active_sanction_expires_at_ms === null ||
                          c.active_sanction_expires_at_ms > now),
                    );
                    const isPreTrial = c.status === 'awaiting_defense';
                    const sanctionLine = hasActiveSanction
                      ? `<div class="case-section"><span class="case-meta-label">${isPreTrial ? '仮拘束（逮捕中）' : '適用中の刑罰'}</span><p>${esc(c.active_sanction_summary)}${
                          c.active_sanction_expires_at_ms === 0
                            ? ' <span class="faint">（期限: 無期限 — 再審無罪または Observer 解除まで）</span>'
                            : c.active_sanction_expires_at_ms
                              ? ` <span class="faint">（期限: ${formatJst(c.active_sanction_expires_at_ms)}）</span>`
                              : ''
                        }</p></div>`
                      : isPreTrial
                        ? '<div class="case-section"><span class="case-meta-label">仮拘束</span><p>なし（在宅起訴 — 裁判で有罪判決が出るまでロール制限・処罰はありません）</p></div>'
                        : '';
                    const verdictLine =
                      !isAdjudicating && c.verdict_reason
                        ? `<div class="case-section"><span class="case-meta-label">${isPreTrial ? '起訴理由' : hasDefense ? '判決理由' : '判定理由'}</span><p>${esc(c.verdict_reason)}</p></div>`
                        : '';
                    const defenseBlock = canAppeal
                      ? `<form method="POST" action="${base}/court/cases/${esc(c.case_id)}/defense" class="case-section">
                          <div class="prop-top">
                            <label class="court-label" for="def-${esc(c.case_id)}">${isPreTrial ? '裁判への弁明提出（提出すると即審理・24時間無応答で欠席裁判・内容は #裁判所 に公開）' : `異議申し立て／控訴（${isIndefiniteActive ? '無期限隔離・1回限り' : '7日以内・1回限り'}・再審で元の刑より重くなりません）`}</label>
                            <span class="faint mono num" data-char-count-for="def-${esc(c.case_id)}">0 / 1800</span>
                          </div>
                          <textarea
                            id="def-${esc(c.case_id)}"
                            name="defense"
                            class="court-textarea"
                            rows="4"
                            maxlength="1800"
                            required
                            placeholder="当時の状況や文脈・誤検知の理由を具体的に書いてください。無罪と認められた場合、逮捕・制裁ロールは即時解除され元のロールが復元されます。"
                          ></textarea>
                          <div class="btn-row mt-xs">
                            <button type="submit" class="btn btn-sm" data-confirm="この内容で弁明・異議申し立てを提出しますか？内容と判決は #裁判所 に公開されます。">${isPreTrial ? '弁明を提出して審理を受ける' : '異議申し立てを提出する'}</button>
                            <span class="faint">${isPreTrial ? '#裁判所 のスレッド返信や Bot DM からも提出できます' : '制限・隔離ロール適用中でも Bot への DM 返信から提出できます'}</span>
                          </div>
                        </form>`
                      : isAdjudicating
                        ? `<div class="case-section">
                            <div class="notice ok" id="court-poll-status">異議申し立てを受け付け、再審中です。まもなく自動で更新されます。</div>
                            ${c.defense_text ? `<span class="case-meta-label">提出した異議申し立て</span><p>${esc(c.defense_text)}</p>` : ''}
                          </div>`
                        : hasDefense
                          ? `<details class="case-section"><summary class="faint">提出した異議申し立て内容を見る</summary><p class="muted mt-xs">${esc(c.defense_text)}</p></details>`
                          : '';

                    return `<div class="surface surface-pad-sm court-case-card${canAppeal ? ' prop-card-active' : ''}">
                      <div class="prop-top">
                        <div>
                          <span class="prop-title">${esc(ruleNameLabel(c.rule_id))}</span>
                          <span class="pill ml-xs">${esc(severityLabel(c.severity))}</span>
                        </div>
                        <div class="repo-meta">${caseStatusPill(c.status, hasDefense)}<span class="faint num">${formatJst(c.created_at_ms)}</span></div>
                      </div>
                      <div class="case-section">
                        <span class="case-meta-label">検知・事案内容</span>
                        <p>${esc(c.evidence_summary || '（詳細なし）')}</p>
                      </div>
                      ${sanctionLine}
                      ${verdictLine}
                      ${defenseBlock}
                      ${
                        c.court_thread_url
                          ? `<div class="mt-xs"><a class="quiet-link" href="${esc(c.court_thread_url)}" target="_blank" rel="noopener noreferrer">#裁判所 スレッドを見る ${ICON_EXTERNAL}</a></div>`
                          : ''
                      }
                    </div>`;
                  })
                  .join('')}
              </div>`
        }
      </section>`;

  // 3. Public Legislative Constitutional Review Rulings (with verdict filter)
  const approvedCount = input.courtRulings.filter((p) => Boolean(p.court_approved)).length;
  const rejectedCount = input.courtRulings.length - approvedCount;
  const rulingsHtml =
    input.courtRulings.length > 0
      ? `<div class="filter-pills mb-sm" role="tablist" aria-label="違憲審査フィルタ">
          <button type="button" class="filter-pill active" data-ruling-filter="all">すべて <span class="num">${input.courtRulings.length}</span></button>
          <button type="button" class="filter-pill" data-ruling-filter="approved">合憲 <span class="num">${approvedCount}</span></button>
          <button type="button" class="filter-pill" data-ruling-filter="rejected">違憲・却下 <span class="num">${rejectedCount}</span></button>
        </div>
        <div class="surface list-surface">
          ${input.courtRulings
            .map((p) => {
              const verdictBucket = p.court_approved ? 'approved' : 'rejected';
              const links = parseDiscordLinks(p.discord_links_json);
              return `<div class="list-row" data-ruling-item="${verdictBucket}">
                <div class="prop-top">
                  <a class="prop-title" href="${base}/parliament/${esc(p.proposal_id)}">${esc(p.title)}</a>
                  <div class="repo-meta">${courtVerdictPill(p)}${statusPill(p.status, p.tier)}</div>
                </div>
                <div class="prop-summary">${esc(p.court_notes || '（審査意見なし）')}</div>
                <div class="prop-meta">
                  <span>${esc(tierLabel(p.tier))}</span>
                  <span>自動テスト ${p.test_passed ? '通過' : '失敗'}</span>
                  <span>${formatJst(p.created_at_ms)}</span>
                  <a class="quiet-link" href="${base}/parliament/${esc(p.proposal_id)}">議案・差分を見る →</a>
                  ${links.courtThreadUrl ? `<a class="quiet-link" href="${esc(links.courtThreadUrl)}" target="_blank" rel="noopener noreferrer">#裁判所 ${ICON_EXTERNAL}</a>` : ''}
                </div>
              </div>`;
            })
            .join('')}
        </div>`
      : `<div class="surface empty-card">
          <div class="empty-title">まだ違憲審査の判決記録はありません</div>
          <p class="empty-body">議会へ法改正案が上程されると、独立司法による違憲審査の結果と意見がすべてここに公開されます。</p>
        </div>`;

  // 4. Public Anonymized Enforcement Stats
  const totals = { all: 0, sanctioned: 0, acquitted: 0, adjudicating: 0 };
  const byRule = new Map<string, { all: number; sanctioned: number; acquitted: number; adjudicating: number }>();
  for (const row of input.caseStats) {
    const count = Number(row.cnt ?? 0);
    if (count <= 0) continue;
    const rule = byRule.get(row.rule_id) ?? { all: 0, sanctioned: 0, acquitted: 0, adjudicating: 0 };
    rule.all += count;
    totals.all += count;
    const st = String(row.status || '').toLowerCase();
    if (st === 'acquitted' || st === 'revoked') {
      rule.acquitted += count;
      totals.acquitted += count;
    } else if (st === 'adjudicating') {
      rule.adjudicating += count;
      totals.adjudicating += count;
    } else {
      rule.sanctioned += count;
      totals.sanctioned += count;
    }
    byRule.set(row.rule_id, rule);
  }
  const ruleRows = [...byRule.entries()].sort((a, b) => b[1].all - a[1].all);
  const statsSectionHtml = `<section class="block">
    <div class="block-head"><h2>法執行・再審の統計</h2><span class="muted num">全 ${totals.all}件</span></div>
    <div class="surface table-wrap">
      <div class="stat-strip">
        <span>総案件 <strong class="num">${totals.all}</strong></span>
        <span>処分適用 <strong class="num stat-danger">${totals.sanctioned}</strong></span>
        <span>処分取消 <strong class="num stat-ok">${totals.acquitted}</strong></span>
        <span>再審中 <strong class="num">${totals.adjudicating}</strong></span>
      </div>
      ${
        ruleRows.length > 0
          ? `<table class="data-table">
              <thead><tr><th>ルール</th><th>合計</th><th>処分適用</th><th>処分取消</th><th>再審中</th></tr></thead>
              <tbody>
                ${ruleRows
                  .map(
                    ([ruleId, s]) =>
                      `<tr><td>${esc(ruleNameLabel(ruleId))}</td><td class="num">${s.all}</td><td class="num">${s.sanctioned}</td><td class="num">${s.acquitted}</td><td class="num">${s.adjudicating}</td></tr>`,
                  )
                  .join('')}
              </tbody>
            </table>`
          : '<div class="surface-pad-sm muted">まだルール別の執行統計データはありません。</div>'
      }
    </div>
  </section>`;

  return `
    <div class="wrap-home">
      <div class="page-header">
        <h1>裁判所</h1>
        <p class="page-lead">裁判所は立法の採決前には介入せず、市民からの事後的な違憲審査申立てと処分への異議申し立てを審理します（制限・隔離ロール適用中でもここから提出可能／審理と判決は Discord の <code>#裁判所</code> に公開）。</p>
      </div>
      ${errMsg ? `<div class="notice fail">${esc(errMsg)}</div>` : ''}
      ${input.appealed ? '<div class="notice ok">異議申し立てを受け付けました。数秒で再審判決が確定し、誤検知と認められれば処分は即時解除されます。</div>' : ''}
      ${input.petitioned ? '<div class="notice ok" id="petition-poll-status">違憲審査の申立てを受け付けました。独立司法が憲法に基づき審理中で、まもなく判決が自動で反映されます。</div>' : ''}
      ${personalSectionHtml}
      <section class="block" id="court-petitions-panel" data-has-pending="${hasPendingPetition ? '1' : '0'}" data-updated-at="${latestPetitionUpdatedAt}">
        <div class="block-head"><h2>市民からの違憲審査申立て（事後審査）</h2><span class="muted num">${input.petitions.length}件</span></div>
        ${petitionFormHtml}
        ${petitionsListHtml}
      </section>
      <section class="block">
        <div class="block-head"><h2>議会法案の独立評価・憲法整合性ログ（参考）</h2><span class="muted num">${input.courtRulings.length}件</span></div>
        ${rulingsHtml}
      </section>
      ${statsSectionHtml}
    </div>
  `;
}
