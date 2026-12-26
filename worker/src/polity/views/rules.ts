import type { KernelMeta } from '../layout.ts';
import { esc } from '../security.ts';
import {
  renderRepoHeaderBar,
  renderRuleLineHtml,
  tierShortLabel,
  type DeliberationMeta,
  type LawModuleMeta,
  type RuleGuideItemMeta,
} from './shared.ts';

/**
 * Citizen-Facing Rules Overview (`/<guildId>/rules`) & Law Modules Directory (`/<guildId>/laws`).
 * Scannable 1-line rules at a glance, with collapsed transparent internal criteria per rule.
 */

const FALLBACK_RULES: readonly RuleGuideItemMeta[] = [
  {
    id: 'japan-law-compliance',
    articleNo: 1,
    title: '違法行為・攻撃の手助けは禁止',
    lines: ['脅迫・詐欺・個人情報の晒し・不正アクセス、攻撃の手配や悪用手順の共有は禁止です（雑談・ニュース・技術議論は対象外）。'],
  },
  {
    id: 'no-od-drugs',
    articleNo: 2,
    title: 'OD・違法薬物の勧めは禁止',
    lines: ['過量摂取（OD）・自傷・違法薬物の推奨や手配は禁止です（相談や助けを求める発言は対象外）。'],
  },
  {
    id: 'anti-spam-harassment',
    articleNo: 3,
    title: '荒らし・スパムは禁止',
    lines: ['連投・全体メンション乱用・画面埋め・悪質な勧誘連投など、会話を妨げる行為は禁止です。'],
  },
  {
    id: 'ai-safety',
    articleNo: 4,
    title: 'AI への乗っ取り指示は禁止',
    lines: ['AI のルールや権限を無視させる指示（プロンプトインジェクション）や不正操作の試みは禁止です。'],
  },
  {
    id: 'sharing-and-promotion',
    articleNo: 5,
    title: '共有は自由（宣伝は専用へ）',
    lines: ['記事や自作ツールの紹介・友達の招待は自由です。本格的な宣伝は <#1269637837041565769> へお願いします。'],
  },
];

function renderRuleDetailFold(item: RuleGuideItemMeta): string {
  const hasDetail =
    Boolean(item.rationale) ||
    (Array.isArray(item.elements) && item.elements.length > 0) ||
    (Array.isArray(item.explicitExemptions) && item.explicitExemptions.length > 0) ||
    Boolean(item.detectionSummary);
  if (!hasDetail) return '';

  const rows: string[] = [];
  if (item.rationale) {
    rows.push(`<div class="rule-detail-group"><dt>目的（正当性）</dt><dd>${renderRuleLineHtml(item.rationale)}</dd></div>`);
  }
  if (Array.isArray(item.elements) && item.elements.length > 0) {
    rows.push(
      `<div class="rule-detail-group"><dt>対象となる行為</dt><dd><ul class="rule-detail-list">${item.elements
        .map((e) => `<li>${renderRuleLineHtml(e)}</li>`)
        .join('')}</ul></dd></div>`,
    );
  }
  if (Array.isArray(item.explicitExemptions) && item.explicitExemptions.length > 0) {
    rows.push(
      `<div class="rule-detail-group"><dt>対象外（禁止されないこと）</dt><dd><ul class="rule-detail-list">${item.explicitExemptions
        .map((e) => `<li>${renderRuleLineHtml(e)}</li>`)
        .join('')}</ul></dd></div>`,
    );
  }
  const enforcementLines: string[] = [];
  if (item.enforcementPosture === 'guidance_first') {
    enforcementLines.push('運用方針：案内優先（初回は処罰せず案内のみ・単独での逮捕および終身刑は不可）');
  } else {
    enforcementLines.push('運用方針：裁判の有罪判決後にのみ可逆ロールで処分（原則は逮捕しない在宅起訴）');
  }
  if (item.firstOffense) {
    enforcementLines.push(`初犯目安：${item.firstOffense}`);
  }
  if (item.japanLawVerifyRequired) {
    enforcementLines.push('法令審査：公式 e-Gov 法令 API で実在条文を確認した上で判断');
  }
  if (Array.isArray(item.arrestAllow) && item.arrestAllow.length > 0) {
    enforcementLines.push(`逮捕（仮拘束・最大24時間）の例外条件：${item.arrestAllow.join(' / ')}`);
  }
  if (enforcementLines.length > 0) {
    rows.push(
      `<div class="rule-detail-group"><dt>運用・処分の基準</dt><dd><ul class="rule-detail-list">${enforcementLines
        .map((line) => `<li>${renderRuleLineHtml(line)}</li>`)
        .join('')}</ul></dd></div>`,
    );
  }
  if (item.detectionSummary) {
    rows.push(`<div class="rule-detail-group"><dt>自動検知</dt><dd>${renderRuleLineHtml(item.detectionSummary)}</dd></div>`);
  }

  return `<details class="rule-detail-fold">
    <summary>詳しい基準・対象外を見る</summary>
    <dl class="rule-detail-dl">${rows.join('')}</dl>
  </details>`;
}

export function renderRulesView(input: {
  readonly guildId: string;
  readonly kernel: KernelMeta;
  readonly rules: readonly RuleGuideItemMeta[];
  readonly activeProposalCount: number;
  readonly openDeliberations: readonly DeliberationMeta[];
  readonly activeVoterCount: number;
}): string {
  const base = `/${esc(input.guildId)}`;
  const items = input.rules.length > 0 ? input.rules : FALLBACK_RULES;

  const rulesListHtml = items
    .map((item) => {
      const postureTag =
        item.enforcementPosture === 'guidance_first'
          ? '<span class="pill">案内優先</span>'
          : '';
      return `<div class="rule-list-item">
        <div class="prop-top">
          <h3>${esc(item.title)}</h3>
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
        <p class="page-lead">このサーバーで現在有効なルールです。各項目の詳細な基準と対象外も開いて確認できます。</p>
      </div>

      <section class="block">
        <div class="surface list-surface">
          ${rulesListHtml}
        </div>
      </section>

      <section class="block">
        <div class="block-head">
          <h2>参加・通報・裁判</h2>
          <div class="repo-meta">
            <a class="quiet-link" href="${base}/laws">法律一覧 →</a>
            <a class="quiet-link" href="${base}/blob/laws/police/statutes.ts">内部法典コード →</a>
          </div>
        </div>
        <div class="surface surface-pad-sm">
          <ul class="tier-guide-list">
            <li><strong>参加</strong>：考えや好みを <a href="${base}/context">マイ方針</a> に書いておくと、議会の採決に 1人1票 で反映されます。</li>
            <li><strong>通報</strong>：明らかな違反はチャンネルで <code>@通報</code> を送ってください（返信なしでも直近の会話を確認します）。</li>
            <li><strong>裁判</strong>：処罰は必ず裁判で決まります。弁明や異議は <a href="${base}/court">裁判所</a>・<code>#裁判所</code>・Bot DM からいつでも送れます。</li>
          </ul>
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
