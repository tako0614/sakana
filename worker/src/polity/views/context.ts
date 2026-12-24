import type { Session } from '../auth.ts';
import { esc, formatJst } from '../security.ts';
import { approvalPill, type CitizenEvalRow } from './shared.ts';

/**
 * Tab 3 View (`worker/src/polity/views/context.ts`):
 * Citizen Sovereign Context Slot Editor (`/<guildId>/context`).
 */

export function renderContextView(input: {
  readonly guildId: string;
  readonly session: Session | null;
  readonly row: { readonly human_text: string; readonly auto_draft: string; readonly max_chars: number; readonly updated_at_ms: number } | null;
  readonly charterMaxChars?: number;
  readonly myEvals: readonly CitizenEvalRow[];
  readonly saved: boolean;
  readonly deleted?: boolean;
  readonly autoTriggered?: boolean;
  readonly returnTo: string;
}): string {
  const base = `/${esc(input.guildId)}`;
  const loginUrl = `/${encodeURIComponent(input.guildId)}/login?next=${encodeURIComponent(input.returnTo)}`;
  const liveMaxChars = input.charterMaxChars ?? input.row?.max_chars ?? 2000;
  const formattedLimit = liveMaxChars.toLocaleString('en-US');

  if (!input.session) {
    return `
      <div class="wrap-writing">
        <div class="page-header">
          <h1>コンテキスト</h1>
          <p class="page-lead">このサーバーに望む雰囲気や仕組みへの考えを、あなたの言葉でそのまま置いておける場所です。</p>
        </div>

        <div class="surface login-preview">
          <div class="empty-title">メンバー1人あたり、同じ ${formattedLimit} 文字で意見・方針を残せます</div>
          <ul class="preview-points">
            <li><strong>今のアクティブメンバー限定</strong>直近 30 日に活動している在籍メンバー（または直近 90 日に手動保存したメンバー）だけが民意・採決の対象になり、休眠・脱退アカウントは自動で棄権になります。</li>
            <li><strong>公開発言から自動更新（重み 0.5）</strong>普段の公開発言から自動でコンテキストが作られ、必要なときにいつでも自分の言葉へ書き換えられます。</li>
            <li><strong>手動保存は最優先（重み 1.0）・賛成率 0%〜100% 採決</strong>自分で書いた内容はフル重みで反映され、各改正案は関係あるメンバーの賛成率が 50% を超えた場合のみ可決されます（無関係は棄権）。空にすれば即・棄権＆自動更新オフにできます。</li>
          </ul>
          <a class="btn" href="${esc(loginUrl)}">Discord でログインして確認・編集する</a>
        </div>
      </div>
    `;
  }

  const maxChars = liveMaxChars;
  const humanText = input.row?.human_text ?? '';
  const autoDraft = input.row?.auto_draft ?? '';
  const isHumanLocked = humanText.trim().length > 0;
  const isAutoActive = !isHumanLocked && autoDraft.trim().length > 0;
  const editorValue = isHumanLocked ? humanText : autoDraft;
  const statusBadgeHtml = isHumanLocked
    ? '<span class="pill pill-ok ml-xs">本人編集済み（自動更新なし）</span>'
    : isAutoActive
      ? '<span class="pill pill-accent ml-xs">公開発言から自動生成（稼働中）</span>'
      : input.autoTriggered
        ? '<span class="pill pill-accent ml-xs">自動更新を待機中</span>'
        : '<span class="pill ml-xs">未登録・棄権</span>';

  const evalsHtml =
    input.myEvals.length > 0
      ? `<section class="block">
          <div class="block-head"><h2>改正案ごとの自分の評価</h2><span class="muted num">${input.myEvals.length}件</span></div>
          <div class="surface list-surface">
            ${input.myEvals
              .map(
                (e) => `<a class="list-row" href="${base}/changes/${esc(e.proposal_id)}">
                  <div class="prop-top"><span class="prop-title">${esc(e.proposal_title || e.proposal_id)}</span>${approvalPill(e.score)}</div>
                  <div class="prop-summary">${esc(e.reason)}</div>
                </a>`,
              )
              .join('')}
          </div>
        </section>`
      : '';

  return `
    <div class="wrap-writing">
      <div class="page-header">
        <h1>コンテキスト</h1>
        <p class="page-lead">アクティブメンバーのコンテキストから各改正案の賛成率（0%〜100%・無関係は棄権、50%超で可決）が算出されます。自動更新は重み 0.5、手動保存は重み 1.0 として扱われ、いつでも切り替えられます。</p>
      </div>

      ${input.autoTriggered ? '<div class="notice ok">自動更新を優先に設定し、公開発言からの最新化をリクエストしました。まもなく反映されます。</div>' : ''}
      ${input.saved ? '<div class="notice ok">手動保存しました。必要になったらいつでも「自動で更新する」で自動更新優先に戻せます。</div>' : ''}
      ${input.deleted ? '<div class="notice ok">コンテキストを空にして自動更新を停止（棄権）しました。いつでも「自動で更新する」または「手動で保存する」で再開できます。</div>' : ''}
      ${
        isAutoActive
          ? '<div class="notice">現在は<strong>自動更新モード（優先）</strong>で稼働中です。公開発言に合わせて自動更新されます。今すぐ最新化したいときは「自動で更新する」、自分で書き換えたいときは内容を変えて「手動で保存する」を押してください。</div>'
          : isHumanLocked
            ? '<div class="notice">現在は<strong>手動保存</strong>の内容が優先されています。「自動で更新する」を押すと、いつでも公開発言からの自動更新優先へ戻せます。</div>'
            : ''
      }

      <form method="POST" action="${base}/context" class="surface editor-card" id="citizen-context-form" data-updated-at="${Number(input.row?.updated_at_ms ?? 0)}">
        <div class="editor-top">
          <div><strong>${esc(input.session.name)}</strong>${statusBadgeHtml}<span class="faint ml-xs">最終更新 ${formatJst(input.row?.updated_at_ms)}</span></div>
          <span id="citizen-context-counter" class="muted mono">${editorValue.length} / ${maxChars}</span>
        </div>

        <progress id="citizen-context-progress" class="char-progress" max="${maxChars}" value="${editorValue.length}"></progress>

        <textarea
          id="citizen-context-input"
          class="editor-textarea"
          name="humanText"
          rows="11"
          maxlength="${maxChars}"
          placeholder="このサーバーに望む雰囲気、大事にしたい自由、避けてほしい振る舞いや欲しい仕組みを自由に書いてください。"
        >${esc(editorValue)}</textarea>

        <div class="prompt-strip">
          <span class="prompt-label">書くヒント:</span>
          <button type="button" class="prompt-chip" data-insert="【雰囲気・居心地】\n">雰囲気・居心地</button>
          <button type="button" class="prompt-chip" data-insert="【避けてほしいこと】\n">避けてほしいこと</button>
          <button type="button" class="prompt-chip" data-insert="【残したい自由・仕組み】\n">残したい自由・仕組み</button>
        </div>

        <div class="editor-foot">
          <button type="submit" name="action" value="auto" class="btn">自動で更新する</button>
          <button type="submit" name="action" value="save" class="btn btn-secondary">手動で保存する</button>
          <button type="submit" name="action" value="delete" class="btn btn-ghost">空にして停止（棄権）</button>
        </div>
      </form>

      ${
        isHumanLocked && autoDraft
          ? `<details class="surface fold-card mt-md">
              <summary>以前の自動生成テキストを参照する</summary>
              <div class="fold-body">
                <p class="muted">現在は本人編集版が優先されています。必要ならエディタへコピーできます。</p>
                <pre id="auto-draft-raw" class="md-code mt-sm">${esc(autoDraft)}</pre>
                <button type="button" id="adopt-auto-draft" class="btn btn-secondary btn-sm mt-sm">エディタへ取り込む</button>
              </div>
            </details>`
          : ''
      }

      ${evalsHtml}
    </div>
  `;
}
