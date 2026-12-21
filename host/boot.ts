import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeAuditHash, GENESIS_AUDIT_HASH, type AuditBlock } from '../constitution/audit.js';
import { INITIAL_CONSTITUTION, renderCharterMarkdown } from '../constitution/charter.js';
import { ConstitutionalRuntime, type MountedSubPolity } from '../constitution/runtime.js';
import type { HostRuntimeBridge } from '../constitution/types.js';
import { createAllLawModules } from '../laws/index.js';
import { PhysicsAiClient } from './physics/ai.js';
import { CloudflarePhysicsBridge } from './physics/cloudflare.js';
import { DiscordPhysicsGateway } from './physics/discord.js';
import { loadOrCreateSigningKey, signHumanAction } from './physics/signing.js';
import { PolityStorage } from './physics/storage.js';
import type { AiRequest, SignedHumanAction } from './physics/types.js';
import { PolityWatchdog } from './watchdog/index.js';
import { WatchdogIpcClient } from './watchdog/ipc.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

function detectActiveCommit(repoDir: string): string {
  if (process.env.POLITY_ACTIVE_COMMIT?.trim()) {
    return process.env.POLITY_ACTIVE_COMMIT.trim();
  }
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch {
    return 'uncommitted-local';
  }
}

export function appendAuditToStorage(
  storage: PolityStorage,
  entry: {
    eventType: string;
    guildId?: string | null;
    oldCommit?: string | null;
    newCommit?: string | null;
    payload: Record<string, unknown>;
  },
  cloudflare?: CloudflarePhysicsBridge | null,
): AuditBlock {
  const prevRow = storage.polityDb
    .prepare(`SELECT entry_hash FROM audit_chain ORDER BY seq DESC LIMIT 1`)
    .get() as { entry_hash?: string } | undefined;
  const prevHash = prevRow?.entry_hash ?? GENESIS_AUDIT_HASH;
  const createdAtMs = Date.now();
  const input = {
    createdAtMs,
    eventType: entry.eventType,
    guildId: entry.guildId ?? null,
    oldCommit: entry.oldCommit ?? null,
    newCommit: entry.newCommit ?? null,
    payload: entry.payload,
    prevHash,
  };
  const entryHash = computeAuditHash(input);
  const res = storage.polityDb
    .prepare(
      `INSERT INTO audit_chain (created_at_ms, event_type, guild_id, old_commit, new_commit, payload_json, prev_hash, entry_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.createdAtMs,
      input.eventType,
      input.guildId,
      input.oldCommit,
      input.newCommit,
      JSON.stringify(input.payload),
      input.prevHash,
      entryHash,
    );

  const block: AuditBlock = { ...input, seq: Number(res.lastInsertRowid), entryHash };
  if (cloudflare?.isConfigured()) {
    void cloudflare.pushJson('/api/polity/audit', block).catch(() => {});
  }
  return block;
}

/**
 * Pulls signed Web OAuth actions from Cloudflare Worker.
 * - In OS-isolated production (`ipcClient` set): Watchdog IPC verifies HMAC & live Discord roles!
 * - In standalone/test mode (`signingKey` set): verifies locally & optionally refreshes live Discord roles.
 */
export async function pollAndDispatchWebActions(options: {
  readonly guildId: string;
  readonly sinceMs: number;
  readonly cloudflare: CloudflarePhysicsBridge;
  readonly storage: PolityStorage;
  readonly runtime: ConstitutionalRuntime;
  readonly signingKey?: string | null;
  readonly discord?: DiscordPhysicsGateway | null;
  readonly observerRoleId?: string | null;
}): Promise<number> {
  const pulled = await options.cloudflare.pullPendingWebActions(options.guildId, options.sinceMs).catch(() => []);
  let maxTs = options.sinceMs;
  const obsRoleId = options.observerRoleId?.trim() || null;

  for (const rawAction of pulled) {
    maxTs = Math.max(maxTs, rawAction.timestampMs);
    let finalAction: SignedHumanAction = rawAction;

    const isObserverAction =
      rawAction.kind === 'observer_vote_approve' ||
      rawAction.kind === 'observer_vote_reject' ||
      rawAction.kind === 'observer_rollback';

    if (isObserverAction && obsRoleId && options.signingKey && options.discord?.client?.isReady() && !rawAction.data.liveDiscordRoleVerified) {
      const guild = await options.discord.client.guilds.fetch(options.guildId).catch(() => null);
      const member = guild ? await guild.members.fetch(rawAction.actorUserId).catch(() => null) : null;
      const liveRoleIds = member ? [...member.roles.cache.keys()] : [];
      finalAction = signHumanAction(
        {
          actionId: `${rawAction.actionId}:verified`,
          kind: rawAction.kind,
          guildId: rawAction.guildId,
          actorUserId: rawAction.actorUserId,
          actorRoleIds: liveRoleIds,
          targetId: rawAction.targetId,
          source: 'web_oauth',
          timestampMs: rawAction.timestampMs,
          data: { ...rawAction.data, liveDiscordRoleVerified: true },
        },
        options.signingKey,
      );
      options.storage.appendSignedHumanAction(finalAction);
    }

    await options.runtime.dispatchEvent({ type: 'webAction', action: finalAction });
  }
  return maxTs;
}

export async function syncWebPortalMetadata(options: {
  readonly guildId: string;
  readonly cloudflare: CloudflarePhysicsBridge;
  readonly runtime: ConstitutionalRuntime;
  readonly discord?: DiscordPhysicsGateway | null;
  readonly observerRoleId?: string | null;
}): Promise<void> {
  if (!options.cloudflare.isConfigured()) return;
  const now = Date.now();
  await options.cloudflare
    .pushJson('/api/polity/meta', {
      guildId: options.guildId,
      key: 'charter',
      value: {
        version: INITIAL_CONSTITUTION.version,
        canonicalLawModel: INITIAL_CONSTITUTION.canonicalLawModel,
        markdown: renderCharterMarkdown(),
      },
      updatedAtMs: now,
    })
    .catch(() => {});

  await options.cloudflare
    .pushJson('/api/polity/meta', {
      guildId: options.guildId,
      key: 'laws',
      value: {
        activeCommit: options.runtime.host.activeCommit,
        modules: options.runtime.listManifests().map((m) => ({
          domain: m.domain,
          category: m.category,
          title: m.title,
          version: m.version,
          statuteSummary: m.statuteSummary,
          capabilities: m.capabilities,
        })),
      },
      updatedAtMs: now,
    })
    .catch(() => {});

  const obsRoleId = options.observerRoleId?.trim();
  if (obsRoleId && options.discord?.client?.isReady()) {
    const guild = await options.discord.client.guilds.fetch(options.guildId).catch(() => null);
    if (guild) {
      await guild.members.fetch().catch(() => {});
      const role = guild.roles.cache.get(obsRoleId) ?? (await guild.roles.fetch(obsRoleId).catch(() => null));
      const userIds = role ? [...role.members.keys()] : [];
      await options.cloudflare
        .pushJson('/api/polity/meta', {
          guildId: options.guildId,
          key: 'observers',
          value: { roleId: obsRoleId, userIds },
          updatedAtMs: now,
        })
        .catch(() => {});
    }
  }
}

export function createHostPolityStack(options: {
  readonly repoDir?: string;
  readonly runtimeRootDir?: string;
  readonly signingKey?: string | null;
  readonly ipcClient?: WatchdogIpcClient | null;
  readonly storage?: PolityStorage;
  readonly discord?: DiscordPhysicsGateway | null;
  readonly cloudflare?: CloudflarePhysicsBridge | null;
  readonly watchdog?: PolityWatchdog | WatchdogIpcClient | null;
  readonly now?: () => number;
} = {}): {
  readonly runtime: ConstitutionalRuntime;
  readonly storage: PolityStorage;
  readonly ai: PhysicsAiClient;
  readonly cloudflare: CloudflarePhysicsBridge | null;
  readonly signingKey: string | null;
} {
  const repoDir = options.repoDir ?? REPO_ROOT;
  const ipcClient = options.ipcClient ?? null;
  // When running under OS-isolated Watchdog IPC, the child slot NEVER loads signing.key!
  const signingKey = ipcClient ? null : options.signingKey !== undefined ? options.signingKey : loadOrCreateSigningKey();
  const storage = options.storage ?? new PolityStorage();
  const ai = new PhysicsAiClient({ storage });
  const cloudflare =
    options.cloudflare !== undefined
      ? options.cloudflare
      : process.env.GOVERNANCE_LAW_API_URL && process.env.GOVERNANCE_LAW_API_TOKEN
        ? new CloudflarePhysicsBridge({
            baseUrl: process.env.GOVERNANCE_LAW_API_URL,
            apiToken: process.env.GOVERNANCE_LAW_API_TOKEN,
            signingKey,
            ipcClient,
            storage,
          })
        : null;

  const watchdog =
    options.watchdog !== undefined
      ? options.watchdog
      : ipcClient
        ? ipcClient
        : options.runtimeRootDir && signingKey
          ? new PolityWatchdog({ repoDir, runtimeRootDir: options.runtimeRootDir, signingKey, entryRelPath: 'host/boot.ts' })
          : null;

  let runtimeRef: ConstitutionalRuntime | null = null;
  const subPolityBridge = {
    mount: (sub: MountedSubPolity) => runtimeRef?.mountSubPolity(sub),
    hasMounted: (id: string) => Boolean(runtimeRef?.listSubPolities().some((s) => s.grant.subPolityId === id)),
  };

  const host: HostRuntimeBridge & { subPolityBridge: typeof subPolityBridge } = {
    repoDir,
    activeCommit: detectActiveCommit(repoDir),
    canonicalAi: async (req) => {
      const res = await ai.complete({ ...(req as unknown as AiRequest), strictCanonical: true });
      return res as unknown as Record<string, unknown>;
    },
    societyAi: async (req) => {
      const res = await ai.complete({ ...(req as unknown as AiRequest), strictCanonical: false });
      return res as unknown as Record<string, unknown>;
    },
    storage,
    discord: options.discord ?? null,
    cloudflare,
    watchdog,
    auditAppend: (entry) => appendAuditToStorage(storage, entry, cloudflare),
    subPolityBridge,
  };

  const runtime = new ConstitutionalRuntime({
    modules: createAllLawModules(),
    host,
    policy: INITIAL_CONSTITUTION,
    now: options.now,
  });
  runtimeRef = runtime;

  return { runtime, storage, ai, cloudflare, signingKey };
}

async function main(): Promise<void> {
  if (process.argv.includes('--health-check')) {
    const storage = new PolityStorage({
      polityDbPath: ':memory:',
      databaseDbPath: ':memory:',
      archiveDbPath: ':memory:',
      memoryDbPath: ':memory:',
    });
    const { runtime } = createHostPolityStack({ storage, discord: null, cloudflare: null, watchdog: null, signingKey: null });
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
  const signingKey = ipcClient ? null : loadOrCreateSigningKey();

  const storage = new PolityStorage();
  const allowedGuildIds = (process.env.ALLOWED_GUILD_IDS ?? process.env.ALLOWED_GUILDS ?? process.env.DISCORD_GUILD_ID ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const discord = new DiscordPhysicsGateway({
    token,
    clientId: process.env.DISCORD_CLIENT_ID,
    allowedGuildIds,
    signingKey,
    ipcClient,
    storage,
  });

  const runtimeRootDir = process.env.POLITY_RUNTIME_ROOT?.trim();
  const { runtime, cloudflare } = createHostPolityStack({ storage, discord, signingKey, ipcClient, runtimeRootDir });

  await runtime.reconcileAll();
  const primaryGuildId = process.env.POLITY_PRIMARY_GUILD_ID?.trim() || allowedGuildIds[0] || '';
  const observerRoleId = (process.env.POLITY_OBSERVER_ROLE_ID ?? process.env.GOVERNANCE_OBSERVER_ROLE_ID ?? '').trim() || null;

  let webPollTimer: ReturnType<typeof setInterval> | null = null;
  let metaSyncTimer: ReturnType<typeof setInterval> | null = null;
  let lastWebActionTs = 0;

  discord.onEvent(async (event) => {
    await runtime.dispatchEvent(event);
    if (event.type === 'ready' && cloudflare?.isConfigured()) {
      const targetGuilds = primaryGuildId ? [primaryGuildId] : [...event.guildIds];
      for (const g of targetGuilds) {
        await syncWebPortalMetadata({ guildId: g, cloudflare, runtime, discord, observerRoleId });
      }
      if (!webPollTimer && targetGuilds.length > 0) {
        webPollTimer = setInterval(() => {
          for (const g of targetGuilds) {
            void pollAndDispatchWebActions({
              guildId: g,
              sinceMs: lastWebActionTs,
              cloudflare,
              storage,
              runtime,
              signingKey,
              discord,
              observerRoleId,
            }).then((ts) => {
              lastWebActionTs = Math.max(lastWebActionTs, ts);
            });
          }
        }, 15_000);
        webPollTimer.unref();
      }
      if (!metaSyncTimer && targetGuilds.length > 0) {
        metaSyncTimer = setInterval(() => {
          for (const g of targetGuilds) {
            void syncWebPortalMetadata({ guildId: g, cloudflare, runtime, discord, observerRoleId });
          }
        }, 60 * 60_000);
        metaSyncTimer.unref();
      }
    }
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[host:boot] ${signal} received; shutting down gracefully.`);
    if (webPollTimer) clearInterval(webPollTimer);
    if (metaSyncTimer) clearInterval(metaSyncTimer);
    await runtime.shutdown().catch(() => {});
    await discord.disconnect().catch(() => {});
    storage.close();
    process.exit(0);
  };
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));

  await discord.connect();
  runtime.startSchedules();
  console.log(
    `[host:boot] Sakana Polity OS online (constitution ${INITIAL_CONSTITUTION.version}, domains=${runtime.getStatus().loadedDomains.length}, isolatedIpc=${Boolean(ipcClient)})`,
  );
}

const isDirectMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isDirectMain) {
  main().catch((error) => {
    console.error('[host:boot] Fatal error:', error);
    process.exit(1);
  });
}
