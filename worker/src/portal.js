import { displayText, escapeHtml, formatDate, outlineBlocks, renderLayout } from './render.js';

const BILL_STATUS_META = {
  drafting: { label: '起草中', cls: 'past', active: true },
  review: { label: '適合性審査中', cls: 'warn', active: true },
  deliberating: { label: '公開熟議中', cls: 'warn', active: true },
  ballot: { label: '公開投票中', cls: 'ok', active: true },
  enacted: { label: '成立・施行', cls: 'ok', active: false },
  vetoed: { label: '拒否権により否決', cls: 'error', active: false },
  rejected: { label: '見送り・不成立', cls: 'past', active: false },
};

const BILL_KIND_LABEL = {
  enact: '新規規約案',
  amend: '規約改正案',
  repeal: '規約廃止案',
};

const CASE_STATUS_META = {
  defense: { label: '非公開弁明受付中', cls: 'warn', active: true },
  trial: { label: '一次審査中', cls: 'warn', active: true },
  appeal_window: { label: '再審査受付中', cls: 'warn', active: true },
  appeal: { label: '再審査中', cls: 'warn', active: true },
  final_window: { label: '最終弁明受付中', cls: 'warn', active: true },
  final_review: { label: '最終審査中', cls: 'warn', active: true },
  enforcing: { label: '措置適用中', cls: 'warn', active: true },
  finalized: { label: '確定', cls: 'ok', active: false },
  acquitted: { label: '規約違反なし（該当なし）', cls: 'past', active: false },
  dismissed: { label: '審査終了', cls: 'past', active: false },
};

const DOSSIER_STATUS_META = {
  open: { label: '継続検討中', cls: 'warn' },
  resolved: { label: '規約化・整理済み', cls: 'ok' },
  deferred: { label: '見送り・保留', cls: 'past' },
};

const SANCTION_LABEL = {
  reprimand: '注意（記録のみ）',
  delete_message: '該当投稿の削除',
  timeout: 'タイムアウト（発言・リアクション停止）',
  attachments: '添付・リンク機能の一時制限',
  threads: 'スレッド作成の一時制限',
  stream: '画面共有・配信の一時制限',
  soundboard: 'サウンドボードの一時制限',
  voice_messages: '音声メッセージの一時制限',
  invites: '招待作成の一時制限',
  prison: '期間限定の利用制限',
  life: '無期限の利用制限（個別解除審査対象）',
};

function formatDateTime(ms, offsetMinutes = 540) {
  if (ms === null || ms === undefined || ms === '') return '-';
  const value = Number(ms);
  if (!Number.isFinite(value)) return '-';
  const d = new Date(value + offsetMinutes * 60_000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}年${d.getUTCMonth() + 1}月${d.getUTCDate()}日 ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} JST`;
}

function formatDuration(sec) {
  if (!sec || !Number.isFinite(sec)) return '';
  if (sec % 86400 === 0) return `${sec / 86400}日`;
  if (sec % 3600 === 0) return `${sec / 3600}時間`;
  if (sec % 60 === 0) return `${sec / 60}分`;
  return `${sec}秒`;
}

function formatSanction(opt) {
  if (!opt || typeof opt !== 'object') return '-';
  const base = SANCTION_LABEL[opt.kind] ?? String(opt.kind ?? '-');
  const dur = opt.durationSeconds ? `${base}（上限 ${formatDuration(Number(opt.durationSeconds))}）` : base;
  return opt.deleteMessage && opt.kind !== 'delete_message' ? `${dur}＋該当投稿の削除` : dur;
}

function logGammaInt(n) {
  let acc = 0;
  for (let i = 2; i < n; i++) acc += Math.log(i);
  return acc;
}

function betaMajorityProb(approvals, vetoes) {
  const a = Math.max(0, Math.floor(Number(approvals) || 0));
  const v = Math.max(0, Math.floor(Number(vetoes) || 0));
  const n = a + v + 1;
  if (a === v) return 0.5;
  const logHalf = -Math.LN2;
  const logFactN = logGammaInt(n + 1);
  let sum = 0;
  for (let k = 0; k <= a; k++) {
    const logTerm = logFactN - logGammaInt(k + 1) - logGammaInt(n - k + 1) + n * logHalf;
    sum += Math.exp(logTerm);
  }
  return Math.max(0, Math.min(1, sum));
}

function safeParseJson(raw, fallback) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function reqText(value, name, maxLen) {
  const s = typeof value === 'string' ? value.trim() : '';
  if (!s || s.length > maxLen) throw new Error(`${name} が不正です。`);
  return s;
}

function optText(value, maxLen) {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  return s ? s.slice(0, maxLen) : null;
}

function reqInt(value, name) {
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw new Error(`${name} が不正です。`);
  return n;
}

function optInt(value) {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : null;
}

export function validateBillPayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('JSON object が必要です。');
  const kind = reqText(body.kind, 'kind', 20);
  if (!['enact', 'amend', 'repeal'].includes(kind)) throw new Error('kind が不正です。');
  const status = reqText(body.status, 'status', 30);
  if (!Object.hasOwn(BILL_STATUS_META, status)) throw new Error('status が不正です。');
  return {
    guildId: reqText(body.guildId, 'guildId', 32),
    billId: reqInt(body.billId, 'billId'),
    kind,
    targetStatuteId: optInt(body.targetStatuteId),
    title: reqText(body.title, 'title', 160),
    summary: reqText(body.summary, 'summary', 1000),
    rationale: optText(body.rationale, 2000) ?? '',
    status,
    revision: Math.max(0, optInt(body.revision) ?? 0),
    specJson: body.spec ? JSON.stringify(body.spec) : null,
    renderedText: optText(body.renderedText, 60_000),
    reviewsJson: JSON.stringify(Array.isArray(body.reviews) ? body.reviews.slice(0, 12) : []),
    threadId: optText(body.threadId, 32),
    ballotMessageId: optText(body.ballotMessageId, 32),
    deliberationEndsAt: optInt(body.deliberationEndsAt),
    ballotEndsAt: optInt(body.ballotEndsAt),
    rosterCount: Math.max(0, optInt(body.rosterCount) ?? 0),
    approvals: Math.max(0, optInt(body.approvals) ?? 0),
    vetoes: Math.max(0, optInt(body.vetoes) ?? 0),
    enactedStatuteId: optInt(body.enactedStatuteId),
    contentHash: reqText(body.contentHash, 'contentHash', 128),
    createdAt: reqInt(body.createdAt, 'createdAt'),
    updatedAt: reqInt(body.updatedAt, 'updatedAt'),
  };
}

export function validateCasePayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('JSON object が必要です。');
  const kind = reqText(body.kind, 'kind', 20);
  if (!['criminal', 'constitutional'].includes(kind)) throw new Error('kind が不正です。');
  const status = reqText(body.status, 'status', 30);
  if (!Object.hasOwn(CASE_STATUS_META, status)) throw new Error('status が不正です。');
  return {
    guildId: reqText(body.guildId, 'guildId', 32),
    caseId: reqInt(body.caseId, 'caseId'),
    kind,
    status,
    statuteId: optInt(body.statuteId),
    statuteTitle: optText(body.statuteTitle, 120),
    summary: reqText(body.summary, 'summary', 1000),
    chosenSanctionJson: body.chosenSanction ? JSON.stringify(body.chosenSanction) : null,
    verdictsJson: JSON.stringify(Array.isArray(body.verdicts) ? body.verdicts.slice(0, 15) : []),
    threadId: kind === 'constitutional' && /^\d{16,22}$/.test(String(body.threadId ?? '')) ? String(body.threadId) : null,
    stageEndsAt: optInt(body.stageEndsAt),
    finalizedAt: optInt(body.finalizedAt),
    contentHash: reqText(body.contentHash, 'contentHash', 128),
    createdAt: reqInt(body.createdAt, 'createdAt'),
    updatedAt: reqInt(body.updatedAt, 'updatedAt'),
  };
}

export function validateCharterPayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('JSON object が必要です。');
  return {
    guildId: reqText(body.guildId, 'guildId', 32),
    version: Math.max(1, reqInt(body.version, 'version')),
    title: reqText(body.title, 'title', 160),
    body: reqText(body.body, 'body', 20_000),
    contentHash: reqText(body.contentHash, 'contentHash', 128),
    updatedAt: reqInt(body.updatedAt, 'updatedAt'),
  };
}

export function validateDossierPayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('JSON object が必要です。');
  const topicKey = reqText(body.topicKey, 'topicKey', 64);
  if (!/^[a-z0-9_-]{1,64}$/.test(topicKey)) throw new Error('topicKey が不正です。');
  const status = reqText(body.status, 'status', 20);
  if (!Object.hasOwn(DOSSIER_STATUS_META, status)) throw new Error('status が不正です。');
  const strArr = (v) =>
    Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim().slice(0, 240)).slice(0, 10) : [];
  const hist = Array.isArray(body.history)
    ? body.history
        .filter((h) => h && typeof h === 'object' && typeof h.note === 'string' && h.note.trim())
        .map((h) => ({ at: Number(h.at) || 0, note: h.note.trim().slice(0, 240) }))
        .slice(-15)
    : [];
  return {
    guildId: reqText(body.guildId, 'guildId', 32),
    topicKey,
    title: reqText(body.title, 'title', 160),
    status,
    background: reqText(body.background, 'background', 1000),
    proPointsJson: JSON.stringify(strArr(body.proPoints)),
    conPointsJson: JSON.stringify(strArr(body.conPoints)),
    historyJson: JSON.stringify(hist),
    assessment: optText(body.assessment, 800) ?? '',
    observationCount: Math.max(1, optInt(body.observationCount) ?? 1),
    contentHash: reqText(body.contentHash, 'contentHash', 128),
    createdAt: reqInt(body.createdAt, 'createdAt'),
    updatedAt: reqInt(body.updatedAt, 'updatedAt'),
  };
}

export function validatePrecedentPayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('JSON object が必要です。');
  return {
    guildId: reqText(body.guildId, 'guildId', 32),
    precedentId: reqInt(body.precedentId, 'precedentId'),
    statuteId: optInt(body.statuteId),
    caseId: optInt(body.caseId),
    title: reqText(body.title, 'title', 160),
    outcome: reqText(body.outcome, 'outcome', 100),
    violationPattern: reqText(body.violationPattern, 'violationPattern', 600),
    protectedBoundary: reqText(body.protectedBoundary, 'protectedBoundary', 600),
    takeaway: reqText(body.takeaway, 'takeaway', 600),
    contentHash: reqText(body.contentHash, 'contentHash', 128),
    createdAt: reqInt(body.createdAt, 'createdAt'),
  };
}

function statusBadge(meta) {
  return `<span class="badge badge-${meta.cls}">${escapeHtml(meta.label)}</span>`;
}

function extraPortalCss() {
  return `<style>
    .summary-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(15rem, 1fr)); gap: 1rem; margin: 1.2rem 0 1.6rem; }
    .summary-card { border: 1px solid var(--line); background: var(--gray-50); padding: .9rem 1.1rem; }
    .summary-card h3 { margin: 0 0 .5rem; font-size: .95rem; }
    .summary-card ul { margin: 0; padding-left: 1.25rem; font-size: .9375rem; }
    .summary-card.ban { border-left: 4px solid var(--red-800); }
    .summary-card.safe { border-left: 4px solid var(--green-800); }
    .summary-card.penalty { border-left: 4px solid var(--blue-900); }
    .vote-box { display: flex; flex-wrap: wrap; gap: 1rem 2rem; align-items: center; background: var(--blue-50); border: 1px solid var(--line); padding: .85rem 1.1rem; margin: 1rem 0 1.4rem; }
    .review-card { border: 1px solid var(--line); padding: .85rem 1rem; margin: .75rem 0; background: var(--white); }
    .review-head { display: flex; flex-wrap: wrap; gap: .5rem .8rem; align-items: center; margin-bottom: .4rem; font-weight: 700; }
    .pill-link { display: inline-block; padding: .35rem .8rem; border: 1px solid var(--primary); color: var(--primary); text-decoration: none; font-size: .9rem; font-weight: 700; }
    .pill-link:hover { background: var(--blue-50); }
    .full-text { white-space: pre-wrap; font-family: inherit; line-height: 1.85; margin: .5rem 0 0; }
    .doc-subnav { display: flex; flex-wrap: wrap; gap: .6rem; margin: 0 0 1.2rem; }
    .dossier-card { border: 1px solid var(--line); background: var(--white); padding: 1.1rem 1.25rem; margin: 1rem 0; }
    .dossier-card h3 { margin: 0 0 .45rem; font-size: 1.05rem; }
    .pro-con { display: grid; grid-template-columns: repeat(auto-fit, minmax(15rem, 1fr)); gap: .85rem; margin: .75rem 0; }
    .pro-box { border-left: 4px solid var(--blue-900); background: var(--gray-50); padding: .65rem .9rem; }
    .con-box { border-left: 4px solid var(--yellow-700); background: var(--gray-50); padding: .65rem .9rem; }
    .pro-box h4, .con-box h4 { margin: 0 0 .35rem; font-size: .875rem; color: var(--gray-700); }
    .pro-box ul, .con-box ul { margin: 0; padding-left: 1.2rem; font-size: .92rem; }
    .legal-banner { border: 1px solid var(--line); border-left: 4px solid var(--blue-900); background: var(--blue-50); padding: .75rem 1rem; margin: 0 0 1.25rem; font-size: .9rem; }
  </style>`;
}

function legalBanner() {
  return `<div class="legal-banner"><strong>位置づけと免責：</strong>掲載内容はコミュニティ自主規約の運用記録であり、法的助言・公的判断ではありません。現実の日本法・Discord利用規約・サーバー運営者の法的対応義務が常に優先されます。</div>`;
}

function docSubNav(guildId, current) {
  const g = encodeURIComponent(guildId);
  const link = (path, label, key) =>
    `<a class="pill-link" href="${path}?guild=${g}"${current === key ? ' style="background:var(--blue-50)"' : ''}>${label}</a>`;
  return `<nav class="doc-subnav" aria-label="公開資料">${link('/whitepaper', '運用方針・白書', 'whitepaper')}${link('/dossiers', '論点台帳', 'dossiers')}${link('/precedents', '適用基準集', 'precedents')}</nav>`;
}

export function renderBillList({ guildId, bills = [] }) {
  const g = encodeURIComponent(guildId);
  const active = bills.filter((b) => BILL_STATUS_META[b.status]?.active);
  const closed = bills.filter((b) => !BILL_STATUS_META[b.status]?.active);

  const rowHtml = (b) => {
    const meta = BILL_STATUS_META[b.status] ?? { label: b.status, cls: 'past' };
    const deadline =
      b.status === 'ballot' && b.ballot_ends_at
        ? `投票締切<br>${formatDateTime(b.ballot_ends_at)}`
        : b.status === 'deliberating' && b.deliberation_ends_at
          ? `熟議締切<br>${formatDateTime(b.deliberation_ends_at)}`
          : formatDate(b.updated_at);
    const voteCol =
      b.status === 'ballot' || b.status === 'enacted' || b.status === 'vetoed'
        ? `賛成 ${b.approvals} / 拒否 ${b.vetoes}`
        : `${BILL_KIND_LABEL[b.kind] ?? b.kind}`;
    return `<tr>
      <td class="name">
        <a href="/bill/${encodeURIComponent(b.bill_id)}?guild=${g}">#${escapeHtml(b.bill_id)} ${escapeHtml(b.title)}</a>
        <p>${escapeHtml(b.summary)}</p>
      </td>
      <td>${statusBadge(meta)}</td>
      <td class="when">${escapeHtml(voteCol)}</td>
      <td class="when">${deadline}</td>
    </tr>`;
  };

  const section = (heading, list) => `<section class="group">
    <h2>${heading}（${list.length}件）</h2>
    <table class="laws">
      <thead><tr><th scope="col">議案</th><th scope="col">状態</th><th scope="col">種別 / 集計</th><th scope="col">締切 / 更新</th></tr></thead>
      <tbody>${list.map(rowHtml).join('\n')}</tbody>
    </table>
  </section>`;

  const body = [
    extraPortalCss(),
    legalBanner(),
    !bills.length ? '<p class="notice">まだ公開された議案はありません。</p>' : '',
    active.length ? section('進行中の議案', active) : '',
    closed.length ? section('確定・終了した議案', closed) : '',
  ]
    .filter(Boolean)
    .join('\n');

  return renderLayout({
    title: '議案一覧 - 統治ポータル',
    guildId,
    docTitle: '議案一覧',
    docSub: '熟議・投票・成立の記録',
    body,
  });
}

export function renderBillDetail({ guildId, bill, names = {} }) {
  const g = encodeURIComponent(guildId);
  const meta = BILL_STATUS_META[bill.status] ?? { label: bill.status, cls: 'past' };
  const spec = safeParseJson(bill.spec_json, null);
  const reviews = safeParseJson(bill.reviews_json, []);
  const offense = spec?.offense ?? null;

  const banItems = offense?.elements?.length
    ? offense.elements.map((e) => `<li>${escapeHtml(displayText(e, names))}</li>`).join('')
    : (spec?.articles ?? []).slice(0, 3).map((a) => `<li><strong>${escapeHtml(a.heading)}</strong>：${escapeHtml(displayText(a.text, names))}</li>`).join('');
  const safeItems = offense?.exceptions?.length
    ? offense.exceptions.map((e) => `<li>${escapeHtml(displayText(e, names))}</li>`).join('')
    : '<li>通常の会話・議論・創作共有は保護されます。</li>';
  const penaltyLines = offense?.sanctions?.length
    ? offense.sanctions.map((s) => `<li>${escapeHtml(formatSanction(s))}</li>`)
    : ['<li>利用制限規定なし（権利・案内規定）</li>'];
  if (offense?.deleteOnViolation) penaltyLines.push('<li>違反確定時は該当投稿を自動削除</li>');
  if (offense?.emergencyDelete) penaltyLines.push('<li>緊急被害（個人情報流出・詐欺等）は受付時に暫定削除（証拠は非公開保全）</li>');
  const penaltyItems = penaltyLines.join('');

  const discordLinks = [
    bill.thread_id
      ? `<a class="pill-link" href="https://discord.com/channels/${g}/${encodeURIComponent(bill.thread_id)}" target="_blank" rel="noopener">Discord 議論スレッドを開く</a>`
      : '',
    bill.enacted_statute_id
      ? `<a class="pill-link" href="/law/${encodeURIComponent(bill.enacted_statute_id)}?guild=${g}">成立した規約 #${escapeHtml(bill.enacted_statute_id)} を見る</a>`
      : '',
  ]
    .filter(Boolean)
    .join(' ');

  const statusBox = [
    `<div><strong>状態：</strong>${statusBadge(meta)}（${escapeHtml(BILL_KIND_LABEL[bill.kind] ?? bill.kind)}）</div>`,
    bill.status === 'deliberating' && bill.deliberation_ends_at
      ? `<div><strong>熟議締切：</strong>${formatDateTime(bill.deliberation_ends_at)}</div>`
      : '',
    bill.ballot_ends_at
      ? `<div><strong>投票締切：</strong>${formatDateTime(bill.ballot_ends_at)}</div>`
      : '',
    bill.roster_count > 0 || bill.approvals > 0 || bill.vetoes > 0
      ? `<div><strong>オブザーバー投票：</strong>賛成 ${bill.approvals} / 拒否 ${bill.vetoes}（対象 ${bill.roster_count}名・過半数合意確信度 ${Math.round(betaMajorityProb(bill.approvals, bill.vetoes) * 1000) / 10}%・制約の強さに応じたベイズ基準で判定）</div>`
      : '',
  ]
    .filter(Boolean)
    .join('');

  const reviewsHtml = reviews.length
    ? `<h2 class="section" id="reviews">独立3席 適合性・境界審査の記録</h2>${reviews
        .map((r) => {
          const vLabel = r.verdict === 'approve' ? '適合・承認' : r.verdict === 'revise' ? '修正要請' : '不適合';
          const vCls = r.verdict === 'approve' ? 'ok' : r.verdict === 'revise' ? 'warn' : 'error';
          const reasons = (r.reasons ?? []).map((x) => `<li>${escapeHtml(x)}</li>`).join('');
          const pos = r.boundaryCheck?.positiveCases?.length
            ? `<p class="label">規約違反とみなす境界例</p><ul class="plain">${r.boundaryCheck.positiveCases.map((x) => `<li>${escapeHtml(x)}</li>`).join('')}</ul>`
            : '';
          const inn = r.boundaryCheck?.innocentCases?.length
            ? `<p class="label">措置対象とならない無害例</p><ul class="plain">${r.boundaryCheck.innocentCases.map((x) => `<li>${escapeHtml(x)}</li>`).join('')}</ul>`
            : '';
          return `<div class="review-card">
            <div class="review-head"><span>第${escapeHtml(r.seat)}席</span><span class="badge badge-${vCls}">${vLabel}</span><span class="sub">${escapeHtml(String(r.lens ?? '').split(':')[0])}</span></div>
            <ul class="plain">${reasons}</ul>
            ${pos}${inn}
          </div>`;
        })
        .join('')}`
    : '';

  const fullTextHtml = bill.rendered_text
    ? `<h2 class="section" id="text">正式条文案</h2><div class="full-text">${escapeHtml(displayText(bill.rendered_text, names))}</div>`
    : '';

  return renderLayout({
    title: `議案 #${bill.bill_id} ${bill.title} - 統治ポータル`,
    guildId,
    docTitle: `議案 #${bill.bill_id}　${bill.title}`,
    docSub: meta.label,
    backHref: `/bills?guild=${g}`,
    backLabel: '議案一覧へ戻る',
    body: `${extraPortalCss()}<main class="doc">
      ${legalBanner()}
      <p class="doc-meta">${statusBadge(meta)}<span>${escapeHtml(BILL_KIND_LABEL[bill.kind] ?? bill.kind)}</span><span>改稿 ${escapeHtml(bill.revision)}回</span><span>作成 ${formatDateTime(bill.created_at)}</span></p>
      <div class="vote-box">${statusBox}</div>
      ${discordLinks ? `<p>${discordLinks}</p>` : ''}
      <p><strong>概要：</strong>${escapeHtml(displayText(bill.summary, names))}</p>
      ${bill.rationale ? `<p><strong>提案理由：</strong>${escapeHtml(displayText(bill.rationale, names))}</p>` : ''}
      <div class="summary-grid">
        <div class="summary-card ban"><h3>❌ 対象となる行為</h3><ul>${banItems}</ul></div>
        <div class="summary-card safe"><h3>✅ 対象外（保護される発言）</h3><ul>${safeItems}</ul></div>
        <div class="summary-card penalty"><h3>⚖️ モデレーション措置と保護手続</h3><ul>${penaltyItems}<li>非公開弁明・再審査あり／施行後の公開投稿のみ対象</li></ul></div>
      </div>
      ${fullTextHtml}
      ${reviewsHtml}
      <p class="hash">照合hash: ${escapeHtml(bill.content_hash)}</p>
    </main>`,
  });
}

export function renderCaseList({ guildId, cases = [] }) {
  const g = encodeURIComponent(guildId);
  const active = cases.filter((c) => CASE_STATUS_META[c.status]?.active);
  const closed = cases.filter((c) => !CASE_STATUS_META[c.status]?.active);

  const rowHtml = (c) => {
    const meta = CASE_STATUS_META[c.status] ?? { label: c.status, cls: 'past' };
    const sanction = safeParseJson(c.chosen_sanction_json, null);
    const kindLabel = c.kind === 'constitutional' ? '規約適合性審査' : '規約違反の審査';
    return `<tr>
      <td class="name">
        <a href="/case/${encodeURIComponent(c.case_id)}?guild=${g}">審査案件 #${escapeHtml(c.case_id)}（${kindLabel}）</a>
        <p>${escapeHtml(c.summary)}</p>
      </td>
      <td>${statusBadge(meta)}</td>
      <td class="when">${c.statute_id ? `<a href="/law/${encodeURIComponent(c.statute_id)}?guild=${g}">規約 #${escapeHtml(c.statute_id)}</a>` : '-'}${sanction ? `<br>${escapeHtml(formatSanction(sanction))}` : ''}</td>
      <td class="when">${formatDate(c.finalized_at ?? c.updated_at)}</td>
    </tr>`;
  };

  const section = (heading, list) => `<section class="group">
    <h2>${heading}（${list.length}件）</h2>
    <table class="laws">
      <thead><tr><th scope="col">審査案件</th><th scope="col">状態</th><th scope="col">対象規約 / 措置</th><th scope="col">日付</th></tr></thead>
      <tbody>${list.map(rowHtml).join('\n')}</tbody>
    </table>
  </section>`;

  const body = [
    extraPortalCss(),
    legalBanner(),
    '<p class="result-count">個人特定情報・非公開の弁明内容は掲載せず、匿名化された審査決定のみを公開しています。</p>',
    !cases.length ? '<p class="notice">まだ公開された審査・措置記録はありません。</p>' : '',
    active.length ? section('審査中の案件', active) : '',
    closed.length ? section('確定・終了した案件', closed) : '',
  ]
    .filter(Boolean)
    .join('\n');

  return renderLayout({
    title: '審査・措置記録 - 統治ポータル',
    guildId,
    docTitle: '審査・措置記録',
    docSub: '独立審査パネルの匿名化決定記録',
    body,
  });
}

export function renderCaseDetail({ guildId, entry, names = {} }) {
  const g = encodeURIComponent(guildId);
  const meta = CASE_STATUS_META[entry.status] ?? { label: entry.status, cls: 'past' };
  const sanction = safeParseJson(entry.chosen_sanction_json, null);
  const verdicts = safeParseJson(entry.verdicts_json, []);
  const kindLabel = entry.kind === 'constitutional' ? '規約適合性審査' : '規約違反の審査';
  const stageLabels = { trial: '一次審査', appeal: '再審査', final_review: '最終審査', constitutional: '適合性審査' };

  const verdictsHtml = verdicts.length
    ? `<h2 class="section">独立3席の判断記録（匿名化済み）</h2>${verdicts
        .map((v) => {
          const vLabel =
            v.verdict === 'responsible'
              ? `規約違反あり（${formatSanction(v.sanction)}）`
              : v.verdict === 'not_responsible'
                ? '規約違反なし'
                : v.verdict === 'unconstitutional'
                  ? '規約無効（不適合）'
                  : '規約有効（適合）';
          const vCls = v.verdict === 'responsible' || v.verdict === 'unconstitutional' ? 'error' : 'ok';
          const reasons = (v.reasons ?? []).map((x) => `<li>${escapeHtml(x)}</li>`).join('');
          return `<div class="review-card">
            <div class="review-head"><span>${escapeHtml(stageLabels[v.stage] ?? v.stage)} 第${escapeHtml(v.seat)}席</span><span class="badge badge-${vCls}">${escapeHtml(vLabel)}</span></div>
            <ul class="plain">${reasons}</ul>
          </div>`;
        })
        .join('')}`
    : '<p class="notice">審査結果の記録を待っています。</p>';

  const showPublicThread = entry.kind === 'constitutional' && /^\d{16,22}$/.test(String(entry.thread_id ?? ''));

  return renderLayout({
    title: `審査案件 #${entry.case_id}（${kindLabel}） - 統治ポータル`,
    guildId,
    docTitle: `審査案件 #${entry.case_id}（${kindLabel}）`,
    docSub: meta.label,
    backHref: `/cases?guild=${g}`,
    backLabel: '審査・措置記録一覧へ戻る',
    body: `${extraPortalCss()}<main class="doc">
      ${legalBanner()}
      <p class="doc-meta">${statusBadge(meta)}<span>${kindLabel}</span><span>受理 ${formatDateTime(entry.created_at)}</span>${entry.finalized_at ? `<span>確定 ${formatDateTime(entry.finalized_at)}</span>` : ''}</p>
      <p><strong>概要：</strong>${escapeHtml(displayText(entry.summary, names))}</p>
      ${entry.statute_id ? `<p><strong>対象規約：</strong><a href="/law/${encodeURIComponent(entry.statute_id)}?guild=${g}">規約 #${escapeHtml(entry.statute_id)}${entry.statute_title ? `「${escapeHtml(entry.statute_title)}」` : ''}</a></p>` : ''}
      ${sanction ? `<p><strong>決定措置：</strong>${escapeHtml(formatSanction(sanction))}</p>` : ''}
      ${showPublicThread ? `<p><a class="pill-link" href="https://discord.com/channels/${g}/${encodeURIComponent(entry.thread_id)}" target="_blank" rel="noopener">Discord 公開審査スレッドを開く</a></p>` : ''}
      ${verdictsHtml}
      <p class="hash">照合hash: ${escapeHtml(entry.content_hash)}</p>
    </main>`,
  });
}

// ---- Living Governance Documents (Whitepaper Charter / Topic Dossiers / Precedents) ----

export function renderWhitepaperPage({ guildId, charter, dossiers = [], precedents = [] }) {
  const g = encodeURIComponent(guildId);
  const blocks = charter
    ? outlineBlocks(charter.body)
        .map((b) => {
          if (b.kind === 'heading') {
            return b.level <= 2 ? `<h2 class="section">${escapeHtml(b.text)}</h2>` : `<h3>${escapeHtml(b.text)}</h3>`;
          }
          return b.text
            .split('\n')
            .map((line) => `<p class="lede">${escapeHtml(line)}</p>`)
            .join('\n');
        })
        .join('\n')
    : '<p class="notice">運用方針・白書はまだ公開されていません。</p>';

  const dossierPreview = dossiers.length
    ? `<h2 class="section">進行中・最近の論点台帳（${dossiers.length}件）</h2>
      <ul class="plain">${dossiers
        .slice(0, 6)
        .map((d) => {
          const meta = DOSSIER_STATUS_META[d.status] ?? { label: d.status, cls: 'past' };
          return `<li>${statusBadge(meta)} <strong><a href="/dossiers?guild=${g}#topic-${encodeURIComponent(d.topic_key)}">${escapeHtml(d.title)}</a></strong> — ${escapeHtml(d.background.slice(0, 120))}</li>`;
        })
        .join('')}</ul>
      <p><a class="pill-link" href="/dossiers?guild=${g}">論点台帳をすべて見る</a></p>`
    : '';

  const precedentPreview = precedents.length
    ? `<h2 class="section">最近の適用基準（${precedents.length}件）</h2>
      <ul class="plain">${precedents
        .slice(0, 5)
        .map((p) => `<li><strong>${escapeHtml(p.title)}</strong>（${escapeHtml(p.outcome)}）— ${escapeHtml(p.takeaway.slice(0, 120))}</li>`)
        .join('')}</ul>
      <p><a class="pill-link" href="/precedents?guild=${g}">適用基準集をすべて見る</a></p>`
    : '';

  return renderLayout({
    title: '運用方針・白書 - 統治ポータル',
    guildId,
    docTitle: charter?.title ?? 'コミュニティ運用方針・白書',
    docSub: charter ? `第${charter.version}版` : '準備中',
    body: `${extraPortalCss()}${docSubNav(guildId, 'whitepaper')}<main class="doc">
      ${legalBanner()}
      ${charter ? `<p class="doc-meta"><span class="badge badge-ok">現行白書</span><span>第${escapeHtml(charter.version)}版</span><span>更新 ${formatDateTime(charter.updated_at)}</span></p>` : ''}
      ${blocks}
      ${dossierPreview}
      ${precedentPreview}
      ${charter ? `<p class="hash">照合hash: ${escapeHtml(charter.content_hash)}</p>` : ''}
    </main>`,
  });
}

export function renderDossierList({ guildId, dossiers = [] }) {
  const cards = dossiers
    .map((d) => {
      const meta = DOSSIER_STATUS_META[d.status] ?? { label: d.status, cls: 'past' };
      const pros = safeParseJson(d.pro_points_json, []);
      const cons = safeParseJson(d.con_points_json, []);
      const history = safeParseJson(d.history_json, []);
      return `<article class="dossier-card" id="topic-${escapeHtml(d.topic_key)}">
        <div class="review-head">${statusBadge(meta)}<span>${escapeHtml(d.title)}</span><span class="sub">key: ${escapeHtml(d.topic_key)} / 更新 ${formatDate(d.updated_at)}</span></div>
        <p><strong>背景・論点：</strong>${escapeHtml(d.background)}</p>
        <div class="pro-con">
          <div class="pro-box"><h4>推進・対策を求める視点</h4><ul>${pros.length ? pros.map((p) => `<li>${escapeHtml(p)}</li>`).join('') : '<li>特記事項なし</li>'}</ul></div>
          <div class="con-box"><h4>慎重・自由保護の視点</h4><ul>${cons.length ? cons.map((c) => `<li>${escapeHtml(c)}</li>`).join('') : '<li>特記事項なし</li>'}</ul></div>
        </div>
        ${d.assessment ? `<p><strong>現時点の整理：</strong>${escapeHtml(d.assessment)}</p>` : ''}
        ${history.length ? `<details class="rules"><summary>経緯・履歴（${history.length}件）</summary><ul class="plain">${history.map((h) => `<li>${formatDate(h.at)}：${escapeHtml(h.note)}</li>`).join('')}</ul></details>` : ''}
      </article>`;
    })
    .join('\n');

  return renderLayout({
    title: '論点台帳 - 統治ポータル',
    guildId,
    docTitle: '論点台帳',
    docSub: '公開議論・巡回から構造化した匿名化メモ',
    body: `${extraPortalCss()}${docSubNav(guildId, 'dossiers')}${legalBanner()}
      <p class="result-count">公開チャンネルの傾向を匿名・非享受的に整理した論点一覧です（個人名・ID・発言原文は含みません）。全 ${dossiers.length} 件</p>
      ${dossiers.length ? cards : '<p class="notice">まだ記録された論点はありません。</p>'}`,
  });
}

export function renderPrecedentList({ guildId, precedents = [] }) {
  const g = encodeURIComponent(guildId);
  const cards = precedents
    .map((p) => `<article class="dossier-card">
      <div class="review-head"><span class="badge badge-ok">${escapeHtml(p.outcome)}</span><span>${escapeHtml(p.title)}</span><span class="sub">${formatDate(p.created_at)}</span></div>
      <div class="pro-con">
        <div class="con-box"><h4>違反と判断される枠組み</h4><p style="margin:0;font-size:.92rem">${escapeHtml(p.violation_pattern)}</p></div>
        <div class="pro-box"><h4>保護される境界・例外</h4><p style="margin:0;font-size:.92rem">${escapeHtml(p.protected_boundary)}</p></div>
      </div>
      <p><strong>運用上の指針：</strong>${escapeHtml(p.takeaway)}</p>
      <p class="doc-meta" style="border:0;padding:0">
        ${p.statute_id ? `<a href="/law/${encodeURIComponent(p.statute_id)}?guild=${g}">規約 #${escapeHtml(p.statute_id)}</a>` : ''}
        ${p.case_id ? `<a href="/case/${encodeURIComponent(p.case_id)}?guild=${g}">審査案件 #${escapeHtml(p.case_id)}</a>` : ''}
      </p>
    </article>`)
    .join('\n');

  return renderLayout({
    title: '適用基準集 - 統治ポータル',
    guildId,
    docTitle: '適用基準集',
    docSub: '確定審査から抽出した匿名化ガイドライン',
    body: `${extraPortalCss()}${docSubNav(guildId, 'precedents')}${legalBanner()}
      <p class="result-count">過去の審査決定から「どこからが違反で、どこまでが自由か」の判断基準を匿名化して整理しています。全 ${precedents.length} 件</p>
      ${precedents.length ? cards : '<p class="notice">まだ記録された適用基準はありません。</p>'}`,
  });
}
