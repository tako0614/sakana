import type { Session } from '../auth.ts';
import { esc, formatJst } from '../security.ts';
import {
  caseStatusPill,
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
 * Replaces Discord court channels while strictly upholding Article 3 (no public shaming):
 *  1. Private Personal Cases & Web Defense Submission (strictly `target_user_id === session.uid`)
 *  2. Public Constitutional Review Rulings (judicial review of every legislative proposal)
 *  3. Anonymized Enforcement & Appeal Transparency Stats (zero PII / zero public user shaming)
 */

export function renderCourtView(input: {
  readonly guildId: string;
  readonly session: Session | null;
  readonly myCases: readonly PoliceCaseRow[];
  readonly courtRulings: readonly ProposalRow[];
  readonly caseStats: readonly PoliceCaseStatRow[];
  readonly appealed?: boolean;
  readonly returnTo: string;
}): string {
  const base = `/${esc(input.guildId)}`;
  const loginUrl = `/${encodeURIComponent(input.guildId)}/login?next=${encodeURIComponent(input.returnTo)}`;

  // 1. Strictly private personal cases & Web defense submission
  const hasPendingAdjudication = input.myCases.some((c) => c.status === 'adjudicating');
  const latestCaseUpdatedAt = input.myCases.reduce((mx, c) => Math.max(mx, Number(c.updated_at_ms || 0)), 0);

  const personalSectionHtml = !input.session
    ? `<section class="block">
        <div class="block-head"><h2>自分の案件・非公開弁明</h2><span class="pill">当事者のみ閲覧可</span></div>
        <div class="surface login-preview">
          <div class="empty-title">処罰の確認・異議申し立ては当事者だけに非公開で開かれます</div>
          <ul class="preview-points">
            <li><strong>公開晒し禁止（憲法第 3 条）</strong>他メンバーの違反検知・タイムアウト・弁明内容はここには一切表示されません。</li>
            <li><strong>Web・DM・/appeal のどこからでも弁明可能</strong>Discord でログインすると、自分宛の案件と適用中の制限を確認し、この画面から直接・非公開で弁明を提出できます（誤検知・無罪なら制限を即時解除）。</li>
          </ul>
          <a class="btn" href="${esc(loginUrl)}">Discord でログインして自分の案件を確認する</a>
        </div>
      </section>`
    : `<section class="block" id="court-cases-panel" data-has-pending="${hasPendingAdjudication ? '1' : '0'}" data-updated-at="${latestCaseUpdatedAt}">
        <div class="block-head"><h2>自分の案件・非公開弁明（${esc(input.session.name)}）</h2><span class="muted num">${input.myCases.length}件</span></div>
        ${
          input.myCases.length === 0
            ? `<div class="surface empty-card">
                <div class="empty-title">現在、あなた宛の案件や制限はありません</div>
                <p class="empty-body">警察ルールによる検知や制限を受けた場合は、Bot からの非公開 DM と同時にここにも表示され、Web からそのまま非公開で弁明を提出できます。</p>
              </div>`
            : `<div class="card-stack">
                ${input.myCases
                  .map((c) => {
                    const isAwaiting = c.status === 'awaiting_defense';
                    const isAdjudicating = c.status === 'adjudicating';
                    const hasActiveSanction = Boolean(
                      c.active_sanction_summary &&
                        (!c.active_sanction_expires_at_ms || c.active_sanction_expires_at_ms > Date.now()),
                    );
                    const sanctionBox = hasActiveSanction
                      ? `<div class="notice mt-sm"><strong>適用中の制限:</strong> ${esc(c.active_sanction_summary)}${
                          c.active_sanction_expires_at_ms
                            ? ` <span class="faint">（期限: ${formatJst(c.active_sanction_expires_at_ms)}）</span>`
                            : ''
                        }</div>`
                      : '';
                    const defenseBlock = isAwaiting
                      ? `<form method="POST" action="${base}/court/cases/${esc(c.case_id)}/defense" class="court-defense-form mt-sm">
                          <label class="court-label" for="def-${esc(c.case_id)}">非公開弁明・異議申し立て（当事者と独立司法審査のみ参照）</label>
                          <textarea
                            id="def-${esc(c.case_id)}"
                            name="defense"
                            class="court-textarea"
                            rows="4"
                            maxlength="1800"
                            required
                            placeholder="誤検知の理由や当時の状況・事情を具体的に書いてください。無罪と認められた場合、適用中の制限は即時解除されます。"
                          ></textarea>
                          <div class="btn-row mt-xs">
                            <button type="submit" class="btn btn-sm">非公開で弁明を提出する</button>
                            <span class="faint">Bot への DM 返信や /appeal submit でも同じ審理を受けられます</span>
                          </div>
                        </form>`
                      : isAdjudicating
                        ? `<div class="notice ok mt-sm">弁明を受け付け、独立司法審査を実行中です。結果が確定すると自動で更新されます。</div>${
                            c.defense_text
                              ? `<div class="court-note mt-xs"><span class="faint">提出済みの弁明:</span><p>${esc(c.defense_text)}</p></div>`
                              : ''
                          }`
                        : `${
                            c.verdict_reason
                              ? `<div class="court-note mt-sm"><span class="faint">司法審理の結果・理由:</span><p>${esc(c.verdict_reason)}</p></div>`
                              : ''
                          }${
                            c.defense_text
                              ? `<details class="mt-xs"><summary class="faint">提出した弁明を見る</summary><p class="muted mt-xs">${esc(c.defense_text)}</p></details>`
                              : ''
                          }`;

                    return `<div class="surface surface-pad-sm court-case-card${isAwaiting ? ' prop-card-active' : ''}">
                      <div class="prop-top">
                        <div>
                          <code class="mono">${esc(c.rule_id)}</code>
                          <span class="pill ml-xs">${esc(severityLabel(c.severity))}</span>
                          <span class="faint mono ml-xs">${esc(c.case_id)}</span>
                        </div>
                        <div class="repo-meta">${caseStatusPill(c.status)}<span class="faint num">${formatJst(c.created_at_ms)}</span></div>
                      </div>
                      <div class="court-note mt-sm">
                        <span class="faint">検知・容疑内容:</span>
                        <p>${esc(c.evidence_summary || '（詳細なし）')}</p>
                      </div>
                      ${sanctionBox}
                      ${defenseBlock}
                    </div>`;
                  })
                  .join('')}
              </div>`
        }
      </section>`;

  // 2. Public Constitutional Review Rulings
  const rulingsHtml =
    input.courtRulings.length > 0
      ? `<div class="surface list-surface">
          ${input.courtRulings
            .map((p) => {
              const verdictPill = p.court_approved
                ? '<span class="pill pill-ok">合憲（適合）</span>'
                : '<span class="pill pill-danger">違憲・却下</span>';
              return `<a class="list-row" href="${base}/parliament/${esc(p.proposal_id)}">
                <div class="prop-top">
                  <span class="prop-title">${esc(p.title)}</span>
                  <div class="repo-meta">${verdictPill}${statusPill(p.status)}</div>
                </div>
                <div class="prop-summary">${esc(p.court_notes || '（審査所見なし）')}</div>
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
          <p class="empty-body">国会へ法改正案が上程されると、独立司法による憲法適合審査の判決と所見がすべてここに公開されます。</p>
        </div>`;

  // 3. Public Anonymized Enforcement Transparency Stats
  const totals = { all: 0, acquitted: 0, sanctioned: 0, pending: 0, expired: 0 };
  const byRule = new Map<string, { all: number; acquitted: number; sanctioned: number; pending: number; expired: number }>();
  for (const row of input.caseStats) {
    const count = Number(row.cnt ?? 0);
    if (count <= 0) continue;
    const rule = byRule.get(row.rule_id) ?? { all: 0, acquitted: 0, sanctioned: 0, pending: 0, expired: 0 };
    rule.all += count;
    totals.all += count;
    const st = String(row.status || '').toLowerCase();
    if (st === 'acquitted' || st === 'revoked') {
      rule.acquitted += count;
      totals.acquitted += count;
    } else if (st === 'sanctioned') {
      rule.sanctioned += count;
      totals.sanctioned += count;
    } else if (st === 'awaiting_defense' || st === 'adjudicating') {
      rule.pending += count;
      totals.pending += count;
    } else {
      rule.expired += count;
      totals.expired += count;
    }
    byRule.set(row.rule_id, rule);
  }
  const ruleRows = [...byRule.entries()].sort((a, b) => b[1].all - a[1].all);
  const statsSectionHtml = `<section class="block">
    <div class="block-head"><h2>法執行・弁明審理の透明性統計（匿名）</h2><span class="muted num">全 ${totals.all}件</span></div>
    <div class="stat-grid">
      <div class="surface stat-box"><div class="stat-label">総検知・通報</div><div class="stat-num num">${totals.all}</div></div>
      <div class="surface stat-box"><div class="stat-label">無罪・制限解除</div><div class="stat-num num stat-ok">${totals.acquitted}</div></div>
      <div class="surface stat-box"><div class="stat-label">違反認定</div><div class="stat-num num stat-danger">${totals.sanctioned}</div></div>
      <div class="surface stat-box"><div class="stat-label">弁明受付・審理中</div><div class="stat-num num">${totals.pending}</div></div>
    </div>
    ${
      ruleRows.length > 0
        ? `<div class="surface table-wrap mt-md">
            <table class="data-table">
              <thead><tr><th>ルール</th><th>合計</th><th>無罪・解除</th><th>違反認定</th><th>弁明待ち</th><th>期限終了</th></tr></thead>
              <tbody>
                ${ruleRows
                  .map(
                    ([ruleId, s]) =>
                      `<tr><td><code>${esc(ruleId)}</code></td><td class="num">${s.all}</td><td class="num">${s.acquitted}</td><td class="num">${s.sanctioned}</td><td class="num">${s.pending}</td><td class="num">${s.expired}</td></tr>`,
                  )
                  .join('')}
              </tbody>
            </table>
          </div>`
        : '<div class="surface surface-pad-sm muted mt-md">まだルール別の執行統計データはありません。</div>'
    }
  </section>`;

  return `
    <div class="wrap-home">
      <div class="page-header">
        <h1>裁判所</h1>
        <p class="page-lead">法改正案に対する憲法適合審査の判決ログ、匿名化された法執行統計、および当事者限定の非公開弁明窓口です。</p>
      </div>
      ${input.appealed ? '<div class="notice ok">非公開弁明を提出しました。独立司法審査が完了すると結果が自動反映され、無罪なら制限は即時解除されます。</div>' : ''}
      ${personalSectionHtml}
      <section class="block">
        <div class="block-head"><h2>違憲審査・憲法判断</h2><span class="muted num">${input.courtRulings.length}件</span></div>
        ${rulingsHtml}
      </section>
      ${statsSectionHtml}
    </div>
  `;
}
