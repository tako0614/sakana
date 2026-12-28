import { resolveStatuteForRuleId } from '../conduct/index.js';
import { effectRule, lawAtEvent, referralLaw, timingForCase } from '../conduct/effect.js';
import { assessCharge, bindComplaint, complaintRule, type Offense, type PersonalReport } from '../conduct/complaints.js';
import { attachEvidence, insertPoliceCaseOrPrior } from './incident-store.js';
import { TRIAL_DEFENSE_WINDOW_MS, detentionReason } from '../conduct/procedure.js';
import { randomUUID } from 'node:crypto';
import type { LawExecutionContext } from '../../constitution/types.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import type { PoliceCase, PoliceRuleStat } from './api.js';
import { syncPoliceCaseCourtThread } from './court-channel.js';
import { syncPoliceCaseToWeb } from './case-notifications.js';

export { clearStrippedRolesRecord } from './role-state.js';
export { adjudicateInitialReport, investigateChannelReport, type InitialReportVerdict,
  type ChannelReportCandidateMessage, type ChannelReportFinding, type ChannelReportInvestigationResult } from './investigation.js';

export { APPEAL_WINDOW_MS, TRIAL_DEFENSE_WINDOW_MS } from '../conduct/procedure.js';
export { syncPoliceCaseToWeb } from './case-notifications.js';
export { runDueDefaultTrials, adjudicatePrivateDefense } from './trial.js';
export { hasActivePoliceSanction, applyPoliceSanction, holdPendingObserverBan, revokePoliceSanction,
  liftPoliceCaseSanctions, expireDuePoliceSanctions, restorePoliceSanctionsOnJoin } from './sanctions.js';

/** Attach a distinct real-time message to the matching pending case, without opening a second case. */
export function recordOngoingPoliceEvidence(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  input: {
    guildId: string;
    ruleId: string;
    targetUserId: string;
    channelId: string;
    messageId: string;
    occurredAtMs?: number;
    evidenceSummary: string;
    arrestRecommended: boolean;
    arrestReason?: string | null;
    arrestCriterionIndex?: number;
    arrestEvidence?: string;
    arrestObservedText?: string;
  },
): PoliceCase | null {
  if (!input.messageId || !lawAtEvent(storage, input, input.ruleId, ctx.now())) return null;
  const row = storage.polityDb.prepare(
    `SELECT case_id, guild_id, rule_id, target_user_id, channel_id, message_id, status,
            severity, evidence_summary, defense_text, verdict_json, created_at_ms
     FROM law_cases
     WHERE guild_id = ? AND target_user_id = ? AND rule_id = ? AND status = 'awaiting_defense'
     ORDER BY created_at_ms DESC LIMIT 1`,
  ).get(input.guildId, input.targetUserId, input.ruleId) as Record<string, unknown> | undefined;
  if (!row) return null;

  let verdict: Record<string, unknown> = {};
  try { verdict = JSON.parse(String(row.verdict_json ?? '{}')) as Record<string, unknown>; } catch { return null; }
  if (!timingForCase(storage, { message_id: String(row.message_id ?? ''), created_at_ms: Number(row.created_at_ms) },
    verdict, input.ruleId)) return null;
  const seen = Array.isArray(verdict.ongoingMessageIds)
    ? verdict.ongoingMessageIds.filter((id): id is string => typeof id === 'string')
    : [];
  if (String(row.message_id ?? '') === input.messageId || seen.includes(input.messageId)) return null;

  const detail = input.evidenceSummary.trim().slice(0, 500);
  const addition = `\n追加根拠（${input.channelId}/${input.messageId}）: ${detail}`;
  const evidenceSummary = String(row.evidence_summary ?? '').slice(0, Math.max(0, 1000 - addition.length)) + addition;
  const reason = detentionReason(input.arrestRecommended, input.ruleId,
    input.arrestCriterionIndex, input.arrestEvidence, input.arrestObservedText);
  const nextVerdict = {
    ...verdict,
    ongoingMessageIds: [...seen, input.messageId].slice(-20),
    ...(reason ? {
      arrested: true, arrestReason: reason, arrestRuleId: input.ruleId,
      arrestCriterionIndex: input.arrestCriterionIndex, arrestEvidence: input.arrestEvidence,
    } : {}),
  };
  if (!attachEvidence(storage, {
    guildId: input.guildId, messageId: input.messageId, caseId: String(row.case_id),
    priorVerdict: row.verdict_json == null ? null : String(row.verdict_json),
    evidence: evidenceSummary, verdict: JSON.stringify(nextVerdict), now: ctx.now(),
  })) return null;
  syncPoliceCaseToWeb(ctx, storage, String(row.case_id));
  return {
    caseId: String(row.case_id), guildId: String(row.guild_id), ruleId: String(row.rule_id),
    targetUserId: String(row.target_user_id), channelId: row.channel_id == null ? null : String(row.channel_id),
    messageId: row.message_id == null ? null : String(row.message_id), status: 'awaiting_defense',
    severity: String(row.severity) as PoliceCase['severity'], evidenceSummary, defenseText: row.defense_text == null ? null : String(row.defense_text),
  };
}

export async function filePoliceCase(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  input: {
    readonly guildId: string;
    readonly ruleId: string;
    readonly targetUserId: string;
    readonly channelId?: string | null;
    readonly messageId?: string | null;
    readonly severity: 'low' | 'medium' | 'high';
    readonly evidenceSummary: string;
    readonly initialStatus?: 'awaiting_defense' | 'sanctioned' | 'acquitted';
    readonly initialVerdictReason?: string;
    readonly occurredAtMs?: number;
    readonly statuteId?: string;
    readonly offense?: Offense;
    readonly arrested?: boolean;
    readonly arrestReason?: string | null;
    readonly arrestCriterionIndex?: number;
    readonly arrestEvidence?: string;
    readonly arrestObservedText?: string;
    readonly arrestRuleId?: string;
    readonly defenseDeadlineMs?: number;
    readonly plannedDurationMs?: number;
    readonly plannedIndefinite?: boolean;
    readonly plannedTimeoutMs?: number;
  },
  // Set only by the Discord intake, never by PoliceLawApi.fileCase or model arguments.
  claim?: PersonalReport,
): Promise<PoliceCase> {
  const now = ctx.now();
  const caseId = `case-${now}-${randomUUID().slice(0, 6)}`;
  const initialStatus: PoliceCase['status'] = input.initialStatus ?? 'awaiting_defense';
  const complaint = input.ruleId === 'police/member-report' ? bindComplaint({ ...input, caseId }, claim) : undefined;
  const charge = assessCharge({ ruleId: input.ruleId, offense: input.offense, reason: input.initialVerdictReason }, complaint);
  if (charge.needsComplaint) throw new Error(complaintRule.separate);
  // A completed dual-observer action is a record of the administrative act itself.
  const administrative = initialStatus === 'sanctioned' && input.ruleId === 'police/observer-dual-ban';
  const rule = charge.statuteId ?? referralLaw(input);
  const timing = administrative ? { occurredAtMs: now } : lawAtEvent(storage, input, rule, now);
  if (!timing) throw new Error(effectRule.declined);
  const arrestReason = detentionReason(
    charge.mayDetain && initialStatus === 'awaiting_defense' && input.arrested &&
      (input.ruleId !== 'police/member-report' || !!input.arrestRuleId && resolveStatuteForRuleId(input.arrestRuleId)?.id === resolveStatuteForRuleId(rule)?.id),
    input.ruleId === 'police/member-report' ? input.arrestRuleId : input.ruleId,
    input.arrestCriterionIndex, input.arrestEvidence, input.arrestObservedText,
  ) || null;
  const arrested = Boolean(arrestReason);
  const defenseDeadlineMs =
    typeof input.defenseDeadlineMs === 'number' && input.defenseDeadlineMs > now
      ? input.defenseDeadlineMs
      : now + TRIAL_DEFENSE_WINDOW_MS;
  const initialReason =
    input.initialVerdictReason?.trim().slice(0, 400) ||
    (initialStatus === 'acquitted' ? '一次審査により違反なし（不問）と判断しました。' : '');
  const record: PoliceCase = {
    caseId,
    guildId: input.guildId,
    ruleId: input.ruleId,
    targetUserId: input.targetUserId,
    channelId: input.channelId ?? null,
    messageId: input.messageId?.trim() || null,
    status: initialStatus,
    severity: input.severity,
    evidenceSummary: input.evidenceSummary.slice(0, 1000),
    defenseText: null,
    ...(initialReason ? { verdictReason: initialReason } : {}),
  };

  const initialVerdictMeta =
    initialReason || initialStatus === 'awaiting_defense' || initialStatus === 'sanctioned'
      ? JSON.stringify({
          status: initialStatus,
          ...timing,
          offense: charge.offense,
          ...(charge.statuteId ? { statuteId: charge.statuteId, complaint } : {}),
          appealed: false,
          arrested,
          ...(record.messageId && record.severity === 'high' && input.arrestObservedText
            ? { observedPost: input.arrestObservedText.slice(0, 4000) } : {}),
          ...(arrestReason ? {
            arrestReason, arrestRuleId: input.arrestRuleId ?? input.ruleId,
            arrestCriterionIndex: input.arrestCriterionIndex,
            arrestEvidence: input.arrestEvidence,
          } : {}),
          ...(initialStatus === 'awaiting_defense' ? { defenseDeadlineMs } : {}),
          ...(initialReason ? { reason: initialReason } : {}),
        })
      : null;

  const result = insertPoliceCaseOrPrior(storage, record, initialVerdictMeta, now);
  if (!result.inserted) return { ...result.prior, duplicate: true };

  const plannedDurationMs = input.plannedDurationMs ?? input.plannedTimeoutMs;
  const plannedIndefinite = Boolean(input.plannedIndefinite);

  // Open public `#裁判所` trial thread for indictments (`awaiting_defense`) and enforced sanctions.
  const courtThreadUrl =
    initialStatus === 'awaiting_defense' || initialStatus === 'sanctioned'
      ? await syncPoliceCaseCourtThread(ctx, storage, record, {
          appealed: false,
          arrested,
          arrestRuleId: input.arrestRuleId,
          arrestReason,
          defenseDeadlineMs,
          plannedDurationMs,
          plannedIndefinite,
        })
      : null;

  ctx.host.auditAppend?.({
    eventType: 'rule_case_filed',
    guildId: record.guildId,
    payload: {
      caseId: record.caseId,
      ruleId: record.ruleId,
      status: record.status,
      severity: record.severity,
      arrested,
      courtThreadAvailable: Boolean(courtThreadUrl),
    },
  });
  syncPoliceCaseToWeb(ctx, storage, record.caseId);
  return record;
}

export function getPoliceCaseStats(storage: PolityStorage, guildId: string): PoliceRuleStat[] {
  return storage.polityDb
    .prepare(`SELECT rule_id AS ruleId, status, COUNT(*) AS count FROM law_cases WHERE guild_id = ? GROUP BY rule_id, status`)
    .all(guildId) as PoliceRuleStat[];
}
