import { fileURLToPath } from 'node:url';
import { assertCapability, resolveGrantedCapabilities } from './capabilities.js';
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

const MUTATING_SQL_RE =
  /\b(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|VACUUM|ATTACH|DETACH|REINDEX|ANALYZE|SAVEPOINT|RELEASE|ROLLBACK)\b|\bPRAGMA\s+[a-z0-9_.]+\s*=/i;
const PROTECTED_POLITY_TABLES_MUTATION_RE =
  /\b(?:DELETE|UPDATE|DROP|ALTER|REPLACE)\b[\s\S]*?\b(?:physical_human_actions|audit_chain|ai_spend_ledger)\b|\bINSERT\b[\s\S]*?\b(?:physical_human_actions|audit_chain|ai_spend_ledger)\b/i;

const HOST_ONLY_DB_PROPS = new Set(['close', 'loadExtension', 'backup', 'unsafeMode']);
const READONLY_EXTRA_BLOCKED_DB_PROPS = new Set(['function', 'aggregate', 'table']);
const HOST_ONLY_STORAGE_PROPS = new Set([
  'close',
  'recordAiSpend',
  'pruneOldProcessedWebActions',
  'hasProcessedWebAction',
  'getLastProcessedWebActionTs',
  'appendSignedHumanAction',
  'markWebActionProcessed',
]);
const HOST_ONLY_DISCORD_PROPS = new Set(['connect', 'disconnect', 'onEvent']);
const HOST_ONLY_CLIENT_PROPS = new Set(['destroy', 'login', 'rest']);
const FORBIDDEN_DESTRUCTIVE_DISCORD_PROPS = new Set([
  'ban',
  'kick',
  'bulkBan',
  'prune',
  'timeout',
  'disableCommunicationUntil',
  'leave',
  'setOwner',
]);
const DISCORD_CAPABILITIES: readonly CapabilityPermission[] = [
  'discord.read',
  'discord.send',
  'discord.channels',
  'discord.moderate',
  'discord.roles',
  'discord.commands',
];

function createSafeDbProxy(rawDb: object, domain: string, readonly: boolean, protectHostTables = false): unknown {
  return new Proxy(rawDb, {
    get(target, prop) {
      if (typeof prop === 'string' && HOST_ONLY_DB_PROPS.has(prop)) {
        return () => {
          throw new Error(`Capability denied for "${domain}": "${prop}()" is host-only on shared SQLite connections`);
        };
      }
      if (readonly) {
        if (typeof prop === 'string' && READONLY_EXTRA_BLOCKED_DB_PROPS.has(prop)) {
          return () => {
            throw new Error(`Capability denied for "${domain}": missing write capability ("${prop}()" blocked)`);
          };
        }
        if (prop === 'pragma') {
          const fn = Reflect.get(target, prop) as (...args: unknown[]) => unknown;
          return (...args: unknown[]) => {
            const stmt = typeof args[0] === 'string' ? args[0] : '';
            if (stmt.includes('=')) {
              throw new Error(`Capability denied for "${domain}": missing write capability (mutating PRAGMA blocked)`);
            }
            return fn.apply(target, args);
          };
        }
      }
      if (prop === 'prepare' || prop === 'exec') {
        const fn = Reflect.get(target, prop) as (...args: unknown[]) => unknown;
        return (...args: unknown[]) => {
          const sql = typeof args[0] === 'string' ? args[0] : '';
          if (readonly && MUTATING_SQL_RE.test(sql)) {
            throw new Error(`Capability denied for "${domain}": missing "db.polity.write" (blocked mutating SQL)`);
          }
          if (protectHostTables && PROTECTED_POLITY_TABLES_MUTATION_RE.test(sql)) {
            throw new Error(`Capability denied for "${domain}": host-owned audit/action/spend tables are immutable from law modules`);
          }
          return fn.apply(target, args);
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function createScopedStorage(rawStorage: unknown, domain: string, caps: ReadonlySet<CapabilityPermission>): unknown {
  if (!rawStorage || typeof rawStorage !== 'object') return rawStorage;
  const canReadPolity = caps.has('db.polity.read') || caps.has('db.polity.write');
  const canWritePolity = caps.has('db.polity.write');

  return new Proxy(rawStorage as Record<string, unknown>, {
    get(target, prop) {
      if (typeof prop === 'string' && HOST_ONLY_STORAGE_PROPS.has(prop)) {
        return () => {
          throw new Error(`Capability denied for "${domain}": storage.${prop}() is host-only`);
        };
      }
      if (prop === 'polityDb') {
        if (!canReadPolity) assertCapability(caps, domain, 'db.polity.read');
        const db = Reflect.get(target, prop);
        if (db && typeof db === 'object') {
          return createSafeDbProxy(db, domain, !canWritePolity, true);
        }
        return db;
      }
      if (prop === 'getLawKv' || prop === 'listSignedHumanActions' || prop === 'getDailyAiSpendUsd') {
        if (!canReadPolity) assertCapability(caps, domain, 'db.polity.read');
      } else if (prop === 'setLawKv') {
        assertCapability(caps, domain, 'db.polity.write');
      } else if (prop === 'getDatabaseDb') {
        assertCapability(caps, domain, 'db.xp');
        const fn = Reflect.get(target, prop) as () => unknown;
        return () => {
          const db = fn.call(target);
          return db && typeof db === 'object' ? createSafeDbProxy(db, domain, false) : db;
        };
      } else if (prop === 'getArchiveDb') {
        const fn = Reflect.get(target, prop) as (readonlyFlag?: boolean) => unknown;
        return (readonlyFlag = false) => {
          assertCapability(caps, domain, readonlyFlag ? 'db.archive.read' : 'db.archive.write');
          const db = fn.call(target, readonlyFlag);
          return db && typeof db === 'object' ? createSafeDbProxy(db, domain, Boolean(readonlyFlag)) : db;
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

interface DiscordProxyCaches {
  readonly root: WeakMap<object, unknown>;
  readonly channels: WeakMap<object, unknown>;
  readonly messages: WeakMap<object, unknown>;
}

function createDiscordProxyCaches(): DiscordProxyCaches {
  return {
    root: new WeakMap<object, unknown>(),
    channels: new WeakMap<object, unknown>(),
    messages: new WeakMap<object, unknown>(),
  };
}

function createScopedDiscordObject(
  rawObj: object,
  domain: string,
  caps: ReadonlySet<CapabilityPermission>,
  caches: DiscordProxyCaches,
  scope: 'root' | 'channels' | 'messages' = 'root',
): unknown {
  const scopeCache = caches[scope];
  const cached = scopeCache.get(rawObj);
  if (cached) return cached;

  const proxy = new Proxy(rawObj as Record<string, unknown>, {
    get(target, prop) {
      if (prop === 'token') return null;
      if (typeof prop === 'string' && HOST_ONLY_CLIENT_PROPS.has(prop)) {
        return () => {
          throw new Error(`Capability denied for "${domain}": discord.client.${prop}() is host-only`);
        };
      }
      if (typeof prop === 'string' && FORBIDDEN_DESTRUCTIVE_DISCORD_PROPS.has(prop)) {
        return () => {
          throw new Error(
            `Constitutional capability prohibition for "${domain}": "${prop}()" is permanently prohibited from law modules (use reversible sanction roles via discord.roles)`,
          );
        };
      }
      if (prop === 'bans') {
        return new Proxy(
          {},
          {
            get(_bTarget, bProp) {
              return () => {
                throw new Error(
                  `Constitutional capability prohibition for "${domain}": guild.bans.${String(bProp)}() is permanently prohibited from law modules`,
                );
              };
            },
          },
        );
      }
      if (prop === 'send' || prop === 'reply') {
        if (!caps.has('discord.send')) {
          return () => {
            throw new Error(`Capability denied for "${domain}": missing "discord.send" for ${String(prop)}()`);
          };
        }
      }
      if (prop === 'create') {
        if (!caps.has('discord.channels')) {
          return () => {
            throw new Error(`Capability denied for "${domain}": missing "discord.channels" for create()`);
          };
        }
      }
      if (prop === 'delete' || prop === 'edit') {
        const isChannelLike =
          scope === 'channels' ||
          (('type' in target || 'guildId' in target || 'channels' in target) && !('author' in target));
        if (isChannelLike) {
          if (!caps.has('discord.channels')) {
            return () => {
              throw new Error(`Capability denied for "${domain}": missing "discord.channels" for ${String(prop)}()`);
            };
          }
        } else if (!caps.has('discord.channels') && !caps.has('discord.moderate') && !caps.has('discord.send')) {
          return () => {
            throw new Error(`Capability denied for "${domain}": missing "discord.send" for ${String(prop)}()`);
          };
        }
      }
      const value = Reflect.get(target, prop);
      if (typeof value === 'function') {
        if (prop === 'fetch' || prop === 'get' || prop === 'find' || prop === 'first' || prop === 'last' || prop === 'at') {
          return (...args: unknown[]) => {
            const res = value.apply(target, args);
            if (res && typeof (res as Promise<unknown>).then === 'function') {
              return (res as Promise<unknown>).then((resolved) =>
                resolved && typeof resolved === 'object' ? createScopedDiscordObject(resolved as object, domain, caps, caches, scope) : resolved,
              );
            }
            return res && typeof res === 'object' ? createScopedDiscordObject(res as object, domain, caps, caches, scope) : res;
          };
        }
        if (prop === 'values') {
          return (...args: unknown[]) => {
            const iter = value.apply(target, args) as Iterable<unknown> | undefined;
            if (!iter || typeof iter[Symbol.iterator] !== 'function') return iter;
            return (function* () {
              for (const item of iter) {
                yield item && typeof item === 'object'
                  ? createScopedDiscordObject(item as object, domain, caps, caches, scope)
                  : item;
              }
            })();
          };
        }
        return value.bind(target);
      }
      if (
        value &&
        typeof value === 'object' &&
        (prop === 'client' ||
          prop === 'guild' ||
          prop === 'member' ||
          prop === 'channel' ||
          prop === 'message' ||
          prop === 'guilds' ||
          prop === 'channels' ||
          prop === 'threads' ||
          prop === 'messages' ||
          prop === 'members' ||
          prop === 'roles' ||
          prop === 'users' ||
          prop === 'cache')
      ) {
        if (prop === 'roles' && !caps.has('discord.roles')) {
          return new Proxy(value as Record<string, unknown>, {
            get(rTarget, rProp) {
              if (rProp === 'add' || rProp === 'remove' || rProp === 'set' || rProp === 'create' || rProp === 'delete' || rProp === 'edit') {
                return () => {
                  throw new Error(`Capability denied for "${domain}": missing "discord.roles" for roles.${String(rProp)}()`);
                };
              }
              const rv = Reflect.get(rTarget, rProp);
              if (rv && typeof rv === 'object' && (rProp === 'client' || rProp === 'guild' || rProp === 'member')) {
                return createScopedDiscordObject(rv as object, domain, caps, caches, 'root');
              }
              return typeof rv === 'function' ? rv.bind(rTarget) : rv;
            },
          });
        }
        const nextScope =
          prop === 'channels' || prop === 'threads' || prop === 'channel'
            ? 'channels'
            : prop === 'messages' || prop === 'message'
              ? 'messages'
              : prop === 'cache'
                ? scope
                : 'root';
        return createScopedDiscordObject(value as object, domain, caps, caches, nextScope);
      }
      return value;
    },
  });
  scopeCache.set(rawObj, proxy);
  return proxy;
}

function createScopedDiscord(rawDiscord: unknown, domain: string, caps: ReadonlySet<CapabilityPermission>): unknown {
  if (!rawDiscord || typeof rawDiscord !== 'object') return rawDiscord;
  const caches = createDiscordProxyCaches();
  return new Proxy(rawDiscord as Record<string, unknown>, {
    get(target, prop) {
      if (typeof prop === 'string' && HOST_ONLY_DISCORD_PROPS.has(prop)) {
        return () => {
          throw new Error(`Capability denied for "${domain}": discord.${prop}() is host-only`);
        };
      }
      if (prop === 'syncSlashCommands') {
        assertCapability(caps, domain, 'discord.commands');
      }
      if (prop === 'client') {
        const client = Reflect.get(target, prop);
        if (client && typeof client === 'object') {
          return createScopedDiscordObject(client as object, domain, caps, caches, 'root');
        }
        return client;
      }
      const value = Reflect.get(target, prop);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function createScopedWatchdog(rawWatchdog: unknown, domain: string, caps: ReadonlySet<CapabilityPermission>): unknown {
  if (!rawWatchdog || typeof rawWatchdog !== 'object') return rawWatchdog;
  const rpc = Reflect.get(rawWatchdog, 'call');
  if (typeof rpc !== 'function') return null;
  // Never proxy the supervisor object itself. An allowlist also keeps future
  // privileged operations private until their capability is explicitly granted.
  const bridge = Object.freeze({
    call(op: string, ...args: unknown[]) {
      if (op === 'review_proposal' || op === 'activate_proposal') {
        assertCapability(caps, domain, 'watchdog.propose');
      } else if (op === 'evaluate_post_veto') {
        assertCapability(caps, domain, 'watchdog.rollback');
      } else if (op !== 'ping') {
        throw new Error(`Capability denied for "${domain}": IPC op "${op}" is host-only`);
      }
      return Reflect.apply(rpc, rawWatchdog, [op, ...args]);
    },
  });
  return new Proxy(bridge, {
    get(target, prop) {
      if (prop === 'call') return target.call;
      if (prop === 'then' || prop === 'toJSON' || typeof prop !== 'string') return undefined;
      if (prop === 'forceRollback') assertCapability(caps, domain, 'watchdog.rollback');
      throw new Error(`Capability denied for "${domain}": watchdog.${prop} is host-only`);
    },
  });
}

function createScopedHost(
  rawHost: HostRuntimeBridge,
  domain: string,
  caps: ReadonlySet<CapabilityPermission>,
): HostRuntimeBridge {
  const hasDiscord = DISCORD_CAPABILITIES.some((c) => caps.has(c));
  const hasWatchdog = caps.has('watchdog.propose') || caps.has('watchdog.rollback');

  return {
    repoDir: rawHost.repoDir,
    gitRepoDir: rawHost.gitRepoDir ?? rawHost.repoDir,
    ...(domain === 'governance' && rawHost.startupRollback ? { startupRollback: rawHost.startupRollback } : {}),
    activeCommit: rawHost.activeCommit,
    canonicalAi: caps.has('ai.canonical')
      ? rawHost.canonicalAi
      : async () => {
          assertCapability(caps, domain, 'ai.canonical');
          throw new Error('unreachable');
        },
    ...(caps.has('ai.society') && rawHost.societyAi ? { societyAi: rawHost.societyAi } : {}),
    ...(caps.has('ai.canonical') && rawHost.embedTexts ? { embedTexts: rawHost.embedTexts } : {}),
    ...(caps.has('ai.canonical') && rawHost.ballotDecide ? { ballotDecide: rawHost.ballotDecide } : {}),
    ...(caps.has('japan_law.read') && rawHost.japanLaw ? { japanLaw: rawHost.japanLaw } : {}),
    storage: createScopedStorage(rawHost.storage, domain, caps),
    discord: hasDiscord ? createScopedDiscord(rawHost.discord, domain, caps) : null,
    cloudflare: caps.has('web.sync') ? rawHost.cloudflare : null,
    watchdog: hasWatchdog ? createScopedWatchdog(rawHost.watchdog, domain, caps) : null,
    ...(caps.has('audit.append') && rawHost.auditAppend ? { auditAppend: rawHost.auditAppend } : {}),
  };
}

/**
 * Executable Constitutional Runtime.
 * - Enforces capability grants from `constitution/capabilities.ts` BOTH at boot AND at runtime via scoped host proxies.
 * - Dispatches `onReconcile`, `onEvent`, `onSchedule`, and slash commands across all loaded Law Modules.
 * - Isolates per-module failures with timeout + circuit breaker + in-flight schedule locks.
 */
export class ConstitutionalRuntime {
  readonly policy: ConstitutionalPolicy;
  readonly host: HostRuntimeBridge;
  private readonly modules: readonly LawModule[];
  private readonly grantedByDomain = new Map<string, ReadonlySet<CapabilityPermission>>();
  private readonly apiByDomain = new Map<string, unknown>();
  private readonly circuits = new Map<string, ModuleCircuitState>();
  private readonly scopedHostByDomain = new Map<string, HostRuntimeBridge>();
  private readonly commands = new Map<string, { readonly domain: string; readonly spec: LawCommandSpec }>();
  private readonly timers: ReturnType<typeof setInterval>[] = [];
  private readonly runningSchedules = new Set<string>();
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
    let scopedHost = this.scopedHostByDomain.get(domain);
    if (!scopedHost) {
      scopedHost = createScopedHost(this.host, domain, capabilities);
      this.scopedHostByDomain.set(domain, scopedHost);
    }
    return {
      domain,
      capabilities,
      services: this.services,
      host: scopedHost,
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
      const safeError = message.replace(/\s+/g, ' ').slice(0, 180);
      this.host.auditAppend?.({
        eventType: 'law_circuit_tripped',
        payload: { domain, failures: state.consecutiveFailures, lastError: safeError, trippedUntilMs: state.trippedUntilMs },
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
  }

  async runSchedule(domain: string, scheduleId: string): Promise<void> {
    const mod = this.modules.find((m) => m.manifest.domain === domain);
    if (!mod?.onSchedule) return;
    const tripped = this.isTripped(domain);
    // Sanction expiry is bounded cleanup and must keep running when police AI work
    // trips the shared domain circuit. Keep this exception tied to the core police
    // domain and its explicitly registered cleanup schedule.
    const isPoliceSanctionExpiry =
      domain === 'police' &&
      scheduleId === 'expire-sanctions' &&
      mod.manifest.schedules?.some((schedule) => schedule.id === scheduleId) === true;
    if (tripped && !isPoliceSanctionExpiry) return;
    const lockKey = `${domain}:${scheduleId}`;
    if (this.runningSchedules.has(lockKey)) return;
    this.runningSchedules.add(lockKey);
    const spec = mod.manifest.schedules?.find((s) => s.id === scheduleId);
    const timeoutMs = spec?.timeoutMs ?? 120_000;
    const execution = Promise.resolve().then(() => mod.onSchedule?.(scheduleId, this.createContext(domain)));
    // A timeout only bounds how long the caller waits; it cannot cancel work that
    // may still be mutating state. Keep the ownership lock until that work settles.
    void execution.then(
      () => this.runningSchedules.delete(lockKey),
      () => this.runningSchedules.delete(lockKey),
    );
    try {
      await withTimeout(
        execution,
        timeoutMs,
        `${domain}.onSchedule(${scheduleId})`,
      );
      // A successful cleanup must not reset a tripped circuit for unrelated AI work.
      if (!tripped && !this.isTripped(domain)) this.recordSuccess(domain);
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
  }

  stopSchedules(): void {
    for (const timer of this.timers) clearInterval(timer);
    this.timers.length = 0;
  }

  async shutdown(): Promise<void> {
    this.stopSchedules();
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
