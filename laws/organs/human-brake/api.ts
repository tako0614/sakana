export interface BrakeEvaluationOutcome {
  readonly proposalId: string;
  readonly status: string;
  readonly enacted: boolean;
  readonly rolledBack: boolean;
  readonly reason: string;
}

export interface HumanBrakeLawApi {
  publishAndAdvanceProposal(proposalId: string): Promise<BrakeEvaluationOutcome>;
  advanceOpenProposals(guildId?: string): Promise<BrakeEvaluationOutcome[]>;
}
