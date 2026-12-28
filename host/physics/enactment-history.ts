import type { EnactmentRecord, WatchdogSlotState } from './types.js';
import { readEnactmentHistory } from '../watchdog/enactments.js';

export type PublicEnactment = Pick<EnactmentRecord, 'sequence' | 'commit' | 'atMs' | 'kind'>;
export const labels = {
  genesis: '初回施行', enact: '改正', post_veto_rollback: '拒否権による復元',
  partial_revert: '一部取消', crash_rollback: '起動失敗による復元',
  manual_rollback: '復元', legacy_snapshot: '移行時の記録',
} as const;

// Only the supervisor's recorded switches establish a timeline. Git dates and
// proposal evaluation times cannot establish when code was put in force.
export function publicHistory(state: WatchdogSlotState, activeCommit: string): readonly PublicEnactment[] {
  const rows = readEnactmentHistory(state);
  if (!Array.isArray(rows) || !rows.length || rows.at(-1)?.commit !== activeCommit || state.activeCommit !== activeCommit)
    throw new Error('施行履歴と稼働コミットが一致しません。');
  return Object.freeze(rows.map(({ sequence, commit, kind, atMs }) => {
    if (!Object.hasOwn(labels, kind) || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(commit))
      throw new Error('施行記録を確認できません。');
    return Object.freeze({ sequence, commit, kind, atMs });
  }));
}

export function enactmentAt(rows: readonly PublicEnactment[], time: number): PublicEnactment | undefined {
  let lo = 0, hi = rows.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if ((rows[mid]!.atMs ?? 0) <= time) lo = mid + 1;
    else hi = mid;
  }
  const row = rows[lo - 1];
  return row?.atMs == null ? undefined : row;
}
