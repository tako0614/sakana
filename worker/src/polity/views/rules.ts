import { CONSTITUTIONAL_ARTICLES, type ConstitutionalArticle } from '../../../../constitution/charter.ts';
import type { Session } from '../auth.ts';
import { esc } from '../security.ts';
import {
  statusPill,
  tierLabel,
  type CharterMeta,
  type LawModuleMeta,
  type ProposalRow,
  type RulesMeta,
} from './shared.ts';

/**
 * Tab 1 View (`worker/src/polity/views/rules.ts`):
 * Human-readable "かんたんルール" (Server Rules) synced directly from live executable
 * police rules, constitutional articles, and active proposals, ending with a clear
 * call-to-action to the Context Editor (`/<guildId>/context`).
 */

function parseRulesFallbackFromSource(sourceText: string | null): RulesMeta {
  const num = (key: string, fallback: number): number => {
    if (!sourceText) return fallback;
    const m = sourceText.match(new RegExp(`${key}\\s*:\\s*([0-9_]+(?:\\s*\\*\\s*[0-9_]+)*)`));
    if (!m?.[1]) return fallback;
    const parts = m[1].split('*').map((p) => Number(p.replace(/_/g, '').trim()));
    if (parts.some((n) => !Number.isFinite(n))) return fallback;
    return parts.reduce((acc, n) => acc * n, 1);
  };
  const strArray = (constName: string): string[] => {
    if (!sourceText) return [];
    const m = sourceText.match(new RegExp(`export\\s+const\\s+${constName}[^=]*=\\s*\\[([\\s\\S]*?)\\]`));
    if (!m?.[1]) return [];
    return [...m[1].matchAll(/['"]([^'"]+)['"]/g)].map((x) => x[1]!).filter(Boolean);
  };

  return {
    bannedWords: strArray('BANNED_WORDS'),
    floodExemptChannelIds: strArray('FLOOD_EXEMPT_CHANNEL_IDS'),
    thresholds: {
      shortBurstCount: num('shortBurstCount', 8),
      shortBurstWindowSec: Math.max(1, Math.round(num('shortBurstWindowMs', 10_000) / 1000)),
      duplicateCount: num('duplicateCount', 4),
      duplicateWindowSec: Math.max(1, Math.round(num('duplicateWindowMs', 30_000) / 1000)),
      massMentionCount: num('massMentionCount', 2),
      provisionalTimeoutMin: Math.max(1, Math.round(num('provisionalTimeoutMs', 300_000) / 60_000)),
    },
    governanceCycleHours: 6,
    maxContextChars: 2000,
  };
}

export function renderRulesView(input: {
  readonly guildId: string;
  readonly charter: CharterMeta | null;
  readonly rules: RulesMeta | null;
  readonly rulesSourceFallback: string | null;
  readonly modules: readonly LawModuleMeta[];
  readonly openProposals: readonly ProposalRow[];
  readonly session: Session | null;
  readonly myContextStatus: { readonly hasHumanText: boolean; readonly hasAutoDraft: boolean } | null;
}): string {
  const base = `/${esc(input.guildId)}`;
  const liveRules: RulesMeta = input.rules ?? parseRulesFallbackFromSource(input.rulesSourceFallback);
  const t = liveRules.thresholds ?? {
    shortBurstCount: 8,
    shortBurstWindowSec: 10,
    duplicateCount: 4,
    duplicateWindowSec: 30,
    massMentionCount: 2,
    provisionalTimeoutMin: 5,
  };
  const bannedWords = liveRules.bannedWords ?? [];
  const exemptChannels = liveRules.floodExemptChannelIds ?? [];
  const articles: readonly ConstitutionalArticle[] =
    input.charter?.articles && input.charter.articles.length > 0 ? input.charter.articles : CONSTITUTIONAL_ARTICLES;
  const maxChars = (liveRules.maxContextChars ?? input.charter?.maxCitizenContextChars ?? 2000).toLocaleString('en-US');
  const cycleHours = liveRules.governanceCycleHours ?? 6;
  const versionBadge = input.charter?.activeVersion ?? liveRules.activeVersion ?? '';

  const bannedWordsHtml =
    bannedWords.length > 0
      ? `<div class="rule-tags">${bannedWords.map((w) => `<code class="rule-tag">${esc(w)}</code>`).join('')}</div>`
      : '<p class="rule-desc">現在、特定の禁止ワードは設定されていません。</p>';

  const exemptHtml =
    exemptChannels.length > 0
      ? `<p class="faint mt-sm">※ 連投検知の対象外チャンネル: ${exemptChannels.map((id) => `<code>#${esc(id)}</code>`).join(' ')}</p>`
      : '';

  const openProposalsHtml =
    input.openProposals.length > 0
      ? `<section class="block">
          <div class="block-head">
            <h2>現在進行中のルール改正</h2>
            <a class="quiet-link" href="${base}/changes">すべて見る →</a>
          </div>
          <div class="surface list-surface">
            ${input.openProposals
              .slice(0, 4)
              .map(
                (p) => `<a class="list-row" href="${base}/changes/${esc(p.proposal_id)}">
                  <div class="prop-top"><span class="prop-title">${esc(p.title)}</span>${statusPill(p.status)}</div>
                  <div class="prop-summary">${esc(p.summary)}</div>
                  <div class="prop-meta"><span>${esc(tierLabel(p.tier))}</span></div>
                </a>`,
              )
              .join('')}
          </div>
        </section>`
      : '';

  const articlesHtml = articles
    .map(
      (a, idx) => `<details class="article-row"${idx < 2 ? ' open' : ''}>
        <summary>
          <span class="article-num">第${a.number}条</span>
          <span class="article-name">${esc(a.title)}</span>
          <span class="chevron" aria-hidden="true"></span>
        </summary>
        <div class="article-text">${esc(a.text)}</div>
      </details>`,
    )
    .join('');

  const myCtxSummary = input.session
    ? input.myContextStatus?.hasHumanText
      ? `<strong>${esc(input.session.name)}</strong> さんは<strong>手動編集したコンテキスト</strong>が優先反映されています。`
      : input.myContextStatus?.hasAutoDraft
        ? `<strong>${esc(input.session.name)}</strong> さんは<strong>公開発言からの自動更新</strong>が稼働中です。`
        : `<strong>${esc(input.session.name)}</strong> さんのコンテキストはまだ未設定です。`
    : `1人あたり最大 <strong>${maxChars}文字</strong>。書かなくても公開発言から自動更新でき、いつでも自分の言葉で書き換え・停止できます。`;

  const ctaBtnLabel = input.session ? 'コンテキストを編集する →' : 'Discord でログインしてコンテキストを編集 →';
  const ctaHref = input.session
    ? `${base}/context`
    : `/${encodeURIComponent(input.guildId)}/login?next=${encodeURIComponent(`/${input.guildId}/context`)}`;

  return `
    <div class="wrap-home">
      <section class="surface hero-card">
        <div class="prop-top">
          <h1>サーバールール</h1>
          ${versionBadge ? `<span class="pill pill-accent mono">${esc(versionBadge)} 連動中</span>` : '<span class="pill">稼働コード連動</span>'}
        </div>
        <p class="hero-lead">このサーバーでいま有効になっているルールを分かりやすくまとめたページです。禁止条件や原則は稼働中のコードと連動しており、改正されると自動で最新化されます。</p>
        <div class="hero-action">
          <div class="hero-slot-status">
            ${typeof liveRules.activeCitizenCount === 'number' && liveRules.activeCitizenCount > 0 ? `アクティブ参加者 <strong>${liveRules.activeCitizenCount}名</strong> · ` : ''}約 <strong>${cycleHours}時間</strong> ごとに定期見直し
          </div>
          <div class="hero-cta-group">
            <a class="btn btn-secondary btn-sm" href="${base}/code">稼働コードを見る</a>
            <a class="btn btn-secondary btn-sm" href="${base}/chronicle">サーバー白書</a>
          </div>
        </div>
      </section>

      <section class="block">
        <div class="block-head">
          <h2>守ってほしいこと・自動検知ルール</h2>
          <a class="quiet-link mono" href="${base}/blob/laws/police/rules.ts">laws/police/rules.ts →</a>
        </div>
        <div class="rules-grid">
          <div class="surface rule-card">
            <div class="rule-card-title">連投・スパム行為</div>
            <ul class="rule-list">
              <li><strong>短時間連投：</strong>${t.shortBurstWindowSec}秒間に ${t.shortBurstCount}件以上の連続投稿</li>
              <li><strong>同一文の連投：</strong>${t.duplicateWindowSec}秒間に同じ内容 ${t.duplicateCount}回以上</li>
              <li><strong>全体メンション乱用：</strong>${t.shortBurstWindowSec}秒間に <code>@everyone</code> / <code>@here</code> を ${t.massMentionCount}回以上</li>
            </ul>
            ${exemptHtml}
          </div>

          <div class="surface rule-card">
            <div class="rule-card-title">禁止ワード</div>
            ${bannedWordsHtml}
            <p class="faint mt-sm">重度・再発・禁止語一致時のみ、最大 ${t.provisionalTimeoutMin}分間の暫定クールダウンが入ります（無罪なら弁明で即時解除）。</p>
          </div>
        </div>
      </section>

      <section class="block">
        <div class="block-head">
          <h2>困ったとき・誤検知されたとき</h2>
        </div>
        <div class="rules-grid">
          <div class="surface rule-card">
            <div class="rule-card-title">迷惑行為を通報する</div>
            <p class="rule-desc">問題のメッセージに<strong>返信</strong>して <code>@通報</code> と送ると、Bot が証拠を保全して非公開で確認します（公開晒しは行いません）。</p>
          </div>

          <div class="surface rule-card">
            <div class="rule-card-title">誤検知・異議申し立て（弁明）</div>
            <p class="rule-desc">検知された場合、Bot から<strong>非公開 DM</strong>が届きます。DM にそのまま返信するか、Discord で <code>/appeal submit</code> を実行して事情を伝えてください。問題がなければタイムアウト等は即時解除されます。</p>
          </div>
        </div>
      </section>

      <section class="block">
        <div class="block-head">
          <h2>サーバーの基本原則（憲法）</h2>
          <a class="quiet-link mono" href="${base}/blob/constitution/charter.ts">constitution/charter.ts →</a>
        </div>
        <div class="surface accordion">
          ${articlesHtml}
        </div>
      </section>

      ${openProposalsHtml}

      <section class="block">
        <div class="block-head">
          <h2>ルールが更新される仕組み</h2>
          <a class="quiet-link" href="${base}/changes">改正履歴を見る →</a>
        </div>
        <div class="steps-grid">
          <div class="step-box">
            <div class="step-num">01 / 見直し</div>
            <div class="step-title">公開ログと意見から提案</div>
            <div class="step-desc">定期サイクルでサーバーの雰囲気や課題を確認し、必要なルールだけ改正案を作成します。</div>
          </div>
          <div class="step-box">
            <div class="step-num">02 / 採決</div>
            <div class="step-title">賛成率 50%超で可決</div>
            <div class="step-desc">アクティブな参加者のコンテキストから 0%〜100% の賛成率を算出し、50%超で通過します。</div>
          </div>
          <div class="step-box">
            <div class="step-num">03 / 安全装置</div>
            <div class="step-title">拒否権と完全な公開履歴</div>
            <div class="step-desc">すべての変更は Git 差分と SHA-256 監査ログに残り、問題があれば Observer 拒否権で戻せます。</div>
          </div>
        </div>
      </section>

      <section class="block">
        <div class="surface rules-cta-card">
          <div class="rules-cta-body">
            <h2>ルールへの要望や、望む雰囲気を伝えませんか？</h2>
            <p class="hero-lead">あなたの<strong>コンテキスト</strong>（サーバーに望む雰囲気・避けてほしいこと・残したい自由）を登録しておくと、今後のルール見直しや採決にそのまま反映されます。</p>
            <p class="hero-slot-status mt-sm">${myCtxSummary}</p>
          </div>
          <div class="rules-cta-actions">
            <a class="btn" href="${esc(ctaHref)}">${esc(ctaBtnLabel)}</a>
            <span class="faint">Discord からは <code>/mycontext</code> でも確認・編集できます</span>
          </div>
        </div>
      </section>
    </div>
  `;
}
