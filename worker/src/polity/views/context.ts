import type { Session } from '../../wiki/types.ts';
import { esc, formatJst } from '../security.ts';
import { scorePill, type CitizenEvalRow } from './shared.ts';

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
          <h1>自分の枠</h1>
          <p class="page-lead">このサーバーに望む雰囲気や仕組みへの考えを、あなたの言葉でそのまま置いておける場所です。</p>
        </div>

        <div class="surface login-preview">
          <div class="empty-title">メンバー全員に、同じ ${formattedLimit} 文字の枠があります</div>
          <ul class="preview-points">
            <li><strong>全員等しい発言枠</strong>発言の多い人も静かな人も、等しく最大 ${formattedLimit} 文字で自分の考えを伝えられます。</li>
            <li><strong>未記入は「賛成」とみなされません</strong>書かれていない余白は常に未知のまま扱われ、勝手に補完されることはありません。</li>
            <li><strong>いつでも編集・削除できます</strong>書いた内容はいつでも書き換えたり、空に戻したりできます。本人の操作が常に最優先です。</li>
          </ul>
          <a class="btn" href="${esc(loginUrl)}">Discord でログインして書く</a>
        </div>
      </div>
    `;
  }

  const maxChars = liveMaxChars;
  const humanText = input.row?.human_text ?? '';
  const autoDraft = input.row?.auto_draft ?? '';

  const evalsHtml =
    input.myEvals.length > 0
      ? `<section class="block">
          <div class="block-head"><h2>改正案ごとの自分の評価</h2><span class="muted num">${input.myEvals.length}件</span></div>
          <div class="surface list-surface">
            ${input.myEvals
              .map(
                (e) => `<a class="list-row" href="${base}/changes/${esc(e.proposal_id)}">
                  <div class="prop-top"><span class="prop-title">${esc(e.proposal_title || e.proposal_id)}</span>${scorePill(e.score)}</div>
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
        <h1>自分の枠</h1>
        <p class="page-lead">ここに書いた内容は、今後の法コード改正の方向性と評価に直接使われます。本人の編集・削除が常に最優先されます。</p>
      </div>

      ${input.saved ? '<div class="notice ok">保存しました。署名付きで本体へ反映されます。</div>' : ''}

      <form method="POST" action="${base}/context" class="surface editor-card">
        <div class="editor-top">
          <div><strong>${esc(input.session.name)}</strong><span class="faint ml-xs">最終更新 ${formatJst(input.row?.updated_at_ms)}</span></div>
          <span id="citizen-context-counter" class="muted mono">${humanText.length} / ${maxChars}</span>
        </div>

        <progress id="citizen-context-progress" class="char-progress" max="${maxChars}" value="${humanText.length}"></progress>

        <textarea
          id="citizen-context-input"
          class="editor-textarea"
          name="humanText"
          rows="11"
          maxlength="${maxChars}"
          placeholder="このサーバーに望む雰囲気、大事にしたい自由、避けてほしい振る舞いや欲しい仕組みを自由に書いてください。"
        >${esc(humanText)}</textarea>

        <div class="prompt-strip">
          <span class="prompt-label">書くヒント:</span>
          <button type="button" class="prompt-chip" data-insert="【雰囲気・居心地】\n">雰囲気・居心地</button>
          <button type="button" class="prompt-chip" data-insert="【避けてほしいこと】\n">避けてほしいこと</button>
          <button type="button" class="prompt-chip" data-insert="【残したい自由・仕組み】\n">残したい自由・仕組み</button>
        </div>

        <div class="editor-foot">
          <button type="submit" name="action" value="save" class="btn">保存する</button>
          <button type="submit" name="action" value="delete" class="btn btn-ghost">枠を空に戻す</button>
        </div>
      </form>

      ${
        autoDraft
          ? `<details class="surface fold-card mt-md">
              <summary>直近の公開発言から作られた参考下書きを見る</summary>
              <div class="fold-body">
                <p class="muted">あくまで参考用の下書きです。下のボタンでエディタへ取り込んで保存しない限り、投票・評価には反映されません。</p>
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
