import { fileURLToPath } from 'node:url';
import { resolveGrantedCapabilities } from './capabilities.js';
import { INITIAL_CONSTITUTION, type ConstitutionalPolicy } from './charter.js';
import type {
  CapabilityPermission,
  HostRuntimeBridge,
  LawCommandSpec,
  LawExecutionContext,
  LawModule,
  LawModuleManifest,
  LawServiceRegistry,
  RuntimeEvent,
} from './types.js';

export interface MountedSubPolity {
  readonly grant: { readonly subPolityId: string; readonly title: string; readonly scopeGuildId: string };
  readonly runtime: ConstitutionalRuntime;
  dispatchScopedEvent(event: RuntimeEvent): Promise<boolean>;
}

interface ModuleCircuitState {
  consecutiveFailures: number;
  trippedUntilMs: number;
  lastError: string | null;
}

export interface RuntimeStatusSnapshot {
  readonly constitutionVersion: string;
  readonly activeCommit: string;
  readonly loadedDomains: readonly string[];
  readonly trippedDomains: readonly { readonly domain: string; readonly lastError: string | null; readonly trippedUntilMs: number }[];
  readonly commandNames: readonly string[];
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  if (timeoutMs <= 0 || !Number.isFinite(timeoutMs)) return promise;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Timeout (${timeoutMs}ms) in ${label}`)), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Executable Constitutional Runtime.
 * - Enforces capability grants from `constitution/capabilities.ts`.
 * - Dispatches `onReconcile`, `onEvent`, `onSchedule`, and slash commands across all loaded Law Modules.
 * - Isolates per-module failures with timeout + circuit breaker so no buggy Law Module can crash society.
 */
export class ConstitutionalRuntime {
  readonly policy: ConstitutionalPolicy;
  readonly host: HostRuntimeBridge;
  private readonly modules: readonly LawModule[];
  private readonly grantedByDomain = new Map<string, ReadonlySet<CapabilityPermission>>();
  private readonly apiByDomain = new Map<string, unknown>();
  private readonly circuits = new Map<string, ModuleCircuitState>();
  private readonly commands = new Map<string, { readonly domain: string; readonly spec: LawCommandSpec }>();
  private readonly subPolities: MountedSubPolity[] = [];
  private readonly timers: ReturnType<typeof setInterval>[] = [];
  private readonly nowFn: () => number;

  constructor(options: {
    readonly modules: readonly LawModule[];
    readonly host: HostRuntimeBridge;
    readonly policy?: ConstitutionalPolicy;
    readonly now?: () => number;
  }) {
    this.policy = options.policy ?? INITIAL_CONSTITUTION;
    this.host = options.host;
    this.nowFn = options.now ?? (() => Date.now());
    this.modules = this.validateAndRegister(options.modules);
  }

  private validateAndRegister(modules: readonly LawModule[]): readonly LawModule[] {
    const seen = new Set<string>();
    for (const mod of modules) {
      const domain = mod.manifest.domain;
      if (seen.has(domain)) {
        throw new Error(`Duplicate law domain registered: ${domain}`);
      }
      seen.add(domain);
      const granted = resolveGrantedCapabilities(mod.manifest);
      this.grantedByDomain.set(domain, granted);
      if (mod.api !== undefined) {
        this.apiByDomain.set(domain, mod.api);
      }
      this.circuits.set(domain, { consecutiveFailures: 0, trippedUntilMs: 0, lastError: null });

      for (const cmd of mod.commands ?? []) {
        if (this.commands.has(cmd.name)) {
          throw new Error(`Duplicate slash command "/${cmd.name}" registered by ${domain}`);
        }
        if (!granted.has('discord.commands')) {
          throw new Error(`Domain "${domain}" registered command "/${cmd.name}" without discord.commands capability`);
        }
        this.commands.set(cmd.name, { domain, spec: cmd });
      }
    }

    for (const mod of modules) {
      for (const dep of mod.manifest.dependsOn ?? []) {
        if (!seen.has(dep)) {
          throw new Error(`Law "${mod.manifest.domain}" depends on missing law domain "${dep}"`);
        }
      }
    }
    return modules;
  }

  private readonly services: LawServiceRegistry = {
    get: <T = unknown>(domain: string): T | undefined => this.apiByDomain.get(domain) as T | undefined,
    listDomains: (): readonly string[] => [...this.apiByDomain.keys()],
  };

  private createContext(domain: string): LawExecutionContext {
    const capabilities = this.grantedByDomain.get(domain) ?? new Set<CapabilityPermission>();
    return {
      domain,
      capabilities,
      services: this.services,
      host: this.host,
      now: this.nowFn,
      log: (level, message, meta) => {
        const suffix = meta ? ` ${JSON.stringify(meta)}` : '';
        const line = `[law:${domain}] ${message}${suffix}`;
        if (level === 'error') console.error(line);
        else if (level === 'warn') console.warn(line);
        else console.log(line);
      },
    };
  }

  private isTripped(domain: string): boolean {
    const state = this.circuits.get(domain);
    if (!state) return false;
    return state.trippedUntilMs > this.nowFn();
  }

  private recordSuccess(domain: string): void {
    const state = this.circuits.get(domain);
    if (!state) return;
    state.consecutiveFailures = 0;
    state.trippedUntilMs = 0;
    state.lastError = null;
  }

  private recordFailure(domain: string, error: unknown): void {
    const state = this.circuits.get(domain);
    if (!state) return;
    const message = error instanceof Error ? error.message : String(error);
    state.consecutiveFailures += 1;
    state.lastError = message;
    console.error(`[constitution:runtime] Law "${domain}" failed (${state.consecutiveFailures}/${this.policy.circuitBreakerThreshold}): ${message}`);
    if (state.consecutiveFailures >= this.policy.circuitBreakerThreshold) {
      state.trippedUntilMs = this.nowFn() + this.policy.circuitBreakerCooldownMs;
      this.host.auditAppend?.({
        eventType: 'law_circuit_tripped',
        payload: { domain, failures: state.consecutiveFailures, lastError: message, trippedUntilMs: state.trippedUntilMs },
      });
    }
  }

  getCommandJsonList(): Record<string, unknown>[] {
    return [...this.commands.values()].map((entry) => entry.spec.dataJson);
  }

  getService<T = unknown>(domain: string): T | undefined {
    return this.services.get<T>(domain);
  }

  listManifests(): readonly LawModuleManifest[] {
    return this.modules.map((m) => m.manifest);
  }

  mountSubPolity(sub: MountedSubPolity): void {
    if (this.subPolities.some((s) => s.grant.subPolityId === sub.grant.subPolityId)) {
      throw new Error(`Duplicate sub-polity mounted: ${sub.grant.subPolityId}`);
    }
    this.subPolities.push(sub);
  }

  listSubPolities(): readonly MountedSubPolity[] {
    return this.subPolities;
  }

  getStatus(): RuntimeStatusSnapshot {
    const now = this.nowFn();
    const tripped: { domain: string; lastError: string | null; trippedUntilMs: number }[] = [];
    for (const [domain, state] of this.circuits.entries()) {
      if (state.trippedUntilMs > now) {
        tripped.push({ domain, lastError: state.lastError, trippedUntilMs: state.trippedUntilMs });
      }
    }
    return {
      constitutionVersion: this.policy.version,
      activeCommit: this.host.activeCommit,
      loadedDomains: this.modules.map((m) => m.manifest.domain),
      trippedDomains: tripped,
      commandNames: [...this.commands.keys()].sort(),
    };
  }

  async reconcileAll(): Promise<void> {
    for (const mod of this.modules) {
      if (!mod.onReconcile) continue;
      const domain = mod.manifest.domain;
      try {
        await withTimeout(
          Promise.resolve(mod.onReconcile(this.createContext(domain))),
          30_000,
          `${domain}.onReconcile`,
        );
        this.recordSuccess(domain);
      } catch (error) {
        this.recordFailure(domain, error);
      }
    }
    for (const sub of this.subPolities) {
      await sub.runtime.reconcileAll();
    }
  }

  async dispatchEvent(event: RuntimeEvent): Promise<void> {
    if (event.type === 'interaction' && (event.kind === 'command' || event.kind === 'autocomplete')) {
      const cmdName = String(event.nameOrId ?? '');
      const registered = this.commands.get(cmdName);
      if (registered && !this.isTripped(registered.domain)) {
        const ctx = this.createContext(registered.domain);
        try {
          if (event.kind === 'autocomplete' && registered.spec.autocomplete) {
            await withTimeout(registered.spec.autocomplete(event.raw, ctx), 10_000, `${registered.domain}/${cmdName}:autocomplete`);
          } else if (event.kind === 'command') {
            await withTimeout(registered.spec.execute(event.raw, ctx), 60_000, `${registered.domain}/${cmdName}`);
          }
          this.recordSuccess(registered.domain);
          return;
        } catch (error) {
          this.recordFailure(registered.domain, error);
          return;
        }
      }
    }

    for (const mod of this.modules) {
      if (!mod.onEvent) continue;
      const domain = mod.manifest.domain;
      if (this.isTripped(domain)) continue;
      const timeoutMs = mod.manifest.eventTimeoutMs ?? this.policy.defaultEventTimeoutMs;
      try {
        await withTimeout(
          Promise.resolve(mod.onEvent(event, this.createContext(domain))),
          timeoutMs,
          `${domain}.onEvent(${event.type})`,
        );
        this.recordSuccess(domain);
      } catch (error) {
        this.recordFailure(domain, error);
      }
    }

    for (const sub of this.subPolities) {
      await sub.dispatchScopedEvent(event).catch((err) => {
        console.error(`[constitution:runtime] Sub-polity "${sub.grant.subPolityId}" dispatch failed:`, err);
      });
    }
  }

  async runSchedule(domain: string, scheduleId: string): Promise<void> {
    const mod = this.modules.find((m) => m.manifest.domain === domain);
    if (!mod?.onSchedule || this.isTripped(domain)) return;
    const spec = mod.manifest.schedules?.find((s) => s.id === scheduleId);
    const timeoutMs = spec?.timeoutMs ?? 120_000;
    try {
      await withTimeout(
        Promise.resolve(mod.onSchedule(scheduleId, this.createContext(domain))),
        timeoutMs,
        `${domain}.onSchedule(${scheduleId})`,
      );
      this.recordSuccess(domain);
    } catch (error) {
      this.recordFailure(domain, error);
    }
  }

  startSchedules(): void {
    this.stopSchedules();
    for (const mod of this.modules) {
      if (!mod.onSchedule || !mod.manifest.schedules?.length) continue;
      const domain = mod.manifest.domain;
      for (const sched of mod.manifest.schedules) {
        if (sched.runOnBoot) {
          void this.runSchedule(domain, sched.id);
        }
        const handle = setInterval(() => {
          void this.runSchedule(domain, sched.id);
        }, Math.max(1_000, sched.intervalMs));
        handle.unref();
        this.timers.push(handle);
      }
    }
    for (const sub of this.subPolities) {
      sub.runtime.startSchedules();
    }
  }

  stopSchedules(): void {
    for (const timer of this.timers) clearInterval(timer);
    this.timers.length = 0;
    for (const sub of this.subPolities) {
      sub.runtime.stopSchedules();
    }
  }

  async shutdown(): Promise<void> {
    this.stopSchedules();
    for (const sub of this.subPolities) {
      await sub.runtime.shutdown();
    }
    for (const mod of this.modules) {
      if (!mod.onShutdown) continue;
      const domain = mod.manifest.domain;
      try {
        await withTimeout(Promise.resolve(mod.onShutdown(this.createContext(domain))), 10_000, `${domain}.onShutdown`);
      } catch (error) {
        console.error(`[constitution:runtime] Shutdown error in ${domain}:`, error);
      }
    }
  }
}

// Standalone health probe for Watchdog A/B verification (zero outward imports).
const isDirectMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isDirectMain && process.argv.includes('--health-check')) {
  process.stdout.write(
    `${JSON.stringify({ ok: true, constitutionVersion: INITIAL_CONSTITUTION.version })}\n`,
  );
  process.exit(0);
}
