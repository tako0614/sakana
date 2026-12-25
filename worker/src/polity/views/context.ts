import type { Session } from '../auth.ts';
import { esc, formatJst } from '../security.ts';
import { approvalPill, flashErrorMessage, type CitizenEvalRow } from './shared.ts';

/**
 * Tab 3 View (`worker/src/polity/views/context.ts`):
 * Citizen Sovereign Context Slot Editor (`/<guildId>/context`).
 * Equal ballot weight 1.0 (1 person = 1 vote), active-voter eligibility badge,
 * unsaved guard, and confirmation dialog before clearing.
 */

export function renderContextView(input: {
  readonly guildId: string;
  readonly session: Session | null;
  readonly row: {
    readonly human_text: string;
    readonly auto_draft: string;
    readonly effective_text?: string;
    readonly auto_update_enabled?: number;
    readonly is_active_voter?: number;
    readonly active_voter_reason?: string;
    readonly max_chars: number;
    readonly updated_at_ms: number;
  } | null;
  readonly charterMaxChars?: number;
  readonly activeVoterCount?: number;
  readonly myEvals: readonly CitizenEvalRow[];
  readonly saved: boolean;
  readonly deleted?: boolean;
  readonly autoTriggered?: boolean;
  readonly errorCode?: string;
  readonly returnTo: string;
}): string {
  const base = `/${esc(input.guildId)}`;
  const loginUrl = `/${encodeURIComponent(input.guildId)}/login?next=${encodeURIComponent(input.returnTo)}`;
  const liveMaxChars = input.charterMaxChars ?? input.row?.max_chars ?? 2000;
  const formattedLimit = liveMaxChars.toLocaleString('en-US');
  const errMsg = flashErrorMessage(input.errorCode);
  const activeCountChip =
    typeof input.activeVoterCount === 'number' && input.activeVoterCount > 0
      ? `<span class="pill num">現在の採決対象: ${input.activeVoterCount}名</span>`
      : '';

  if (!input.session) {
    return `
      <div class="wrap-writing">
        <div class="page-header">
          <div class="page-header-top"><h1>コンテキスト</h1>${activeCountChip}</div>
          <p class="page-lead">このサーバーでの関心・考え・好みや条件を、あなたの言葉で置いておける場所です。</p>
        </div>

        <div class="surface login-preview">
          <div class="empty-title">メンバー1人あたり ${formattedLimit} 文字・等しい 1人1票 でコンテキストを残せます</div>
          <ul class="preview-list">
            <li><strong>中立影響分析 × Jev 3択連続確率で採決（1人1票）</strong>各改正案は、独立した中立影響ブリーフとアクティブメンバー全員のコンテキストから Jev が 3 択確率（賛成／反対／無関係）を算出し、連続確率比 Σp_sup / Σ(p_sup + p_opp) が 50% を超えた場合のみ可決されます。</li>
            <li><strong>バイアスを入れない自動圧縮と手動編集の両立</strong>普段の公開発言から事実ベースでコンテキストが自動圧縮・更新されます。自分で書き換えて保存しても、自動更新をオンにしたままなら書いた内容を土台に保ちつつ変化を反映できます。</li>
            <li><strong>手動固定も停止（棄権）も自由</strong>自動更新をオフにして完全に手動固定にしたり、空にして停止（棄権扱い）にしたりも選べます。休眠・脱退アカウントは自動で棄権扱いになります。</li>
          </ul>
          <a class="btn" href="${esc(loginUrl)}">Discord でログインして確認・編集する</a>
        </div>
      </div>
    `;
  }

  const maxChars = liveMaxChars;
  const humanText = input.row?.human_text ?? '';
  const autoDraft = input.row?.auto_draft ?? '';
  const explicitEffective = input.row?.effective_text ?? '';
  const editorValue =
    explicitEffective.trim().length > 0
      ? explicitEffective
      : humanText.trim().length > 0
        ? humanText
        : autoDraft;
  const hasContent = editorValue.trim().length > 0;
  const hasHuman = humanText.trim().length > 0;
  const autoUpdateEnabled = input.row ? input.row.auto_update_enabled !== 0 : true;
  const isActiveVoter = hasContent && (input.row ? input.row.is_active_voter !== 0 : true);
  const voterReason = input.row?.active_voter_reason ?? '';

  const isAutoMerged =
    hasContent &&
    hasHuman &&
    autoUpdateEnabled &&
    autoDraft.trim().length > 0 &&
    editorValue.trim() === autoDraft.trim() &&
    humanText.trim() !== editorValue.trim();

  const voterEligibilityHtml = !hasContent
    ? '<span class="pill">投票権: 棄権扱い（未登録・停止中）</span>'
    : isActiveVoter
      ? '<span class="pill pill-ok">投票権: 有効（アクティブ・1人1票）</span>'
      : `<span class="pill pill-warn" title="${esc(voterReason || '直近30日の公開活動または90日以内の手動保存で自動有効化')}">投票権: 休眠中（保存または発言で有効化）</span>`;

  const modeBadgeHtml = !hasContent
    ? input.autoTriggered
      ? '<span class="pill pill-accent">公開発言から生成中</span>'
      : ''
    : !autoUpdateEnabled
      ? '<span class="pill">手動固定（自動更新 OFF）</span>'
      : hasHuman
        ? '<span class="pill pill-accent">本人編集＋自動更新 ON</span>'
        : '<span class="pill pill-accent">公開発言から自動更新 ON</span>';

  const evalsHtml =
    input.myEvals.length > 0
      ? `<section class="block">
          <div class="block-head"><h2>改正案ごとの自分の評価</h2><span class="muted num">${input.myEvals.length}件</span></div>
          <div class="surface list-surface">
            ${input.myEvals
              .map(
                (e) => `<a class="list-row" href="${base}/parliament/${esc(e.proposal_id)}">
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
        <div class="page-header-top"><h1>コンテキスト</h1>${activeCountChip}</div>
        <p class="page-lead">アクティブメンバー全員のコンテキストと議案の中立影響ブリーフから、Jev が 3 択連続確率（賛成／反対／無関係）を算出し、賛成確率比が 50% 超で可決されます。自動更新でも手動編集でも基礎重みは全員等しく 1人1票 です。</p>
      </div>

      ${errMsg ? `<div class="notice fail">${esc(errMsg)}</div>` : ''}
      ${input.autoTriggered ? '<div class="notice ok" id="context-poll-status">現在の内容を土台に、最近の公開発言を反映するリクエストを送信しました。まもなく自動で更新されます。</div>' : ''}
      ${
        input.saved
          ? `<div class="notice ok">保存しました（自動更新: ${autoUpdateEnabled ? 'ON — あなたの内容を保ちつつ今後の公開発言も反映します' : 'OFF — 手動固定で自動更新しません'}）。</div>`
          : ''
      }
      ${input.deleted ? '<div class="notice ok">コンテキストを空にして自動更新を停止（棄権扱い）しました。いつでも編集や「今すぐ公開発言を反映」で再開できます。</div>' : ''}

      <form method="POST" action="${base}/context" class="surface editor-card" id="citizen-context-form" data-updated-at="${Number(input.row?.updated_at_ms ?? 0)}">
        <div class="editor-top">
          <div class="editor-status-row">
            <strong>${esc(input.session.name)}</strong>
            ${voterEligibilityHtml}
            ${modeBadgeHtml}
            <span id="unsaved-indicator" class="pill pill-warn hidden">未保存の変更あり</span>
          </div>
          <div class="repo-meta">
            <span class="faint">最終更新 ${formatJst(input.row?.updated_at_ms)}</span>
            <span id="citizen-context-counter" class="muted mono num">${editorValue.length} / ${maxChars}</span>
          </div>
        </div>

        <progress id="citizen-context-progress" class="char-progress" max="${maxChars}" value="${editorValue.length}"></progress>

        <textarea
          id="citizen-context-input"
          class="editor-textarea"
          name="humanText"
          rows="11"
          maxlength="${maxChars}"
          placeholder="このサーバーでの関心・活動・大事にしたいこと・避けたいことや条件があれば、あなたの言葉で自由に書いてください。"
        >${esc(editorValue)}</textarea>

        <div class="editor-toggle">
          <input type="hidden" name="autoUpdatePresent" value="1">
          <label class="toggle-check">
            <input type="checkbox" name="autoUpdate" value="1"${autoUpdateEnabled ? ' checked' : ''}>
            <span>公開発言から自動で更新も続ける（自分で書いた内容を保ちつつ変化を反映）</span>
          </label>
        </div>

        <div class="editor-foot">
          <div class="editor-foot-main">
            <button type="submit" name="action" value="save" class="btn">保存する</button>
            <button type="submit" name="action" value="auto" class="btn btn-secondary">今すぐ公開発言を反映</button>
          </div>
          <button
            type="submit"
            name="action"
            value="delete"
            class="btn btn-ghost"
            data-confirm="コンテキストの内容をすべて消去して自動更新を停止（棄権扱い）しますか？この操作で現在の文章は空になります。"
          >空にして停止（棄権）</button>
        </div>
      </form>

      ${
        isAutoMerged
          ? `<details class="surface fold-card mt-md">
              <summary>直前の手動編集テキストを参照・復元する</summary>
              <div class="fold-body">
                <p class="muted">現在のコンテキストは直前の手動編集に最近の公開発言を統合した内容です。必要ならエディタへ戻せます。</p>
                <pre id="auto-draft-raw" class="md-code mt-sm">${esc(humanText)}</pre>
                <button type="button" id="adopt-auto-draft" class="btn btn-secondary btn-sm mt-sm">エディタへ戻す</button>
              </div>
            </details>`
          : !autoUpdateEnabled && autoDraft && autoDraft.trim() !== editorValue.trim()
            ? `<details class="surface fold-card mt-md">
                <summary>以前の自動更新テキストを参照・取り込む</summary>
                <div class="fold-body">
                  <p class="muted">現在は自動更新オフ（手動固定）です。必要ならエディタへ取り込めます。</p>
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
