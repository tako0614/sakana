import { caseSubmission } from '../case-submission.ts';
import type { Session } from '../auth.ts';
import { esc, formatJst, safeJsonParse } from '../security.ts';
import {
  caseStatusPill,
  courtVerdictPill,
  flashErrorMessage,
  formatRemainingShort,
  ICON_CLOCK,
  ICON_EXTERNAL,
  parseDiscordLinks,
  petitionVerdictPill,
  ruleNameLabel,
  statusPill,
  tierShortLabel,
  type CourtPetitionRow,
  type RuleGuideItemMeta,
  type PoliceCaseRow,
  type PoliceCaseStatRow,
  type ProposalRow,
} from './shared.ts';

/**
 * Tab 2 View (`worker/src/polity/views/court.ts`):
 * Constitutional Court & Appeal Portal (`/<guildId>/court`).
 */



export function renderCourtView(input: {
  readonly guildId: string;
  readonly session: Session | null;
  readonly rules?: readonly RuleGuideItemMeta[];
  readonly myCases: readonly PoliceCaseRow[];
  readonly petitions: readonly CourtPetitionRow[];
  readonly courtRulings: readonly ProposalRow[];
  readonly caseStats: readonly PoliceCaseStatRow[];
  readonly appealed?: boolean;
  readonly defended?: boolean;
  readonly petitioned?: boolean;
  readonly errorCode?: string;
  readonly returnTo: string;
}): string {
  const base = `/${esc(input.guildId)}`;
  const loginUrl = `/${encodeURIComponent(input.guildId)}/login?next=${encodeURIComponent(input.returnTo)}`;
  const now = Date.now();
  const errMsg = flashErrorMessage(input.errorCode);
  function ruleLink(ruleId: string): string {
    const rule = input.rules?.find((item) =>
      item.id === ruleId || `police/${item.id}` === ruleId || item.detectorRuleIds?.includes(ruleId));
    const name = ruleNameLabel(ruleId);
    if (!rule) return esc(name);
    const label = name === ruleId.replace(/^police\//, '') ? rule.title : name;
    return `<a href="${base}/rules#rule-${esc(rule.id)}">${esc(label)}</a>`;
  }

  const hasPendingAdjudication = input.myCases.some((c) => c.status === 'adjudicating');
  const latestCaseUpdatedAt = input.myCases.reduce((mx, c) => Math.max(mx, Number(c.updated_at_ms || 0)), 0);
  const hasPendingPetition = input.petitions.some((p) => p.verdict === 'pending');
  const latestPetitionUpdatedAt = input.petitions.reduce((mx, p) => Math.max(mx, Number(p.updated_at_ms || 0)), 0);

  // 1. Citizen Constitutional Review Petitions + Web Submission Form
  const petitionFormHtml = input.session
    ? `<details class="surface fold-card mb-md"${input.errorCode === 'empty_petition' ? ' open' : ''}>
        <summary>違憲審査を申し立てる</summary>
        <form method="POST" action="${base}/court/petitions" class="fold-body field-stack">
          <div>
            <label class="court-label" for="petition-subject">対象（120文字以内）</label>
            <input
              id="petition-subject"
              name="subject"
              type="text"
              class="text-input"
              maxlength="120"
              required
              placeholder="例: 連投ルールの適用範囲について"
            >
          </div>
          <div>
            <div class="prop-top">
              <label class="court-label" for="petition-reason">理由</label>
              <span class="faint mono num" data-char-count-for="petition-reason">0 / 1500</span>
            </div>
            <textarea
              id="petition-reason"
              name="reason"
              class="court-textarea"
              rows="4"
              maxlength="1500"
              required
              placeholder="どのルールや運用が問題と考えるか具体的に書いてください。"
            ></textarea>
          </div>
          <div class="btn-row">
            <button type="submit" class="btn btn-sm">申し立てる</button>
            <span class="faint">5分に1回まで</span>
          </div>
        </form>
      </details>`
    : '';

  const petitionsListHtml =
    input.petitions.length > 0
      ? `<div class="card-stack">
          ${input.petitions
            .map((p) => {
              const paths = safeJsonParse<string[]>(p.remediation_paths_json, []);
              const remBadge =
                p.verdict === 'unconstitutional'
                  ? p.remediation_pending
                    ? '<span class="pill pill-warn">是正待ち</span>'
                    : '<span class="pill pill-ok">是正済み</span>'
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
                        <summary class="faint">詳細を見る</summary>
                        ${p.reason ? `<div class="mt-xs"><span class="case-meta-label">申立て理由</span><p class="muted mt-xs">${esc(p.reason)}</p></div>` : ''}
                        ${p.notes ? `<div class="mt-sm"><span class="case-meta-label">判決理由</span><p class="muted mt-xs">${esc(p.notes)}</p></div>` : ''}
                      </details>`
                    : ''
                }
                ${pathsHtml}
                ${
                  p.thread_url
                    ? `<div class="mt-xs"><a class="quiet-link" href="${esc(p.thread_url)}" target="_blank" rel="noopener noreferrer">#裁判所 スレッド ${ICON_EXTERNAL}</a></div>`
                    : ''
                }
              </div>`;
            })
            .join('')}
        </div>`
      : `<div class="surface surface-pad-sm muted">申立てはまだありません。${input.session ? '上のフォームや Discord の <code>#裁判所</code> から申し立てできます。' : 'Discord の <code>#裁判所</code>、またはログイン後のフォームから申し立てできます。'}</div>`;

  // 2. Compact logged-out strip OR personal cases (strictly `session.uid`)
  const personalSectionHtml = !input.session
    ? `<section class="block">
        <div class="surface auth-strip">
          <p>自分の案件の確認・弁明・違憲審査の提出にはログインが必要です（制限ロール適用中でも利用可）。</p>
          <a class="btn btn-sm" href="${esc(loginUrl)}">Discord でログイン</a>
        </div>
      </section>`
    : `<section class="block" id="court-cases-panel" data-has-pending="${hasPendingAdjudication ? '1' : '0'}" data-updated-at="${latestCaseUpdatedAt}">
        <div class="block-head"><h2>自分の案件</h2><span class="muted num">${input.myCases.length}件</span></div>
        <p class="muted">弁明を出す前に、Discord の <code>/appeal status</code> または各案件の <code>#裁判所</code> スレッドで対象投稿と証拠を確認してください。通報者のメモは表示しません。</p>
        ${
          input.myCases.length === 0
            ? '<div class="surface surface-pad-sm muted">現在、あなた宛の案件はありません。</div>'
            : `<div class="card-stack">
                ${input.myCases
                  .map((c) => {
                    const hasDefense = Boolean(c.defense_text && c.defense_text.trim().length > 0);
                    const isAdjudicating = c.status === 'adjudicating';
                    const isPreTrial = c.status === 'awaiting_defense';
                    const submission = caseSubmission(c, now);
                    const hasActiveSanction = Boolean(
                      c.active_sanction_summary &&
                        (c.active_sanction_expires_at_ms === 0 ||
                          c.active_sanction_expires_at_ms === null ||
                          c.active_sanction_expires_at_ms > now),
                    );
                    const defenseRem =
                      isPreTrial && c.defense_deadline_ms
                        ? formatRemainingShort(c.defense_deadline_ms, now)
                        : null;
                    const deadlineChip =
                      defenseRem && c.defense_deadline_ms
                        ? `<span class="deadline-chip num" data-deadline-ms="${c.defense_deadline_ms}" data-deadline-prefix="弁明期限">${ICON_CLOCK}<span>弁明期限 ${esc(defenseRem)}</span></span>`
                        : '';
                    const sanctionLine = hasActiveSanction
                      ? `<div class="case-section"><span class="case-meta-label">${isPreTrial ? '逮捕（仮拘束）' : '処分'}</span><p>${esc(c.active_sanction_summary)}${
                          c.active_sanction_expires_at_ms === 0
                            ? ' <span class="faint">（無期限）</span>'
                            : c.active_sanction_expires_at_ms
                              ? ` <span class="faint">（${formatJst(c.active_sanction_expires_at_ms)} まで）</span>`
                              : ''
                        }</p></div>`
                      : '';
                    const source = c.evidence_summary?.split('\n').at(-1) ?? '';
                    const sourceMatch = /^https:\/\/discord\.com\/channels\/(\d{16,20})\/\d{16,20}\/\d{16,20}$/.exec(source);
                    const post = sourceMatch?.[1] === input.guildId
                      ? `<a class="quiet-link" href="${esc(source)}" target="_blank" rel="noopener noreferrer">Discord で元の投稿を開く ${ICON_EXTERNAL}</a>`
                      : 'Discord の「自分の案件」で記録を確認できます。';
                    // Older projections may contain a reporter's free-form notes.
                    const priorEvidence = (c.evidence_summary ?? '').split(/通報メモ(?:（チャンネル全体捜査）)?[:：]|\n追加根拠/u, 1)[0]!.trim();
                    const excerpt = sourceMatch || priorEvidence.includes('投稿の原文と通報内容は公開しません。')
                      ? '' : priorEvidence.slice(0, 1000);
                    const verdict = !isAdjudicating && c.verdict_reason &&
                      c.evidence_summary?.split('\n')[0]?.endsWith('。投稿の原文と通報内容は公開しません。')
                      ? `<div class="case-section"><span class="case-meta-label">${isPreTrial ? '起訴理由' : '判決理由'}</span><p>${esc(c.verdict_reason)}</p></div>` : '';
                    const defenseBlock = submission
                      ? `<form method="POST" action="${base}/court/cases/${esc(c.case_id)}/defense" class="case-section">
                          <div class="prop-top">
                            <label class="court-label" for="def-${esc(c.case_id)}">${isPreTrial ? '弁明' : '異議申し立て（1回限り・元の処分より重くなりません）'}</label>
                            <span class="faint mono num" data-char-count-for="def-${esc(c.case_id)}">0 / 1800</span>
                          </div>
                          <p class="muted">${submission.kind === 'defense'
                            ? '提出すると審理が始まります。提出は1回限りです。'
                            : submission.deadline === null ? '無期限の隔離が続く間は提出できます。' : `申立期限は ${formatJst(submission.deadline)}（日本時間）です。`}
                            内容と判決は #裁判所 に公開されます。個人情報は書かないでください。</p>
                          <textarea
                            id="def-${esc(c.case_id)}"
                            name="defense"
                            class="court-textarea"
                            rows="4"
                            maxlength="1800"
                            required
                            placeholder="当時の事情や誤検知の理由を書いてください。"
                          ></textarea>
                          <div class="btn-row mt-xs">
                            <button type="submit" class="btn btn-sm" data-confirm="この内容で提出しますか？内容と判決は #裁判所 に公開されます。">${isPreTrial ? '弁明を提出' : '異議申し立てを提出'}</button>
                          </div>
                        </form>`
                      : isAdjudicating
                        ? `<div class="case-section">
                            <div class="notice ok" id="court-poll-status">審理中です。まもなく自動で更新されます。</div>
                            ${c.defense_text ? `<span class="case-meta-label">提出した内容</span><p>${esc(c.defense_text)}</p>` : ''}
                          </div>`
                        : hasDefense
                          ? `<details class="case-section"><summary class="faint">提出した弁明を見る</summary><p class="muted mt-xs">${esc(c.defense_text)}</p></details>`
                          : '';

                    return `<div class="surface surface-pad-sm court-case-card" id="case-${esc(c.case_id)}">
                      <div class="prop-top">
                        <span class="prop-title">${ruleLink(c.rule_id)}</span>
                        <div class="repo-meta">${deadlineChip}${caseStatusPill(c.status, hasDefense)}<span class="faint num">${formatJst(c.created_at_ms)}</span></div>
                      </div>
                      <div class="case-section">
                        <span class="case-meta-label">証拠の確認</span>
                        ${excerpt ? `<p>${esc(excerpt)}</p>` : ''}
                        <p>${post}</p>
                      </div>
                      ${sanctionLine}
                      ${verdict}
                      ${defenseBlock}
                      ${
                        c.court_thread_url
                          ? `<div class="mt-xs"><a class="quiet-link" href="${esc(c.court_thread_url)}" target="_blank" rel="noopener noreferrer">#裁判所 スレッド ${ICON_EXTERNAL}</a></div>`
                          : ''
                      }
                    </div>`;
                  })
                  .join('')}
              </div>`
        }
      </section>`;

  // 3. Legislative Pre-Ballot Evaluation Reference Log (collapsed by default)
  const approvedCount = input.courtRulings.filter((p) => Boolean(p.court_approved)).length;
  const rejectedCount = input.courtRulings.length - approvedCount;
  const rulingsBodyHtml =
    input.courtRulings.length > 0
      ? `${
          input.courtRulings.length >= 3
            ? `<div class="filter-pills mb-sm" role="tablist" aria-label="独立評価フィルタ">
                <button type="button" role="tab" aria-selected="true" class="filter-pill active" data-ruling-filter="all">すべて <span class="num">${input.courtRulings.length}</span></button>
                <button type="button" role="tab" aria-selected="false" class="filter-pill" data-ruling-filter="approved">通過 <span class="num">${approvedCount}</span></button>
                <button type="button" role="tab" aria-selected="false" class="filter-pill" data-ruling-filter="rejected">差戻し <span class="num">${rejectedCount}</span></button>
              </div>`
            : ''
        }
        <div class="list-surface">
          ${input.courtRulings
            .map((p) => {
              const verdictBucket = p.court_approved ? 'approved' : 'rejected';
              const links = parseDiscordLinks(p.discord_links_json);
              return `<div class="list-row" data-ruling-item="${verdictBucket}">
                <div class="prop-top">
                  <a class="prop-title" href="${base}/parliament/${esc(p.proposal_id)}">${esc(p.title)}</a>
                  <div class="repo-meta">${courtVerdictPill(p)}${statusPill(p.status, p.tier)}</div>
                </div>
                <div class="prop-summary">${esc(p.court_notes || '（所見なし）')}</div>
                <div class="prop-meta">
                  <span>${esc(tierShortLabel(p.tier))}</span>
                  <span>${formatJst(p.created_at_ms)}</span>
                  ${links.courtThreadUrl ? `<a class="quiet-link" href="${esc(links.courtThreadUrl)}" target="_blank" rel="noopener noreferrer">#裁判所 ${ICON_EXTERNAL}</a>` : ''}
                </div>
              </div>`;
            })
            .join('')}
        </div>`
      : '<div class="muted">まだ記録はありません。</div>';

  // 4. Anonymized Enforcement Stats (collapsed by default)
  const totals = { all: 0, awaiting: 0, sanctioned: 0, acquitted: 0, adjudicating: 0 };
  const byRule = new Map<string, { all: number; awaiting: number; sanctioned: number; acquitted: number; adjudicating: number }>();
  for (const row of input.caseStats) {
    const count = Number(row.cnt ?? 0);
    if (count <= 0) continue;
    const rule = byRule.get(row.rule_id) ?? { all: 0, awaiting: 0, sanctioned: 0, acquitted: 0, adjudicating: 0 };
    rule.all += count;
    totals.all += count;
    const st = String(row.status || '').toLowerCase();
    if (st === 'acquitted' || st === 'revoked') {
      rule.acquitted += count;
      totals.acquitted += count;
    } else if (st === 'adjudicating') {
      rule.adjudicating += count;
      totals.adjudicating += count;
    } else if (st === 'awaiting_defense') {
      rule.awaiting += count;
      totals.awaiting += count;
    } else if (st === 'sanctioned') {
      rule.sanctioned += count;
      totals.sanctioned += count;
    }
    byRule.set(row.rule_id, rule);
  }
  const ruleRows = [...byRule.entries()].sort((a, b) => b[1].all - a[1].all);
  const statsSectionHtml = `<section class="block">
    <details class="surface fold-card">
      <summary>法執行・裁判の統計（全 ${totals.all}件：有罪 ${totals.sanctioned} / 無罪・解除 ${totals.acquitted}）</summary>
      <div class="table-wrap fold-list">
        <div class="stat-strip">
          <span>総案件 <strong class="num">${totals.all}</strong></span>
          <span>裁判待ち <strong class="num">${totals.awaiting}</strong></span>
          <span>有罪 <strong class="num stat-danger">${totals.sanctioned}</strong></span>
          <span>無罪・解除 <strong class="num stat-ok">${totals.acquitted}</strong></span>
          <span>審理中 <strong class="num">${totals.adjudicating}</strong></span>
        </div>
        ${
          ruleRows.length > 0
            ? `<table class="data-table">
                <thead><tr><th>ルール</th><th>合計</th><th>裁判待ち</th><th>有罪</th><th>無罪・解除</th><th>審理中</th></tr></thead>
                <tbody>
                  ${ruleRows
                    .map(
                      ([ruleId, s]) =>
                        `<tr><td>${ruleLink(ruleId)}</td><td class="num">${s.all}</td><td class="num">${s.awaiting}</td><td class="num">${s.sanctioned}</td><td class="num">${s.acquitted}</td><td class="num">${s.adjudicating}</td></tr>`,
                    )
                    .join('')}
                </tbody>
              </table>`
            : '<div class="surface-pad-sm muted">統計データはまだありません。</div>'
        }
      </div>
    </details>
  </section>`;

  return `
    <div class="wrap-home">
      <div class="page-header">
        <h1>裁判所</h1>
        <p class="page-lead">処罰は裁判で決まります。弁明や違憲審査はここから提出でき、内容と判決は <code>#裁判所</code> に公開されます。</p>
      </div>
      ${errMsg ? `<div class="notice fail">${esc(errMsg)}</div>` : ''}
      ${input.defended ? '<div class="notice ok">弁明を受け付けました。審理の状況は「自分の案件」で確認できます。</div>' : ''}
      ${input.appealed ? '<div class="notice ok">異議申し立てを受け付けました。再審の状況は「自分の案件」で確認できます。</div>' : ''}
      ${input.petitioned ? '<div class="notice ok" id="petition-poll-status">違憲審査の申立てを受け付けました。審理完了後に自動で反映されます。</div>' : ''}
      <p class="notice hidden" role="status" id="court-refresh">審理結果が届きました。入力中の文章を残すため、自動更新を止めました。提出後に結果を確認できます。</p>
      ${personalSectionHtml}
      <section class="block" id="court-petitions-panel" data-has-pending="${hasPendingPetition ? '1' : '0'}" data-updated-at="${latestPetitionUpdatedAt}">
        <div class="block-head"><h2>ルールと憲法についての申立て</h2><span class="muted num">${input.petitions.length}件</span></div>
        ${petitionFormHtml}
        ${petitionsListHtml}
      </section>
      <section class="block">
        <details class="surface fold-card">
          <summary>議案の事前チェック（${input.courtRulings.length}件）</summary>
          <div class="fold-body">${rulingsBodyHtml}</div>
        </details>
      </section>
      ${statsSectionHtml}
    </div>
  `;
}
