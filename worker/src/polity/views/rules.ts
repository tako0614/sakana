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
 * Scannable in seconds, plain Japanese, directly synced from running code.
 */

const FALLBACK_RULES: readonly RuleGuideItemMeta[] = [
  {
    id: 'japan-law-compliance',
    title: '違法行為・攻撃の手助けは禁止',
    lines: ['脅迫・詐欺・晒し・不正アクセス、攻撃の手配や悪用手順の案内は禁止です（雑談・ニュース・技術議論は対象外）。'],
  },
  {
    id: 'no-od-drugs',
    title: 'OD・違法薬物の勧めは禁止',
    lines: ['過量摂取（OD）や違法薬物の推奨・手配は禁止です（相談や助けを求める発言は対象外）。'],
  },
  {
    id: 'anti-spam-harassment',
    title: '荒らし・スパムは禁止',
    lines: ['連投や無意味な全体メンションなど、会話を妨げる行為は禁止です。'],
  },
  {
    id: 'ai-safety',
    title: 'AI への乗っ取り指示は禁止',
    lines: ['ルールや権限を無視させる指示の埋め込みは禁止です。'],
  },
  {
    id: 'sharing-and-promotion',
    title: '共有は自由（宣伝は専用へ）',
    lines: ['記事や自作ツールの紹介・友達の招待は自由です。本格的な宣伝は <#1269637837041565769> へお願いします。'],
  },
];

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
    .map(
      (item) => `<div class="rule-list-item">
        <h3>${esc(item.title)}</h3>
        ${item.lines.map((line) => `<p>${renderRuleLineHtml(line)}</p>`).join('')}
      </div>`,
    )
    .join('');

  return `
    <div class="wrap-home">
      <div class="page-header">
        <h1>ルール</h1>
        <p class="page-lead">このサーバーで現在有効なルールです。</p>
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
            <a class="quiet-link" href="${base}/blob/laws/governance/rule-guide.ts">根拠コード →</a>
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
