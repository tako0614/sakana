import type { Offense } from '../conduct/complaints.js';

export type PoliceSanctionTier = 'arrest' | 'mute' | 'ban';

export interface PoliceRuleMatch {
  readonly ruleId: string;
  readonly statuteId?: string;
  readonly severity: 'low' | 'medium' | 'high';
  readonly arrestRecommended?: boolean;
  readonly deleteMessageRecommended?: boolean;
  readonly suppressCase?: boolean;
  readonly evidenceSummary: string;
}

export interface PoliceMessageInput {
  readonly guildId: string;
  readonly channelId: string;
  readonly messageId: string;
  readonly authorId: string;
  readonly content: string;
  readonly nowMs: number;
}

export interface PoliceCase {
  readonly duplicate?: boolean;
  readonly warningOnly?: boolean;
  readonly caseId: string;
  readonly guildId: string;
  readonly ruleId: string;
  readonly targetUserId: string;
  readonly channelId: string | null;
  readonly messageId: string | null;
  readonly status: 'sanctioned' | 'adjudicating' | 'acquitted' | 'revoked' | 'awaiting_defense' | 'expired';
  readonly severity: 'low' | 'medium' | 'high';
  readonly evidenceSummary: string;
  readonly defenseText: string | null;
  readonly verdictReason?: string;
}

export interface PoliceSanction {
  readonly sanctionId: string;
  readonly guildId: string;
  readonly caseId: string;
  readonly targetUserId: string;
  readonly kind: 'role';
  readonly sanctionTier: PoliceSanctionTier;
  readonly roleId: string | null;
  readonly reason: string;
  /** Epoch ms when timed sanction expires, or `0` for indefinite (`終身刑`) until acquittal or Observer lift. */
  readonly expiresAtMs: number;
  readonly status: 'active' | 'expired' | 'revoked' | 'failed';
}

export interface PoliceRuleStat {
  readonly ruleId: string;
  readonly status: string;
  readonly count: number;
}

export interface PolicePatrolResult {
  readonly ran: boolean;
  readonly skippedReason?: string;
  readonly scannedMessages: number;
  readonly casesFiled: number;
  readonly actionsTaken: number;
  readonly summary: string;
}

export interface PoliceLawApi {
  evaluateMessage(input: PoliceMessageInput): PoliceRuleMatch | null;
  fileCase(input: {
    readonly guildId: string;
    readonly ruleId: string;
    readonly targetUserId: string;
    readonly channelId?: string | null;
    readonly messageId?: string | null;
    readonly severity: 'low' | 'medium' | 'high';
    readonly evidenceSummary: string;
    readonly initialStatus?: 'awaiting_defense' | 'acquitted';
    readonly initialVerdictReason?: string;
    /** Source event time, independent of filing and judgment. */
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
    /** Legacy alias for `plannedDurationMs`. */
    readonly plannedTimeoutMs?: number;
  }): Promise<PoliceCase>;
  submitPrivateDefense(caseId: string, userId: string, defenseText: string): Promise<PoliceCase | null>;
  runDueDefaultTrials?(): Promise<number>;
  applySanction(input: {
    readonly guildId: string;
    readonly caseId: string;
    readonly targetUserId: string;
    readonly kind?: 'role';
    readonly sanctionTier?: PoliceSanctionTier;
    readonly roleId?: string | null;
    readonly durationMs?: number;
    readonly indefinite?: boolean;
    readonly reason: string;
  }): Promise<PoliceSanction>;
  revokeSanction(sanctionId: string, reason?: string): Promise<boolean>;
  liftCaseSanctions(input: {
    readonly guildId: string;
    readonly caseId: string;
    readonly actorUserId: string;
    readonly reason?: string;
  }): Promise<{ readonly lifted: boolean; readonly revokedCount: number }>;
  hasActiveSanction(guildId: string, userId: string): boolean;
  expireDueSanctions(): Promise<number>;
  restoreSanctionsOnJoin(guildId: string, userId: string): Promise<number>;
  getCaseStats(guildId: string): PoliceRuleStat[];
  runPatrol(guildId: string, options?: { readonly force?: boolean }): Promise<PolicePatrolResult>;
}
