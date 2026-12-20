import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { HumanActionPayload, SignedHumanAction } from './types.js';

/**
 * Canonical deterministic JSON serialization (sorted keys) so HMAC signatures
 * never break due to object key ordering differences across processes.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
}

export function payloadForSigning(action: HumanActionPayload): string {
  return canonicalJson({
    actionId: action.actionId,
    kind: action.kind,
    guildId: action.guildId,
    actorUserId: action.actorUserId,
    actorRoleIds: [...action.actorRoleIds].sort(),
    targetId: action.targetId,
    source: action.source,
    timestampMs: action.timestampMs,
    data: action.data,
  });
}

export function signHumanAction(payload: HumanActionPayload, signingKey: string): SignedHumanAction {
  if (!signingKey || signingKey.length < 16) {
    throw new Error('Physical signing key must be at least 16 characters');
  }
  const mac = createHmac('sha256', signingKey)
    .update(payloadForSigning(payload))
    .digest('hex');
  return { ...payload, signature: mac };
}

export function verifyHumanAction(action: SignedHumanAction, signingKey: string): boolean {
  if (!signingKey || !action || typeof action.signature !== 'string' || !/^[0-9a-f]{64}$/.test(action.signature)) {
    return false;
  }
  const expectedHex = createHmac('sha256', signingKey)
    .update(payloadForSigning(action))
    .digest('hex');
  const actual = Buffer.from(action.signature, 'hex');
  const expected = Buffer.from(expectedHex, 'hex');
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

/**
 * Loads or initializes the host-only physical signing key.
 * In production, this file is owned by the host/watchdog user with mode 0600
 * so untrusted law modules cannot read or forge signatures.
 */
export function loadOrCreateSigningKey(options: { envKey?: string; keyFilePath?: string } = {}): string {
  const fromEnv = options.envKey?.trim() || process.env.POLITY_SIGNING_KEY?.trim();
  if (fromEnv && fromEnv.length >= 16) {
    return fromEnv;
  }
  const keyPath = options.keyFilePath || process.env.POLITY_SIGNING_KEY_PATH;
  if (keyPath) {
    if (existsSync(keyPath)) {
      const stored = readFileSync(keyPath, 'utf8').trim();
      if (stored.length < 16) {
        throw new Error(`Invalid signing key at ${keyPath}`);
      }
      return stored;
    }
    mkdirSync(dirname(keyPath), { recursive: true, mode: 0o700 });
    const generated = randomBytes(32).toString('hex');
    writeFileSync(keyPath, `${generated}\n`, { mode: 0o600 });
    try {
      chmodSync(keyPath, 0o600);
    } catch {
      // Ignore on filesystems without POSIX chmod support.
    }
    return generated;
  }
  // Ephemeral fallback strictly for local dev/tests when no path/env is configured.
  return randomBytes(32).toString('hex');
}
