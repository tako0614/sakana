import type { KernelMeta } from '../layout.ts';
import { esc, formatJst } from '../security.ts';
import {
  renderRepoHeaderBar,
  renderRuleLineHtml,
  tierShortLabel,
  type LawModuleMeta,
  type RuleGuideItemMeta,
} from './shared.ts';

/**
 * Citizen-Facing Rules Overview (`/<guildId>/rules`) & Law Modules Directory (`/<guildId>/laws`).
 * Scannable 1-line rules at a glance, with collapsed transparent internal criteria per rule.
 */

function renderRuleDetailFold(item: RuleGuideItemMeta): string {
  const rows: string[] = [];
  if (item.rationale) {
    rows.push(`<div class="rule-detail-group"><dt>目的（正当性）</dt><dd>${renderRuleLineHtml(item.rationale)}</dd></div>`);
  }
  const guidance = item.enforcementPosture === 'guidance_first';
  const limits = [
    guidance ? '初回は案内のみ。このルールだけで一時制限や無期限の隔離はしません。' : '',
    item.firstOffense && `初回の目安　${item.firstOffense}`,
    item.severeOrRepeat && `重大な場合・繰り返した場合　${item.severeOrRepeat}`,
    item.japanLawVerifyRequired && '判断には e-Gov で実際の法令の条文を確認します。',
  ].filter((line): line is string => Boolean(line));
  for (const [label, lines] of [
    ['対象となる行為', item.elements],
    ['対象外（禁止されないこと）', item.explicitExemptions],
    ['一時制限をしない場合', item.arrestForbid],
    ['一時制限', item.temporaryRestriction?.split('\n') ?? (guidance ? [] : item.arrestAllow)],
    ['裁判での判断の目安', limits.flatMap(line => line.split('\n'))],
  ] as const) {
    if (!Array.isArray(lines) || !lines.length) continue;
    rows.push(`<div class="rule-detail-group"><dt>${label}</dt><dd><ul class="rule-detail-list">${lines
      .map((line) => `<li>${renderRuleLineHtml(line)}</li>`).join('')}</ul></dd></div>`);
  }
  if (item.effectiveAtMs && Number.isSafeInteger(item.effectiveAtMs)) {
    rows.push('<div class="rule-detail-group"><dt>現行の基準の施行日時</dt><dd>' +
      esc(formatJst(item.effectiveAtMs)) + ' JST</dd></div>');
  }
  if (item.detectionSummary) {
    rows.push(`<div class="rule-detail-group"><dt>自動検知</dt><dd>${renderRuleLineHtml(item.detectionSummary)}</dd></div>`);
  }

  if (!rows.length) return '';
  return `<details class="rule-detail-fold">
    <summary>詳しい基準・対象外を見る</summary>
    <dl class="rule-detail-dl">${rows.join('')}</dl>
  </details>`;
}

export function renderRulesView(input: {
  readonly guildId: string;
  readonly rules: readonly RuleGuideItemMeta[];
  readonly stale?: boolean;
  readonly dryRun?: boolean;
  readonly temporalRule?: string;
}): string {
  const base = `/${esc(input.guildId)}`;
  const items = input.rules;
  const notice = !items.length
    ? 'ルールをまだ取得できていません。Discord の #ルール をご確認ください。'
    : input.stale
      ? '更新前の内容を表示しています。最新の内容は Discord の #ルール をご確認ください。'
      : input.dryRun
        ? '前回の同期時点ではテスト中です。自動検知による新たな制限ロールの付与と投稿の削除を停止しています。'
        : '';

  const rulesListHtml = items
    .map((item) => {
      const postureTag =
        item.enforcementPosture === 'guidance_first'
          ? '<span class="pill">案内優先</span>'
          : '';
      return `<div class="rule-list-item" id="rule-${esc(item.id)}">
        <div class="prop-top">
          <h2><a class="rule-anchor" href="#rule-${esc(item.id)}">${item.articleNo ? `<span class="rule-number">第${esc(String(item.articleNo))}条</span>` : ''}${esc(item.title)}</a></h2>
          ${postureTag}
        </div>
        ${item.lines.map((line) => `<p>${renderRuleLineHtml(line)}</p>`).join('')}
        ${renderRuleDetailFold(item)}
      </div>`;
    })
    .join('');

  return `
    <div class="wrap-home">
      <div class="page-header">
        <h1>ルール</h1>
        <p class="page-lead"><a href="#help">通報のしかた</a> ・ <a href="${base}/court">自分の案件を確認する</a></p>
      </div>
      ${input.temporalRule ? `<p class="page-lead">${esc(input.temporalRule)}</p>` : ''}
      ${notice ? `<p class="notice" role="status">${notice}</p>` : ''}
      ${items.length ? `<section class="block" aria-label="サーバーのルール">
        <div class="surface list-surface">${rulesListHtml}</div>
      </section>` : ''}

      <section class="block" id="help">
        <div class="block-head"><h2>参加・通報・裁判</h2></div>
        <div class="surface surface-pad-sm">
          <ul class="tier-guide-list">
            <li><strong>通報する</strong>　Discord の投稿メニューから「アプリ」→「このメッセージを通報」を選びます。受付結果は自分だけに届きます。<code>@通報</code> と返信する方法もあります。</li>
            <li><strong>検知されたら</strong>　軽い違反には注意で対応します。被害を止めるための一時制限の条件と上限は、各ルールで確認できます。弁明の時間は24時間あります。</li>
            <li><strong>事情を伝える</strong>　<a href="${base}/court">裁判所</a>で弁明期限を確認してください。提出する弁明と判決は公開されます。弁明を出さずに処分された場合、原則として案件の作成から7日以内に1回、異議を申し立てられます。無期限の隔離が続く間は7日を過ぎても申立てができます。</li>
            <li><strong>ルールを変えたい</strong>　<a href="${base}">話し合い</a>で議案を確認できます。自動投票は全員の適合度を単純平均します。50%は中立です。自動投票の停止・再開は Discord の #ルール「自動投票」投稿から切り替えできます。</li>
          </ul>
        </div>
        <div class="repo-meta mt-md">
          <a class="quiet-link" href="${base}/laws">法律一覧</a>
          <a class="quiet-link" href="${base}/blob/laws/conduct/index.ts">ルールの定義を見る</a>
        </div>
      </section>
    </div>
  `;
}

export function renderLawsDirectoryView(input: {
  readonly guildId: string;
  readonly kernel: KernelMeta;
  readonly modules: readonly LawModuleMeta[];
  readonly commandNames: readonly string[];
}): string {
  const base = `/${esc(input.guildId)}`;
  const rowsHtml =
    input.modules.length > 0
      ? input.modules
          .map((m) => {
            const trippedPill = m.health === 'tripped' ? '<span class="pill pill-danger">遮断中</span>' : '';
            const lawMdLink = `${base}/blob/laws/${esc(m.domain)}/LAW.md`;
            const codeLink = `${base}/tree/laws/${esc(m.domain)}`;
            return `<div class="rule-list-item">
              <div class="prop-top">
                <div>
                  <span class="prop-title">${esc(m.title)}</span>
                  <span class="mono faint ml-xs">laws/${esc(m.domain)}</span>
                </div>
                <div class="repo-meta"><span class="faint">${esc(tierShortLabel(m.tier))}</span>${trippedPill}</div>
              </div>
              <p>${esc(m.summary)}</p>
              <div class="prop-meta">
                <a class="quiet-link" href="${lawMdLink}">解説（LAW.md）</a>
                <a class="quiet-link" href="${codeLink}">コード</a>
              </div>
            </div>`;
          })
          .join('')
      : '<div class="rule-list-item muted">同期待機中です。</div>';

  return `
    <div class="wrap-wide">
      ${renderRepoHeaderBar(input.guildId, input.kernel, 'laws')}
      <div class="page-header mt-md">
        <h1>法律一覧</h1>
        <p class="page-lead">このサーバーで動いている憲法と各ルールモジュールです。</p>
      </div>

      <section class="block">
        <div class="surface list-surface">
          <div class="rule-list-item">
            <div class="prop-top">
              <div>
                <span class="prop-title">憲法</span>
                <span class="mono faint ml-xs">constitution/</span>
              </div>
              <span class="faint">最高法規</span>
            </div>
            <p>三権分立・適正手続・1人1票の採決・監査チェーンなど、全ルールの土台となる原則です。</p>
            <div class="prop-meta">
              <a class="quiet-link" href="${base}/blob/constitution/CONSTITUTION.md">憲法全文（CONSTITUTION.md）</a>
              <a class="quiet-link" href="${base}/tree/constitution">コード</a>
            </div>
          </div>
          ${rowsHtml}
        </div>
      </section>
    </div>
  `;
}
