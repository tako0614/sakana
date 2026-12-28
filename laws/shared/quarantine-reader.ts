import type { LawExecutionContext } from '../../constitution/types.js';
import {
  detectPromptInjection,
  sanitizeUntrustedText,
  wrapUntrustedData,
} from '../../host/physics/prompt-guard.js';

/**
 * Filter untrusted material before giving it to an editing agent. Keep stable
 * contributor labels and original positions so omissions can be distinguished
 * from pagination, without exposing member IDs.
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
  readonly offset: number;
  readonly returned: number;
  readonly omitted: number;
  readonly nextOffset: number | null;
  readonly hasMore: boolean;
  readonly entries: ReadonlyArray<{ readonly contributor: string; readonly meta?: string; readonly text: string }>;
}

interface ReadOptions {
  readonly ctx: LawExecutionContext | null;
  readonly guildId: string;
  readonly label: string;
  readonly topicHint?: string;
  readonly items: readonly UntrustedTextItem[];
  readonly maxOutputChars?: number;
  readonly offset?: number;
  readonly limit?: number;
  readonly textOffset?: number;
  readonly textLimit?: number;
}

export async function quarantineReadUntrustedItems(options: ReadOptions): Promise<string> {
  return (await readQuarantinedPage(options)).block;
}

export async function readQuarantinedPage(options: ReadOptions) {
  const { ctx, guildId, label, items } = options;
  const maxChars = Math.max(1000, options.maxOutputChars ?? 6000);
  const offset = Math.max(0, Math.floor(options.offset ?? 0));
  const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 50)));
  const textOffset = Math.max(0, Math.floor(options.textOffset ?? 0));
  const textLimit = Math.max(80, Math.min(4000, Math.floor(options.textLimit ?? 900)));

  const cleanItems: Array<UntrustedTextItem & { sourceIndex: number }> = [];
  const blockedPatterns = new Set<string>();
  let blockedCount = 0;

  for (const [sourceIndex, item] of items.entries()) {
    const text = String(item.text ?? '').trim();
    if (!text) continue;
    const analysis = detectPromptInjection(text);
    if (analysis.flagged) {
      blockedCount += 1;
      for (const p of analysis.matchedPatterns) blockedPatterns.add(p);
      continue;
    }
    cleanItems.push({
      sourceIndex,
      sourceId: String(item.sourceId || 'anon'),
      text: sanitizeUntrustedText(text, Infinity),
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
    let end = Math.min(it.text.length, textOffset + textLimit);
    if (end < it.text.length && /[\uD800-\uDBFF]/.test(it.text[end - 1]!)) end--;
    const text = it.text.slice(textOffset, end);
    return {
      contributor: tag,
      sourceIndex: it.sourceIndex,
      ...(it.meta ? { meta: it.meta } : {}),
      text,
      textOffset,
      textLength: it.text.length,
      textRemaining: Math.max(0, it.text.length - textOffset - text.length),
      nextTextOffset: textOffset + text.length < it.text.length ? textOffset + text.length : null,
    };
  });

  const base = {
    label,
    totalItems: items.length,
    uniqueContributors: contributorIdx.size,
    blockedInjectionItems: blockedCount,
    offset,
  };
  const pageEnd = Math.min(items.length, offset + limit);
  const wanted = normalizedClean
    .filter((entry) => entry.sourceIndex >= offset && entry.sourceIndex < pageEnd)
    .map((entry) => ({ ...entry, itemIndex: entry.sourceIndex }));
  const entries: typeof wanted = [];
  let nextOffset: number | null = pageEnd < items.length ? pageEnd : null;
  const fits = (candidate: typeof wanted, cursor: number | null): boolean => {
    const payload = {
      ...base,
      returned: candidate.length,
      omitted: normalizedClean.filter((entry) => entry.sourceIndex >= (cursor ?? items.length)).length,
      nextOffset: cursor,
      hasMore: cursor !== null,
      textOffset,
      entries: candidate,
    };
    return JSON.stringify(payload).length <= maxChars - 300;
  };
  for (const entry of wanted) {
    // Even a page of heavily escaped text must return a usable continuation.
    if (!entries.length) {
      while (entry.text.length > 2 && !fits([entry], nextOffset)) {
        let end = Math.ceil(entry.text.length / 2);
        if (/[\uD800-\uDBFF]/.test(entry.text[end - 1]!)) end--;
        entry.text = entry.text.slice(0, end);
        entry.nextTextOffset = textOffset + entry.text.length;
        entry.textRemaining = entry.textLength - entry.nextTextOffset;
      }
    }
    if (entries.length && !fits([...entries, entry], nextOffset)) {
      nextOffset = entry.sourceIndex;
      break;
    }
    entries.push(entry);
  }
  const omitted = normalizedClean.filter((entry) => entry.sourceIndex >= (nextOffset ?? items.length)).length;
  const payload = {
    ...base,
    returned: entries.length,
    omitted,
    nextOffset,
    hasMore: nextOffset !== null,
    textOffset,
    entries,
    ...(items.length === 0 ? { note: '対象データなし' } : {}),
  };
  const tag = label === 'CITIZEN_CONTEXTS' ? `${label}_${offset}_${offset + entries.length}` : label;
  const block = wrapUntrustedData(`FILTERED_${tag}`, JSON.stringify(payload), Infinity).block;
  return { block, returned: entries.length, nextOffset, hasMore: nextOffset !== null };
}
