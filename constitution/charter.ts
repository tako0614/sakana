import type { CanonicalModelSpec } from './types.js';

/**
 * Executable Constitution Kernel (憲法カーネル・最高規範).
 *
 * There is no separate prose rulebook: this file and its siblings inside
 * `constitution/` ARE the Constitution itself.
 *
 * Modifying any path listed in `constitutionalProtectedPaths` triggers
 * Tier 3 Constitutional Amendment verification inside the isolated `H_old`
 * gatekeeper (closure check + static security gate + tests + 24h window
 * + explicit Observer majority `approve > reject`).
 */
export const CONSTITUTION_VERSION = '4.0.0-clean-batch-polity';

export interface ConstitutionalPolicy {
  readonly version: string;

  /**
   * Law = Deterministic Code x Single Canonical AI Weight `W`.
   * System-2 legal organs (executive investigation, parliament drafting,
   * court constitutional review, chronicle) use this single declared weight.
   */
  readonly canonicalLawModel: CanonicalModelSpec;

  /**
   * Single Canonical Ballot Decision Model `W_ballot` (System 1).
   * Used exclusively for final high-information citizen ballot tallying (`Score(Δ)`)
   * and >20-hit agentic will slicing. Supports OpenRouter Decisions (Jev) or LLM.
   */
  readonly canonicalBallotModel: CanonicalModelSpec;

  /**
   * Fixed embedding model for Layer 2 Topic Index (pure topic locality, never stance judgment).
   */
  readonly canonicalEmbeddingModel: string;

  /** Minimum search hits before Layer 3 `slice_will` invokes the Decision Oracle (<= threshold is read raw for $0). */
  readonly willSliceMinHits: number;

  /** Hard per-cycle cap on Layer 3 `slice_will` invocations to prevent cost spikes. */
  readonly maxWillSliceCallsPerCycle: number;

  /** Persisted interval between periodic governance batch cycles (ms). Default: 6 hours. */
  readonly governanceCycleIntervalMs: number;

  /**
   * Equal Context Bandwidth `B` per citizen slot `C(u)` (in characters).
   * Human edits/deletes always supersede optional auto-drafts; empty/deleted
   * slots remain unknown and are never inferred as consent.
   */
  readonly maxCitizenContextChars: number;

  /** Tier 1 (ordinary code improvements): auto-enact + 72h post-veto window (`reject > approve` rolls back; 0 votes keeps). */
  readonly ordinaryPostVetoWindowMs: number;

  /** Tier 2 (citizen-restricting / public-interface / Web UI code): 24h pre-veto window (`reject > approve` blocks; 0 votes passes). */
  readonly restrictedPreVetoWindowMs: number;

  /** Tier 3 (constitution code itself): 24h window + explicit Observer majority (`approve > reject`; 0 votes rejects). */
  readonly constitutionalApprovalWindowMs: number;

  /** Consecutive uncaught errors before a single law module's circuit breaker trips. */
  readonly circuitBreakerThreshold: number;

  /** Cooldown before a tripped law module probes recovery (ms). */
  readonly circuitBreakerCooldownMs: number;

  /** Default timeout per runtime event hook (ms). */
  readonly defaultEventTimeoutMs: number;

  /** Paths protected as Tier 3 Constitution Code. */
  readonly constitutionalProtectedPaths: readonly string[];

  /** Physical host layer paths that AI patches may NEVER modify. */
  readonly forbiddenPatchPrefixes: readonly string[];
}

function resolveCanonicalBallotModel(lawModel: CanonicalModelSpec): CanonicalModelSpec {
  const providerRaw = process.env.POLITY_BALLOT_PROVIDER?.trim();
  const modelRaw = process.env.POLITY_BALLOT_MODEL?.trim();
  if (
    providerRaw === 'openrouter-decisions' ||
    providerRaw === 'openai' ||
    providerRaw === 'deepseek' ||
    providerRaw === 'openrouter' ||
    providerRaw === 'local-mimic'
  ) {
    return {
      provider: providerRaw,
      model: modelRaw || (providerRaw === 'openrouter-decisions' ? 'typesafe/jev-1.14' : lawModel.model),
      reasoningEffort: providerRaw === 'openai' ? 'none' : undefined,
    };
  }
  if (modelRaw) {
    return {
      provider: lawModel.provider,
      model: modelRaw,
      reasoningEffort: lawModel.provider === 'openai' ? 'none' : undefined,
    };
  }
  return {
    provider: lawModel.provider,
    model: lawModel.model,
    reasoningEffort: lawModel.provider === 'openai' ? 'none' : undefined,
  };
}

const DEFAULT_LAW_MODEL: CanonicalModelSpec = {
  provider: 'openai',
  model: process.env.POLITY_CANONICAL_MODEL?.trim() || 'gpt-6-luna',
  reasoningEffort: 'medium',
};

export const INITIAL_CONSTITUTION: ConstitutionalPolicy = {
  version: CONSTITUTION_VERSION,
  canonicalLawModel: DEFAULT_LAW_MODEL,
  canonicalBallotModel: resolveCanonicalBallotModel(DEFAULT_LAW_MODEL),
  canonicalEmbeddingModel: process.env.POLITY_EMBEDDING_MODEL?.trim() || 'text-embedding-3-small',
  willSliceMinHits: 20,
  maxWillSliceCallsPerCycle: 2,
  governanceCycleIntervalMs: Number(process.env.POLITY_GOVERNANCE_INTERVAL_MS) || 6 * 60 * 60 * 1000,
  maxCitizenContextChars: 2000,
  ordinaryPostVetoWindowMs: 72 * 60 * 60 * 1000,
  restrictedPreVetoWindowMs: 24 * 60 * 60 * 1000,
  constitutionalApprovalWindowMs: 24 * 60 * 60 * 1000,
  circuitBreakerThreshold: 5,
  circuitBreakerCooldownMs: 5 * 60 * 1000,
  defaultEventTimeoutMs: 5_000,
  constitutionalProtectedPaths: [
    'constitution/',
    'package.json',
    'package-lock.json',
    'tsconfig.json',
    'worker/tsconfig.json',
  ],
  forbiddenPatchPrefixes: [
    'host/',
    '.git/',
    '.env',
    'worker/wrangler.jsonc',
    'worker/.dev.vars',
  ],
};
