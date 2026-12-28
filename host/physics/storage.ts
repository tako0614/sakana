import type { PublicEnactment } from './enactment-history.js';
import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { POLITY_CONFIG, resolveConfigPath } from '../../config.js';
import type { SignedHumanAction } from './types.js';

export interface StoragePaths {
  readonly polityDbPath: string;
  readonly databaseDbPath: string;
  readonly archiveDbPath: string;
}

export function resolveStoragePaths(overrides: Partial<StoragePaths> = {}): StoragePaths {
  return {
    polityDbPath:
      overrides.polityDbPath ?? resolveConfigPath(process.env.POLITY_DB_PATH, POLITY_CONFIG.runtime.polityDbPath, 'polity.sqlite'),
    databaseDbPath:
      overrides.databaseDbPath ?? resolveConfigPath(process.env.DATABASE_PATH, POLITY_CONFIG.runtime.databaseDbPath, 'database.sqlite'),
    archiveDbPath:
      overrides.archiveDbPath ?? resolveConfigPath(process.env.ARCHIVE_DB_PATH, POLITY_CONFIG.runtime.archiveDbPath, 'archive.sqlite'),
  };
}

function openSqlite(filePath: string, readonly = false): Database.Database {
  if (filePath !== ':memory:' && !readonly) {
    mkdirSync(dirname(filePath), { recursive: true });
  }
  const db = new Database(filePath, { readonly, timeout: 30_000 });
  if (!readonly) {
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('foreign_keys = ON');
  }
  return db;
}

export class PolityStorage {
  readonly paths: StoragePaths;
  readonly polityDb: Database.Database;
  private databaseDbCache: Database.Database | null = null;
  private archiveDbRwCache: Database.Database | null = null;
  private archiveDbRoCache: Database.Database | null = null;

  constructor(overrides: Partial<StoragePaths> = {}, readonly enactments: readonly PublicEnactment[] = []) {
    this.paths = resolveStoragePaths(overrides);
    this.polityDb = openSqlite(this.paths.polityDbPath);
    this.initPolitySchema();
  }

  private initPolitySchema(): void {
    this.polityDb.exec(`
      CREATE TABLE IF NOT EXISTS physical_human_actions (
        action_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        guild_id TEXT NOT NULL,
        actor_user_id TEXT NOT NULL,
        actor_role_ids_json TEXT NOT NULL,
        target_id TEXT NOT NULL,
        source TEXT NOT NULL,
        timestamp_ms INTEGER NOT NULL,
        data_json TEXT NOT NULL,
        signature TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_pha_target ON physical_human_actions(guild_id, target_id, timestamp_ms);

      CREATE TABLE IF NOT EXISTS audit_chain (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at_ms INTEGER NOT NULL,
        event_type TEXT NOT NULL,
        guild_id TEXT,
        old_commit TEXT,
        new_commit TEXT,
        payload_json TEXT NOT NULL,
        prev_hash TEXT NOT NULL,
        entry_hash TEXT NOT NULL UNIQUE
      );

      CREATE TABLE IF NOT EXISTS ai_spend_ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at_ms INTEGER NOT NULL,
        day_utc TEXT NOT NULL,
        guild_id TEXT,
        domain TEXT NOT NULL,
        role TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        prompt_tokens INTEGER NOT NULL,
        completion_tokens INTEGER NOT NULL,
        cached_tokens INTEGER NOT NULL,
        estimated_usd REAL NOT NULL,
        status TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ai_spend_day ON ai_spend_ledger(day_utc, domain);

      CREATE TABLE IF NOT EXISTS citizen_contexts (
        guild_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        human_text TEXT NOT NULL DEFAULT '',
        auto_draft TEXT NOT NULL DEFAULT '',
        human_updated_at_ms INTEGER,
        auto_updated_at_ms INTEGER,
        deleted_at_ms INTEGER,
        auto_update_enabled INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (guild_id, user_id)
      );

      CREATE TABLE IF NOT EXISTS citizen_eval_cache (
        guild_id TEXT NOT NULL,
        proposal_key TEXT NOT NULL,
        user_id TEXT NOT NULL,
        context_hash TEXT NOT NULL,
        score REAL NOT NULL,
        weight REAL NOT NULL DEFAULT 1.0,
        presented_indices TEXT,
        reason TEXT NOT NULL DEFAULT '',
        evaluated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (guild_id, proposal_key, user_id, context_hash)
      );

      CREATE TABLE IF NOT EXISTS executive_runs (
        run_id TEXT PRIMARY KEY,
        guild_id TEXT NOT NULL,
        trigger_id TEXT NOT NULL,
        trigger_reason TEXT NOT NULL,
        status TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        actions_json TEXT NOT NULL DEFAULT '[]',
        initiated_proposal_id TEXT,
        discord_channel_id TEXT,
        discord_message_id TEXT,
        veto_tally_json TEXT NOT NULL DEFAULT '{"approve":0,"reject":0}',
        started_at_ms INTEGER NOT NULL,
        finished_at_ms INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_exec_runs_guild ON executive_runs(guild_id, started_at_ms);

      CREATE TABLE IF NOT EXISTS chronicle_docs (
        doc_key TEXT PRIMARY KEY,
        guild_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        content_md TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        source_cursor_ms INTEGER NOT NULL DEFAULT 0,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS proposals (
        proposal_id TEXT PRIMARY KEY,
        guild_id TEXT NOT NULL,
        tier TEXT NOT NULL,
        status TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        proposer_domain TEXT NOT NULL,
        base_commit TEXT NOT NULL,
        candidate_commit TEXT,
        branch_name TEXT,
        diff_text TEXT NOT NULL DEFAULT '',
        changed_files_json TEXT NOT NULL DEFAULT '[]',
        test_passed INTEGER NOT NULL DEFAULT 0,
        test_summary TEXT NOT NULL DEFAULT '',
        court_approved INTEGER NOT NULL DEFAULT 0,
        court_notes TEXT NOT NULL DEFAULT '',
        social_score_json TEXT NOT NULL DEFAULT '{}',
        discord_message_id TEXT,
        discord_channel_id TEXT,
        created_at_ms INTEGER NOT NULL,
        window_ends_at_ms INTEGER,
        enacted_at_ms INTEGER,
        post_veto_ends_at_ms INTEGER,
        resolved_at_ms INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_proposals_guild_status ON proposals(guild_id, status, created_at_ms);

      CREATE TABLE IF NOT EXISTS law_cases (
        case_id TEXT PRIMARY KEY,
        guild_id TEXT NOT NULL,
        rule_id TEXT NOT NULL,
        target_user_id TEXT NOT NULL,
        channel_id TEXT,
        message_id TEXT,
        status TEXT NOT NULL,
        severity TEXT NOT NULL,
        evidence_summary TEXT NOT NULL,
        defense_text TEXT,
        verdict_json TEXT,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_law_cases_source ON law_cases(guild_id, message_id);
      CREATE TABLE IF NOT EXISTS law_sanctions (
        sanction_id TEXT PRIMARY KEY,
        guild_id TEXT NOT NULL,
        case_id TEXT NOT NULL,
        target_user_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        role_id TEXT,
        reason TEXT NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        status TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_law_sanctions_active ON law_sanctions(guild_id, status, expires_at_ms);

      CREATE TABLE IF NOT EXISTS law_kv (
        domain TEXT NOT NULL,
        key TEXT NOT NULL,
        value_json TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (domain, key)
      );

      CREATE TABLE IF NOT EXISTS will_index_chunks (
        guild_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        context_hash TEXT NOT NULL,
        text_snippet TEXT NOT NULL,
        embedding_json TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (guild_id, user_id, chunk_index)
      );
      CREATE INDEX IF NOT EXISTS idx_will_chunks_guild ON will_index_chunks(guild_id, user_id);

      CREATE TABLE IF NOT EXISTS processed_web_actions (
        action_id TEXT PRIMARY KEY,
        guild_id TEXT NOT NULL,
        timestamp_ms INTEGER NOT NULL,
        processed_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_processed_web_actions_guild_ts ON processed_web_actions(guild_id, timestamp_ms DESC);
    `);

    // Earlier versions kept continuation IDs only in pending verdict metadata.
    // Create and backfill the lookup atomically so a restart can retry the migration.
    if (!this.polityDb.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'law_case_evidence_messages'").get()) {
      this.polityDb.transaction(() => this.polityDb.exec(`
          CREATE TABLE IF NOT EXISTS law_case_evidence_messages (
            guild_id TEXT NOT NULL,
            message_id TEXT NOT NULL,
            case_id TEXT NOT NULL REFERENCES law_cases(case_id) ON DELETE CASCADE,
            PRIMARY KEY (guild_id, message_id)
          );

          INSERT OR IGNORE INTO law_case_evidence_messages (guild_id, message_id, case_id)
          SELECT c.guild_id, item.value, c.case_id FROM law_cases c,
            json_each(CASE WHEN json_valid(c.verdict_json) THEN c.verdict_json END, '$.ongoingMessageIds') item
          WHERE item.type = 'text' AND item.value != ''
          ORDER BY c.created_at_ms, c.case_id;
      `)).immediate();
    }

    // Optional SQLite FTS5 virtual table for fast Layer-2 keyword topic search over intact C(u).
    try {
      this.polityDb.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS will_fts USING fts5(
          guild_id UNINDEXED,
          user_id UNINDEXED,
          text,
          tokenize='unicode61'
        );
      `);
    } catch {
      // Fallback to SQL LIKE + vector search when FTS5 is unavailable.
    }

    // Forward-compatible column additions for existing polity.sqlite files
    const execCols = new Set(
      (this.polityDb.prepare(`PRAGMA table_info(executive_runs)`).all() as Array<{ name: string }>).map((c) => c.name),
    );
    if (!execCols.has('discord_channel_id')) {
      this.polityDb.exec(`ALTER TABLE executive_runs ADD COLUMN discord_channel_id TEXT`);
    }
    if (!execCols.has('discord_message_id')) {
      this.polityDb.exec(`ALTER TABLE executive_runs ADD COLUMN discord_message_id TEXT`);
    }
    if (!execCols.has('veto_tally_json')) {
      this.polityDb.exec(`ALTER TABLE executive_runs ADD COLUMN veto_tally_json TEXT NOT NULL DEFAULT '{"approve":0,"reject":0}'`);
    }
    const ctxCols = new Set(
      (this.polityDb.prepare(`PRAGMA table_info(citizen_contexts)`).all() as Array<{ name: string }>).map((c) => c.name),
    );
    if (!ctxCols.has('auto_update_enabled')) {
      this.polityDb.exec(`ALTER TABLE citizen_contexts ADD COLUMN auto_update_enabled INTEGER NOT NULL DEFAULT 1`);
    }
    const evalCacheCols = new Set(
      (this.polityDb.prepare(`PRAGMA table_info(citizen_eval_cache)`).all() as Array<{ name: string }>).map((c) => c.name),
    );
    if (!evalCacheCols.has('presented_indices')) {
      this.polityDb.exec('ALTER TABLE citizen_eval_cache ADD COLUMN presented_indices TEXT');
    }
    if (!evalCacheCols.has('weight')) {
      this.polityDb.exec(`ALTER TABLE citizen_eval_cache ADD COLUMN weight REAL NOT NULL DEFAULT 1.0`);
    }
  }

  appendSignedHumanAction(action: SignedHumanAction): void {
    this.polityDb.prepare(`
      INSERT OR IGNORE INTO physical_human_actions (
        action_id, kind, guild_id, actor_user_id, actor_role_ids_json,
        target_id, source, timestamp_ms, data_json, signature
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      action.actionId,
      action.kind,
      action.guildId,
      action.actorUserId,
      JSON.stringify(action.actorRoleIds),
      action.targetId,
      action.source,
      action.timestampMs,
      JSON.stringify(action.data),
      action.signature,
    );
  }

  listSignedHumanActions(guildId: string, targetId: string): SignedHumanAction[] {
    const rows = this.polityDb.prepare(`
      SELECT action_id, kind, guild_id, actor_user_id, actor_role_ids_json,
             target_id, source, timestamp_ms, data_json, signature
      FROM physical_human_actions
      WHERE guild_id = ? AND target_id = ?
      ORDER BY timestamp_ms ASC
    `).all(guildId, targetId) as Array<Record<string, unknown>>;

    const parseJson = <T>(raw: unknown, fallback: T): T => {
      try {
        return JSON.parse(String(raw ?? '')) as T;
      } catch {
        return fallback;
      }
    };
    return rows.map((row) => ({
      actionId: String(row.action_id),
      kind: String(row.kind) as SignedHumanAction['kind'],
      guildId: String(row.guild_id),
      actorUserId: String(row.actor_user_id),
      actorRoleIds: parseJson<string[]>(row.actor_role_ids_json, []),
      targetId: String(row.target_id),
      source: String(row.source) as SignedHumanAction['source'],
      timestampMs: Number(row.timestamp_ms),
      data: parseJson<Record<string, unknown>>(row.data_json, {}),
      signature: String(row.signature),
    }));
  }

  recordAiSpend(this: Pick<PolityStorage, 'polityDb'>, entry: {
    guildId: string | null;
    domain: string;
    role: string;
    provider: string;
    model: string;
    promptTokens: number;
    completionTokens: number;
    cachedTokens: number;
    estimatedUsd: number;
    status: string;
    nowMs?: number;
  }): void {
    const now = entry.nowMs ?? Date.now();
    const dayUtc = new Date(now).toISOString().slice(0, 10);
    this.polityDb.prepare(`
      INSERT INTO ai_spend_ledger (
        created_at_ms, day_utc, guild_id, domain, role, provider, model,
        prompt_tokens, completion_tokens, cached_tokens, estimated_usd, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      now,
      dayUtc,
      entry.guildId,
      entry.domain,
      entry.role,
      entry.provider,
      entry.model,
      entry.promptTokens,
      entry.completionTokens,
      entry.cachedTokens,
      entry.estimatedUsd,
      entry.status,
    );
  }

  getDailyAiSpendUsd(domain?: string, nowMs = Date.now()): number {
    const dayUtc = new Date(nowMs).toISOString().slice(0, 10);
    const row = domain
      ? this.polityDb.prepare(`SELECT COALESCE(SUM(estimated_usd), 0) AS total FROM ai_spend_ledger WHERE day_utc = ? AND domain = ?`).get(dayUtc, domain)
      : this.polityDb.prepare(`SELECT COALESCE(SUM(estimated_usd), 0) AS total FROM ai_spend_ledger WHERE day_utc = ?`).get(dayUtc);
    const total = (row as { total?: unknown } | undefined)?.total;
    return typeof total === 'number' && Number.isFinite(total) ? total : 0;
  }

  /** Sums daily spend strictly for capped external providers (OpenRouter / DeepSeek), excluding OpenAI and local-mimic. */
  getDailyNonOpenAiSpendUsd(this: Pick<PolityStorage, 'polityDb'>, nowMs = Date.now()): number {
    const dayUtc = new Date(nowMs).toISOString().slice(0, 10);
    const row = this.polityDb
      .prepare(`SELECT COALESCE(SUM(estimated_usd), 0) AS total FROM ai_spend_ledger WHERE day_utc = ? AND provider NOT IN ('openai', 'local-mimic')`)
      .get(dayUtc);
    const total = (row as { total?: unknown } | undefined)?.total;
    return typeof total === 'number' && Number.isFinite(total) ? total : 0;
  }

  hasProcessedWebAction(actionId: string): boolean {
    const row = this.polityDb
      .prepare(`SELECT 1 AS found FROM processed_web_actions WHERE action_id = ?`)
      .get(actionId) as { found?: number } | undefined;
    return Boolean(row?.found);
  }

  markWebActionProcessed(actionId: string, guildId: string, timestampMs: number, processedAtMs = Date.now()): void {
    this.polityDb
      .prepare(
        `INSERT OR IGNORE INTO processed_web_actions (action_id, guild_id, timestamp_ms, processed_at_ms)
         VALUES (?, ?, ?, ?)`,
      )
      .run(actionId, guildId, timestampMs, processedAtMs);
  }

  getLastProcessedWebActionTs(guildId: string): number {
    const row = this.polityDb
      .prepare(`SELECT MAX(timestamp_ms) AS max_ts FROM processed_web_actions WHERE guild_id = ?`)
      .get(guildId) as { max_ts?: number | null } | undefined;
    return typeof row?.max_ts === 'number' && Number.isFinite(row.max_ts) ? row.max_ts : 0;
  }

  getLawKv<T = unknown>(domain: string, key: string): T | null {
    const row = this.polityDb
      .prepare(`SELECT value_json FROM law_kv WHERE domain = ? AND key = ?`)
      .get(domain, key) as { value_json?: string } | undefined;
    if (!row?.value_json) return null;
    try {
      return JSON.parse(row.value_json) as T;
    } catch {
      return null;
    }
  }

  setLawKv(domain: string, key: string, value: unknown, updatedAtMs = Date.now()): void {
    this.polityDb
      .prepare(
        `INSERT INTO law_kv (domain, key, value_json, updated_at_ms) VALUES (?, ?, ?, ?)
         ON CONFLICT(domain, key) DO UPDATE SET value_json = excluded.value_json, updated_at_ms = excluded.updated_at_ms`,
      )
      .run(domain, key, JSON.stringify(value), updatedAtMs);
  }

  /**
   * Prunes old deduplication records while always preserving each guild's highest timestamp_ms
   * row so `getLastProcessedWebActionTs` never rewinds on quiet guilds.
   */
  pruneOldProcessedWebActions(olderThanMs: number): number {
    const info = this.polityDb
      .prepare(
        `DELETE FROM processed_web_actions
         WHERE processed_at_ms < ?
           AND timestamp_ms < (
             SELECT MAX(p2.timestamp_ms) FROM processed_web_actions p2 WHERE p2.guild_id = processed_web_actions.guild_id
           )`,
      )
      .run(olderThanMs);
    return Number(info.changes ?? 0);
  }

  getDatabaseDb(): Database.Database {
    if (!this.databaseDbCache) {
      this.databaseDbCache = openSqlite(this.paths.databaseDbPath);
    }
    return this.databaseDbCache;
  }

  getArchiveDb(readonly = false): Database.Database {
    if (readonly) {
      if (!this.archiveDbRoCache) {
        this.archiveDbRoCache = openSqlite(this.paths.archiveDbPath, true);
      }
      return this.archiveDbRoCache;
    }
    if (!this.archiveDbRwCache) {
      this.archiveDbRwCache = openSqlite(this.paths.archiveDbPath, false);
    }
    return this.archiveDbRwCache;
  }

  close(): void {
    this.polityDb.close();
    this.databaseDbCache?.close();
    this.archiveDbRwCache?.close();
    this.archiveDbRoCache?.close();
    this.databaseDbCache = null;
    this.archiveDbRwCache = null;
    this.archiveDbRoCache = null;
  }
}
