import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeAuditHash, GENESIS_AUDIT_HASH, type AuditBlock } from '../constitution/audit.js';
import { INITIAL_CONSTITUTION } from '../constitution/charter.js';
import { ConstitutionalRuntime } from '../constitution/runtime.js';
import type { HostRuntimeBridge } from '../constitution/types.js';
import { createAllLawModules } from '../laws/index.js';
import { PhysicsAiClient } from './physics/ai.js';
import { CloudflarePhysicsBridge } from './physics/cloudflare.js';
import { DiscordPhysicsGateway } from './physics/discord.js';
import { loadOrCreateSigningKey } from './physics/signing.js';
import { PolityStorage } from './physics/storage.js';
import type { AiRequest } from './physics/types.js';
import { PolityWatchdog } from './watchdog/index.js';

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

export function createHostPolityStack(options: {
  readonly repoDir?: string;
  readonly runtimeRootDir?: string;
  readonly signingKey?: string;
  readonly storage?: PolityStorage;
  readonly discord?: DiscordPhysicsGateway | null;
  readonly cloudflare?: CloudflarePhysicsBridge | null;
  readonly watchdog?: PolityWatchdog | null;
  readonly now?: () => number;
} = {}): {
  readonly runtime: ConstitutionalRuntime;
  readonly storage: PolityStorage;
  readonly ai: PhysicsAiClient;
  readonly signingKey: string;
} {
  const repoDir = options.repoDir ?? REPO_ROOT;
  const signingKey = options.signingKey ?? loadOrCreateSigningKey();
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
            storage,
          })
        : null;

  const watchdog =
    options.watchdog !== undefined
      ? options.watchdog
      : options.runtimeRootDir
        ? new PolityWatchdog({ repoDir, runtimeRootDir: options.runtimeRootDir, signingKey })
        : null;

  const host: HostRuntimeBridge = {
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
  };

  const runtime = new ConstitutionalRuntime({
    modules: createAllLawModules(),
    host,
    policy: INITIAL_CONSTITUTION,
    now: options.now,
  });

  return { runtime, storage, ai, signingKey };
}

async function main(): Promise<void> {
  if (process.argv.includes('--health-check')) {
    const storage = new PolityStorage({
      polityDbPath: ':memory:',
      databaseDbPath: ':memory:',
      archiveDbPath: ':memory:',
      memoryDbPath: ':memory:',
    });
    const { runtime } = createHostPolityStack({ storage, discord: null, cloudflare: null, watchdog: null });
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

  const signingKey = loadOrCreateSigningKey();
  const storage = new PolityStorage();
  const allowedGuildIds = (process.env.ALLOWED_GUILD_IDS ?? process.env.DISCORD_GUILD_ID ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const discord = new DiscordPhysicsGateway({
    token,
    clientId: process.env.DISCORD_CLIENT_ID,
    allowedGuildIds,
    signingKey,
    storage,
  });

  const runtimeRootDir = process.env.POLITY_RUNTIME_ROOT?.trim();
  const { runtime } = createHostPolityStack({ storage, discord, signingKey, runtimeRootDir });

  await runtime.reconcileAll();
  discord.onEvent(async (event) => {
    await runtime.dispatchEvent(event);
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[host:boot] ${signal} received; shutting down gracefully.`);
    await runtime.shutdown().catch(() => {});
    await discord.disconnect().catch(() => {});
    storage.close();
    process.exit(0);
  };
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));

  await discord.connect();
  runtime.startSchedules();
  console.log(`[host:boot] Sakana Polity OS online (constitution ${INITIAL_CONSTITUTION.version}, domains=${runtime.getStatus().loadedDomains.length})`);
}

const isDirectMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isDirectMain) {
  main().catch((error) => {
    console.error('[host:boot] Fatal error:', error);
    process.exit(1);
  });
}
