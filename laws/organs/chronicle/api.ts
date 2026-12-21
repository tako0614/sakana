export interface ChronicleDocument {
  readonly docKey: string;
  readonly guildId: string;
  readonly kind: 'whitepaper' | 'chronicle' | 'epoch' | 'dossier' | 'gap_report' | 'sunset_review';
  readonly title: string;
  readonly contentMd: string;
  readonly version: number;
  readonly sourceCursorMs: number;
  readonly updatedAtMs: number;
}

export interface DirectionRealityGap {
  readonly gapId: string;
  readonly kind: 'build' | 'coordinate' | 'protect' | 'sunset';
  readonly title: string;
  readonly problemStatement: string;
  readonly evidenceSummary: string;
  readonly targetDomains: readonly string[];
}

export interface SunsetAssessment {
  readonly proposalId: string;
  readonly title: string;
  readonly outcome: 'effective' | 'neutral' | 'harmful_or_obsolete';
  readonly recommendSunset: boolean;
  readonly evidenceSummary: string;
}

export interface ChronicleLawApi {
  getDocument(docKey: string): ChronicleDocument | null;
  listDocuments(guildId: string, kind?: ChronicleDocument['kind']): ChronicleDocument[];
  compileNextHistoricalEpoch(guildId: string, options?: { readonly epochCount?: number; readonly samplesPerEpoch?: number }): Promise<ChronicleDocument | null>;
  evaluateEnactedLawsForSunset(
    guildId: string,
    options?: { readonly minAgeMs?: number; readonly windowMs?: number },
  ): Promise<{ readonly assessments: readonly SunsetAssessment[]; readonly sunsetGaps: readonly DirectionRealityGap[] }>;
  compileChronicleAndGaps(guildId: string): Promise<{
    readonly whitepaper: ChronicleDocument;
    readonly dossiers: readonly ChronicleDocument[];
    readonly gaps: readonly DirectionRealityGap[];
  }>;
}
