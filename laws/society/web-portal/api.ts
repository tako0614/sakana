export interface WebPortalSyncApi {
  isConfigured(): boolean;
  proposalUrl(guildId: string, proposalId: string): string | null;
  contextUrl(guildId: string): string | null;
  chronicleUrl(guildId: string): string | null;
  auditUrl(guildId: string): string | null;
  syncProposal(payload: Record<string, unknown>): Promise<boolean>;
  syncChronicle(payload: Record<string, unknown>): Promise<boolean>;
  syncAuditBlock(payload: Record<string, unknown>): Promise<boolean>;
  syncCitizenContext(payload: Record<string, unknown>): Promise<boolean>;
}
