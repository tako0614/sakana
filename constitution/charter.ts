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
export const CONSTITUTION_VERSION = '3.0.0-autonomous-polity';

export interface ConstitutionalPolicy {
  readonly version: string;

  /**
   * Law = Deterministic Code x Single Canonical AI Weight `W`.
   * Legal organs (parliament, court, chronicle, citizen-slot evaluation)
   * MUST use this single declared weight; never mix heterogeneous models
   * inside one legal decision. Updatable via Tier 3 Constitutional Amendment.
   */
  readonly canonicalLawModel: CanonicalModelSpec;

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

export const INITIAL_CONSTITUTION: ConstitutionalPolicy = {
  version: CONSTITUTION_VERSION,
  canonicalLawModel: {
    provider: 'openai',
    model: process.env.POLITY_CANONICAL_MODEL?.trim() || 'gpt-6-luna',
    reasoningEffort: 'medium',
  },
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
  ],
  forbiddenPatchPrefixes: [
    'host/',
    '.git/',
  ],
};
