import { createHash } from 'node:crypto';

export interface AuditBlockInput {
  readonly createdAtMs: number;
  readonly eventType: string;
  readonly guildId: string | null;
  readonly oldCommit: string | null;
  readonly newCommit: string | null;
  readonly payload: Record<string, unknown>;
  readonly prevHash: string;
}

export interface AuditBlock extends AuditBlockInput {
  readonly seq: number;
  readonly entryHash: string;
}

export const GENESIS_AUDIT_HASH = '0'.repeat(64);

function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalStringify(v)).join(',')}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(rec[k])}`).join(',')}}`;
}

export function computeAuditHash(input: AuditBlockInput): string {
  const preimage = canonicalStringify({
    createdAtMs: input.createdAtMs,
    eventType: input.eventType,
    guildId: input.guildId,
    oldCommit: input.oldCommit,
    newCommit: input.newCommit,
    payload: input.payload,
    prevHash: input.prevHash,
  });
  return createHash('sha256').update(preimage).digest('hex');
}

export function verifyAuditChain(blocks: readonly AuditBlock[]): { ok: boolean; brokenAtSeq?: number; reason?: string } {
  let expectedPrev = GENESIS_AUDIT_HASH;
  for (const block of blocks) {
    if (block.prevHash !== expectedPrev) {
      return {
        ok: false,
        brokenAtSeq: block.seq,
        reason: `Chain break at seq=${block.seq}: prevHash mismatch`,
      };
    }
    const recomputed = computeAuditHash(block);
    if (recomputed !== block.entryHash) {
      return {
        ok: false,
        brokenAtSeq: block.seq,
        reason: `Tampered payload at seq=${block.seq}: entryHash mismatch`,
      };
    }
    expectedPrev = block.entryHash;
  }
  return { ok: true };
}
