import type { PolityStorage } from '../../host/physics/storage.js';
import type { PoliceCase } from './api.js';

interface LawCaseRow {
  case_id: string;
  guild_id: string;
  rule_id: string;
  target_user_id: string;
  channel_id: string | null;
  message_id: string | null;
  status: PoliceCase['status'];
  severity: PoliceCase['severity'];
  evidence_summary: string;
  defense_text: string | null;
  verdict_json: string | null;
}

// A later message attached as evidence still belongs to the original incident
// after the judgment replaces the temporary investigation metadata.
const SOURCE_CASES = `
  SELECT case_id FROM law_cases WHERE guild_id = @guild AND message_id = @message
  UNION ALL
  SELECT case_id FROM law_case_evidence_messages WHERE guild_id = @guild AND message_id = @message
`;

export function attachEvidence(storage: PolityStorage, row: {
  guildId: string; messageId: string; caseId: string; priorVerdict: string | null;
  evidence: string; verdict: string; now: number;
}): boolean {
  const db = storage.polityDb;
  return db.transaction(() => {
    const changed = db.prepare(
      `UPDATE law_cases SET evidence_summary = @evidence, verdict_json = @verdict, updated_at_ms = @now
       WHERE case_id = @caseId AND guild_id = @guild AND status = 'awaiting_defense'
         AND verdict_json IS @priorVerdict AND NOT EXISTS (${SOURCE_CASES})`,
    ).run({ ...row, guild: row.guildId, message: row.messageId });
    if (!changed.changes) return false;
    db.prepare('INSERT INTO law_case_evidence_messages (guild_id, message_id, case_id) VALUES (?, ?, ?)')
      .run(row.guildId, row.messageId, row.caseId);
    return true;
  })();
}

export type InsertPoliceCaseResult =
  | { readonly inserted: true }
  | { readonly inserted: false; readonly prior: PoliceCase };

/**
 * Insert a case unless this Discord source message already has a case in the
 * same guild. The conditional INSERT is one SQLite write statement, so two
 * callers cannot both pass a preceding read/check and insert duplicates.
 * Rows without a message ID are intentionally not deduplicated.
 */
export function insertPoliceCaseOrPrior(
  storage: PolityStorage,
  record: PoliceCase,
  initialVerdictMeta: string | null,
  now: number,
): InsertPoliceCaseResult {
  const result = storage.polityDb.prepare(
    `INSERT INTO law_cases (
      case_id, guild_id, rule_id, target_user_id, channel_id, message_id,
      status, severity, evidence_summary, defense_text, verdict_json, created_at_ms, updated_at_ms
    )
    SELECT @caseId, @guild, @ruleId, @targetUserId, @channelId, @message, @status, @severity,
           @evidenceSummary, NULL, @initialVerdictMeta, @now, @now
    WHERE @message IS NULL OR NOT EXISTS (${SOURCE_CASES})`,
  ).run({ ...record, guild: record.guildId, message: record.messageId, initialVerdictMeta, now });

  if (result.changes > 0) return { inserted: true };

  const row = storage.polityDb.prepare(
    `SELECT case_id, guild_id, rule_id, target_user_id, channel_id, message_id,
            status, severity, evidence_summary, defense_text, verdict_json
     FROM law_cases
     WHERE case_id IN (${SOURCE_CASES})
     ORDER BY created_at_ms ASC, case_id ASC
     LIMIT 1`,
  ).get({ guild: record.guildId, message: record.messageId }) as LawCaseRow | undefined;
  if (!row) throw new Error('Could not insert or find the police case.');

  // A message should identify one reported target. Avoid returning or using a
  // different user's case if a caller supplied inconsistent message metadata.
  if (row.target_user_id !== record.targetUserId) {
    throw new Error('This source message already has a police case for another target.');
  }

  let verdictReason: string | undefined;
  if (row.verdict_json) {
    try {
      const verdict = JSON.parse(row.verdict_json) as { reason?: unknown };
      if (typeof verdict.reason === 'string') verdictReason = verdict.reason;
    } catch {
      // Keep the prior case usable even if legacy verdict metadata is malformed.
    }
  }

  const prior: PoliceCase = {
    caseId: row.case_id,
    guildId: row.guild_id,
    ruleId: row.rule_id,
    targetUserId: row.target_user_id,
    channelId: row.channel_id,
    messageId: row.message_id,
    status: row.status,
    severity: row.severity,
    evidenceSummary: row.evidence_summary,
    defenseText: row.defense_text,
    ...(verdictReason ? { verdictReason } : {}),
  };
  return { inserted: false, prior };
}
