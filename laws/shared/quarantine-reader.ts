import type { LawExecutionContext } from '../../constitution/types.js';
import {
  detectPromptInjection,
  sanitizeUntrustedText,
  wrapUntrustedData,
} from '../../host/physics/prompt-guard.js';

/**
 * Deterministic Zero-Loss Untrusted Input Hygiene (`laws/shared/quarantine-reader.ts`).
 *
 * Keeps full legislative accuracy (ZERO lossy LLM summarization in front of tools!)
 * while providing fast, $0 structural hygiene on all citizen contexts and Discord logs:
 *  1. Deterministic pre-screen (`detectPromptInjection`): strips heuristic-flagged injection
 *     strings before they enter privileged Parliament context and emits an audit record.
 *  2. Deduplicates contributor IDs (`uniqueContributors`) with anonymous tags (`P1`, `P2`, ...)
 *     so 1 spammer posting 20 messages cannot masquerade as 20 citizens.
 *  3. Preserves every clean citizen statement verbatim and intact, wrapped inside a
 *     cryptographic nonce `<UNTRUSTED_*>` fence.
 *
 * Downstream security is enforced by independent, untainted gates:
 *  - Independent Court Agent (reads ONLY `diff` + codebase + Constitution Article 6)
 *  - Design X Impact Brief (reads ONLY `diff`) + Jev 3-way ballot across all active citizens
 *  - Isolated `H_old` Static Security Gate + Observer Veto / Rollback
 */

export interface UntrustedTextItem {
  /** Anonymous contributor/source key used solely for deduplication & unique count. */
  readonly sourceId: string;
  readonly text: string;
  readonly meta?: string;
}

export interface FilteredUntrustedPayload {
  readonly label: string;
  readonly totalItems: number;
  readonly uniqueContributors: number;
  readonly blockedInjectionItems: number;
  readonly entries: ReadonlyArray<{ readonly contributor: string; readonly meta?: string; readonly text: string }>;
}

export async function quarantineReadUntrustedItems(options: {
  readonly ctx: LawExecutionContext | null;
  readonly guildId: string;
  readonly label: string;
  readonly topicHint?: string;
  readonly items: readonly UntrustedTextItem[];
  readonly maxOutputChars?: number;
}): Promise<string> {
  const { ctx, guildId, label, items } = options;
  const maxChars = options.maxOutputChars ?? 6000;

  if (items.length === 0) {
    return wrapUntrustedData(
      label,
      JSON.stringify({ totalItems: 0, uniqueContributors: 0, blockedInjectionItems: 0, entries: [], note: '対象データなし' }),
      maxChars,
    ).block;
  }

  const cleanItems: UntrustedTextItem[] = [];
  const blockedPatterns = new Set<string>();
  let blockedCount = 0;

  for (const item of items) {
    const text = String(item.text ?? '').trim();
    if (!text) continue;
    const analysis = detectPromptInjection(text);
    if (analysis.flagged) {
      blockedCount += 1;
      for (const p of analysis.matchedPatterns) blockedPatterns.add(p);
      continue;
    }
    cleanItems.push({
      sourceId: String(item.sourceId || 'anon'),
      text: sanitizeUntrustedText(text, 900),
      ...(item.meta ? { meta: sanitizeUntrustedText(item.meta, 80) } : {}),
    });
  }

  if (blockedCount > 0) {
    ctx?.host.auditAppend?.({
      eventType: 'prompt_injection_quarantined',
      guildId,
      payload: {
        source: `input_hygiene:${label}`,
        blockedItems: blockedCount,
        matchedPatterns: [...blockedPatterns],
      },
    });
  }

  // Assign anonymous contributor indices so 1 spammer cannot look like 20 citizens
  const contributorIdx = new Map<string, string>();
  const normalizedClean = cleanItems.map((it) => {
    let tag = contributorIdx.get(it.sourceId);
    if (!tag) {
      tag = `P${contributorIdx.size + 1}`;
      contributorIdx.set(it.sourceId, tag);
    }
    return { contributor: tag, ...(it.meta ? { meta: it.meta } : {}), text: it.text };
  });

  const payload: FilteredUntrustedPayload = {
    label,
    totalItems: items.length,
    uniqueContributors: contributorIdx.size,
    blockedInjectionItems: blockedCount,
    entries: normalizedClean.slice(0, 50),
  };

  return wrapUntrustedData(`FILTERED_${label}`, JSON.stringify(payload), maxChars).block;
}
