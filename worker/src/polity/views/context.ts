import type { Session } from '../auth.ts';
import { esc, formatJst } from '../security.ts';
import { approvalPill, flashErrorMessage, statusPill, type CitizenEvalRow, type TelemetryMeta } from './shared.ts';

/**
 * Tab 3 View (`worker/src/polity/views/context.ts`):
 * Citizen Sovereign Policy Editor (`/<guildId>/context`).
 */

function formatVoterReasonTooltip(reason: string): string {
  switch (reason) {
    case 'active':
      return '直近30日の公開発言または90日以内の保存があるため投票対象です';
    case 'inactive_30d':
      return '直近30日の公開発言がないため休眠中です。保存または発言で参加に戻ります';
    case 'unregistered':
      return '未登録または空のため棄権扱いです';
    default:
      return '直近30日の公開発言または90日以内の保存で投票対象になります';
  }
}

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
  readonly contextStats?: TelemetryMeta['contextStats'];
  readonly myEvals: readonly CitizenEvalRow[];
  readonly saved: boolean;
  readonly locked?: boolean;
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

  if (!input.session) {
    return `
      <div class="wrap-writing">
        <div class="page-header">
          <h1>マイ方針</h1>
          <p class="page-lead">このサーバーでの考えや好みを書いておくと、議会の採決に 1人1票 で反映されます。</p>
        </div>

        <div class="surface auth-strip">
          <p>ログインするとマイ方針の編集（最大 ${formattedLimit} 文字・普段の発言から自動生成も可）と議案ごとの評価を確認できます。</p>
          <a class="btn btn-sm" href="${esc(loginUrl)}">Discord でログイン</a>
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
    ? '<span class="pill">投票権: 棄権</span>'
    : isActiveVoter
      ? '<span class="pill pill-ok">投票権: 参加中</span>'
      : `<span class="pill pill-warn" title="${esc(formatVoterReasonTooltip(voterReason))}">投票権: 休眠中</span>`;

  const modeBadgeHtml = !hasContent
    ? input.autoTriggered
      ? '<span class="pill pill-accent">作成中…</span>'
      : ''
    : !autoUpdateEnabled
      ? '<span class="pill">手動固定</span>'
      : hasHuman
        ? '<span class="pill pill-accent">自動更新 ON</span>'
        : '<span class="pill pill-accent">公開発言から自動更新 ON</span>';

  const evalsHtml =
    input.myEvals.length > 0
      ? `<section class="block">
          <div class="block-head"><h2>改正案ごとの評価</h2><span class="muted num">${input.myEvals.length}件</span></div>
          <div class="surface list-surface">
            ${input.myEvals
              .map(
                (e) => `<a class="list-row" href="${base}/parliament/${esc(e.proposal_id)}">
                  <div class="prop-top">
                    <span class="prop-title">${esc(e.proposal_title || e.proposal_id)}</span>
                    <div class="repo-meta">
                      ${e.proposal_status ? statusPill(e.proposal_status) : ''}
                      ${approvalPill(e.score, e.weight)}
                    </div>
                  </div>
                  <div class="prop-summary">${esc(e.reason)}</div>
                  <div class="prop-meta"><span>${formatJst(e.updated_at_ms)}</span></div>
                </a>`,
              )
              .join('')}
          </div>
        </section>`
      : '';

  return `
    <div class="wrap-writing">
      <div class="page-header">
        <h1>マイ方針</h1>
        <p class="page-lead">このサーバーでの考えや好みを書いておくと、議会の採決に 1人1票 で反映されます。</p>
      </div>

      ${errMsg ? `<div class="notice fail">${esc(errMsg)}</div>` : ''}
      ${input.autoTriggered ? '<div class="notice ok" id="context-poll-status">発言から作成しています。まもなく自動で更新されます。</div>' : ''}
      ${input.saved ? '<div class="notice ok">保存しました。</div>' : ''}
      ${input.locked ? '<div class="notice ok">手動固定にしました。</div>' : ''}
      ${input.deleted ? '<div class="notice ok">空にして棄権にしました。</div>' : ''}

      <form method="POST" action="${base}/context" class="surface editor-card" id="citizen-context-form" data-updated-at="${Number(input.row?.updated_at_ms ?? 0)}">
        <div class="editor-top">
          <div class="editor-status-row">
            <strong>${esc(input.session.name)}</strong>
            ${voterEligibilityHtml}
            ${modeBadgeHtml}
            <span id="unsaved-indicator" class="pill pill-warn hidden">未保存</span>
          </div>
          <div class="repo-meta">
            <span class="faint">${formatJst(input.row?.updated_at_ms)}</span>
            <span id="citizen-context-counter" class="muted mono num">${editorValue.length} / ${maxChars}</span>
          </div>
        </div>

        <progress id="citizen-context-progress" class="char-progress" max="${maxChars}" value="${editorValue.length}"></progress>

        <textarea
          id="citizen-context-input"
          class="editor-textarea"
          name="humanText"
          rows="10"
          maxlength="${maxChars}"
          placeholder="このサーバーで重視したいこと・望む雰囲気・ルールへの考えなどを自由に書いてください。"
        >${esc(editorValue)}</textarea>

        <div class="editor-toggle">
          <input type="hidden" name="autoUpdatePresent" value="1">
          <label class="toggle-check">
            <input type="checkbox" name="autoUpdate" value="1"${autoUpdateEnabled ? ' checked' : ''}>
            <span>普段の発言から自動で更新する</span>
          </label>
        </div>

        <div class="editor-foot">
          <div class="editor-foot-main">
            <button type="submit" name="action" value="save" class="btn">保存する</button>
            ${
              hasContent && autoUpdateEnabled
                ? '<button type="submit" name="action" value="lock" class="btn btn-secondary">手動固定にする</button>'
                : ''
            }
            <button type="submit" name="action" value="auto" class="btn btn-secondary">発言から反映</button>
          </div>
          <button
            type="submit"
            name="action"
            value="delete"
            class="btn btn-ghost"
            data-confirm="内容を消去して棄権にしますか？"
          >消して棄権</button>
        </div>
      </form>

      ${
        isAutoMerged
          ? `<details class="surface fold-card mt-md">
              <summary>直前の手動編集テキストを見る</summary>
              <div class="fold-body">
                <pre id="auto-draft-raw" class="md-code">${esc(humanText)}</pre>
                <button type="button" id="adopt-auto-draft" class="btn btn-secondary btn-sm mt-sm">エディタへ戻す</button>
              </div>
            </details>`
          : !autoUpdateEnabled && autoDraft && autoDraft.trim() !== editorValue.trim()
            ? `<details class="surface fold-card mt-md">
                <summary>以前の自動生成テキストを見る</summary>
                <div class="fold-body">
                  <pre id="auto-draft-raw" class="md-code">${esc(autoDraft)}</pre>
                  <button type="button" id="adopt-auto-draft" class="btn btn-secondary btn-sm mt-sm">エディタへ取り込む</button>
                </div>
              </details>`
            : ''
      }

      ${evalsHtml}
    </div>
  `;
}
