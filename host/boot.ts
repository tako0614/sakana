import 'dotenv/config';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { POLITY_CONFIG } from '../config.js';
import { INITIAL_CONSTITUTION } from '../constitution/charter.js';
import { ConstitutionalRuntime } from '../constitution/runtime.js';
import type { HostRuntimeBridge } from '../constitution/types.js';
import { createAllLawModules } from '../laws/index.js';
import { setExternalAiBudgetHook } from '../engines/shared/ai/provider.js';
import { PhysicsAiClient } from './physics/ai.js';
import { CloudflarePhysicsBridge } from './physics/cloudflare.js';
import { DiscordPhysicsGateway } from './physics/discord.js';
import { JapanLawPhysicsClient } from './physics/japan-law.js';
import { registerLivePolityInspector } from './physics/public-code.js';
import { PolityStorage } from './physics/storage.js';
import {
  appendAuditToStorage,
  detectActiveCommit,
  pollAndDispatchWebActions,
  syncSlashCommandsIfChanged,
  syncWebPortalMetadata,
} from './sync.js';
import { WatchdogIpcClient, type WatchdogIpcTransport } from './watchdog/ipc.js';

export { appendAuditToStorage, pollAndDispatchWebActions, syncSlashCommandsIfChanged, syncWebPortalMetadata } from './sync.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

/**
 * Unprivileged Polity Runtime Stack Builder (`host/boot.ts`).
 *
 * SECURITY INVARIANT:
 * - This child runtime NEVER loads or holds `POLITY_SIGNING_KEY`!
 * - ALL privileged operations (action sealing, Web OAuth verification, live Observer
 *   role checks, bundle import, A/B slot enactment, post-veto rollback) pass strictly
 *   through the single `WatchdogIpcTransport` (`ipcClient`).
 */
export function createHostPolityStack(options: {
  readonly repoDir?: string;
  readonly ipcClient?: WatchdogIpcTransport | null;
  readonly storage?: PolityStorage;
  readonly discord?: DiscordPhysicsGateway | null;
  readonly cloudflare?: CloudflarePhysicsBridge | null;
  readonly now?: () => number;
} = {}): {
  readonly runtime: ConstitutionalRuntime;
  readonly storage: PolityStorage;
  readonly ai: PhysicsAiClient;
  readonly cloudflare: CloudflarePhysicsBridge | null;
} {
  const repoDir = options.repoDir ?? (process.env.POLITY_REPO_DIR?.trim() || REPO_ROOT);
  const ipcClient = options.ipcClient ?? null;
  const storage = options.storage ?? new PolityStorage();
  const ai = new PhysicsAiClient({ storage });
  const japanLaw = new JapanLawPhysicsClient();
  // Route legacy society adapters (arbiter, emotion/desire, multipart chat) into the unified Polity budget & spend ledger.
  setExternalAiBudgetHook({
    assertWithinBudget: (meta) => ai.assertExternalBudget(meta.role ?? 'society_ai', meta.provider, meta.model),
    recordUsage: (meta) =>
      ai.recordExternalSpend(
        { guildId: meta.guildId ?? null, domain: 'society', role: meta.role ?? 'society_ai', provider: meta.provider, model: meta.model },
        {
          promptTokens: meta.promptTokens,
          completionTokens: meta.completionTokens,
          cachedTokens: meta.cachedTokens,
          estimatedUsd: meta.estimatedUsd,
        },
        meta.status,
      ),
  });
  const cloudflare =
    options.cloudflare !== undefined
      ? options.cloudflare
      : process.env.GOVERNANCE_LAW_API_TOKEN
        ? new CloudflarePhysicsBridge({
            baseUrl: process.env.GOVERNANCE_LAW_API_URL?.trim() || POLITY_CONFIG.web.apiUrl,
            apiToken: process.env.GOVERNANCE_LAW_API_TOKEN,
            ipcClient,
          })
        : null;

  const host: HostRuntimeBridge = {
    repoDir,
    activeCommit: detectActiveCommit(repoDir),
    canonicalAi: (req) => ai.complete({ ...req, strictCanonical: true }),
    societyAi: (req) => ai.complete({ ...req, strictCanonical: false }),
    embedTexts: (texts, model) =>
      ai.embedTexts(texts, { model: model ?? INITIAL_CONSTITUTION.canonicalEmbeddingModel, domain: 'democracy' }),
    ballotDecide: (req) => ai.decide(req),
    japanLaw,
    storage,
    discord: options.discord ?? null,
    cloudflare,
    watchdog: ipcClient,
    auditAppend: (entry) => appendAuditToStorage(storage, entry, cloudflare),
  };

  const runtime = new ConstitutionalRuntime({
    modules: createAllLawModules(),
    host,
    policy: INITIAL_CONSTITUTION,
    now: options.now,
  });

  registerLivePolityInspector({
    repoDir,
    activeCommit: host.activeCommit,
    listManifests: () => runtime.listManifests(),
    getHealthStatus: () => {
      const s = runtime.getStatus();
      return { loadedDomains: s.loadedDomains, trippedDomains: s.trippedDomains.map((t) => t.domain) };
    },
  });

  return { runtime, storage, ai, cloudflare };
}

async function main(): Promise<void> {
  if (process.argv.includes('--health-check')) {
    const storage = new PolityStorage({
      polityDbPath: ':memory:',
      databaseDbPath: ':memory:',
      archiveDbPath: ':memory:',
    });
    const { runtime } = createHostPolityStack({ storage, discord: null, cloudflare: null, ipcClient: null });
    await runtime.reconcileAll();
    const status = runtime.getStatus();
    await runtime.shutdown();
    storage.close();
    process.stdout.write(`${JSON.stringify({ ok: true, ...status })}\n`);
    process.exit(0);
  }

  const token = process.env.DISCORD_TOKEN?.trim();
  if (!token) {
    console.error('DISCORD_TOKEN is missing.');
    process.exit(1);
  }

  const watchdogSock = process.env.POLITY_WATCHDOG_SOCK?.trim();
  const ipcClient = watchdogSock ? new WatchdogIpcClient(watchdogSock) : null;
  if (!ipcClient) {
    console.warn('[host:boot] POLITY_WATCHDOG_SOCK not set; running without privileged Watchdog IPC (use npm run start:watchdog for production).');
  }

  const storage = new PolityStorage();
  const rawAllowedGuilds =
    process.env.ALLOWED_GUILD_IDS ??
    process.env.ALLOWED_GUILDS ??
    process.env.DISCORD_GUILD_ID ??
    process.env.POLITY_PRIMARY_GUILD_ID;
  const allowedGuildIds =
    rawAllowedGuilds !== undefined
      ? rawAllowedGuilds
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : [...POLITY_CONFIG.discord.allowedGuildIds];

  const discord = new DiscordPhysicsGateway({
    token,
    clientId: process.env.DISCORD_CLIENT_ID?.trim() || POLITY_CONFIG.discord.clientId,
    allowedGuildIds,
    ipcClient,
    storage,
  });

  const { runtime, cloudflare } = createHostPolityStack({ storage, discord, ipcClient });
  await runtime.reconcileAll();

  const primaryGuildId =
    process.env.POLITY_PRIMARY_GUILD_ID?.trim() || allowedGuildIds[0] || POLITY_CONFIG.discord.primaryGuildId;
  const observerRoleId =
    (process.env.POLITY_OBSERVER_ROLE_ID ?? process.env.GOVERNANCE_OBSERVER_ROLE_ID ?? POLITY_CONFIG.discord.observerRoleId).trim() || null;

  let webPollTimer: ReturnType<typeof setInterval> | null = null;
  let metaSyncTimer: ReturnType<typeof setInterval> | null = null;
  const lastWebActionTsByGuild = new Map<string, number>();
  const webPollInFlight = new Set<string>();
  const metaSyncInFlight = new Set<string>();
  const activeBgTasks = new Set<Promise<unknown>>();
  let shuttingDown = false;

  const trackBg = (p: Promise<unknown>) => {
    activeBgTasks.add(p);
    void p.finally(() => activeBgTasks.delete(p));
  };

  discord.onEvent(async (event) => {
    await runtime.dispatchEvent(event);
    if (event.type === 'ready') {
      const targetGuilds = primaryGuildId ? [primaryGuildId] : [...event.guildIds];
      for (const g of targetGuilds) {
        await syncSlashCommandsIfChanged({ guildId: g, discord, runtime, storage })
          .then((r) => {
            if (r.synced) console.log(`[host:boot] Synced ${r.commandCount} slash commands for guild ${g} (hash=${r.hash.slice(0, 10)})`);
          })
          .catch((err) => {
            console.warn(`[host:boot] Slash command sync failed for guild ${g}:`, err instanceof Error ? err.message : String(err));
          });
      }
      if (!cloudflare?.isConfigured() || targetGuilds.length === 0) return;

      if (!webPollTimer) {
        webPollTimer = setInterval(() => {
          if (shuttingDown) return;
          for (const g of targetGuilds) {
            if (webPollInFlight.has(g)) continue;
            webPollInFlight.add(g);
            const task = pollAndDispatchWebActions({
              guildId: g,
              sinceMs: lastWebActionTsByGuild.get(g) ?? 0,
              cloudflare,
              storage,
              runtime,
            })
              .then((ts) => {
                lastWebActionTsByGuild.set(g, Math.max(lastWebActionTsByGuild.get(g) ?? 0, ts));
              })
              .catch((err) => {
                console.warn(`[host:boot] Web action poll failed for guild ${g}:`, err instanceof Error ? err.message : String(err));
              })
              .finally(() => {
                webPollInFlight.delete(g);
              });
            trackBg(task);
          }
        }, 15_000);
        webPollTimer.unref();
      }
      if (!metaSyncTimer) {
        metaSyncTimer = setInterval(() => {
          if (shuttingDown) return;
          for (const g of targetGuilds) {
            if (metaSyncInFlight.has(g)) continue;
            metaSyncInFlight.add(g);
            const task = syncWebPortalMetadata({ guildId: g, cloudflare, runtime, storage, discord, observerRoleId })
              .catch((err) => {
                console.warn(`[host:boot] Web metadata sync failed for guild ${g}:`, err instanceof Error ? err.message : String(err));
              })
              .finally(() => {
                metaSyncInFlight.delete(g);
              });
            trackBg(task);
          }
        }, 10 * 60_000);
        metaSyncTimer.unref();
      }

      for (const g of targetGuilds) {
        if (metaSyncInFlight.has(g)) continue;
        metaSyncInFlight.add(g);
        const initTask = syncWebPortalMetadata({ guildId: g, cloudflare, runtime, storage, discord, observerRoleId })
          .catch((err) => {
            console.warn(`[host:boot] Initial Web metadata sync failed for guild ${g}:`, err instanceof Error ? err.message : String(err));
          })
          .finally(() => {
            metaSyncInFlight.delete(g);
          });
        trackBg(initTask);
      }
    }
  });

  const shutdown = async (signal: string, exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[host:boot] ${signal} received; shutting down gracefully (exit=${exitCode}).`);
    if (webPollTimer) clearInterval(webPollTimer);
    if (metaSyncTimer) clearInterval(metaSyncTimer);
    await runtime.shutdown().catch(() => {});
    if (activeBgTasks.size > 0) {
      await Promise.race([
        Promise.allSettled([...activeBgTasks]),
        new Promise<void>((resolveWait) => {
          const t = setTimeout(resolveWait, 4_000);
          t.unref?.();
        }),
      ]);
    }
    await cloudflare?.flush(5_000).catch(() => {});
    await discord.disconnect().catch(() => {});
    storage.close();
    process.exit(exitCode);
  };
  process.once('SIGTERM', () => void shutdown('SIGTERM', 0));
  process.once('SIGINT', () => void shutdown('SIGINT', 0));
  process.on('unhandledRejection', (reason) => {
    const detail = reason instanceof Error ? reason.stack ?? reason.message : String(reason);
    console.error('[host:boot] Unhandled promise rejection:', detail);
    try {
      const publicMsg = (reason instanceof Error ? `${reason.name}: ${reason.message}` : String(reason))
        .replace(/\s+/g, ' ')
        .slice(0, 160);
      appendAuditToStorage(storage, { eventType: 'unhandled_rejection', payload: { detail: publicMsg } }, cloudflare);
    } catch {
      // ignore audit failure during error handler
    }
  });
  process.once('uncaughtException', (error) => {
    console.error('[host:boot] Fatal uncaughtException; exiting so Watchdog restarts/rolls back cleanly:', error);
    void shutdown('uncaughtException', 1);
  });

  await discord.connect();
  runtime.startSchedules();
  console.log(
    `[host:boot] Sakana Polity OS online (constitution ${INITIAL_CONSTITUTION.version}, domains=${runtime.getStatus().loadedDomains.length}, ipcConnected=${Boolean(ipcClient)})`,
  );
}

const isDirectMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isDirectMain) {
  main().catch((error) => {
    console.error('[host:boot] Fatal error:', error);
    process.exit(1);
  });
}
