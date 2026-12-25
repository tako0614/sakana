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

const RULE_NAME_MAP: Readonly<Record<string, string>> = {
  'police/banned-word': '禁止語句',
  'police/short-burst-flood': '短時間連投（スパム）',
  'police/duplicate-spam': '同一内容の連続投稿',
  'police/mass-mention-abuse': '全体メンション乱用',
  'police/harassment-or-threat': '誹謗中傷・脅迫・攻撃行為',
  'police/self-harm-or-overdose': '自傷・過量摂取（OD）の助長・実行',
  'police/patrol-harassment': '巡回検知（ハラスメント・攻撃行為）',
  'police/patrol-spam': '巡回検知（スパム・荒らし）',
  'police/patrol-attack': '巡回検知（攻撃行為の手配・扇動）',
  'police/patrol-od': '巡回検知（OD・薬物乱用の助長）',
  'police/patrol-injection': '巡回検知（AI への不正指示）',
  'police/patrol-illegal': '巡回検知（日本国法令違反）',
  'police/japan-law-violation': '日本国法令違反',
  'police/observer-dual-ban': 'Observer 2名承認による Discord BAN',
  'police/member-report': 'メンバー通報による規約違反',
  'police/user-report': 'メンバー通報による規約違反',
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
      return '回答待ち';
    case 'under_review':
      return '審理中';
    case 'sanctioned':
      return '処分適用中';
    case 'upheld':
      return '処分確定';
    case 'overturned':
      return '処分取消';
    case 'acquitted':
      return '違反なし';
    case 'dismissed':
      return '棄却';
    default:
      return status || '不明';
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
      return '合憲審査済み';
    case 'awaiting_watchdog':
      return '反映待ち';
    case 'voting_window':
      return tier === 'constitutional' ? '憲法改正の投票受付中' : '投票受付中';
    case 'enacted_post_veto':
      return '施行済み（ロールバック受付中）';
    case 'enacted':
      return '成立・施行済み';
    case 'rejected':
      return '不成立';
    case 'rolled_back':
      return 'ロールバック済み';
    case 'rollback_conflict':
      return 'ロールバック要確認';
    case 'sandbox_failed':
      return '自動検証失敗';
    case 'forbidden':
      return '編集禁止領域のため却下';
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
  if (!s) return '憲法ゲート条件を満たしませんでした。';
  if (/^Context Democracy ballot rejected/i.test(s)) {
    const m = s.match(/approval=([0-9.]+)%/);
    return m
      ? `コンテキスト民主主義の開票で過半数に届きませんでした（賛成率 ${m[1]}%）。`
      : 'コンテキスト民主主義の開票で過半数に届きませんでした。';
  }
  if (/^Context Democracy ballot failed consistency/i.test(s)) {
    return 'コンテキスト民主主義の整合性検証に失敗したため安全側で却下しました。';
  }
  if (/^Incomplete citizen ballot/i.test(s)) {
    return '開票が完了していないため安全側で却下しました。';
  }
  if (/^Restricted patch vetoed by Observer/i.test(s) || /^Ordinary patch rejected by Observer/i.test(s)) {
    return 'Observer 投票で反対が賛成を上回ったため否決されました。';
  }
  if (/^Constitutional amendment requires explicit Observer majority/i.test(s)) {
    return '憲法改正に必要な Observer の賛成過半数に届きませんでした。';
  }
  if (/^Constitutional amendment voting window has not elapsed/i.test(s) || /^Restricted patch pre-veto window still open/i.test(s)) {
    return '所定の投票期間がまだ終了していません。';
  }
  if (/^Stale candidate commit/i.test(s) || /^Merge conflict rebasing/i.test(s)) {
    return '他の改正との差分が競合したため反映できませんでした。';
  }
  if (/^Court review did not approve/i.test(s)) {
    return s.replace(/^Court review did not approve patch:\s*/i, '裁判所の違憲審査で承認されませんでした: ');
  }
  if (/^Forbidden modification/i.test(s)) {
    return '編集禁止領域（host/ や設定ファイル）への変更が含まれているため却下しました。';
  }
  if (/^Static security violations blocked/i.test(s)) {
    return '静的セキュリティ検査で禁止パターンが検出されたため却下しました。';
  }
  if (/^Candidate commit did not pass automated verification/i.test(s)) {
    return '自動テスト検証に通過しなかったため却下しました。';
  }
  if (/^Observer post-veto majority rejected/i.test(s)) {
    return '事後ロールバック投票で反対が賛成を上回ったため差し戻しました。';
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
