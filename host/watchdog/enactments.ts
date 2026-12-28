import type { EnactmentRecord, WatchdogSlotState } from '../physics/types.js';

/** A legacy state contains only the active slot and a bounded rollback stack.
 * Do not turn its ordinary Git ancestry into fictitious enactments. */
export function readEnactmentHistory(state: WatchdogSlotState | null): readonly EnactmentRecord[] {
  if (!state) return [];
  if (state.enactmentHistory !== undefined) {
    const history = state.enactmentHistory;
    if (!Array.isArray(history) || !history.length) throw new Error('Empty enactment ledger');
    for (const [index, record] of history.entries()) {
      if (record.sequence !== index + 1 || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(record.commit)) {
        throw new Error('Invalid enactment ledger sequence or commit');
      }
      if (record.atMs !== null && (!Number.isSafeInteger(record.atMs) || record.atMs < 0 || record.atMs > 8640000000000000)) {
        throw new Error('Invalid enactment recording time');
      }
      if (record.effectiveAtMs !== null && (!Number.isSafeInteger(record.effectiveAtMs) || record.effectiveAtMs < 0)) {
        throw new Error('Invalid enactment effective time');
      }
      if (index === 0 && record.kind !== 'genesis' && record.kind !== 'legacy_snapshot') {
        throw new Error('Enactment ledger has no genesis or legacy boundary');
      }
      if (index === 0 && record.kind === 'genesis' && (record.atMs === null || record.previousCommit !== null)) {
        throw new Error('Invalid Genesis enactment record');
      }
      if (index > 0) {
        const previous = history[index - 1]!;
        if (record.kind === 'genesis' || record.kind === 'legacy_snapshot' ||
            record.previousCommit !== previous.commit || !Number.isSafeInteger(record.atMs) || record.atMs! < 0 ||
            (previous.atMs !== null && record.atMs! <= previous.atMs)) {
          throw new Error('Invalid enactment ledger transition');
        }
      }
    }
    if (history.length > 0 && history.at(-1)?.commit !== state.activeCommit) {
      throw new Error('Enactment ledger does not match active commit');
    }
    return history;
  }
  if (!state.activeCommit) return [];
  return [{
    sequence: 1,
    kind: 'legacy_snapshot',
    atMs: null,
    effectiveAtMs: null,
    commit: state.activeCommit,
    previousCommit: state.previousCommit ?? null,
    version: state.activeVersion ?? null,
    reasonType: 'unknown',
    reason: 'Imported from a state created before the enactment ledger; earlier enactment events are unknown.',
    ...(state.activeProposalId ? { proposalId: state.activeProposalId } : {}),
    knownPriorCommits: [...new Set([state.previousCommit, ...(state.commitHistory ?? [])].filter((v): v is string => Boolean(v)))],
  }];
}

export function appendEnactment(
  state: WatchdogSlotState | null,
  event: Omit<EnactmentRecord, 'sequence' | 'atMs'>,
  recordedAtMs = Date.now(),
): readonly EnactmentRecord[] {
  const prior = readEnactmentHistory(state);
  const last = prior.at(-1);
  if (!state && event.kind !== 'genesis') throw new Error('Enactment ledger must begin at Genesis');
  if (!Number.isSafeInteger(recordedAtMs) || recordedAtMs < 0) throw new Error('Invalid enactment recording time');
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(event.commit)) throw new Error('Invalid enactment commit');
  if (event.previousCommit !== null && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(event.previousCommit)) {
    throw new Error('Invalid previous enactment commit');
  }
  if (last && event.previousCommit !== state?.activeCommit) throw new Error('Enactment does not follow active commit');
  if (event.kind === 'enact' && event.commit === event.previousCommit) throw new Error('Duplicate enactment commit');
  const sequence = (last?.sequence ?? 0) + 1;
  if (!Number.isSafeInteger(sequence)) throw new Error('Enactment sequence exhausted');
  // atMs is the durable recording time. effectiveAtMs is the legal event time.
  const atMs = Math.max(recordedAtMs, (last?.atMs ?? -1) + 1);
  if (!Number.isSafeInteger(atMs)) throw new Error('Enactment recording time exhausted');
  return [...prior, { ...event, sequence, atMs }];
}

export function enactmentRecordForCommit(state: WatchdogSlotState, commit: string, proposalId?: string): EnactmentRecord | undefined {
  return [...readEnactmentHistory(state)].reverse().find(record => record.kind === 'enact' &&
    record.commit === commit && (!proposalId || record.proposalId === proposalId));
}
