import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyAmendmentTier } from '../constitution/amendment.js';
import { computeAuditHash, GENESIS_AUDIT_HASH, type AuditBlock } from '../constitution/audit.js';
import { INITIAL_CONSTITUTION } from '../constitution/charter.js';
import { ConstitutionalRuntime } from '../constitution/runtime.js';
import type { HostRuntimeBridge } from '../constitution/types.js';
import { createAllLawModules } from '../laws/index.js';
import { listAllowedPublicLawFiles, registerLivePolityInspector } from './physics/public-code.js';
import { PhysicsAiClient } from './physics/ai.js';
import { CloudflarePhysicsBridge } from './physics/cloudflare.js';
import { DiscordPhysicsGateway } from './physics/discord.js';
import { loadOrCreateSigningKey, signHumanAction } from './physics/signing.js';
import { PolityStorage } from './physics/storage.js';
import type { SignedHumanAction } from './physics/types.js';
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

function detectActiveVersion(repoDir: string): string {
  if (process.env.POLITY_ACTIVE_VERSION?.trim()) {
    return process.env.POLITY_ACTIVE_VERSION.trim();
  }
  try {
    const exact = execFileSync('git', ['describe', '--tags', '--exact-match', '--match', 'v*.*.*'], {
      cwd: repoDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (exact) return exact;
  } catch {
    // Fallback when HEAD is untagged.
  }
  return 'v1.0.0';
}

function detectPublicRepoUrl(): string | null {
  const explicit = process.env.POLITY_PUBLIC_MIRROR_URL?.trim();
  if (explicit && /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(explicit.replace(/\/+$/, ''))) {
    return explicit.replace(/\/+$/, '');
  }
  const remote = process.env.POLITY_PUBLIC_MIRROR_REMOTE?.trim() ?? '';
  const m = remote.match(/^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/);
  return m ? `https://github.com/${m[1]}` : null;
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
  // SQLite BEGIN IMMEDIATE transaction guarantees strictly linear, collision-free
  // SHA-256 hash chaining even under concurrent writes across Watchdog & child slot processes!
  const writeTx = storage.polityDb.transaction((): AuditBlock => {
    const prevRow = storage.polityDb
      .prepare(`SELECT created_at_ms, entry_hash FROM audit_chain ORDER BY seq DESC LIMIT 1`)
      .get() as { created_at_ms?: number; entry_hash?: string } | undefined;
    const prevHash = prevRow?.entry_hash ?? GENESIS_AUDIT_HASH;
    const prevCreatedMs = typeof prevRow?.created_at_ms === 'number' ? prevRow.created_at_ms : 0;
    const createdAtMs = Math.max(Date.now(), prevCreatedMs + 1);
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
    return { ...input, seq: Number(res.lastInsertRowid), entryHash };
  });

  const block = writeTx.immediate();
  if (cloudflare?.isConfigured()) {
    void cloudflare.pushJson('/api/polity/audit', block).catch(() => {});
  }
  return block;
}

/**
 * Automatically syncs Discord guild slash commands on boot ONLY when the serialized
 * command schema hash changed (e.g., after AI legislates a new command and Slot B boots).
 */
export async function syncSlashCommandsIfChanged(options: {
  readonly guildId: string;
  readonly discord: Pick<DiscordPhysicsGateway, 'syncSlashCommands'>;
  readonly runtime: ConstitutionalRuntime;
  readonly storage: PolityStorage;
}): Promise<{ readonly synced: boolean; readonly commandCount: number; readonly hash: string }> {
  const commands = options.runtime.getCommandJsonList();
  const hash = createHash('sha256').update(JSON.stringify(commands)).digest('hex');
  const kvKey = `commands_hash:${options.guildId}`;
  const prevHash = options.storage.getLawKv<string>('host', kvKey) ?? '';
  if (prevHash === hash) {
    return { synced: false, commandCount: commands.length, hash };
  }
  await options.discord.syncSlashCommands(commands as never, options.guildId);
  options.storage.setLawKv('host', kvKey, hash, Date.now());
  return { synced: true, commandCount: commands.length, hash };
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
  const persistedCursor = options.storage.getLastProcessedWebActionTs(options.guildId);
  let maxTs = Math.max(options.sinceMs, persistedCursor);
  const obsRoleId = options.observerRoleId?.trim() || null;

  // Drain up to 5 pages (1,000 actions) per poll cycle so traffic spikes clear promptly
  for (let page = 0; page < 5; page++) {
    const querySince = maxTs > 0 ? maxTs - 1 : 0;
    const pulled = await options.cloudflare.pullPendingWebActions(options.guildId, querySince).catch(() => []);
    if (pulled.length === 0) break;

    let dispatchedThisPage = 0;
    for (const rawAction of pulled) {
      maxTs = Math.max(maxTs, rawAction.timestampMs);
      if (options.storage.hasProcessedWebAction(rawAction.actionId)) {
        continue;
      }
      let finalAction: SignedHumanAction = rawAction;

      const isObserverAction =
        rawAction.kind === 'observer_vote_approve' ||
        rawAction.kind === 'observer_vote_reject' ||
        rawAction.kind === 'observer_rollback' ||
        rawAction.kind === 'observer_executive_approve' ||
        rawAction.kind === 'observer_executive_veto';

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
      options.storage.markWebActionProcessed(rawAction.actionId, rawAction.guildId, rawAction.timestampMs);
      dispatchedThisPage += 1;
    }

    if (pulled.length < 200 || dispatchedThisPage === 0) break;
  }
  return maxTs;
}

export async function syncWebPortalMetadata(options: {
  readonly guildId: string;
  readonly cloudflare: CloudflarePhysicsBridge;
  readonly runtime: ConstitutionalRuntime;
  readonly storage?: PolityStorage | null;
  readonly discord?: DiscordPhysicsGateway | null;
  readonly observerRoleId?: string | null;
}): Promise<void> {
  if (!options.cloudflare.isConfigured()) return;
  const now = Date.now();
  const repoDir = options.runtime.host.repoDir;
  const activeCommit = options.runtime.host.activeCommit;
  const runtimeStatus = options.runtime.getStatus();

  // 1. Executable Constitution Kernel Parameters (pure code, zero prose duplication)
  const activeVersion = detectActiveVersion(repoDir);
  const publicRepoUrl = detectPublicRepoUrl();
  await options.cloudflare
    .pushJson('/api/polity/meta', {
      guildId: options.guildId,
      key: 'charter',
      value: {
        version: INITIAL_CONSTITUTION.version,
        activeVersion,
        ...(publicRepoUrl ? { publicRepoUrl } : {}),
        activeCommit,
        canonicalLawModel: INITIAL_CONSTITUTION.canonicalLawModel,
        canonicalBallotModel: INITIAL_CONSTITUTION.canonicalBallotModel,
        canonicalEmbeddingModel: INITIAL_CONSTITUTION.canonicalEmbeddingModel,
        maxCitizenContextChars: INITIAL_CONSTITUTION.maxCitizenContextChars,
        ordinaryPostVetoWindowMs: INITIAL_CONSTITUTION.ordinaryPostVetoWindowMs,
        restrictedPreVetoWindowMs: INITIAL_CONSTITUTION.restrictedPreVetoWindowMs,
        constitutionalApprovalWindowMs: INITIAL_CONSTITUTION.constitutionalApprovalWindowMs,
        circuitBreakerThreshold: INITIAL_CONSTITUTION.circuitBreakerThreshold,
        circuitBreakerCooldownMs: INITIAL_CONSTITUTION.circuitBreakerCooldownMs,
        defaultEventTimeoutMs: INITIAL_CONSTITUTION.defaultEventTimeoutMs,
        constitutionalProtectedPaths: INITIAL_CONSTITUTION.constitutionalProtectedPaths,
        forbiddenPatchPrefixes: INITIAL_CONSTITUTION.forbiddenPatchPrefixes,
      },
      updatedAtMs: now,
    })
    .catch(() => {});

  // 2. Unified Active Law Modules
  const manifests = options.runtime.listManifests();
  const trippedSet = new Set(runtimeStatus.trippedDomains.map((t) => t.domain));
  const modulesPayload = manifests.map((m) => {
    const lawMdPath = join(repoDir, 'laws', m.domain, 'LAW.md');
    const lawMd = existsSync(lawMdPath) ? readFileSync(lawMdPath, 'utf8').slice(0, 6000) : '';
    return {
      domain: m.domain,
      title: m.title,
      version: m.version,
      tier: classifyAmendmentTier([`laws/${m.domain}/index.ts`], INITIAL_CONSTITUTION),
      summary: m.summary,
      capabilities: m.capabilities,
      dependsOn: m.dependsOn ?? [],
      schedules: (m.schedules ?? []).map((s) => ({ id: s.id, intervalMs: s.intervalMs })),
      health: trippedSet.has(m.domain) ? 'tripped' : 'healthy',
      lawMd,
    };
  });

  await options.cloudflare
    .pushJson('/api/polity/meta', {
      guildId: options.guildId,
      key: 'laws',
      value: {
        activeCommit,
        commandNames: runtimeStatus.commandNames,
        modules: modulesPayload,
      },
      updatedAtMs: now,
    })
    .catch(() => {});

  // 3. 2B Public Codebase Snapshot (`constitution/**`, `laws/**`, `worker/src/polity/**` — NEVER `host/**` or secrets)
  //    Hash-gated & chunked so unchanged snapshots skip redundant uploads and large trees never exceed Worker limits.
  const storageForSnap = (options.storage ?? options.runtime.host.storage) as PolityStorage | null | undefined;
  try {
    const allowedFiles = listAllowedPublicLawFiles(repoDir);
    const filesPayload = allowedFiles.map((relPath) => {
      const content = readFileSync(join(repoDir, relPath), 'utf8');
      return {
        path: relPath,
        tier: classifyAmendmentTier([relPath], INITIAL_CONSTITUTION),
        sha256: createHash('sha256').update(content).digest('hex'),
        sizeBytes: Buffer.byteLength(content, 'utf8'),
        content,
      };
    });
    const snapDigest = createHash('sha256')
      .update(`${activeCommit}|${filesPayload.map((f) => `${f.path}:${f.sha256}`).join('|')}`)
      .digest('hex');
    const prevSnapDigest = storageForSnap?.getLawKv<string>('host', `code_snapshot_hash:${options.guildId}`) ?? '';
    if (snapDigest !== prevSnapDigest) {
      const chunkSize = 30;
      let allOk = true;
      for (let i = 0; i < filesPayload.length; i += chunkSize) {
        const chunk = filesPayload.slice(i, i + chunkSize);
        const isLast = i + chunkSize >= filesPayload.length;
        const res = await options.cloudflare
          .pushJson('/api/polity/code-snapshot', {
            guildId: options.guildId,
            commitSha: activeCommit,
            files: chunk,
            updatedAtMs: now,
            finalize: isLast,
          })
          .catch(() => ({ ok: false }));
        if (!res.ok) {
          allOk = false;
          break;
        }
      }
      if (allOk && storageForSnap) {
        storageForSnap.setLawKv('host', `code_snapshot_hash:${options.guildId}`, snapDigest, now);
      }
    }
  } catch {
    // Non-fatal if repoDir unavailable in minimal test harness.
  }

  // 4. Anonymized Live Runtime Telemetry (Case counts, Context stats, AI Spend Ledger, Sub-Polities)
  const storage = (options.storage ?? options.runtime.host.storage) as PolityStorage | null | undefined;
  if (storage?.polityDb) {
    try {
      const caseStats = storage.polityDb
        .prepare(`SELECT rule_id AS ruleId, status, COUNT(*) AS count FROM law_cases WHERE guild_id = ? GROUP BY rule_id, status`)
        .all(options.guildId);
      const contextStats = storage.polityDb
        .prepare(
          `SELECT
             SUM(CASE WHEN LENGTH(TRIM(human_text)) > 0 THEN 1 ELSE 0 END) AS humanCount,
             SUM(CASE WHEN LENGTH(TRIM(human_text)) = 0 AND deleted_at_ms IS NULL AND LENGTH(TRIM(auto_draft)) > 0 THEN 1 ELSE 0 END) AS autoDraftCount,
             SUM(CASE WHEN deleted_at_ms IS NOT NULL THEN 1 ELSE 0 END) AS deletedUnknownCount
           FROM citizen_contexts WHERE guild_id = ?`,
        )
        .get(options.guildId) as Record<string, unknown> | undefined;
      const aiLedger = storage.polityDb
        .prepare(
          `SELECT role, provider, model, COUNT(*) AS calls,
                  SUM(prompt_tokens) AS promptTokens, SUM(completion_tokens) AS completionTokens,
                  ROUND(SUM(estimated_usd), 6) AS estimatedUsd
           FROM ai_spend_ledger
           WHERE guild_id = ? OR guild_id IS NULL
           GROUP BY role, provider, model
           ORDER BY calls DESC LIMIT 20`,
        )
        .all(options.guildId);

      await options.cloudflare
        .pushJson('/api/polity/meta', {
          guildId: options.guildId,
          key: 'telemetry',
          value: {
            activeCommit,
            loadedDomains: runtimeStatus.loadedDomains.length,
            trippedDomains: runtimeStatus.trippedDomains,
            caseStats,
            contextStats: {
              humanCount: Number(contextStats?.humanCount ?? 0),
              autoDraftCount: Number(contextStats?.autoDraftCount ?? 0),
              deletedUnknownCount: Number(contextStats?.deletedUnknownCount ?? 0),
            },
            aiLedger,
          },
          updatedAtMs: now,
        })
        .catch(() => {});

      // Sync recent Executive Runs (with Observer Veto tallies) to Web console
      const execRuns = storage.polityDb
        .prepare(`SELECT * FROM executive_runs WHERE guild_id = ? ORDER BY started_at_ms DESC LIMIT 20`)
        .all(options.guildId) as Array<Record<string, unknown>>;
      for (const r of execRuns) {
        await options.cloudflare
          .pushJson('/api/polity/executive-run', {
            guildId: String(r.guild_id),
            runId: String(r.run_id),
            triggerId: String(r.trigger_id),
            triggerReason: String(r.trigger_reason),
            status: String(r.status),
            summary: String(r.summary ?? ''),
            actions: JSON.parse(String(r.actions_json || '[]')),
            initiatedProposalId: r.initiated_proposal_id ? String(r.initiated_proposal_id) : null,
            vetoTally: JSON.parse(String(r.veto_tally_json || '{"approve":0,"reject":0}')),
            startedAtMs: Number(r.started_at_ms),
            finishedAtMs: r.finished_at_ms ? Number(r.finished_at_ms) : null,
          })
          .catch(() => {});
      }

      // Backfill recent audit_chain blocks in chunks so transient network blips NEVER leave a broken SHA-256 chain on Web
      const recentAuditRows = storage.polityDb
        .prepare(
          `SELECT seq, created_at_ms, event_type, guild_id, old_commit, new_commit, payload_json, prev_hash, entry_hash
           FROM audit_chain ORDER BY seq DESC LIMIT 250`,
        )
        .all() as Array<Record<string, unknown>>;
      if (recentAuditRows.length > 0) {
        const blocks = recentAuditRows.reverse().map((b) => ({
          seq: Number(b.seq),
          createdAtMs: Number(b.created_at_ms),
          eventType: String(b.event_type),
          guildId: b.guild_id ? String(b.guild_id) : null,
          oldCommit: b.old_commit ? String(b.old_commit) : null,
          newCommit: b.new_commit ? String(b.new_commit) : null,
          payload: JSON.parse(String(b.payload_json || '{}')),
          prevHash: String(b.prev_hash),
          entryHash: String(b.entry_hash),
        }));
        for (let i = 0; i < blocks.length; i += 50) {
          await options.cloudflare.pushJson('/api/polity/audit-batch', { blocks: blocks.slice(i, i + 50) }).catch(() => {});
        }
      }

      // Backfill existing citizen contexts (human + opt-in reference drafts) so Web `/context` always stays consistent
      const ctxRows = storage.polityDb
        .prepare(
          `SELECT user_id, human_text, auto_draft, human_updated_at_ms, auto_updated_at_ms
           FROM citizen_contexts
           WHERE guild_id = ? AND (LENGTH(TRIM(human_text)) > 0 OR (deleted_at_ms IS NULL AND LENGTH(TRIM(auto_draft)) > 0))
           LIMIT 300`,
        )
        .all(options.guildId) as Array<Record<string, unknown>>;
      for (const c of ctxRows) {
        await options.cloudflare
          .pushJson('/api/polity/context', {
            guildId: options.guildId,
            userId: String(c.user_id),
            humanText: String(c.human_text ?? ''),
            autoDraft: String(c.auto_draft ?? ''),
            maxChars: INITIAL_CONSTITUTION.maxCitizenContextChars,
            updatedAtMs: Number(c.human_updated_at_ms ?? c.auto_updated_at_ms ?? now),
          })
          .catch(() => {});
      }

      // Prune processed_web_actions older than 30 days (preserving each guild's latest cursor row)
      if (typeof storage.pruneOldProcessedWebActions === 'function') {
        storage.pruneOldProcessedWebActions(now - 30 * 24 * 60 * 60_000);
      }
    } catch {
      // Non-fatal telemetry sync error.
    }
  }

  // 5. Observer Roster Sync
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
  const repoDir = options.repoDir ?? (process.env.POLITY_REPO_DIR?.trim() || REPO_ROOT);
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

  const host: HostRuntimeBridge = {
    repoDir,
    activeCommit: detectActiveCommit(repoDir),
    canonicalAi: (req) => ai.complete({ ...req, strictCanonical: true }),
    societyAi: (req) => ai.complete({ ...req, strictCanonical: false }),
    embedTexts: (texts, model) =>
      ai.embedTexts(texts, { model: model ?? INITIAL_CONSTITUTION.canonicalEmbeddingModel, domain: 'democracy' }),
    ballotDecide: (req) => ai.decide(req),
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

  // Bind live read-only inspector so Vexちゃん's `governance` tool directly reads
  // active manifests and 2B code files (`constitution/**`, `laws/**`).
  registerLivePolityInspector({
    repoDir,
    activeCommit: host.activeCommit,
    listManifests: () => runtime.listManifests(),
    getHealthStatus: () => {
      const s = runtime.getStatus();
      return { loadedDomains: s.loadedDomains, trippedDomains: s.trippedDomains.map((t) => t.domain) };
    },
  });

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
    if (event.type === 'ready') {
      const targetGuilds = primaryGuildId ? [primaryGuildId] : [...event.guildIds];
      // Automatically register/update Discord slash commands ONLY when command schemas actually changed!
      for (const g of targetGuilds) {
        await syncSlashCommandsIfChanged({ guildId: g, discord, runtime, storage })
          .then((r) => {
            if (r.synced) console.log(`[host:boot] Synced ${r.commandCount} slash commands for guild ${g} (hash=${r.hash.slice(0, 10)})`);
          })
          .catch((err) => {
            console.warn(`[host:boot] Slash command sync failed for guild ${g}:`, err instanceof Error ? err.message : String(err));
          });
      }
      if (!cloudflare?.isConfigured()) return;
      for (const g of targetGuilds) {
        await syncWebPortalMetadata({ guildId: g, cloudflare, runtime, storage, discord, observerRoleId });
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
            void syncWebPortalMetadata({ guildId: g, cloudflare, runtime, storage, discord, observerRoleId });
          }
        }, 10 * 60_000);
        metaSyncTimer.unref();
      }
    }
  });

  let shuttingDown = false;
  const shutdown = async (signal: string, exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[host:boot] ${signal} received; shutting down gracefully (exit=${exitCode}).`);
    if (webPollTimer) clearInterval(webPollTimer);
    if (metaSyncTimer) clearInterval(metaSyncTimer);
    await runtime.shutdown().catch(() => {});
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
      appendAuditToStorage(storage, { eventType: 'unhandled_rejection', payload: { detail: detail.slice(0, 400) } }, cloudflare);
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
