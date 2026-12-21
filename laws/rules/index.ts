import type { LawModule } from '../../constitution/types.js';

/**
 * Genesis Behavioral Rules Registry (`laws/rules/*`).
 *
 * At Genesis, this list starts intentionally EMPTY (zero pre-baked rules).
 * When citizen context slots `{C(u)}` and full public logs demonstrate a genuine need
 * for a behavioral rule, Parliament drafts and proposes a Code-as-Statute module under
 * `laws/rules/<slug>/index.ts` and registers it here (subject to Tier 2: 24h Observer pre-veto).
 */
export function createRuleLawModules(): LawModule[] {
  return [];
}
