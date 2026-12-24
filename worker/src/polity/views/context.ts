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
            <li><strong>公開発言から自動生成・いつでも上書き</strong>未記入のメンバーは普段の公開発言から自動で枠が作られ、必要なときにいつでも自分の言葉へ書き換えられます。</li>
            <li><strong>削除すれば即・棄権＆自動生成オフ</strong>空に戻すと自動生成も止まり、常に未知（棄権）として扱われます。本人の操作が常に最優先です。</li>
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
      : '<span class="pill ml-xs">未登録・棄権</span>';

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
        <p class="page-lead">ここに置かれた内容が、今後の法コード改正の方向性と最終開票に直接使われます。公開発言から自動生成された枠も、いつでも自由に書き換えたり空に戻したりできます。</p>
      </div>

      ${input.saved ? '<div class="notice ok">保存しました。署名付きで本体へ反映されます。</div>' : ''}
      ${
        isAutoActive
          ? '<div class="notice">現在、あなたの公開発言から<strong>自動生成された民意枠</strong>が有効になっています。必要な箇所をこのまま書き換えて「保存する」を押すと本人確定（以後は自動上書きされません）になります。参加しない場合は「枠を空に戻す」で棄権＆自動生成オフにできます。</div>'
          : ''
      }

      <form method="POST" action="${base}/context" class="surface editor-card">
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
          <button type="submit" name="action" value="save" class="btn">${isAutoActive ? 'この内容で本人確定する' : '保存する'}</button>
          <button type="submit" name="action" value="delete" class="btn btn-ghost">枠を空に戻す（棄権・自動生成オフ）</button>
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
