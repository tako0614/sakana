import type { WatchdogIpcClient } from '../watchdog/ipc.js';
import { signHumanAction, verifyHumanAction } from './signing.js';
import type { PolityStorage } from './storage.js';
import type { HumanActionPayload, SignedHumanAction } from './types.js';

export interface CloudflareBridgeConfig {
  readonly baseUrl: string;
  readonly apiToken: string;
  /** Optional in OS-isolated mode where Watchdog IPC owns signing.key exclusively. */
  readonly signingKey?: string | null;
  readonly ipcClient?: WatchdogIpcClient | null;
  readonly storage: PolityStorage;
}

export class CloudflarePhysicsBridge {
  readonly baseUrl: string;
  private readonly apiToken: string;
  private readonly signingKey: string | null;
  private readonly ipcClient: WatchdogIpcClient | null;
  private readonly storage: PolityStorage;
  private readonly pendingPushes = new Set<Promise<unknown>>();

  constructor(config: CloudflareBridgeConfig) {
    this.baseUrl = config.baseUrl.replace(/\/$/, '');
    this.apiToken = config.apiToken;
    this.signingKey = config.signingKey ?? null;
    this.ipcClient = config.ipcClient ?? null;
    this.storage = config.storage;
  }

  isConfigured(): boolean {
    return Boolean(this.baseUrl && this.apiToken);
  }

  /**
   * Awaits all currently in-flight `pushJson` calls (bounded by `timeoutMs`) so graceful
   * Watchdog SIGTERM shutdowns never drop audit/proposal/cycle syncs mid-flight.
   */
  async flush(timeoutMs = 5_000): Promise<void> {
    if (this.pendingPushes.size === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled([...this.pendingPushes]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.max(100, timeoutMs));
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  pushJson(path: string, payload: unknown, timeoutMs = 15_000): Promise<{ ok: boolean; status: number; text: string }> {
    const task = this.pushJsonInner(path, payload, timeoutMs);
    this.pendingPushes.add(task);
    void task.finally(() => {
      this.pendingPushes.delete(task);
    });
    return task;
  }

  private async pushJsonInner(path: string, payload: unknown, timeoutMs: number): Promise<{ ok: boolean; status: number; text: string }> {
    if (!this.isConfigured()) {
      return { ok: false, status: 0, text: 'Cloudflare portal API not configured' };
    }
    let lastStatus = 0;
    let lastText = '';
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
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
        if (res.ok) return { ok: true, status: res.status, text };
        lastStatus = res.status;
        lastText = text;
        if (res.status < 500 && res.status !== 429) break;
      } catch (err) {
        lastText = err instanceof Error ? err.message : String(err);
      }
      await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
    }
    return { ok: false, status: lastStatus, text: lastText };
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
      if (this.ipcClient) {
        try {
          const verifiedAction = await this.ipcClient.call<SignedHumanAction>('verify_web_action', { action: candidate });
          verified.push(verifiedAction);
        } catch {
          // Invalid signature rejected by privileged Watchdog.
        }
      } else if (this.signingKey && verifyHumanAction(candidate, this.signingKey)) {
        this.storage.appendSignedHumanAction(candidate);
        verified.push(candidate);
      }
    }
    return verified;
  }

  recordVerifiedWebAction(payload: Omit<HumanActionPayload, 'source'>): SignedHumanAction {
    if (!this.signingKey) {
      throw new Error('Direct signing unavailable in OS-isolated mode; use Watchdog IPC');
    }
    const signed = signHumanAction({ ...payload, source: 'web_oauth' }, this.signingKey);
    this.storage.appendSignedHumanAction(signed);
    return signed;
  }
}
