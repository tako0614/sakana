import type { WatchdogIpcTransport } from '../watchdog/ipc.js';
import type { SignedHumanAction } from './types.js';

export interface WebActionPosition {
  readonly timestampMs: number;
  readonly actionId: string;
}

export interface WebActionPage {
  readonly actions: SignedHumanAction[];
  readonly rawCount: number;
  readonly minRetryableFailureTs: number | null;
  readonly next?: WebActionPosition;
  readonly unavailable?: boolean;
}

export interface CloudflareBridgeConfig {
  readonly baseUrl: string;
  readonly apiToken: string;
  /** Single privileged verification path: ALL incoming Web actions verify through Watchdog IPC. */
  readonly ipcClient?: WatchdogIpcTransport | null;
}

export class CloudflarePhysicsBridge {
  readonly baseUrl: string;
  private readonly apiToken: string;
  private readonly ipcClient: WatchdogIpcTransport | null;
  private readonly pendingPushes = new Set<Promise<unknown>>();

  constructor(config: CloudflareBridgeConfig) {
    this.baseUrl = config.baseUrl.replace(/\/$/, '');
    this.apiToken = config.apiToken;
    this.ipcClient = config.ipcClient ?? null;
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
    const res = await this.pullPendingWebActionsWithFailures(guildId, sinceMs, timeoutMs);
    return res.actions;
  }

  /**
   * Pulls pending Web actions from D1 and verifies every unseen action through Watchdog IPC
   * (`verify_web_action`), which checks HMAC + live Discord REST roles + writes Watchdog's 0600 store.
   * Fail-closed when `ipcClient` is unavailable.
   */
  async pullPendingWebActionsWithFailures(
    guildId: string,
    sinceMs = 0,
    timeoutMs = 15_000,
    alreadyProcessed?: (actionId: string) => boolean,
    after?: WebActionPosition,
  ): Promise<WebActionPage> {
    if (!this.isConfigured() || !this.ipcClient) {
      return { actions: [], rawCount: 0, minRetryableFailureTs: null, unavailable: true };
    }
    const url = `${this.baseUrl}/api/polity/actions?guildId=${encodeURIComponent(guildId)}&since=${sinceMs}`;
    const continuation = after ? `&afterTs=${after.timestampMs}&afterId=${encodeURIComponent(after.actionId)}` : '';
    const res = await fetch(url + continuation, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { authorization: `Bearer ${this.apiToken}` },
    });
    if (!res.ok) return { actions: [], rawCount: 0, minRetryableFailureTs: null, unavailable: true };
    const data = (await res.json().catch(() => null)) as { actions?: unknown[] } | null;
    if (!data || !Array.isArray(data.actions)) return { actions: [], rawCount: 0, minRetryableFailureTs: null, unavailable: true };

    const verified: SignedHumanAction[] = [];
    let minRetryableFailureTs: number | null = null;

    for (const raw of data.actions) {
      if (!raw || typeof raw !== 'object') continue;
      const candidate = raw as SignedHumanAction;
      if (candidate.guildId !== guildId || typeof candidate.actionId !== 'string') continue;
      // Watchdog re-signs observer votes under a suffixed ID. A hit only suppresses
      // delivery, it never authorizes an unverified payload.
      if (alreadyProcessed?.(candidate.actionId) || alreadyProcessed?.(`${candidate.actionId}:verified`)) continue;
      try {
        const verifiedAction = await this.ipcClient.call<SignedHumanAction>('verify_web_action', { action: candidate });
        verified.push(verifiedAction);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!/Invalid HMAC/i.test(msg) && typeof candidate.timestampMs === 'number' && Number.isFinite(candidate.timestampMs)) {
          minRetryableFailureTs =
            minRetryableFailureTs === null ? candidate.timestampMs : Math.min(minRetryableFailureTs, candidate.timestampMs);
        }
      }
    }
    const last = data.actions.at(-1) as WebActionPosition | undefined;
    const next = data.actions.length === 200 && last && Number.isSafeInteger(last.timestampMs) && typeof last.actionId === 'string'
      ? { timestampMs: last.timestampMs, actionId: last.actionId }
      : undefined;
    return { actions: verified, rawCount: data.actions.length, minRetryableFailureTs, next };
  }
}
