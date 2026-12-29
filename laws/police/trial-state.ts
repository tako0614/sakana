import { randomUUID } from 'node:crypto';
import type { PolityStorage } from '../../host/physics/storage.js';
import { APPEAL_WINDOW_MS, TRIAL_DEFENSE_WINDOW_MS } from '../conduct/procedure.js';

const STALE_AFTER_MS = 5 * 60_000;
const RETRY_DELAYS_MS = [60_000, 120_000, 240_000, 6 * 60 * 60_000];
const MAX_TRIALS_PER_TICK = 5;
type Stage = 'awaiting_defense' | 'sanctioned';
type Metadata = Record<string, unknown>;
type TrialRow = {
  case_id: string; target_user_id: string; status: Stage | 'adjudicating';
  defense_text: string | null; verdict_json: string | null; created_at_ms: number; updated_at_ms: number;
  guild_id: string; rule_id: string; channel_id: string | null; message_id: string | null;
  severity: 'low' | 'medium' | 'high'; evidence_summary: string;
};

function metadata(raw: string | null): Metadata {
  try {
    const data = JSON.parse(raw ?? '{}');
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

// Every transition, including crash recovery, compares the exact snapshot it
// read. A new attempt always has a different token, even within one millisecond.
function transition(storage: PolityStorage, row: TrialRow, status: string, next: string,
  defense: string | null, now: number): boolean {
  const result = storage.polityDb.prepare(
    `UPDATE law_cases SET status = ?, defense_text = ?, verdict_json = ?, updated_at_ms = ?
     WHERE case_id = ? AND target_user_id = ? AND status = ?
       AND verdict_json IS ? AND defense_text IS ? AND updated_at_ms = ?`,
  ).run(status, defense, next, now, row.case_id, row.target_user_id, row.status,
    row.verdict_json, row.defense_text, row.updated_at_ms);
  return result.changes === 1;
}

export function queryUserOpenAppealableCases(
  storage: PolityStorage, guildId: string, userId: string, now: number,
  caseId?: string | null, stage?: Stage,
) {
  return storage.polityDb.prepare(
    `SELECT case_id, rule_id, severity, evidence_summary, status, created_at_ms, channel_id, message_id, verdict_json
     FROM law_cases lc WHERE target_user_id = ? AND guild_id = ?
       AND (? IS NULL OR case_id = ?) AND (? IS NULL OR status = ?)
       AND status IN ('awaiting_defense','sanctioned') AND COALESCE(TRIM(defense_text),'') = ''
       AND COALESCE(CASE WHEN json_valid(verdict_json) THEN json_extract(verdict_json, '$.trialPending') END, 0) != 1
       AND (status = 'awaiting_defense' OR created_at_ms >= ? OR EXISTS (
         SELECT 1 FROM law_sanctions ls WHERE ls.case_id = lc.case_id AND ls.target_user_id = lc.target_user_id
           AND ls.status = 'active' AND ls.expires_at_ms = 0
       ))
     ORDER BY created_at_ms DESC, case_id DESC LIMIT 5`,
  ).all(userId, guildId, caseId ?? null, caseId ?? null, stage ?? null, stage ?? null,
    now - APPEAL_WINDOW_MS) as Pick<TrialRow, 'case_id' | 'rule_id' | 'severity' | 'evidence_summary' | 'status' | 'created_at_ms' | 'channel_id' | 'message_id' | 'verdict_json'>[];
}

export function dueTrials(storage: PolityStorage, now: number) {
  // Match the retry branch first. A past defense deadline must not bypass backoff.
  return storage.polityDb.prepare(
    `SELECT case_id, target_user_id FROM law_cases
     WHERE status IN ('awaiting_defense','sanctioned') AND
       CASE WHEN (CASE WHEN json_valid(verdict_json) THEN json_extract(verdict_json, '$.trialPending') END) = 1
         THEN COALESCE(json_extract(verdict_json, '$.trialRetryAtMs'),0) <= ?
         ELSE status = 'awaiting_defense' AND COALESCE(TRIM(defense_text),'') = ''
           AND COALESCE(CASE WHEN json_valid(verdict_json) THEN json_extract(verdict_json, '$.defenseDeadlineMs') END, created_at_ms + ?) <= ?
       END
     ORDER BY updated_at_ms, case_id LIMIT ?`,
  ).all(now, TRIAL_DEFENSE_WINDOW_MS, now, MAX_TRIALS_PER_TICK) as Pick<TrialRow, 'case_id' | 'target_user_id'>[];
}

// A null submission is reserved for the scheduler. It can only start a due
// trial or retry the exact, already accepted statement stored with the case.
export function claimTrial(storage: PolityStorage, caseId: string, userId: string, submission: string | null, now: number) {
  const row = storage.polityDb.prepare('SELECT * FROM law_cases WHERE case_id = ? AND target_user_id = ?')
    .get(caseId, userId) as TrialRow | undefined;
  if (!row || (row.status !== 'awaiting_defense' && row.status !== 'sanctioned')) return null;
  const stage = row.status;
  const meta = metadata(row.verdict_json);
  const retry = meta.trialPending === true;
  const wasPreTrial = stage === 'awaiting_defense';
  if (submission !== null) {
    if (!submission.trim() || !queryUserOpenAppealableCases(storage, row.guild_id, userId, now, caseId, stage).length) return null;
  } else if (retry) {
    if (Number(meta.trialRetryAtMs ?? 0) > now) return null;
  } else if (!wasPreTrial || row.defense_text?.trim() ||
      now < Number(meta.defenseDeadlineMs ?? row.created_at_ms + TRIAL_DEFENSE_WINDOW_MS)) {
    return null;
  }

  const defenseText = submission === null ? row.defense_text : submission.slice(0, 2000);
  const claimed = JSON.stringify({ ...meta, trialAttempt: randomUUID(), trialStage: stage });
  if (!transition(storage, row, 'adjudicating', claimed, defenseText, now)) return null;
  const owner: TrialRow = { ...row, status: 'adjudicating', verdict_json: claimed, defense_text: defenseText, updated_at_ms: now };
  let finalVerdict: string | undefined;
  return {
    row, wasPreTrial, defenseText, isDefaultTrial: wasPreTrial && !defenseText,
    finish(status: 'acquitted' | 'sanctioned', verdict: Metadata, at: number) {
      const raw = JSON.stringify(verdict);
      if (!transition(storage, owner, status, raw, defenseText, at)) return false;
      finalVerdict = raw;
      return true;
    },
    isFinal() {
      return finalVerdict !== undefined && Boolean(storage.polityDb.prepare(
        'SELECT 1 FROM law_cases WHERE case_id = ? AND verdict_json = ?',
      ).get(caseId, finalVerdict));
    },
    defer(at: number) {
      const count = Math.max(0, Number(meta.trialRetryCount) || 0);
      const delay = RETRY_DELAYS_MS[Math.min(count, RETRY_DELAYS_MS.length - 1)]!;
      return transition(storage, owner, stage, JSON.stringify({
        ...meta, status: stage, trialPending: true, trialRetryCount: count + 1, trialRetryAtMs: at + delay,
      }), defenseText, at);
    },
  };
}

export function recoverStaleTrials(storage: PolityStorage, now: number, arrestRole: string | null): string[] {
  const stale = storage.polityDb.prepare(
    "SELECT * FROM law_cases WHERE status = 'adjudicating' AND updated_at_ms <= ?",
  ).all(now - STALE_AFTER_MS) as TrialRow[];
  const recovered: string[] = [];
  for (const row of stale) {
    const { trialAttempt, trialStage, ...meta } = metadata(row.verdict_json);
    // Pre-upgrade rows have no attempt token. Only infer their stage when needed.
    const stage = trialStage === 'sanctioned' || trialStage === 'awaiting_defense' ? trialStage
      : meta.status === 'sanctioned' || storage.polityDb.prepare(
        `SELECT 1 FROM law_sanctions WHERE case_id = ? AND status = 'active'
         AND (role_id IS NULL OR role_id != ?) LIMIT 1`,
      ).get(row.case_id, arrestRole ?? '') ? 'sanctioned' : 'awaiting_defense';
    const pending = trialAttempt || row.defense_text ? { trialPending: true, trialRetryAtMs: now } : {};
    if (transition(storage, row, stage, JSON.stringify({ ...meta, status: stage, ...pending }), row.defense_text, now)) {
      recovered.push(row.case_id);
    }
  }
  return recovered;
}
