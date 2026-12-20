import { createHash } from 'node:crypto';

export const MINUTE = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;

export const SANCTION_KINDS = [
  'reprimand',
  'delete_message',
  'timeout',
  'attachments',
  'threads',
  'stream',
  'soundboard',
  'voice_messages',
  'invites',
  'prison',
  'life',
] as const;

export type SanctionKind = (typeof SANCTION_KINDS)[number];

export const ORDINARY_ROLE_SANCTIONS = new Set<SanctionKind>([
  'attachments',
  'threads',
  'stream',
  'soundboard',
  'voice_messages',
  'invites',
]);

export const SERIOUS_SANCTIONS = new Set<SanctionKind>(['prison', 'life']);

export interface SanctionOption {
  kind: SanctionKind;
  /** Duration in seconds for timed timeout/role/prison sanctions; null for reprimand/delete_message/permanent life. */
  durationSeconds: number | null;
  /** When true, also delete the offending evidence message(s) alongside this measure. */
  deleteMessage?: boolean;
}

export interface BurstTrigger {
  type: 'message_burst';
  minimumMessages: number;
  windowSeconds: number;
}

export interface OffenseSpec {
  code: string;
  title: string;
  /** Objective factual conditions that must ALL be proved from post-enactment public evidence. */
  elements: string[];
  /** Explicit non-violation boundaries (jokes, quotations, rescue/help, own-work sharing, etc.). */
  exceptions: string[];
  /** One plain Japanese sentence for members stating what is expected and key exceptions. */
  guidance: string;
  /** Permitted sanctions from lightest to heaviest. Reprimand must be available unless delete_message-only. */
  sanctions: SanctionOption[];
  /** Optional channel-scope restriction (channel IDs); empty/omitted means all public text channels. */
  scopeChannelIds?: string[];
  /** Optional automatic flood trigger that initiates patrol verification (never auto-punishes). */
  burstTrigger?: BurstTrigger | null;
  /** Delete offending evidence message(s) whenever a violation is confirmed (even when combined with timeout/role). */
  deleteOnViolation?: boolean;
  /** Immediate preventive removal of clearly harmful posts upon filing review (evidence preserved privately). */
  emergencyDelete?: boolean;
}

export interface StatuteArticle {
  code: string;
  heading: string;
  text: string;
}

/**
 * Unified Primary Rule schema (H.L.A. Hart).
 * Every substantive law — both non-penal (rights/guidance) and penal — uses this single schema,
 * eliminating legacy/civic incompatibility forever.
 */
export interface StatuteSpec {
  version: 3;
  code: string;
  title: string;
  summary: string;
  articles: StatuteArticle[];
  offense: OffenseSpec | null;
}

export interface GuildConfig {
  guild_id: string;
  status: 'active' | 'paused';
  enforcement_mode: 'live' | 'shadow';
  category_id: string;
  parliament_forum_id: string;
  consultation_thread_id: string;
  court_forum_id: string;
  court_intake_thread_id: string;
  records_channel_id: string;
  parliament_log_thread_id: string;
  enforcement_log_thread_id: string;
  ballot_channel_id: string;
  observer_role_id: string;
  report_role_id: string;
  ballot_hours: number;
  defense_hours: number;
  appeal_hours: number;
  created_at: number;
  updated_at: number;
}

export interface ConstitutionRecord {
  id: number;
  guild_id: string;
  version: number;
  status: 'active' | 'superseded';
  content: string;
  content_hash: string;
  enacted_at: number;
}

export type StatuteStatus = 'active' | 'superseded' | 'repealed' | 'unconstitutional';

export interface StatuteRecord {
  id: number;
  guild_id: string;
  root_id: number;
  code: string;
  version: number;
  status: StatuteStatus;
  title: string;
  summary: string;
  text: string;
  spec: StatuteSpec;
  content_hash: string;
  effective_at: number;
  enacted_at: number;
  ended_at: number | null;
  supersedes_id: number | null;
}

export type SignalKind =
  | 'consultation'
  | 'chat_lead'
  | 'enforcement_gap'
  | 'case_feedback'
  | 'post_enactment_review'
  | 'system_audit';

export interface SignalRecord {
  id: number;
  guild_id: string;
  kind: SignalKind;
  dedupe_key: string;
  source_message_id: string | null;
  author_id: string | null;
  title: string;
  body: string;
  status: 'pending' | 'consumed' | 'deferred';
  due_at: number;
  created_at: number;
  consumed_at: number | null;
}

export type BillStatus =
  | 'drafting'
  | 'review'
  | 'deliberating'
  | 'ballot'
  | 'enacted'
  | 'rejected'
  | 'vetoed';

export interface ConstitutionalReviewOutput {
  seat: number;
  lens: string;
  verdict: 'approve' | 'revise' | 'unconstitutional';
  reasons: string[];
  fixInstruction: string | null;
  boundaryCheck: {
    positiveCases: string[];
    innocentCases: string[];
  };
}

export interface BallotVote {
  userId: string;
  choice: 'approve' | 'veto';
  at: number;
}

export interface BillRecord {
  id: number;
  guild_id: string;
  kind: 'enact' | 'amend' | 'repeal';
  target_statute_id: number | null;
  title: string;
  summary: string;
  rationale: string;
  spec: StatuteSpec | null;
  rendered_text: string | null;
  status: BillStatus;
  revision: number;
  review_feedback: ConstitutionalReviewOutput[];
  thread_id: string | null;
  deliberation_ends_at: number | null;
  deliberation_done: boolean;
  origin_author_id: string | null;
  ballot_message_id: string | null;
  ballot_opens_at: number | null;
  ballot_ends_at: number | null;
  roster: string[];
  votes: BallotVote[];
  signal_ids: number[];
  enacted_statute_id: number | null;
  created_at: number;
  updated_at: number;
  retry_after: number | null;
  failure_count: number;
  last_error: string | null;
}

export type CaseKind = 'criminal' | 'constitutional';

export type CaseStatus =
  | 'defense'
  | 'trial'
  | 'appeal_window'
  | 'appeal'
  | 'final_window'
  | 'final_review'
  | 'enforcing'
  | 'finalized'
  | 'acquitted'
  | 'dismissed';

export interface CaseEvidence {
  id: string;
  messageId: string;
  channelId: string;
  authorId: string;
  content: string;
  contentHash: string;
  occurredAt: number;
}

export interface CaseSubmission {
  id: number;
  phase: 'defense' | 'appeal' | 'final_review' | 'challenge';
  authorId: string;
  content: string;
  at: number;
}

export interface JudicialSeatVerdict {
  seat: number;
  lens: string;
  stage: 'trial' | 'appeal' | 'final_review' | 'constitutional';
  verdict: 'responsible' | 'not_responsible' | 'constitutional' | 'unconstitutional';
  sanction: SanctionOption | null;
  reasons: string[];
  elementChecks?: Array<{ element: string; proved: boolean; note: string }>;
}

export interface CaseRecord {
  id: number;
  guild_id: string;
  kind: CaseKind;
  status: CaseStatus;
  statute_id: number | null;
  offense_code: string | null;
  target_case_id: number | null;
  reporter_id: string;
  accused_id: string | null;
  summary: string;
  evidence: CaseEvidence[];
  submissions: CaseSubmission[];
  verdicts: JudicialSeatVerdict[];
  chosen_sanction: SanctionOption | null;
  thread_id: string | null;
  stage_ends_at: number | null;
  police_event_key: string | null;
  created_at: number;
  updated_at: number;
  finalized_at: number | null;
  retry_after: number | null;
  failure_count: number;
  last_error: string | null;
}

export interface SanctionRecord {
  id: number;
  case_id: number;
  guild_id: string;
  user_id: string;
  statute_id: number;
  kind: SanctionKind;
  role_id: string | null;
  duration_seconds: number | null;
  started_at: number;
  ends_at: number | null;
  status: 'active' | 'expired' | 'pardoned' | 'revoked' | 'recorded';
  pardoned_by: string | null;
  revoked_reason: string | null;
  updated_at: number;
}

export interface PardonRecord {
  id: number;
  guild_id: string;
  case_id: number;
  sanction_id: number;
  proposer_id: string;
  approvals: string[];
  status: 'pending' | 'granted' | 'expired';
  message_id: string | null;
  expires_at: number;
  created_at: number;
}

export interface RoleChannelRestriction {
  channelId: string;
  channelType: string;
  deniedAbilities: string[];
}

export interface RoleBinding {
  kind: SanctionKind | 'arrest';
  roleId: string;
  channels: RoleChannelRestriction[];
  guaranteedAccess: Array<{ channelId: string; channelType: string; abilities: string[] }>;
  profileHash: string;
}

export interface CharterRecord {
  guild_id: string;
  version: number;
  title: string;
  body: string;
  content_hash: string;
  updated_at: number;
}

export type DossierStatus = 'open' | 'resolved' | 'deferred';

export interface DossierHistoryEntry {
  at: number;
  note: string;
}

export interface DossierRecord {
  id: number;
  guild_id: string;
  topic_key: string;
  title: string;
  status: DossierStatus;
  background: string;
  pro_points: string[];
  con_points: string[];
  history: DossierHistoryEntry[];
  assessment: string;
  observation_count: number;
  content_hash: string;
  created_at: number;
  updated_at: number;
}

export interface PrecedentRecord {
  id: number;
  guild_id: string;
  statute_id: number | null;
  case_id: number | null;
  title: string;
  outcome: string;
  violation_pattern: string;
  protected_boundary: string;
  takeaway: string;
  content_hash: string;
  created_at: number;
}

export type LawSiteInstrumentType = 'constitution' | 'law' | 'bill' | 'case' | 'charter' | 'dossier' | 'precedent';

// ---- Generalized Batch Observation, Issue/Claim Ledger, Evaluation & Bayesian Voting Types ----

export type BatchStatus = 'observed_normal' | 'finding' | 'counterexample' | 'insufficient' | 'failed' | 'excluded';

export interface ObservationBatchRecord {
  id: number;
  guild_id: string;
  channel_id: string;
  channel_name: string;
  range_start: number;
  range_end: number;
  message_count: number;
  status: BatchStatus;
  summary: string;
  content_hash: string;
  created_at: number;
}

export type SceneKind =
  | 'friction'
  | 'ambiguity'
  | 'harm'
  | 'self_heal'
  | 'chilling'
  | 'positive_norm'
  | 'calm';

export interface SceneRecord {
  id: number;
  guild_id: string;
  batch_id: number;
  channel_id: string;
  kind: SceneKind;
  activity: string;
  condition: string;
  obstruction: string;
  consequence: string;
  protected_activities: string[];
  uncertainty: string;
  related_statute_ids: number[];
  evidence_message_ids: string[];
  invalidated: boolean;
  created_at: number;
}

export type IssueStatus = 'emerging' | 'investigating' | 'deliberating' | 'monitoring' | 'resolved' | 'dormant';

export interface IssueRecord {
  id: number;
  guild_id: string;
  topic_key: string;
  title: string;
  question: string;
  protected_activity: string;
  hypothesis: string;
  status: IssueStatus;
  related_statute_ids: number[];
  next_review_at: number;
  created_at: number;
  updated_at: number;
}

export type ClaimKind = 'support' | 'counter' | 'self_heal' | 'chilling' | 'alternative';

export interface ClaimRecord {
  id: number;
  guild_id: string;
  issue_id: number;
  scene_id: number | null;
  kind: ClaimKind;
  assertion: string;
  independent_key: string;
  invalidated: boolean;
  created_at: number;
}

export type EvaluationStatus = 'monitoring' | 'verified' | 'needs_revision' | 'dissolved';

export interface EvaluationRecord {
  id: number;
  guild_id: string;
  statute_id: number;
  issue_id: number | null;
  objective: string;
  expected_improvements: string[];
  protected_activities: string[];
  adverse_outcomes: string[];
  status: EvaluationStatus;
  next_review_at: number;
  last_report: string;
  created_at: number;
  updated_at: number;
}

export interface RestrictionDelta {
  /** 0 = no added restriction, 1 = light (reprimand/delete), 2 = moderate (timeout/ordinary role), 3 = serious (prison/life) */
  level: 0 | 1 | 2 | 3;
  requiredConfidence: number;
  reasons: string[];
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

export function sha256(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

export function normalizeText(text: string): string {
  return text.normalize('NFKC').replace(/\s+/gu, ' ').trim();
}

export function cleanPublicText(text: string, maxLen: number): string {
  return String(text ?? '')
    .replace(/<t:\d+(?::[a-z])?>/gi, '［時刻］')
    .replace(/[\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/<[@#][!&]?\d+>|\b\d{16,22}\b|@(?:everyone|here)/gi, '［非表示］')
    .replace(/https?:\/\/[^\s]+/gi, '［リンク省略］')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '［連絡先］')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

export function isSubstantiveText(text: string): boolean {
  const stripped = String(text ?? '')
    .replace(/<@!?\d+>|<@&\d+>|<#\d+>|@(?:everyone|here)/giu, '')
    .replace(/\s+/gu, '');
  return Array.from(stripped).length >= 5;
}

export function retryBackoffMs(failures: number): number {
  const n = Math.max(1, failures);
  if (n <= 4) return Math.min(30 * MINUTE, 2 * MINUTE * 2 ** (n - 1));
  return Math.min(12 * HOUR, 2 * HOUR * 2 ** (n - 5));
}
