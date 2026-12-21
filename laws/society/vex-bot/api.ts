export interface VexBotLawPolicy {
  readonly enabled: boolean;
  readonly allowAmbientParticipation: boolean;
  readonly maxReplyChars: number;
  readonly allowedSocietyProviders: readonly ('openai' | 'deepseek' | 'openrouter' | 'local-mimic')[];
  readonly personaAddendum: string;
  readonly reportMentionPrefixes: readonly string[];
}

export interface VexBotLawApi {
  getPolicy(): VexBotLawPolicy;
}
