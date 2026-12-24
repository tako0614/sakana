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
 * Immediate-enforcement + appeal-for-acquittal model:
 *  - Violations are judged & sanctioned immediately (`sanctioned`).
 *  - Accused citizens can contest their own sanction within 7 days to seek acquittal (`acquitted`)
 *    and immediate lifting of active timeouts/restrictions.
 *  - Strictly upholds Article 3 (zero public shaming; personal cases visible ONLY to `session.uid`).
 */

const APPEAL_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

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
  const now = Date.now();

  // 1. Strictly private personal cases & appeal-for-acquittal form
  const hasPendingAdjudication = input.myCases.some((c) => c.status === 'adjudicating');
  const latestCaseUpdatedAt = input.myCases.reduce((mx, c) => Math.max(mx, Number(c.updated_at_ms || 0)), 0);

  const personalSectionHtml = !input.session
    ? `<section class="block">
        <div class="block-head"><h2>自分の案件・異議申し立て（無罪請求）</h2><span class="pill">当事者のみ閲覧可</span></div>
        <div class="surface login-preview">
          <div class="empty-title">違反処罰の確認と、無罪を争う異議申し立ては当事者だけに非公開で開かれます</div>
          <ul class="preview-points">
            <li><strong>公開晒し禁止（憲法第 3 条）</strong>他メンバーの違反認定・処罰・異議申し立て内容はここには一切表示されません。</li>
            <li><strong>即決処罰 → 不服があれば裁判で無罪を争う</strong>違反は即座に処罰されますが、誤検知や不服がある場合は Discord でログインして 7 日以内に異議申し立てを提出できます。数秒で再審され、無罪なら処罰は即時解除されます。</li>
          </ul>
          <a class="btn" href="${esc(loginUrl)}">Discord でログインして自分の案件を確認する</a>
        </div>
      </section>`
    : `<section class="block" id="court-cases-panel" data-has-pending="${hasPendingAdjudication ? '1' : '0'}" data-updated-at="${latestCaseUpdatedAt}">
        <div class="block-head"><h2>自分の案件・異議申し立て（${esc(input.session.name)}）</h2><span class="muted num">${input.myCases.length}件</span></div>
        ${
          input.myCases.length === 0
            ? `<div class="surface empty-card">
                <div class="empty-title">現在、あなた宛の処罰案件はありません</div>
                <p class="empty-body">違反検知や通報により処罰を受けた場合は、Bot からの非公開 DM と同時にここにも表示され、不服があればそのまま非公開で無罪を求める異議申し立て（再審請求）ができます。</p>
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
                    const sanctionBox = hasActiveSanction
                      ? `<div class="notice mt-sm"><strong>適用中の制限:</strong> ${esc(c.active_sanction_summary)}${
                          c.active_sanction_expires_at_ms
                            ? ` <span class="faint">（期限: ${formatJst(c.active_sanction_expires_at_ms)}）</span>`
                            : ''
                        }</div>`
                      : '';
                    const verdictBox =
                      !isAdjudicating && c.verdict_reason
                        ? `<div class="court-note mt-sm"><span class="faint">${hasDefense ? '再審判決の理由:' : '判定理由:'}</span><p>${esc(c.verdict_reason)}</p></div>`
                        : '';
                    const defenseBlock = canAppeal
                      ? `<form method="POST" action="${base}/court/cases/${esc(c.case_id)}/defense" class="court-defense-form mt-sm">
                          <label class="court-label" for="def-${esc(c.case_id)}">異議申し立て・無罪請求（当事者と独立司法審査のみ参照・7日以内）</label>
                          <textarea
                            id="def-${esc(c.case_id)}"
                            name="defense"
                            class="court-textarea"
                            rows="4"
                            maxlength="1800"
                            required
                            placeholder="誤検知の理由や当時の状況・事情を具体的に書いてください。再審で無罪と認められた場合、適用中の制限は即時解除され「無罪・処罰取消」になります。"
                          ></textarea>
                          <div class="btn-row mt-xs">
                            <button type="submit" class="btn btn-sm">異議申し立てを提出する（再審請求）</button>
                            <span class="faint">Bot への DM 返信や /appeal submit でも同じ再審を受けられます</span>
                          </div>
                        </form>`
                      : isAdjudicating
                        ? `<div class="notice ok mt-sm">異議申し立てを受け付け、独立司法で再審中です。数秒で判決が確定し自動更新されます。</div>${
                            c.defense_text
                              ? `<div class="court-note mt-xs"><span class="faint">提出済みの主張:</span><p>${esc(c.defense_text)}</p></div>`
                              : ''
                          }`
                        : hasDefense
                          ? `<details class="mt-xs"><summary class="faint">提出した異議申し立て内容を見る</summary><p class="muted mt-xs">${esc(c.defense_text)}</p></details>`
                          : '';

                    return `<div class="surface surface-pad-sm court-case-card${canAppeal ? ' prop-card-active' : ''}">
                      <div class="prop-top">
                        <div>
                          <code class="mono">${esc(c.rule_id)}</code>
                          <span class="pill ml-xs">${esc(severityLabel(c.severity))}</span>
                          <span class="faint mono ml-xs">${esc(c.case_id)}</span>
                        </div>
                        <div class="repo-meta">${caseStatusPill(c.status, hasDefense)}<span class="faint num">${formatJst(c.created_at_ms)}</span></div>
                      </div>
                      <div class="court-note mt-sm">
                        <span class="faint">違反・検知内容:</span>
                        <p>${esc(c.evidence_summary || '（詳細なし）')}</p>
                      </div>
                      ${sanctionBox}
                      ${verdictBox}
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

  // 3. Public Anonymized Enforcement Transparency Stats (zero PII)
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
      // `sanctioned` (plus any legacy `awaiting_defense` / `expired` rows) count under 違反・処罰
      rule.sanctioned += count;
      totals.sanctioned += count;
    }
    byRule.set(row.rule_id, rule);
  }
  const ruleRows = [...byRule.entries()].sort((a, b) => b[1].all - a[1].all);
  const statsSectionHtml = `<section class="block">
    <div class="block-head"><h2>法執行・再審の透明性統計（匿名）</h2><span class="muted num">全 ${totals.all}件</span></div>
    <div class="stat-grid">
      <div class="surface stat-box"><div class="stat-label">総案件数</div><div class="stat-num num">${totals.all}</div></div>
      <div class="surface stat-box"><div class="stat-label">違反・処罰</div><div class="stat-num num stat-danger">${totals.sanctioned}</div></div>
      <div class="surface stat-box"><div class="stat-label">無罪・処罰取消</div><div class="stat-num num stat-ok">${totals.acquitted}</div></div>
      <div class="surface stat-box"><div class="stat-label">再審中</div><div class="stat-num num">${totals.adjudicating}</div></div>
    </div>
    ${
      ruleRows.length > 0
        ? `<div class="surface table-wrap mt-md">
            <table class="data-table">
              <thead><tr><th>ルール</th><th>合計</th><th>違反・処罰</th><th>無罪・処罰取消</th><th>再審中</th></tr></thead>
              <tbody>
                ${ruleRows
                  .map(
                    ([ruleId, s]) =>
                      `<tr><td><code>${esc(ruleId)}</code></td><td class="num">${s.all}</td><td class="num">${s.sanctioned}</td><td class="num">${s.acquitted}</td><td class="num">${s.adjudicating}</td></tr>`,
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
        <p class="page-lead">違反は即時処罰され、誤検知や不服があればここから非公開で無罪を争えます。法改正の違憲審査ログと匿名の執行統計も公開しています。</p>
      </div>
      ${input.appealed ? '<div class="notice ok">異議申し立てを受け付けました。数秒で再審判決が確定し、無罪なら処罰は即時解除されます。</div>' : ''}
      ${personalSectionHtml}
      <section class="block">
        <div class="block-head"><h2>違憲審査・憲法判断</h2><span class="muted num">${input.courtRulings.length}件</span></div>
        ${rulingsHtml}
      </section>
      ${statsSectionHtml}
    </div>
  `;
}
