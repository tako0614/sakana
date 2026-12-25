import type { Session } from '../auth.ts';
import { esc, formatJst } from '../security.ts';
import {
  caseStatusPill,
  courtVerdictPill,
  flashErrorMessage,
  ruleNameLabel,
  severityLabel,
  statusPill,
  tierLabel,
  type PoliceCaseRow,
  type PoliceCaseStatRow,
  type ProposalRow,
} from './shared.ts';

/**
 * Tab 3 View (`worker/src/polity/views/court.ts`):
 * Web Court / Judicial Portal (`/<guildId>/court`).
 * Transparent `#裁判所` trials + login-scoped personal appeal form (always reachable during timeouts):
 *  - Personal case list & appeal form are login-scoped strictly to `session.uid`.
 *  - Submitted appeal statements & re-adjudication verdicts are published transparently in Discord `#裁判所`.
 */

const APPEAL_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export function renderCourtView(input: {
  readonly guildId: string;
  readonly session: Session | null;
  readonly myCases: readonly PoliceCaseRow[];
  readonly courtRulings: readonly ProposalRow[];
  readonly caseStats: readonly PoliceCaseStatRow[];
  readonly appealed?: boolean;
  readonly errorCode?: string;
  readonly returnTo: string;
}): string {
  const base = `/${esc(input.guildId)}`;
  const loginUrl = `/${encodeURIComponent(input.guildId)}/login?next=${encodeURIComponent(input.returnTo)}`;
  const now = Date.now();
  const errMsg = flashErrorMessage(input.errorCode);

  const hasPendingAdjudication = input.myCases.some((c) => c.status === 'adjudicating');
  const latestCaseUpdatedAt = input.myCases.reduce((mx, c) => Math.max(mx, Number(c.updated_at_ms || 0)), 0);

  const personalSectionHtml = !input.session
    ? `<section class="block">
        <div class="block-head"><h2>自分の案件・異議申し立て</h2><span class="muted">ログインが必要</span></div>
        <div class="surface login-preview">
          <div class="empty-title">タイムアウト中でも、ここから自分の処分を確認して異議申し立てできます</div>
          <ul class="preview-list">
            <li><strong>本人専用の手続き窓口</strong>Discord でログインすると、自分宛の処分案件と異議申し立てフォームが開きます（7日以内）。</li>
            <li><strong>公開裁判による透明な再審</strong>提出した異議申し立てと再審判決はサーバー内の <code>#裁判所</code> に公開され、誤検知と認められれば処分は即時解除されます。</li>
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
                <p class="empty-body">ルール違反により処分を受けた場合は、Bot からの DM 通知と同時にここにも表示され、タイムアウト中でも 7 日以内に異議申し立てができます。</p>
              </div>`
            : `<div class="card-stack">
                ${input.myCases
                  .map((c) => {
                    const hasDefense = Boolean(c.defense_text && c.defense_text.trim().length > 0);
                    const isAdjudicating = c.status === 'adjudicating';
                    const withinWindow = now - Number(c.created_at_ms || 0) <= APPEAL_WINDOW_MS;
                    const canAppeal =
                      (c.status === 'sanctioned' || c.status === 'awaiting_defense') && !hasDefense && withinWindow;
                    const hasActiveSanction = Boolean(
                      c.active_sanction_summary &&
                        (!c.active_sanction_expires_at_ms || c.active_sanction_expires_at_ms > now),
                    );
                    const sanctionLine = hasActiveSanction
                      ? `<div class="case-section"><span class="case-meta-label">適用中の処分</span><p>${esc(c.active_sanction_summary)}${
                          c.active_sanction_expires_at_ms
                            ? ` <span class="faint">（期限: ${formatJst(c.active_sanction_expires_at_ms)}）</span>`
                            : ''
                        }</p></div>`
                      : '';
                    const verdictLine =
                      !isAdjudicating && c.verdict_reason
                        ? `<div class="case-section"><span class="case-meta-label">${hasDefense ? '再審判決の理由' : '判定理由'}</span><p>${esc(c.verdict_reason)}</p></div>`
                        : '';
                    const defenseBlock = canAppeal
                      ? `<form method="POST" action="${base}/court/cases/${esc(c.case_id)}/defense" class="case-section">
                          <label class="court-label" for="def-${esc(c.case_id)}">異議申し立て（7日以内・内容と再審判決は #裁判所 に公開されます）</label>
                          <textarea
                            id="def-${esc(c.case_id)}"
                            name="defense"
                            class="court-textarea"
                            rows="4"
                            maxlength="1800"
                            required
                            placeholder="誤検知の理由や当時の状況・事情を具体的に書いてください。誤検知と認められた場合、適用中の処分は即時解除されます。"
                          ></textarea>
                          <div class="btn-row mt-xs">
                            <button type="submit" class="btn btn-sm">異議申し立てを提出する</button>
                            <span class="faint">タイムアウト中でも Bot への DM 返信から提出できます</span>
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
                    </div>`;
                  })
                  .join('')}
              </div>`
        }
      </section>`;

  // 2. Public Constitutional Review Rulings (filtered strictly to actually reviewed proposals)
  const rulingsHtml =
    input.courtRulings.length > 0
      ? `<div class="surface list-surface">
          ${input.courtRulings
            .map((p) => {
              return `<a class="list-row" href="${base}/parliament/${esc(p.proposal_id)}">
                <div class="prop-top">
                  <span class="prop-title">${esc(p.title)}</span>
                  <div class="repo-meta">${courtVerdictPill(p)}${statusPill(p.status, p.tier)}</div>
                </div>
                <div class="prop-summary">${esc(p.court_notes || '（審査意見なし）')}</div>
                <div class="prop-meta">
                  <span>${esc(tierLabel(p.tier))}</span>
                  <span>自動テスト ${p.test_passed ? '通過' : '失敗'}</span>
                  <span>${formatJst(p.created_at_ms)}</span>
                </div>
              </a>`;
            })
            .join('')}
        </div>`
      : `<div class="surface empty-card">
          <div class="empty-title">まだ違憲審査の判決記録はありません</div>
          <p class="empty-body">議会へ法改正案が上程されると、独立司法による違憲審査の結果と意見がすべてここに公開されます。</p>
        </div>`;

  // 3. Public Anonymized Enforcement Transparency Stats (compact summary strip + table)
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
        <p class="page-lead">法改正の違憲審査ログと執行統計を公開しています。自分の処分への異議申し立てはタイムアウト中でもここから提出でき、審理と判決は Discord の <code>#裁判所</code> に公開されます。</p>
      </div>
      ${errMsg ? `<div class="notice fail">${esc(errMsg)}</div>` : ''}
      ${input.appealed ? '<div class="notice ok">異議申し立てを受け付けました。数秒で再審判決が確定し、誤検知と認められれば処分は即時解除されます。</div>' : ''}
      ${personalSectionHtml}
      <section class="block">
        <div class="block-head"><h2>違憲審査・憲法判断</h2><span class="muted num">${input.courtRulings.length}件</span></div>
        ${rulingsHtml}
      </section>
      ${statsSectionHtml}
    </div>
  `;
}
