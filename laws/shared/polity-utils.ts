import { createHash } from 'node:crypto';

/**
 * Shared Pure Utilities & Human-Readable Japanese Formatters (`laws/shared/polity-utils.ts`).
 * Single source of truth across `laws/governance`, `laws/police`, and `laws/democracy`.
 */

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function sha256Short(text: string, len = 16): string {
  return sha256Hex(text).slice(0, len);
}

/** Strips leading/trailing Markdown JSON code fences (e.g. ```json ... ```). */
export function stripJsonCodeFence(raw: string): string {
  const trimmed = String(raw ?? '').trim();
  const fenced = trimmed.match(/^```(?:json|JSON)?\s*\n?([\s\S]*?)\n?\s*```$/);
  if (fenced) return fenced[1]!.trim();
  return trimmed
    .replace(/^```(?:json|JSON)?\s*\n?/, '')
    .replace(/\n?\s*```\s*$/, '')
    .trim();
}

/** Safely parses a JSON object from raw LLM output (handling Markdown fences and surrounding prose). */
export function parseJsonFromLlm<T = Record<string, unknown>>(raw: string): T | null {
  const cleaned = stripJsonCodeFence(raw);
  if (!cleaned) return null;
  try {
    return JSON.parse(cleaned) as T;
  } catch {
    // Try extracting the outermost JSON object block if the model added prose before/after.
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1)) as T;
      } catch {
        return null;
      }
    }
    return null;
  }
}

export function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export const RULE_NAME_MAP: Readonly<Record<string, string>> = {
  'police/banned-word': '禁止語句',
  'police/short-burst-flood': '連投スパム',
  'police/duplicate-spam': '同一内容の連投',
  'police/cross-channel-spam': '複数チャンネルへのばらまき',
  'police/mass-mention-abuse': '全体・大量メンション乱用',
  'police/chat-obliteration-flood': '画面埋め・表示妨害',
  'police/phishing-scam-link': 'フィッシング・詐欺リンク',
  'police/invite-spam': '外部招待リンクの連続スパム',
  'police/japan-law-compliance': '違法行為・攻撃の手助け',
  'police/no-od-drugs': 'OD・違法薬物の勧め',
  'police/anti-spam-harassment': '嫌がらせ・会話の妨害',
  'police/ai-safety': 'AI への乗っ取り指示',
  'police/sharing-and-promotion': '宣伝の専用チャンネル外反復',
  'police/harassment-or-threat': '嫌がらせ・脅迫・攻撃行為',
  'police/self-harm-or-overdose': 'OD・違法薬物',
  'police/patrol-harassment': '嫌がらせ・攻撃行為',
  'police/patrol-spam': 'スパム・荒らし',
  'police/patrol-attack': '攻撃行為の手配',
  'police/patrol-od': 'OD・違法薬物',
  'police/patrol-injection': 'AI への不正指示',
  'police/patrol-illegal': '法令違反',
  'police/japan-law-violation': '法令違反',
  'police/observer-dual-ban': 'Discord BAN',
  'police/member-report': '通報によるルール違反',
  'police/user-report': '通報によるルール違反',
  'rules/member-report': '通報によるルール違反',
  'unauthorized_credential_access': '認証情報の不正取得',
};

export function formatDurationJa(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0分';
  const totalMins = Math.max(1, Math.round(ms / 60_000));
  if (totalMins < 60) return `${totalMins}分`;
  if (totalMins < 24 * 60) {
    const hrs = Math.floor(totalMins / 60);
    const rem = totalMins % 60;
    return rem > 0 ? `${hrs}時間${rem}分` : `${hrs}時間`;
  }
  const days = Math.floor(totalMins / (24 * 60));
  const remHrs = Math.floor((totalMins % (24 * 60)) / 60);
  return remHrs > 0 ? `${days}日${remHrs}時間` : `${days}日間`;
}

export function formatRuleNameJa(ruleId: string): string {
  const key = String(ruleId ?? '').trim();
  if (!key) return 'ルール違反';
  return RULE_NAME_MAP[key] ?? key.replace(/^police\//, '');
}

export function formatSeverityJa(severity: string): string {
  switch (String(severity ?? '').toLowerCase()) {
    case 'high':
      return '重大';
    case 'medium':
      return '中程度';
    case 'low':
      return '軽度';
    default:
      return String(severity || '不明');
  }
}

export function formatCaseStatusJa(status: string): string {
  switch (status) {
    case 'awaiting_defense':
      return '審理待ち';
    case 'adjudicating':
    case 'under_review':
      return '審理中';
    case 'sanctioned':
    case 'upheld':
      return '有罪確定';
    case 'acquitted':
    case 'overturned':
      return '無罪';
    case 'revoked':
      return '解除済み';
    case 'expired':
      return '満了済み';
    case 'dismissed':
      return '見送り';
    default:
      return status || '不明';
  }
}

export function formatVoterReasonJa(reason: string | null | undefined): string {
  switch (String(reason ?? '').trim()) {
    case 'active':
    case '':
      return '投票参加中';
    case 'inactive_30d':
      return '30日以上発言がないため休眠中（発言か保存で復帰）';
    case 'manual_opt_out':
    case 'deleted':
    case 'unknown':
      return '参加停止中';
    case 'departed':
      return 'サーバー未参加';
    default:
      return String(reason);
  }
}

export function formatTierJa(tier: string): string {
  switch (tier) {
    case 'constitutional':
      return '憲法改正';
    case 'restricted':
      return '重要改正';
    case 'ordinary':
      return '通常改正';
    case 'forbidden':
      return '編集禁止領域';
    default:
      return tier || '通常改正';
  }
}

export function formatProposalStatusJa(status: string, tier?: string): string {
  switch (status) {
    case 'deliberating':
      return '議論中';
    case 'proposed':
      return '提出済み';
    case 'reviewed_approved':
      return '事前チェック通過';
    case 'awaiting_watchdog':
      return '反映待ち';
    case 'review_pending':
      return '審査未完了・再試行待ち';
    case 'voting_window':
      return '投票中';
    case 'enacted_post_veto':
      return tier === 'restricted' || tier === 'constitutional' ? '先行適用中' : '反映済み・確認中';
    case 'finalized':
    case 'enacted':
      return '成立';
    case 'rejected':
      return '否決';
    case 'ballot_rejected':
      return '市民投票で否決';
    case 'court_rejected':
      return '事前チェック差戻し';
    case 'rolled_back':
    case 'boot_rollback':
      return 'ロールバック済み';
    case 'rollback_conflict':
      return 'ロールバック要確認';
    case 'sandbox_failed':
      return 'テスト失敗';
    case 'stale_conflict':
      return '差分競合';
    case 'mandate_held':
      return '自動施行を保留';
    case 'forbidden':
      return '変更不可領域';
    case 'expired':
      return '期限切れ';
    case 'failed':
      return '失敗';
    default:
      return status || '不明';
  }
}

export function formatTriggerLabelJa(triggerId: string): string {
  switch (triggerId) {
    case 'periodic_governance_cycle':
    case 'periodic_cycle':
    case 'scheduled':
      return '定期審議';
    case 'manual_command':
    case 'observer_manual':
    case 'manual':
      return '手動実行';
    case 'court_remediation':
      return '違憲判断に伴う是正';
    default:
      return triggerId || '定期審議';
  }
}

export function formatGateReasonJa(rawReason: string): string {
  const s = String(rawReason ?? '').trim();
  if (!s) return '成立条件を満たしませんでした。';
  if (/^Context Democracy ballot rejected/i.test(s)) {
    const m = s.match(/approval=([0-9.]+)%/);
    return m
      ? `平均適合度が50%を超えませんでした（${m[1]}%）。`
      : '平均適合度の承認条件を満たしませんでした。';
  }
  if (/^Context Democracy ballot failed consistency/i.test(s)) {
    return '市民投票の検証に失敗したため見送りました。';
  }
  if (/^Incomplete citizen ballot/i.test(s)) {
    return '開票が未完了のため見送りました。';
  }
  if (/^Restricted patch vetoed by Observer/i.test(s) || /^Ordinary patch rejected by Observer/i.test(s)) {
    return '反対多数で否決されました。';
  }
  if (/^Constitutional amendment requires explicit Observer majority/i.test(s)) {
    return '賛成過半数に届きませんでした。';
  }
  if (/^Constitutional amendment voting window has not elapsed/i.test(s) || /^Restricted patch pre-veto window still open/i.test(s)) {
    return '投票期間中です。';
  }
  if (/^Stale candidate commit/i.test(s) || /^Merge conflict rebasing/i.test(s)) {
    return '他の改正と競合したため反映できませんでした。';
  }
  if (/^Court review did not approve/i.test(s)) {
    return s.replace(/^Court review did not approve patch:\s*/i, '事前チェックで差戻し: ');
  }
  if (/^Ordinary patch auto-enacted/i.test(s) || /^Ordinary patch approved/i.test(s)) {
    return '反映しました（72時間以内なら反対多数で戻せます）。';
  }
  if (/^Restricted patch approved/i.test(s) || /^Restricted patch enacted/i.test(s)) {
    return '確認期間を通過し、反映しました。';
  }
  if (/^Constitutional amendment approved/i.test(s)) {
    return '賛成多数で成立しました。';
  }
  if (/^Post-veto window elapsed/i.test(s)) {
    return '確認期間が終わり、確定しました。';
  }
  if (/^Forbidden modification/i.test(s)) {
    return '変更できない領域に触れているため却下しました。';
  }
  if (/^Static security violations blocked/i.test(s)) {
    return '安全チェックに引っかかったため却下しました。';
  }
  if (/^Candidate commit did not pass automated verification/i.test(s)) {
    return '自動テストに失敗したため却下しました。';
  }
  if (/^Observer post-veto majority rejected/i.test(s)) {
    return '反対多数で元に戻しました。';
  }
  return s;
}

export function formatJstShort(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '-';
  const jst = new Date(ms + 9 * 60 * 60_000);
  const y = jst.getUTCFullYear();
  const m = String(jst.getUTCMonth() + 1).padStart(2, '0');
  const d = String(jst.getUTCDate()).padStart(2, '0');
  const hh = String(jst.getUTCHours()).padStart(2, '0');
  const mm = String(jst.getUTCMinutes()).padStart(2, '0');
  return `${y}/${m}/${d} ${hh}:${mm} JST`;
}
