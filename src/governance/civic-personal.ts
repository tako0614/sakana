import { governanceDatabase } from './db.js';

export interface CivicPersonalRecord {
  case_id: number;
  guild_id: string;
  user_id: string;
  panels_json: string;
  state: string;
  appeal_until: number | null;
  started_at: number | null;
  ends_at: number | null;
  live: number;
  public_thread_id: string | null;
  decision_due_at: number | null;
  created_at: number;
  /** A matching preservation receipt is releasing or has a stop request. */
  preservation_release_pending?: boolean;
  role_release_pending?: number;
}

const ownRecords = governanceDatabase.prepare<[string, string, string, string], CivicPersonalRecord>(`
  SELECT j.case_id, j.guild_id, j.user_id, j.panels_json, j.state, j.appeal_until,
    j.started_at, j.ends_at, j.live, c.public_thread_id, c.decision_due_at, c.created_at,
    EXISTS(SELECT 1 FROM civic_preservations cp
      WHERE cp.case_id=j.case_id AND cp.guild_id=j.guild_id AND cp.user_id=j.user_id
        AND (cp.state='releasing' OR (cp.stop_requested_at IS NOT NULL AND cp.state IN ('requested','applying','active')))) AS preservation_release_pending,
    EXISTS(SELECT 1 FROM civic_pending_releases pending
      WHERE pending.case_id=j.case_id AND pending.guild_id=j.guild_id AND pending.user_id=j.user_id) AS role_release_pending
  FROM governance_civic_judgments j
  JOIN governance_cases c ON c.id = j.case_id
  WHERE j.guild_id = ? AND j.user_id = ? AND c.guild_id = ? AND c.accused_id = ?
  ORDER BY c.created_at DESC, j.case_id DESC
`);

/** Expose counts only. An in-flight add is not an unresolved grant until its lease expires. */
export function civicRoleWarnings(guildId: string, at = Date.now()): string[] {
  const { releases, ambiguous } = governanceDatabase.prepare<
    [string, string, number, number],
    { releases: number; ambiguous: number }
  >(`SELECT
    (SELECT COUNT(*) FROM civic_unreleased_roles WHERE guild_id=?) AS releases,
    (SELECT COUNT(*) FROM civic_role_receipts r WHERE guild_id=? AND state='adding' AND updated_at<=?
      AND NOT EXISTS(SELECT 1 FROM civic_role_member_leases l WHERE l.guild_id=r.guild_id
        AND l.user_id=r.user_id AND l.expires_at>=?)) AS ambiguous`)
    .get(guildId, guildId, at - 120_000, at)!;
  return [
    releases ? `Discordで制限ロールの解除を確認中です（${releases}件）。解除を自動で再試行します。` : '',
    ambiguous
      ? `制限ロールの付与結果が未確認です（${ambiguous}件）。監査記録とDiscordの付与状況を照合してください。`
      : '',
  ].filter(Boolean);
}

/** Bound on both records prevents a mismatched or stale case row from leaking into this list. */
export function listCivicPersonalRecords(guildId: string, userId: string): CivicPersonalRecord[] {
  return ownRecords.all(guildId, userId, guildId, userId).map((row) => ({
    ...row,
    preservation_release_pending: Boolean(row.preservation_release_pending),
  }));
}

function sentence(record: CivicPersonalRecord): Record<string, unknown> | null {
  try {
    const panels: unknown = JSON.parse(record.panels_json);
    if (!Array.isArray(panels) || panels.length === 0) return null;
    const value = (panels.at(-1) as { sentence?: unknown } | null)?.sentence;
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function sentenceKind(record: CivicPersonalRecord): string | null {
  const kind = sentence(record)?.kind;
  return typeof kind === 'string' ? kind : null;
}

function appealDeadline(record: CivicPersonalRecord): number | null {
  return record.appeal_until ?? record.decision_due_at;
}

/** Short, plain Japanese state text. Reasons and stored proof JSON are never rendered. */
export function civicPersonalStatus(record: CivicPersonalRecord, at = Date.now()): string {
  if (record.preservation_release_pending || record.role_release_pending) return '解除の確認中';
  const deadline = appealDeadline(record);
  switch (record.state) {
    case 'referred':
      return record.decision_due_at && record.decision_due_at > at
        ? `答弁受付中 · 期限 <t:${Math.floor(record.decision_due_at / 1000)}:R>`
        : '裁判待ち';
    case 'appealed':
      return record.decision_due_at && record.decision_due_at > at
        ? `上訴審の追加答弁 · 期限 <t:${Math.floor(record.decision_due_at / 1000)}:R>`
        : '上訴審の審理中';
    case 'pending':
      if (!deadline) return '判決通知待ち · 上訴期間は未開始';
      if (deadline && deadline > at) return `上訴受付中 · 期限 <t:${Math.floor(deadline / 1000)}:R>`;
      return '上訴期限終了 · 確定処理待ち';
    case 'ready':
      return record.live ? '確定 · 執行待ち' : '記録のみ · 処分なし';
    case 'applying':
      return record.live ? '執行処理中' : '記録のみ · 処分なし';
    case 'reprimanded':
      return '戒告を実施';
    case 'suspended':
      if (record.ends_at !== null && record.ends_at <= at) return '猶予期間終了 · 更新待ち';
      return record.ends_at ? `執行猶予中 · 期限 <t:${Math.floor(record.ends_at / 1000)}:R>` : '執行猶予中';
    case 'active':
      if (sentenceKind(record) === 'life') {
        if (record.ends_at !== null && record.ends_at <= at) return '司法審査待ち · 解除状況を確認中';
        return record.ends_at
          ? `終身刑の執行中 · 次回審査 <t:${Math.floor(record.ends_at / 1000)}:R>`
          : '終身刑の執行中';
      }
      if (sentenceKind(record) === 'prison') {
        if (record.ends_at !== null && record.ends_at <= at) return '有期刑の期間終了 · 解除状況を確認中';
        return record.ends_at
          ? `有期刑の執行中 · 期限 <t:${Math.floor(record.ends_at / 1000)}:R>`
          : '有期刑の執行中';
      }
      if (record.ends_at !== null && record.ends_at <= at) return '制限期間終了 · 更新待ち';
      return record.ends_at ? `機能制限中 · 残り <t:${Math.floor(record.ends_at / 1000)}:R>` : '機能制限中';
    case 'simulated':
      return '記録のみ · 処分なし';
    case 'pardoned':
      return '恩赦により執行終了';
    case 'expired':
      return '期間終了';
    case 'overturned':
      return '判決取消';
    case 'unenforceable':
      return '未執行 · 処分なし';
    case 'revoked':
      return '執行終了';
    default:
      return '状態を確認中';
  }
}

/** Labels are derived from the last court choice; the stored JSON itself stays private. */
export function civicPersonalDecision(record: CivicPersonalRecord): string | null {
  if (record.state === 'referred' || record.state === 'appealed') return null;
  const value = sentence(record);
  if (!value) return null;
  const features: Record<string, string> = {
    attachments: '添付ファイルの制限',
    threads: 'スレッド作成の制限',
    stream: '配信の制限',
    soundboard: 'サウンドボードの制限',
    voice_messages: 'ボイスメッセージの制限',
    invites: '招待作成の制限',
  };
  if (value.kind === 'reprimand') return '戒告';
  if (
    value.kind === 'prison' && Number.isSafeInteger(value.durationSeconds) && Number(value.durationSeconds) > 0
  ) {
    return `有期刑 ${value.durationSeconds}秒`;
  }
  if (value.kind === 'life' && value.reviewSeconds === null) return '終身刑（無期限）';
  if (value.kind === 'life' && Number.isSafeInteger(value.reviewSeconds) && Number(value.reviewSeconds) > 0) {
    return `終身刑 · 司法審査 ${value.reviewSeconds}秒ごと`;
  }
  if (value.kind === 'suspended') {
    if (
      typeof value.effect !== 'string' || !features[value.effect] ||
      !Number.isSafeInteger(value.durationSeconds) || !Number.isSafeInteger(value.probationSeconds)
    ) return null;
    return `${features[value.effect]} ${value.durationSeconds}秒 · 猶予 ${value.probationSeconds}秒`;
  }
  if (typeof value.kind !== 'string' || !features[value.kind] || !Number.isSafeInteger(value.durationSeconds)) {
    return null;
  }
  return `${features[value.kind]} ${value.durationSeconds}秒`;
}
