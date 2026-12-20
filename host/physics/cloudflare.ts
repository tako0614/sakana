import { signHumanAction, verifyHumanAction } from './signing.js';
import type { PolityStorage } from './storage.js';
import type { HumanActionPayload, SignedHumanAction } from './types.js';

export interface CloudflareBridgeConfig {
  readonly baseUrl: string;
  readonly apiToken: string;
  readonly signingKey: string;
  readonly storage: PolityStorage;
}

export class CloudflarePhysicsBridge {
  readonly baseUrl: string;
  private readonly apiToken: string;
  private readonly signingKey: string;
  private readonly storage: PolityStorage;

  constructor(config: CloudflareBridgeConfig) {
    this.baseUrl = config.baseUrl.replace(/\/$/, '');
    this.apiToken = config.apiToken;
    this.signingKey = config.signingKey;
    this.storage = config.storage;
  }

  isConfigured(): boolean {
    return Boolean(this.baseUrl && this.apiToken);
  }

  async pushJson(path: string, payload: unknown, timeoutMs = 15_000): Promise<{ ok: boolean; status: number; text: string }> {
    if (!this.isConfigured()) {
      return { ok: false, status: 0, text: 'Cloudflare portal API not configured' };
    }
    const res = await fetch(`${this.baseUrl}${path}`, {
      method: 'PUT',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.apiToken}`,
      },
      body: JSON.stringify(payload),
    });
    const text = await res.text().catch(() => '');
    return { ok: res.ok, status: res.status, text };
  }

  async pullPendingWebActions(guildId: string, sinceMs = 0, timeoutMs = 15_000): Promise<SignedHumanAction[]> {
    if (!this.isConfigured()) return [];
    const url = `${this.baseUrl}/api/polity/actions?guildId=${encodeURIComponent(guildId)}&since=${sinceMs}`;
    const res = await fetch(url, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { authorization: `Bearer ${this.apiToken}` },
    });
    if (!res.ok) return [];
    const data = (await res.json().catch(() => null)) as { actions?: unknown[] } | null;
    if (!data || !Array.isArray(data.actions)) return [];

    const verified: SignedHumanAction[] = [];
    for (const raw of data.actions) {
      if (!raw || typeof raw !== 'object') continue;
      const candidate = raw as SignedHumanAction;
      if (verifyHumanAction(candidate, this.signingKey)) {
        this.storage.appendSignedHumanAction(candidate);
        verified.push(candidate);
      }
    }
    return verified;
  }

  /**
   * Used when the host accepts a verified Web OAuth action directly and seals it
   * into the physical human-action ledger.
   */
  recordVerifiedWebAction(payload: Omit<HumanActionPayload, 'source'>): SignedHumanAction {
    const signed = signHumanAction({ ...payload, source: 'web_oauth' }, this.signingKey);
    this.storage.appendSignedHumanAction(signed);
    return signed;
  }
}
