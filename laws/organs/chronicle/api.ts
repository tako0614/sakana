export interface ChronicleDocument {
  readonly docKey: string;
  readonly guildId: string;
  readonly kind: 'whitepaper' | 'chronicle' | 'gap_report';
  readonly title: string;
  readonly contentMd: string;
  readonly version: number;
  readonly sourceCursorMs: number;
  readonly updatedAtMs: number;
}

export interface DirectionRealityGap {
  readonly gapId: string;
  readonly kind: 'build' | 'coordinate' | 'protect';
  readonly title: string;
  readonly problemStatement: string;
  readonly evidenceSummary: string;
  readonly targetDomains: readonly string[];
}

export interface ChronicleLawApi {
  getDocument(docKey: string): ChronicleDocument | null;
  listDocuments(guildId: string): ChronicleDocument[];
  compileChronicleAndGaps(guildId: string): Promise<{
    readonly whitepaper: ChronicleDocument;
    readonly gaps: readonly DirectionRealityGap[];
  }>;
}
