import type { DeterministicSocialScore } from '../context-democracy/api.js';

export interface ProposalReviewInput {
  readonly proposalId: string;
  readonly guildId: string;
  readonly tier: string;
  readonly title: string;
  readonly summary: string;
  readonly changedFiles: readonly string[];
  readonly diffText: string;
  readonly testPassed: boolean;
  readonly testSummary: string;
}

export interface ProposalReviewVerdict {
  readonly approved: boolean;
  readonly notes: string;
  readonly socialScore: DeterministicSocialScore;
}

export interface RuleViolationCase {
  readonly caseId: string;
  readonly guildId: string;
  readonly ruleId: string;
  readonly targetUserId: string;
  readonly channelId: string | null;
  readonly messageId: string | null;
  readonly status: 'open' | 'awaiting_defense' | 'sanctioned' | 'acquitted';
  readonly severity: 'low' | 'medium' | 'high';
  readonly evidenceSummary: string;
  readonly defenseText: string | null;
}

export interface CourtLawApi {
  reviewProposal(input: ProposalReviewInput): Promise<ProposalReviewVerdict>;
  fileViolationCase(input: {
    readonly guildId: string;
    readonly ruleId: string;
    readonly targetUserId: string;
    readonly channelId?: string | null;
    readonly messageId?: string | null;
    readonly severity: 'low' | 'medium' | 'high';
    readonly evidenceSummary: string;
  }): Promise<RuleViolationCase>;
  submitPrivateDefense(caseId: string, userId: string, defenseText: string): Promise<RuleViolationCase | null>;
}
