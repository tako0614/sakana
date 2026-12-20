export interface VexBotLawPolicy {
  readonly enabled: boolean;
  readonly allowAmbientParticipation: boolean;
  readonly allowedSocietyProviders: readonly ('openai' | 'deepseek' | 'openrouter' | 'local-mimic')[];
  readonly personaAddendum: string;
  readonly reportMentionPrefixes: readonly string[];
}

export interface VexBotLawApi {
  getPolicy(): VexBotLawPolicy;
}
