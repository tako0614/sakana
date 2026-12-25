import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { POLITY_CONFIG } from '../config.js';
import { classifyAmendmentTier } from '../constitution/amendment.js';
import { computeAuditHash, GENESIS_AUDIT_HASH, type AuditBlock } from '../constitution/audit.js';
import { INITIAL_CONSTITUTION } from '../constitution/charter.js';
import type { ConstitutionalRuntime } from '../constitution/runtime.js';
import type { CloudflarePhysicsBridge } from './physics/cloudflare.js';
import type { DiscordPhysicsGateway } from './physics/discord.js';
import { listAllowedPublicLawFiles } from './physics/public-code.js';
import type { PolityStorage } from './physics/storage.js';
import type { SignedHumanAction } from './physics/types.js';

/**
 * Host Audit Chain, Slash-Command Hash Sync & Cloudflare Portal Sync (`host/sync.ts`).
 * Extracted from `host/boot.ts` to keep startup wiring crisp and single-responsibility.
 */

export function detectActiveCommit(repoDir: string): string {
  if (process.env.POLITY_ACTIVE_COMMIT?.trim()) return process.env.POLITY_ACTIVE_COMMIT.trim();
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch {
    return 'uncommitted-local';
  }
}

export function detectActiveVersion(repoDir: string): string {
  if (process.env.POLITY_ACTIVE_VERSION?.trim()) return process.env.POLITY_ACTIVE_VERSION.trim();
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

export function detectPublicRepoUrl(): string | null {
  const explicit = process.env.POLITY_PUBLIC_MIRROR_URL?.trim();
  if (explicit && /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(explicit.replace(/\/+$/, ''))) {
    return explicit.replace(/\/+$/, '');
  }
  const remote = process.env.POLITY_PUBLIC_MIRROR_REMOTE?.trim() ?? '';
  const m = remote.match(/^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/);
  if (m) return `https://github.com/${m[1]}`;
  const fallback = POLITY_CONFIG.mirror.publicUrl.trim().replace(/\/+$/, '');
  return /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(fallback) ? fallback : null;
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
 * Pulls Watchdog-IPC-verified Web OAuth actions from Cloudflare Worker, deduplicates them
 * at-most-once via `processed_web_actions`, and dispatches them into the ConstitutionalRuntime.
 * ZERO standalone signing/role-checking branches: Watchdog IPC (`verify_web_action`) is the
 * single privileged authority for HMAC and live Discord role verification.
 */
export async function pollAndDispatchWebActions(options: {
  readonly guildId: string;
  readonly sinceMs: number;
  readonly cloudflare: CloudflarePhysicsBridge;
  readonly storage: PolityStorage;
  readonly runtime: ConstitutionalRuntime;
}): Promise<number> {
  const persistedCursor = options.storage.getLastProcessedWebActionTs(options.guildId);
  let maxTs = Math.max(options.sinceMs, persistedCursor);
  let retryableFailureFloor: number | null = null;

  for (let page = 0; page < 5; page++) {
    const querySince = maxTs > 0 ? maxTs - 1 : 0;
    const pullRes =
      typeof options.cloudflare.pullPendingWebActionsWithFailures === 'function'
        ? await options.cloudflare
            .pullPendingWebActionsWithFailures(options.guildId, querySince)
            .catch(() => ({ actions: [] as SignedHumanAction[], rawCount: 0, minRetryableFailureTs: null }))
        : await options.cloudflare
            .pullPendingWebActions(options.guildId, querySince)
            .then((actions) => ({ actions, rawCount: actions.length, minRetryableFailureTs: null }))
            .catch(() => ({ actions: [] as SignedHumanAction[], rawCount: 0, minRetryableFailureTs: null }));
    const pulled = pullRes.actions;
    if (pullRes.minRetryableFailureTs !== null) {
      retryableFailureFloor =
        retryableFailureFloor === null
          ? pullRes.minRetryableFailureTs
          : Math.min(retryableFailureFloor, pullRes.minRetryableFailureTs);
    }
    if (pulled.length === 0) break;

    let dispatchedThisPage = 0;
    for (const action of pulled) {
      if (options.storage.hasProcessedWebAction(action.actionId)) {
        if (retryableFailureFloor === null || action.timestampMs < retryableFailureFloor) {
          maxTs = Math.max(maxTs, action.timestampMs);
        }
        continue;
      }
      await options.runtime.dispatchEvent({ type: 'webAction', action });
      options.storage.markWebActionProcessed(action.actionId, action.guildId, action.timestampMs);
      if (retryableFailureFloor === null || action.timestampMs < retryableFailureFloor) {
        maxTs = Math.max(maxTs, action.timestampMs);
      }
      dispatchedThisPage += 1;
    }

    if (pullRes.rawCount < 200 || dispatchedThisPage === 0) break;
  }
  return retryableFailureFloor !== null ? Math.min(maxTs, Math.max(0, retryableFailureFloor - 1)) : maxTs;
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
  const storage = (options.storage ?? options.runtime.host.storage) as PolityStorage | null | undefined;

  // 1. Executable Constitution Kernel Parameters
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

  // 2. Active Law Modules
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
      value: { activeCommit, commandNames: runtimeStatus.commandNames, modules: modulesPayload },
      updatedAtMs: now,
    })
    .catch(() => {});

  // 3. Hash-Gated Public Codebase Snapshot (`constitution/**`, `laws/**`, `worker/src/polity/**`)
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
    if (snapDigest !== (storage?.getLawKv<string>('host', `code_snapshot_hash:${options.guildId}`) ?? '')) {
      let allOk = true;
      for (let i = 0; i < filesPayload.length; i += 30) {
        const chunk = filesPayload.slice(i, i + 30);
        const res = await options.cloudflare
          .pushJson('/api/polity/code-snapshot', {
            guildId: options.guildId,
            commitSha: activeCommit,
            files: chunk,
            updatedAtMs: now,
            finalize: i + 30 >= filesPayload.length,
          })
          .catch(() => ({ ok: false }));
        if (!res.ok) {
          allOk = false;
          break;
        }
      }
      if (allOk && storage) storage.setLawKv('host', `code_snapshot_hash:${options.guildId}`, snapDigest, now);
    }
  } catch {
    // Non-fatal if repoDir unavailable in minimal test harness.
  }

  // 4. Anonymized Telemetry + Hash-Gated Executive/Audit/Context Backfills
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

      const safeParse = <T>(raw: unknown, fallback: T): T => {
        if (typeof raw !== 'string' || !raw.trim()) return fallback;
        try {
          return JSON.parse(raw) as T;
        } catch {
          return fallback;
        }
      };

      const execRuns = storage.polityDb
        .prepare(`SELECT * FROM executive_runs WHERE guild_id = ? ORDER BY started_at_ms DESC LIMIT 20`)
        .all(options.guildId) as Array<Record<string, unknown>>;
      const execDigest = createHash('sha256')
        .update(execRuns.map((r) => `${r.run_id}:${r.status}:${r.finished_at_ms}:${r.veto_tally_json}`).join('|'))
        .digest('hex');
      if (execDigest !== (storage.getLawKv<string>('host', `exec_sync_hash:${options.guildId}`) ?? '')) {
        let execAllOk = true;
        for (const r of execRuns) {
          const res = await options.cloudflare
            .pushJson('/api/polity/executive-run', {
              guildId: String(r.guild_id),
              runId: String(r.run_id),
              triggerId: String(r.trigger_id),
              triggerReason: String(r.trigger_reason),
              status: String(r.status),
              summary: String(r.summary ?? ''),
              actions: safeParse(r.actions_json, []),
              initiatedProposalId: r.initiated_proposal_id ? String(r.initiated_proposal_id) : null,
              vetoTally: safeParse(r.veto_tally_json, { approve: 0, reject: 0 }),
              startedAtMs: Number(r.started_at_ms),
              finishedAtMs: r.finished_at_ms ? Number(r.finished_at_ms) : null,
            })
            .catch(() => ({ ok: false }));
          if (!res.ok) execAllOk = false;
        }
        if (execAllOk) storage.setLawKv('host', `exec_sync_hash:${options.guildId}`, execDigest, now);
      }

      const recentAuditRows = storage.polityDb
        .prepare(
          `SELECT seq, created_at_ms, event_type, guild_id, old_commit, new_commit, payload_json, prev_hash, entry_hash
           FROM audit_chain ORDER BY seq DESC LIMIT 250`,
        )
        .all() as Array<Record<string, unknown>>;
      const latestAuditHash = String(recentAuditRows[0]?.entry_hash ?? '');
      if (recentAuditRows.length > 0 && latestAuditHash !== (storage.getLawKv<string>('host', `audit_sync_hash:${options.guildId}`) ?? '')) {
        const blocks = recentAuditRows.reverse().map((b) => ({
          seq: Number(b.seq),
          createdAtMs: Number(b.created_at_ms),
          eventType: String(b.event_type),
          guildId: b.guild_id ? String(b.guild_id) : null,
          oldCommit: b.old_commit ? String(b.old_commit) : null,
          newCommit: b.new_commit ? String(b.new_commit) : null,
          payload: safeParse(b.payload_json, {}),
          prevHash: String(b.prev_hash),
          entryHash: String(b.entry_hash),
        }));
        let auditAllOk = true;
        for (let i = 0; i < blocks.length; i += 50) {
          const res = await options.cloudflare.pushJson('/api/polity/audit-batch', { blocks: blocks.slice(i, i + 50) }).catch(() => ({ ok: false }));
          if (!res.ok) auditAllOk = false;
        }
        if (auditAllOk) storage.setLawKv('host', `audit_sync_hash:${options.guildId}`, latestAuditHash, now);
      }

      const lastCtxSyncMs = storage.getLawKv<number>('host', `ctx_sync_watermark_v2:${options.guildId}`) ?? 0;
      const ctxRows = storage.polityDb
        .prepare(
          `SELECT user_id, human_text, auto_draft, human_updated_at_ms, auto_updated_at_ms, deleted_at_ms, auto_update_enabled
           FROM citizen_contexts
           WHERE guild_id = ?
             AND MAX(COALESCE(human_updated_at_ms, 0), COALESCE(auto_updated_at_ms, 0), COALESCE(deleted_at_ms, 0)) >= ?
           ORDER BY MAX(COALESCE(human_updated_at_ms, 0), COALESCE(auto_updated_at_ms, 0), COALESCE(deleted_at_ms, 0)) ASC
           LIMIT 500`,
        )
        .all(options.guildId, lastCtxSyncMs) as Array<Record<string, unknown>>;
      let ctxAllOk = true;
      let maxCtxTs = lastCtxSyncMs;
      for (const c of ctxRows) {
        const isDeleted = c.deleted_at_ms != null;
        const autoUpdateEnabled = isDeleted ? false : Number(c.auto_update_enabled ?? 1) !== 0;
        const humanText = isDeleted ? '' : String(c.human_text ?? '');
        const autoDraft = isDeleted ? '' : String(c.auto_draft ?? '');
        const hTs = Number(c.human_updated_at_ms ?? 0);
        const aTs = Number(c.auto_updated_at_ms ?? 0);
        let effectiveText = '';
        if (!isDeleted) {
          if (!autoUpdateEnabled) effectiveText = humanText.trim() ? humanText : autoDraft;
          else if (humanText.trim() && autoDraft.trim()) effectiveText = aTs > hTs ? autoDraft : humanText;
          else effectiveText = humanText.trim() ? humanText : autoDraft;
        }
        const rowUpdatedMs =
          Math.max(hTs, aTs, Number(c.deleted_at_ms ?? 0)) || now;
        const res = await options.cloudflare
          .pushJson('/api/polity/context', {
            guildId: options.guildId,
            userId: String(c.user_id),
            humanText,
            autoDraft,
            effectiveText,
            autoUpdateEnabled,
            maxChars: INITIAL_CONSTITUTION.maxCitizenContextChars,
            updatedAtMs: rowUpdatedMs,
          })
          .catch(() => ({ ok: false }));
        if (res.ok) maxCtxTs = Math.max(maxCtxTs, rowUpdatedMs);
        else ctxAllOk = false;
      }
      if (ctxAllOk && ctxRows.length > 0) {
        storage.setLawKv('host', `ctx_sync_watermark_v2:${options.guildId}`, maxCtxTs + 1, now);
      }

      const lastCaseSyncMs = storage.getLawKv<number>('host', `police_cases_sync_watermark:${options.guildId}`) ?? 0;
      const caseRows = storage.polityDb
        .prepare(
          `SELECT case_id, guild_id, rule_id, target_user_id, status, severity,
                  evidence_summary, defense_text, verdict_json, created_at_ms, updated_at_ms
           FROM law_cases
           WHERE guild_id = ? AND updated_at_ms >= ?
           ORDER BY updated_at_ms ASC
           LIMIT 250`,
        )
        .all(options.guildId, lastCaseSyncMs) as Array<Record<string, unknown>>;
      let caseAllOk = true;
      let maxCaseTs = lastCaseSyncMs;
      for (const lc of caseRows) {
        const caseId = String(lc.case_id);
        let verdictReason = '';
        if (lc.verdict_json) {
          try {
            const parsed = JSON.parse(String(lc.verdict_json)) as { reason?: unknown };
            if (typeof parsed.reason === 'string') verdictReason = parsed.reason.slice(0, 500);
          } catch {
            // ignore malformed verdict json
          }
        }
        const activeSanction = storage.polityDb
          .prepare(
            `SELECT kind, reason, expires_at_ms FROM law_sanctions
             WHERE guild_id = ? AND case_id = ? AND status = 'active' AND expires_at_ms > ?
             ORDER BY expires_at_ms DESC LIMIT 1`,
          )
          .get(options.guildId, caseId, now) as { kind?: string; reason?: string; expires_at_ms?: number } | undefined;
        const activeSanctionSummary = activeSanction
          ? `${activeSanction.kind === 'role' ? 'ロール制限' : 'タイムアウト'}: ${String(activeSanction.reason ?? '')}`.slice(0, 300)
          : '';
        const activeSanctionExpiresAtMs = activeSanction?.expires_at_ms ? Number(activeSanction.expires_at_ms) : null;
        const rowUpdatedMs = Number(lc.updated_at_ms ?? now);
        const res = await options.cloudflare
          .pushJson('/api/polity/police-case', {
            guildId: options.guildId,
            caseId,
            ruleId: String(lc.rule_id ?? ''),
            targetUserId: String(lc.target_user_id ?? ''),
            status: String(lc.status ?? 'awaiting_defense'),
            severity: String(lc.severity ?? 'medium'),
            evidenceSummary: String(lc.evidence_summary ?? ''),
            defenseText: lc.defense_text != null ? String(lc.defense_text) : null,
            verdictReason,
            activeSanctionSummary,
            activeSanctionExpiresAtMs,
            createdAtMs: Number(lc.created_at_ms ?? now),
            updatedAtMs: rowUpdatedMs,
          })
          .catch(() => ({ ok: false }));
        if (res.ok) maxCaseTs = Math.max(maxCaseTs, rowUpdatedMs);
        else caseAllOk = false;
      }
      if (caseAllOk && caseRows.length > 0) {
        storage.setLawKv('host', `police_cases_sync_watermark:${options.guildId}`, maxCaseTs + 1, now);
      }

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
