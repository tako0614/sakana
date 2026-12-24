export interface WebPortalSyncApi {
  isConfigured(): boolean;
  proposalUrl(guildId: string, proposalId: string): string | null;
  parliamentUrl(guildId: string): string | null;
  courtUrl(guildId: string): string | null;
  contextUrl(guildId: string): string | null;
  chronicleUrl(guildId: string): string | null;
  auditUrl(guildId: string): string | null;
  rulesUrl(guildId: string): string | null;
  codeUrl(guildId: string, relPath?: string): string | null;
  syncProposal(payload: Record<string, unknown>): Promise<boolean>;
  syncProposalCitizenEvals(payload: {
    readonly guildId: string;
    readonly proposalId: string;
    readonly entries: readonly {
      readonly userId: string;
      readonly relevant: boolean;
      readonly approvalPct: number | null;
      readonly reason: string;
    }[];
  }): Promise<boolean>;
  syncChronicle(payload: Record<string, unknown>): Promise<boolean>;
  syncAuditBlock(payload: Record<string, unknown>): Promise<boolean>;
  syncCitizenContext(payload: Record<string, unknown>): Promise<boolean>;
  syncPoliceCase(payload: Record<string, unknown>): Promise<boolean>;
  syncExecutiveRun(payload: Record<string, unknown>): Promise<boolean>;
}
