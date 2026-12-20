import { db } from '../db.js';
import {
  canonicalJson,
  sha256,
  type BallotVote,
  type BatchStatus,
  type BillRecord,
  type BillStatus,
  type CaseEvidence,
  type CaseKind,
  type CaseRecord,
  type CaseStatus,
  type CaseSubmission,
  type CharterRecord,
  type ClaimKind,
  type ClaimRecord,
  type ConstitutionRecord,
  type ConstitutionalReviewOutput,
  type DossierHistoryEntry,
  type DossierRecord,
  type DossierStatus,
  type EvaluationRecord,
  type EvaluationStatus,
  type GuildConfig,
  type IssueRecord,
  type IssueStatus,
  type JudicialSeatVerdict,
  type LawSiteInstrumentType,
  type ObservationBatchRecord,
  type PardonRecord,
  type PrecedentRecord,
  type SanctionKind,
  type SanctionOption,
  type SanctionRecord,
  type SceneKind,
  type SceneRecord,
  type SignalKind,
  type SignalRecord,
  type StatuteRecord,
  type StatuteSpec,
  type StatuteStatus,
} from './types.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS gov3_guilds (
    guild_id TEXT PRIMARY KEY,
    status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','paused')),
    enforcement_mode TEXT NOT NULL DEFAULT 'live' CHECK(enforcement_mode IN ('live','shadow')),
    category_id TEXT NOT NULL DEFAULT '',
    parliament_forum_id TEXT NOT NULL DEFAULT '',
    consultation_thread_id TEXT NOT NULL DEFAULT '',
    court_forum_id TEXT NOT NULL DEFAULT '',
    court_intake_thread_id TEXT NOT NULL DEFAULT '',
    records_channel_id TEXT NOT NULL DEFAULT '',
    parliament_log_thread_id TEXT NOT NULL DEFAULT '',
    enforcement_log_thread_id TEXT NOT NULL DEFAULT '',
    ballot_channel_id TEXT NOT NULL DEFAULT '',
    observer_role_id TEXT NOT NULL DEFAULT '',
    report_role_id TEXT NOT NULL DEFAULT '',
    ballot_hours INTEGER NOT NULL DEFAULT 12,
    defense_hours INTEGER NOT NULL DEFAULT 6,
    appeal_hours INTEGER NOT NULL DEFAULT 24,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS gov3_constitutions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('active','superseded')),
    content TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    enacted_at INTEGER NOT NULL,
    UNIQUE(guild_id, version)
  );

  CREATE TABLE IF NOT EXISTS gov3_statutes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    root_id INTEGER NOT NULL,
    code TEXT NOT NULL,
    version INTEGER NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('active','superseded','repealed','unconstitutional')),
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    text TEXT NOT NULL,
    spec_json TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    effective_at INTEGER NOT NULL,
    enacted_at INTEGER NOT NULL,
    ended_at INTEGER,
    supersedes_id INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_gov3_statutes_guild ON gov3_statutes(guild_id, status, id);

  CREATE TABLE IF NOT EXISTS gov3_activity (
    message_id TEXT PRIMARY KEY,
    guild_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    parent_id TEXT,
    user_id TEXT NOT NULL,
    content TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_gov3_activity_scan ON gov3_activity(guild_id, created_at, message_id);
  CREATE INDEX IF NOT EXISTS idx_gov3_activity_channel ON gov3_activity(guild_id, channel_id, user_id, created_at);

  CREATE TABLE IF NOT EXISTS gov3_signals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('consultation','chat_lead','enforcement_gap','case_feedback','post_enactment_review','system_audit')),
    dedupe_key TEXT NOT NULL UNIQUE,
    source_message_id TEXT,
    author_id TEXT,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','consumed','deferred')),
    due_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    consumed_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_gov3_signals_pending ON gov3_signals(guild_id, status, due_at, id);

  CREATE TABLE IF NOT EXISTS gov3_bills (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('enact','amend','repeal')),
    target_statute_id INTEGER,
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    rationale TEXT NOT NULL,
    spec_json TEXT,
    rendered_text TEXT,
    status TEXT NOT NULL CHECK(status IN ('drafting','review','deliberating','ballot','enacted','rejected','vetoed')),
    revision INTEGER NOT NULL DEFAULT 0,
    review_feedback_json TEXT NOT NULL DEFAULT '[]',
    thread_id TEXT,
    deliberation_ends_at INTEGER,
    deliberation_done INTEGER NOT NULL DEFAULT 0,
    origin_author_id TEXT,
    ballot_message_id TEXT,
    ballot_opens_at INTEGER,
    ballot_ends_at INTEGER,
    roster_json TEXT NOT NULL DEFAULT '[]',
    votes_json TEXT NOT NULL DEFAULT '[]',
    signal_ids_json TEXT NOT NULL DEFAULT '[]',
    enacted_statute_id INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    retry_after INTEGER,
    failure_count INTEGER NOT NULL DEFAULT 0,
    last_error TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_gov3_bills_active ON gov3_bills(guild_id, status, updated_at);

  CREATE TABLE IF NOT EXISTS gov3_cases (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('criminal','constitutional')),
    status TEXT NOT NULL CHECK(status IN ('defense','trial','appeal_window','appeal','final_window','final_review','enforcing','finalized','acquitted','dismissed')),
    statute_id INTEGER,
    offense_code TEXT,
    target_case_id INTEGER,
    reporter_id TEXT NOT NULL,
    accused_id TEXT,
    summary TEXT NOT NULL,
    evidence_json TEXT NOT NULL DEFAULT '[]',
    submissions_json TEXT NOT NULL DEFAULT '[]',
    verdicts_json TEXT NOT NULL DEFAULT '[]',
    chosen_sanction_json TEXT,
    thread_id TEXT,
    stage_ends_at INTEGER,
    police_event_key TEXT UNIQUE,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    finalized_at INTEGER,
    retry_after INTEGER,
    failure_count INTEGER NOT NULL DEFAULT 0,
    last_error TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_gov3_cases_active ON gov3_cases(guild_id, status, stage_ends_at);

  CREATE TABLE IF NOT EXISTS gov3_sanctions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    case_id INTEGER NOT NULL,
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    statute_id INTEGER NOT NULL,
    kind TEXT NOT NULL,
    role_id TEXT,
    duration_seconds INTEGER,
    started_at INTEGER NOT NULL,
    ends_at INTEGER,
    status TEXT NOT NULL CHECK(status IN ('active','expired','pardoned','revoked','recorded')),
    pardoned_by TEXT,
    revoked_reason TEXT,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_gov3_sanctions_active ON gov3_sanctions(guild_id, status, ends_at);
  CREATE INDEX IF NOT EXISTS idx_gov3_sanctions_user ON gov3_sanctions(guild_id, user_id, status);

  CREATE TABLE IF NOT EXISTS gov3_pardons (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    case_id INTEGER NOT NULL,
    sanction_id INTEGER NOT NULL,
    proposer_id TEXT NOT NULL,
    approvals_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL CHECK(status IN ('pending','granted','expired')),
    message_id TEXT,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_gov3_pardons_pending ON gov3_pardons(guild_id, status, expires_at);

  CREATE TABLE IF NOT EXISTS gov3_cursors (
    guild_id TEXT PRIMARY KEY,
    last_created_at INTEGER NOT NULL DEFAULT 0,
    last_message_id TEXT NOT NULL DEFAULT '0',
    last_triaged_at INTEGER NOT NULL DEFAULT 0,
    last_legislative_at INTEGER NOT NULL DEFAULT 0,
    last_audit_at INTEGER NOT NULL DEFAULT 0,
    parliament_last_created_at INTEGER NOT NULL DEFAULT 0,
    parliament_last_message_id TEXT NOT NULL DEFAULT '0',
    parliament_last_triaged_at INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS gov3_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    target_type TEXT NOT NULL,
    target_id TEXT NOT NULL,
    detail_json TEXT NOT NULL,
    at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_gov3_audit_guild ON gov3_audit(guild_id, id);

  CREATE TABLE IF NOT EXISTS gov3_lawsite_sync (
    guild_id TEXT NOT NULL,
    instrument_type TEXT NOT NULL CHECK(instrument_type IN ('constitution','law','bill','case','charter','dossier','precedent')),
    instrument_id TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    publication_status TEXT NOT NULL,
    synced_at INTEGER NOT NULL,
    PRIMARY KEY (guild_id, instrument_type, instrument_id)
  );

  CREATE TABLE IF NOT EXISTS gov3_charter (
    guild_id TEXT PRIMARY KEY,
    version INTEGER NOT NULL DEFAULT 1,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS gov3_dossiers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    topic_key TEXT NOT NULL,
    title TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','resolved','deferred')),
    background TEXT NOT NULL,
    pro_points_json TEXT NOT NULL DEFAULT '[]',
    con_points_json TEXT NOT NULL DEFAULT '[]',
    history_json TEXT NOT NULL DEFAULT '[]',
    assessment TEXT NOT NULL DEFAULT '',
    observation_count INTEGER NOT NULL DEFAULT 1,
    content_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(guild_id, topic_key)
  );
  CREATE INDEX IF NOT EXISTS idx_gov3_dossiers_guild ON gov3_dossiers(guild_id, status, updated_at DESC);

  CREATE TABLE IF NOT EXISTS gov3_precedents (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    statute_id INTEGER,
    case_id INTEGER,
    title TEXT NOT NULL,
    outcome TEXT NOT NULL,
    violation_pattern TEXT NOT NULL,
    protected_boundary TEXT NOT NULL,
    takeaway TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE(guild_id, case_id)
  );
  CREATE INDEX IF NOT EXISTS idx_gov3_precedents_guild ON gov3_precedents(guild_id, statute_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS gov3_agent_attempts (
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (guild_id, user_id, event_id)
  );
  CREATE INDEX IF NOT EXISTS idx_gov3_agent_attempts_window ON gov3_agent_attempts(guild_id, user_id, created_at);

  -- Layer 1: Generalized Conversation-Batch Observation & Coverage
  CREATE TABLE IF NOT EXISTS gov3_batches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    channel_name TEXT NOT NULL DEFAULT '',
    range_start INTEGER NOT NULL,
    range_end INTEGER NOT NULL,
    message_count INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL CHECK(status IN ('observed_normal','finding','counterexample','insufficient','failed','excluded')),
    summary TEXT NOT NULL DEFAULT '',
    content_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_gov3_batches_channel ON gov3_batches(guild_id, channel_id, range_end DESC);

  CREATE TABLE IF NOT EXISTS gov3_scenes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    batch_id INTEGER NOT NULL,
    channel_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('friction','ambiguity','harm','self_heal','chilling','positive_norm','calm')),
    activity TEXT NOT NULL,
    condition TEXT NOT NULL,
    obstruction TEXT NOT NULL,
    consequence TEXT NOT NULL,
    protected_activities_json TEXT NOT NULL DEFAULT '[]',
    uncertainty TEXT NOT NULL DEFAULT '',
    related_statute_ids_json TEXT NOT NULL DEFAULT '[]',
    evidence_message_ids_json TEXT NOT NULL DEFAULT '[]',
    invalidated INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_gov3_scenes_guild ON gov3_scenes(guild_id, invalidated, created_at DESC);

  CREATE TABLE IF NOT EXISTS gov3_dependencies (
    guild_id TEXT NOT NULL,
    source_message_id TEXT NOT NULL,
    target_type TEXT NOT NULL CHECK(target_type IN ('scene','claim')),
    target_id INTEGER NOT NULL,
    PRIMARY KEY (guild_id, source_message_id, target_type, target_id)
  );
  CREATE INDEX IF NOT EXISTS idx_gov3_deps_source ON gov3_dependencies(guild_id, source_message_id);

  -- Layer 2: Immutable-ID Issue & Claim/Counter-Evidence Ledger
  CREATE TABLE IF NOT EXISTS gov3_issues (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    topic_key TEXT NOT NULL,
    title TEXT NOT NULL,
    question TEXT NOT NULL,
    protected_activity TEXT NOT NULL DEFAULT '',
    hypothesis TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'emerging' CHECK(status IN ('emerging','investigating','deliberating','monitoring','resolved','dormant')),
    related_statute_ids_json TEXT NOT NULL DEFAULT '[]',
    next_review_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(guild_id, topic_key)
  );
  CREATE INDEX IF NOT EXISTS idx_gov3_issues_guild ON gov3_issues(guild_id, status, next_review_at ASC);

  CREATE TABLE IF NOT EXISTS gov3_claims (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    issue_id INTEGER NOT NULL,
    scene_id INTEGER,
    kind TEXT NOT NULL CHECK(kind IN ('support','counter','self_heal','chilling','alternative')),
    assertion TEXT NOT NULL,
    independent_key TEXT NOT NULL,
    invalidated INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    UNIQUE(guild_id, issue_id, independent_key)
  );
  CREATE INDEX IF NOT EXISTS idx_gov3_claims_issue ON gov3_claims(guild_id, issue_id, invalidated);

  -- Layer 3: Post-Enactment Outcome Evaluation Plans
  CREATE TABLE IF NOT EXISTS gov3_evaluations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    statute_id INTEGER NOT NULL UNIQUE,
    issue_id INTEGER,
    objective TEXT NOT NULL,
    expected_improvements_json TEXT NOT NULL DEFAULT '[]',
    protected_activities_json TEXT NOT NULL DEFAULT '[]',
    adverse_outcomes_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'monitoring' CHECK(status IN ('monitoring','verified','needs_revision','dissolved')),
    next_review_at INTEGER NOT NULL,
    last_report TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_gov3_evaluations_due ON gov3_evaluations(guild_id, status, next_review_at ASC);

  -- Per-Signal Dispositions (eliminates silent signal evaporation)
  CREATE TABLE IF NOT EXISTS gov3_dispositions (
    signal_id INTEGER PRIMARY KEY,
    guild_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('linked','investigated','resolved','deferred','invalidated','failed')),
    reason TEXT NOT NULL DEFAULT '',
    retry_at INTEGER,
    updated_at INTEGER NOT NULL
  );
`);

// Idempotent column migration for existing gov3_cursors tables
{
  const cols = new Set(
    (db.prepare<[], { name: string }>('PRAGMA table_info(gov3_cursors)').all()).map((c) => c.name),
  );
  if (!cols.has('parliament_last_created_at')) {
    db.exec('ALTER TABLE gov3_cursors ADD COLUMN parliament_last_created_at INTEGER NOT NULL DEFAULT 0');
  }
  if (!cols.has('parliament_last_message_id')) {
    db.exec("ALTER TABLE gov3_cursors ADD COLUMN parliament_last_message_id TEXT NOT NULL DEFAULT '0'");
  }
  if (!cols.has('parliament_last_triaged_at')) {
    db.exec('ALTER TABLE gov3_cursors ADD COLUMN parliament_last_triaged_at INTEGER NOT NULL DEFAULT 0');
  }
}

// Idempotent transactional upgrade for existing gov3_bills table (adds 'deliberating' status & anti-manipulation columns)
{
  const tbl = db.prepare<[], { sql: string }>("SELECT sql FROM sqlite_master WHERE type='table' AND name='gov3_bills'").get();
  if (tbl && (!tbl.sql.includes("'deliberating'") || !tbl.sql.includes('deliberation_ends_at'))) {
    const existingCols = new Set(
      db.prepare<[], { name: string }>('PRAGMA table_info(gov3_bills)').all().map((c) => c.name),
    );
    const delibEndsExpr = existingCols.has('deliberation_ends_at') ? 'deliberation_ends_at' : 'NULL';
    const delibDoneExpr = existingCols.has('deliberation_done') ? 'deliberation_done' : '0';
    const originExpr = existingCols.has('origin_author_id') ? 'origin_author_id' : 'NULL';
    db.transaction(() => {
      db.exec(`
        CREATE TABLE gov3_bills_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          guild_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK(kind IN ('enact','amend','repeal')),
          target_statute_id INTEGER,
          title TEXT NOT NULL,
          summary TEXT NOT NULL,
          rationale TEXT NOT NULL,
          spec_json TEXT,
          rendered_text TEXT,
          status TEXT NOT NULL CHECK(status IN ('drafting','review','deliberating','ballot','enacted','rejected','vetoed')),
          revision INTEGER NOT NULL DEFAULT 0,
          review_feedback_json TEXT NOT NULL DEFAULT '[]',
          thread_id TEXT,
          deliberation_ends_at INTEGER,
          deliberation_done INTEGER NOT NULL DEFAULT 0,
          origin_author_id TEXT,
          ballot_message_id TEXT,
          ballot_opens_at INTEGER,
          ballot_ends_at INTEGER,
          roster_json TEXT NOT NULL DEFAULT '[]',
          votes_json TEXT NOT NULL DEFAULT '[]',
          signal_ids_json TEXT NOT NULL DEFAULT '[]',
          enacted_statute_id INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          retry_after INTEGER,
          failure_count INTEGER NOT NULL DEFAULT 0,
          last_error TEXT
        );
        INSERT INTO gov3_bills_new (
          id, guild_id, kind, target_statute_id, title, summary, rationale, spec_json, rendered_text,
          status, revision, review_feedback_json, thread_id, deliberation_ends_at, deliberation_done, origin_author_id,
          ballot_message_id, ballot_opens_at, ballot_ends_at, roster_json, votes_json, signal_ids_json,
          enacted_statute_id, created_at, updated_at, retry_after, failure_count, last_error
        )
        SELECT
          id, guild_id, kind, target_statute_id, title, summary, rationale, spec_json, rendered_text,
          status, revision, review_feedback_json, thread_id, ${delibEndsExpr}, ${delibDoneExpr}, ${originExpr},
          ballot_message_id, ballot_opens_at, ballot_ends_at, roster_json, votes_json, signal_ids_json,
          enacted_statute_id, created_at, updated_at, retry_after, failure_count, last_error
        FROM gov3_bills;
        DROP TABLE gov3_bills;
        ALTER TABLE gov3_bills_new RENAME TO gov3_bills;
        CREATE INDEX IF NOT EXISTS idx_gov3_bills_active ON gov3_bills(guild_id, status, updated_at);
      `);
    })();
  }
}

// Idempotent transactional upgrade for gov3_lawsite_sync (supports bills, cases, charter, dossiers, precedents)
{
  const tbl = db.prepare<[], { sql: string }>("SELECT sql FROM sqlite_master WHERE type='table' AND name='gov3_lawsite_sync'").get();
  if (tbl && (!tbl.sql.includes("'bill'") || !tbl.sql.includes("'charter'"))) {
    db.transaction(() => {
      db.exec(`
        CREATE TABLE gov3_lawsite_sync_new (
          guild_id TEXT NOT NULL,
          instrument_type TEXT NOT NULL CHECK(instrument_type IN ('constitution','law','bill','case','charter','dossier','precedent')),
          instrument_id TEXT NOT NULL,
          content_hash TEXT NOT NULL,
          publication_status TEXT NOT NULL,
          synced_at INTEGER NOT NULL,
          PRIMARY KEY (guild_id, instrument_type, instrument_id)
        );
        INSERT INTO gov3_lawsite_sync_new SELECT * FROM gov3_lawsite_sync;
        DROP TABLE gov3_lawsite_sync;
        ALTER TABLE gov3_lawsite_sync_new RENAME TO gov3_lawsite_sync;
      `);
    })();
  }
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function toStatute(row: Record<string, unknown> | undefined): StatuteRecord | null {
  if (!row) return null;
  return {
    id: Number(row.id),
    guild_id: String(row.guild_id),
    root_id: Number(row.root_id),
    code: String(row.code),
    version: Number(row.version),
    status: row.status as StatuteStatus,
    title: String(row.title),
    summary: String(row.summary),
    text: String(row.text),
    spec: parseJson<StatuteSpec>(String(row.spec_json), {
      version: 3,
      code: String(row.code),
      title: String(row.title),
      summary: String(row.summary),
      articles: [],
      offense: null,
    }),
    content_hash: String(row.content_hash),
    effective_at: Number(row.effective_at),
    enacted_at: Number(row.enacted_at),
    ended_at: row.ended_at === null ? null : Number(row.ended_at),
    supersedes_id: row.supersedes_id === null ? null : Number(row.supersedes_id),
  };
}

function toBill(row: Record<string, unknown> | undefined): BillRecord | null {
  if (!row) return null;
  return {
    id: Number(row.id),
    guild_id: String(row.guild_id),
    kind: row.kind as BillRecord['kind'],
    target_statute_id: row.target_statute_id === null ? null : Number(row.target_statute_id),
    title: String(row.title),
    summary: String(row.summary),
    rationale: String(row.rationale),
    spec: row.spec_json ? parseJson<StatuteSpec | null>(String(row.spec_json), null) : null,
    rendered_text: row.rendered_text === null ? null : String(row.rendered_text),
    status: row.status as BillStatus,
    revision: Number(row.revision),
    review_feedback: parseJson<ConstitutionalReviewOutput[]>(String(row.review_feedback_json), []),
    thread_id: row.thread_id === null ? null : String(row.thread_id),
    deliberation_ends_at: row.deliberation_ends_at === null || row.deliberation_ends_at === undefined ? null : Number(row.deliberation_ends_at),
    deliberation_done: Boolean(row.deliberation_done),
    origin_author_id: row.origin_author_id === null || row.origin_author_id === undefined ? null : String(row.origin_author_id),
    ballot_message_id: row.ballot_message_id === null ? null : String(row.ballot_message_id),
    ballot_opens_at: row.ballot_opens_at === null ? null : Number(row.ballot_opens_at),
    ballot_ends_at: row.ballot_ends_at === null ? null : Number(row.ballot_ends_at),
    roster: parseJson<string[]>(String(row.roster_json), []),
    votes: parseJson<BallotVote[]>(String(row.votes_json), []),
    signal_ids: parseJson<number[]>(String(row.signal_ids_json), []),
    enacted_statute_id: row.enacted_statute_id === null ? null : Number(row.enacted_statute_id),
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
    retry_after: row.retry_after === null ? null : Number(row.retry_after),
    failure_count: Number(row.failure_count),
    last_error: row.last_error === null ? null : String(row.last_error),
  };
}

function toCase(row: Record<string, unknown> | undefined): CaseRecord | null {
  if (!row) return null;
  return {
    id: Number(row.id),
    guild_id: String(row.guild_id),
    kind: row.kind as CaseKind,
    status: row.status as CaseStatus,
    statute_id: row.statute_id === null ? null : Number(row.statute_id),
    offense_code: row.offense_code === null ? null : String(row.offense_code),
    target_case_id: row.target_case_id === null ? null : Number(row.target_case_id),
    reporter_id: String(row.reporter_id),
    accused_id: row.accused_id === null ? null : String(row.accused_id),
    summary: String(row.summary),
    evidence: parseJson<CaseEvidence[]>(String(row.evidence_json), []),
    submissions: parseJson<CaseSubmission[]>(String(row.submissions_json), []),
    verdicts: parseJson<JudicialSeatVerdict[]>(String(row.verdicts_json), []),
    chosen_sanction: row.chosen_sanction_json
      ? parseJson<SanctionOption | null>(String(row.chosen_sanction_json), null)
      : null,
    thread_id: row.thread_id === null ? null : String(row.thread_id),
    stage_ends_at: row.stage_ends_at === null ? null : Number(row.stage_ends_at),
    police_event_key: row.police_event_key === null ? null : String(row.police_event_key),
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
    finalized_at: row.finalized_at === null ? null : Number(row.finalized_at),
    retry_after: row.retry_after === null ? null : Number(row.retry_after),
    failure_count: Number(row.failure_count),
    last_error: row.last_error === null ? null : String(row.last_error),
  };
}

function toPardon(row: Record<string, unknown> | undefined): PardonRecord | null {
  if (!row) return null;
  return {
    id: Number(row.id),
    guild_id: String(row.guild_id),
    case_id: Number(row.case_id),
    sanction_id: Number(row.sanction_id),
    proposer_id: String(row.proposer_id),
    approvals: parseJson<string[]>(String(row.approvals_json), []),
    status: row.status as PardonRecord['status'],
    message_id: row.message_id === null ? null : String(row.message_id),
    expires_at: Number(row.expires_at),
    created_at: Number(row.created_at),
  };
}

function toDossier(row: Record<string, unknown> | undefined): DossierRecord | null {
  if (!row) return null;
  return {
    id: Number(row.id),
    guild_id: String(row.guild_id),
    topic_key: String(row.topic_key),
    title: String(row.title),
    status: row.status as DossierStatus,
    background: String(row.background),
    pro_points: parseJson<string[]>(String(row.pro_points_json), []),
    con_points: parseJson<string[]>(String(row.con_points_json), []),
    history: parseJson<DossierHistoryEntry[]>(String(row.history_json), []),
    assessment: String(row.assessment ?? ''),
    observation_count: Number(row.observation_count ?? 1),
    content_hash: String(row.content_hash),
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
  };
}

function toPrecedent(row: Record<string, unknown> | undefined): PrecedentRecord | null {
  if (!row) return null;
  return {
    id: Number(row.id),
    guild_id: String(row.guild_id),
    statute_id: row.statute_id === null ? null : Number(row.statute_id),
    case_id: row.case_id === null ? null : Number(row.case_id),
    title: String(row.title),
    outcome: String(row.outcome),
    violation_pattern: String(row.violation_pattern),
    protected_boundary: String(row.protected_boundary),
    takeaway: String(row.takeaway),
    content_hash: String(row.content_hash),
    created_at: Number(row.created_at),
  };
}

export const store = {
  // ---- Guilds ----
  getGuild(guildId: string): GuildConfig | null {
    return db.prepare<[string], GuildConfig>('SELECT * FROM gov3_guilds WHERE guild_id=?').get(guildId) ?? null;
  },
  listGuilds(activeOnly = false): GuildConfig[] {
    return activeOnly
      ? db.prepare<[], GuildConfig>("SELECT * FROM gov3_guilds WHERE status='active' ORDER BY guild_id").all()
      : db.prepare<[], GuildConfig>('SELECT * FROM gov3_guilds ORDER BY guild_id').all();
  },
  upsertGuild(cfg: Omit<GuildConfig, 'created_at' | 'updated_at'>, now = Date.now()): GuildConfig {
    db.prepare(`
      INSERT INTO gov3_guilds (
        guild_id, status, enforcement_mode, category_id, parliament_forum_id, consultation_thread_id,
        court_forum_id, court_intake_thread_id, records_channel_id, parliament_log_thread_id,
        enforcement_log_thread_id, ballot_channel_id, observer_role_id, report_role_id,
        ballot_hours, defense_hours, appeal_hours, created_at, updated_at
      ) VALUES (
        @guild_id, @status, @enforcement_mode, @category_id, @parliament_forum_id, @consultation_thread_id,
        @court_forum_id, @court_intake_thread_id, @records_channel_id, @parliament_log_thread_id,
        @enforcement_log_thread_id, @ballot_channel_id, @observer_role_id, @report_role_id,
        @ballot_hours, @defense_hours, @appeal_hours, @now, @now
      )
      ON CONFLICT(guild_id) DO UPDATE SET
        status=excluded.status,
        enforcement_mode=excluded.enforcement_mode,
        category_id=excluded.category_id,
        parliament_forum_id=excluded.parliament_forum_id,
        consultation_thread_id=excluded.consultation_thread_id,
        court_forum_id=excluded.court_forum_id,
        court_intake_thread_id=excluded.court_intake_thread_id,
        records_channel_id=excluded.records_channel_id,
        parliament_log_thread_id=excluded.parliament_log_thread_id,
        enforcement_log_thread_id=excluded.enforcement_log_thread_id,
        ballot_channel_id=excluded.ballot_channel_id,
        observer_role_id=excluded.observer_role_id,
        report_role_id=excluded.report_role_id,
        ballot_hours=excluded.ballot_hours,
        defense_hours=excluded.defense_hours,
        appeal_hours=excluded.appeal_hours,
        updated_at=excluded.updated_at
    `).run({ ...cfg, now });
    return this.getGuild(cfg.guild_id)!;
  },
  updateGuildStatus(guildId: string, status: 'active' | 'paused', now = Date.now()): void {
    db.prepare('UPDATE gov3_guilds SET status=?, updated_at=? WHERE guild_id=?').run(status, now, guildId);
  },

  // ---- Constitutions ----
  getActiveConstitution(guildId: string): ConstitutionRecord | null {
    return db
      .prepare<[string], ConstitutionRecord>(
        "SELECT * FROM gov3_constitutions WHERE guild_id=? AND status='active' ORDER BY version DESC LIMIT 1",
      )
      .get(guildId) ?? null;
  },
  listConstitutions(guildId: string): ConstitutionRecord[] {
    return db
      .prepare<[string], ConstitutionRecord>(
        'SELECT * FROM gov3_constitutions WHERE guild_id=? ORDER BY version DESC LIMIT 50',
      )
      .all(guildId);
  },
  saveConstitution(input: {
    id?: number;
    guildId: string;
    version: number;
    content: string;
    enactedAt: number;
  }): ConstitutionRecord {
    const hash = sha256(input.content);
    return db.transaction(() => {
      db.prepare("UPDATE gov3_constitutions SET status='superseded' WHERE guild_id=? AND status='active'").run(
        input.guildId,
      );
      if (input.id !== undefined) {
        db.prepare(`
          INSERT OR REPLACE INTO gov3_constitutions (id, guild_id, version, status, content, content_hash, enacted_at)
          VALUES (?, ?, ?, 'active', ?, ?, ?)
        `).run(input.id, input.guildId, input.version, input.content, hash, input.enactedAt);
      } else {
        db.prepare(`
          INSERT INTO gov3_constitutions (guild_id, version, status, content, content_hash, enacted_at)
          VALUES (?, ?, 'active', ?, ?, ?)
        `).run(input.guildId, input.version, input.content, hash, input.enactedAt);
      }
      return this.getActiveConstitution(input.guildId)!;
    })();
  },

  // ---- Statutes ----
  getStatute(id: number): StatuteRecord | null {
    const row = db.prepare<[number], Record<string, unknown>>('SELECT * FROM gov3_statutes WHERE id=?').get(id);
    return toStatute(row);
  },
  listStatutes(guildId: string, activeOnly = true): StatuteRecord[] {
    const rows = activeOnly
      ? db
          .prepare<[string], Record<string, unknown>>(
            "SELECT * FROM gov3_statutes WHERE guild_id=? AND status='active' ORDER BY id ASC",
          )
          .all(guildId)
      : db
          .prepare<[string], Record<string, unknown>>(
            'SELECT * FROM gov3_statutes WHERE guild_id=? ORDER BY id DESC LIMIT 200',
          )
          .all(guildId);
    return rows.map((r) => toStatute(r)!).filter(Boolean);
  },
  enactStatute(input: {
    id?: number;
    guildId: string;
    spec: StatuteSpec;
    text: string;
    effectiveAt: number;
    enactedAt: number;
    supersedesId?: number | null;
    rootId?: number | null;
    version?: number;
  }): StatuteRecord {
    const specJson = canonicalJson(input.spec);
    const contentHash = sha256(`${input.text}\n${specJson}`);
    return db.transaction(() => {
      let version = input.version ?? 1;
      let rootId = input.rootId ?? 0;
      if (input.supersedesId) {
        const prev = this.getStatute(input.supersedesId);
        if (prev) {
          version = prev.version + 1;
          rootId = prev.root_id || prev.id;
          db.prepare("UPDATE gov3_statutes SET status='superseded', ended_at=? WHERE id=? AND status='active'").run(
            input.enactedAt,
            prev.id,
          );
        }
      }
      let insertedId: number;
      if (input.id !== undefined) {
        db.prepare(`
          INSERT OR REPLACE INTO gov3_statutes
            (id, guild_id, root_id, code, version, status, title, summary, text, spec_json, content_hash, effective_at, enacted_at, ended_at, supersedes_id)
          VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, NULL, ?)
        `).run(
          input.id,
          input.guildId,
          rootId || input.id,
          input.spec.code,
          version,
          input.spec.title,
          input.spec.summary,
          input.text,
          specJson,
          contentHash,
          input.effectiveAt,
          input.enactedAt,
          input.supersedesId ?? null,
        );
        insertedId = input.id;
      } else {
        const res = db
          .prepare(`
            INSERT INTO gov3_statutes
              (guild_id, root_id, code, version, status, title, summary, text, spec_json, content_hash, effective_at, enacted_at, ended_at, supersedes_id)
            VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, NULL, ?)
          `)
          .run(
            input.guildId,
            rootId,
            input.spec.code,
            version,
            input.spec.title,
            input.spec.summary,
            input.text,
            specJson,
            contentHash,
            input.effectiveAt,
            input.enactedAt,
            input.supersedesId ?? null,
          );
        insertedId = Number(res.lastInsertRowid);
        if (!rootId) {
          db.prepare('UPDATE gov3_statutes SET root_id=? WHERE id=?').run(insertedId, insertedId);
        }
      }
      return this.getStatute(insertedId)!;
    })();
  },
  endStatute(statuteId: number, status: 'repealed' | 'unconstitutional', endedAt = Date.now()): StatuteRecord | null {
    db.prepare("UPDATE gov3_statutes SET status=?, ended_at=? WHERE id=? AND status='active'").run(
      status,
      endedAt,
      statuteId,
    );
    return this.getStatute(statuteId);
  },
  ensureStatuteIdFloor(minNextId: number): void {
    const seq = db.prepare<[], { seq: number }>("SELECT seq FROM sqlite_sequence WHERE name='gov3_statutes'").get();
    if (!seq) {
      db.prepare("INSERT INTO sqlite_sequence(name, seq) VALUES ('gov3_statutes', ?)").run(minNextId - 1);
    } else if (seq.seq < minNextId - 1) {
      db.prepare("UPDATE sqlite_sequence SET seq=? WHERE name='gov3_statutes'").run(minNextId - 1);
    }
  },

  // ---- Activity ----
  recordActivity(row: {
    messageId: string;
    guildId: string;
    channelId: string;
    parentId: string | null;
    userId: string;
    content: string;
    contentHash: string;
    createdAt: number;
  }): void {
    db.prepare(`
      INSERT INTO gov3_activity (message_id, guild_id, channel_id, parent_id, user_id, content, content_hash, created_at)
      VALUES (@messageId, @guildId, @channelId, @parentId, @userId, @content, @contentHash, @createdAt)
      ON CONFLICT(message_id) DO UPDATE SET content=excluded.content, content_hash=excluded.content_hash
    `).run(row);
  },
  deleteActivity(messageId: string): void {
    db.prepare('DELETE FROM gov3_activity WHERE message_id=?').run(messageId);
  },
  pruneOldActivity(guildId: string, beforeMs: number): number {
    return db
      .prepare('DELETE FROM gov3_activity WHERE guild_id=? AND created_at<?')
      .run(guildId, beforeMs).changes;
  },
  countRecentBurst(guildId: string, channelId: string, userId: string, sinceMs: number): number {
    return (
      db
        .prepare<[string, string, string, number], { n: number }>(
          'SELECT COUNT(*) AS n FROM gov3_activity WHERE guild_id=? AND channel_id=? AND user_id=? AND created_at>=?',
        )
        .get(guildId, channelId, userId, sinceMs)?.n ?? 0
    );
  },

  // ---- Signals (Unified Legislative Inbox) ----
  recordSignal(input: {
    guildId: string;
    kind: SignalKind;
    dedupeKey: string;
    sourceMessageId?: string | null;
    authorId?: string | null;
    title: string;
    body: string;
    dueAt?: number;
    now?: number;
  }): SignalRecord | null {
    const now = input.now ?? Date.now();
    const res = db
      .prepare(`
        INSERT OR IGNORE INTO gov3_signals
          (guild_id, kind, dedupe_key, source_message_id, author_id, title, body, status, due_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
      `)
      .run(
        input.guildId,
        input.kind,
        input.dedupeKey,
        input.sourceMessageId ?? null,
        input.authorId ?? null,
        input.title.slice(0, 120),
        input.body.slice(0, 1500),
        input.dueAt ?? now,
        now,
      );
    if (!res.changes) return null;
    return db.prepare<[number], SignalRecord>('SELECT * FROM gov3_signals WHERE id=?').get(Number(res.lastInsertRowid)) ?? null;
  },
  countAuthorConsultationsSince(guildId: string, authorId: string, sinceMs: number): number {
    return (
      db
        .prepare<[string, string, number], { n: number }>(
          "SELECT COUNT(*) AS n FROM gov3_signals WHERE guild_id=? AND kind='consultation' AND author_id=? AND created_at>=?",
        )
        .get(guildId, authorId, sinceMs)?.n ?? 0
    );
  },
  listPendingSignals(guildId: string, now: number, limit = 30): SignalRecord[] {
    return db
      .prepare<[string, number, number], SignalRecord>(
        "SELECT * FROM gov3_signals WHERE guild_id=? AND status IN ('pending','deferred') AND due_at<=? ORDER BY due_at ASC, id ASC LIMIT ?",
      )
      .all(guildId, now, limit);
  },
  consumeSignals(guildId: string, ids: readonly number[], now = Date.now(), reason = 'processed'): void {
    if (!ids.length) return;
    const stmt = db.prepare("UPDATE gov3_signals SET status='consumed', consumed_at=? WHERE guild_id=? AND id=? AND status IN ('pending','deferred')");
    const disp = db.prepare(`
      INSERT INTO gov3_dispositions (signal_id, guild_id, status, reason, retry_at, updated_at)
      VALUES (?, ?, 'resolved', ?, NULL, ?)
      ON CONFLICT(signal_id) DO UPDATE SET status='resolved', reason=excluded.reason, retry_at=NULL, updated_at=excluded.updated_at
    `);
    for (const id of ids) {
      stmt.run(now, guildId, id);
      disp.run(id, guildId, reason.slice(0, 240), now);
    }
  },
  deferSignals(guildId: string, ids: readonly number[], retryAt: number, reason: string, now = Date.now()): void {
    if (!ids.length) return;
    const stmt = db.prepare("UPDATE gov3_signals SET status='deferred', due_at=? WHERE guild_id=? AND id=? AND status IN ('pending','deferred')");
    const disp = db.prepare(`
      INSERT INTO gov3_dispositions (signal_id, guild_id, status, reason, retry_at, updated_at)
      VALUES (?, ?, 'deferred', ?, ?, ?)
      ON CONFLICT(signal_id) DO UPDATE SET status='deferred', reason=excluded.reason, retry_at=excluded.retry_at, updated_at=excluded.updated_at
    `);
    for (const id of ids) {
      stmt.run(retryAt, guildId, id);
      disp.run(id, guildId, reason.slice(0, 240), retryAt, now);
    }
  },
  getSignalDisposition(signalId: number) {
    return (
      db
        .prepare<[number], { signal_id: number; guild_id: string; status: string; reason: string; retry_at: number | null; updated_at: number }>(
          'SELECT * FROM gov3_dispositions WHERE signal_id=?',
        )
        .get(signalId) ?? null
    );
  },

  // ---- Bills ----
  getBill(id: number): BillRecord | null {
    const row = db.prepare<[number], Record<string, unknown>>('SELECT * FROM gov3_bills WHERE id=?').get(id);
    return toBill(row);
  },
  listBills(guildId: string, options: { activeOnly?: boolean; limit?: number } = {}): BillRecord[] {
    const limit = options.limit ?? 50;
    const rows = options.activeOnly
      ? db
          .prepare<[string, number], Record<string, unknown>>(
            "SELECT * FROM gov3_bills WHERE guild_id=? AND status IN ('drafting','review','deliberating','ballot') ORDER BY id ASC LIMIT ?",
          )
          .all(guildId, limit)
      : db
          .prepare<[string, number], Record<string, unknown>>(
            'SELECT * FROM gov3_bills WHERE guild_id=? ORDER BY id DESC LIMIT ?',
          )
          .all(guildId, limit);
    return rows.map((r) => toBill(r)!).filter(Boolean);
  },
  findActiveBillForStatute(guildId: string, targetStatuteId: number): BillRecord | null {
    const row = db
      .prepare<[string, number], Record<string, unknown>>(
        "SELECT * FROM gov3_bills WHERE guild_id=? AND target_statute_id=? AND status IN ('drafting','review','deliberating','ballot') LIMIT 1",
      )
      .get(guildId, targetStatuteId);
    return toBill(row);
  },
  countBillsCreatedSince(guildId: string, sinceMs: number): number {
    return (
      db
        .prepare<[string, number], { n: number }>(
          "SELECT COUNT(*) AS n FROM gov3_bills WHERE guild_id=? AND status<>'rejected' AND created_at>=?",
        )
        .get(guildId, sinceMs)?.n ?? 0
    );
  },
  countAuthorOriginBillsSince(guildId: string, authorId: string, sinceMs: number): number {
    return (
      db
        .prepare<[string, string, number], { n: number }>(
          "SELECT COUNT(*) AS n FROM gov3_bills WHERE guild_id=? AND origin_author_id=? AND status<>'rejected' AND created_at>=?",
        )
        .get(guildId, authorId, sinceMs)?.n ?? 0
    );
  },
  isEstablishedMember(guildId: string, userId: string, joinedTimestamp: number | null | undefined, now = Date.now()): boolean {
    if (typeof joinedTimestamp === 'number' && joinedTimestamp > 0 && now - joinedTimestamp >= 7 * 86_400_000) {
      return true;
    }
    const row = db
      .prepare<[string, string], { xp: number }>(
        'SELECT COALESCE(xp_text, 0) + COALESCE(xp_voice, 0) AS xp FROM guild_users WHERE guild_id=? AND user_id=?',
      )
      .get(guildId, userId);
    return (row?.xp ?? 0) >= 100;
  },
  createBill(input: {
    guildId: string;
    kind: BillRecord['kind'];
    targetStatuteId: number | null;
    title: string;
    summary: string;
    rationale: string;
    signalIds: number[];
    originAuthorId?: string | null;
    now?: number;
  }): BillRecord {
    const now = input.now ?? Date.now();
    const res = db
      .prepare(`
        INSERT INTO gov3_bills
          (guild_id, kind, target_statute_id, title, summary, rationale, status, signal_ids_json, origin_author_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'drafting', ?, ?, ?, ?)
      `)
      .run(
        input.guildId,
        input.kind,
        input.targetStatuteId,
        input.title.slice(0, 100),
        input.summary.slice(0, 600),
        input.rationale.slice(0, 1200),
        JSON.stringify([...new Set(input.signalIds)]),
        input.originAuthorId ?? null,
        now,
        now,
      );
    return this.getBill(Number(res.lastInsertRowid))!;
  },
  updateBill(
    id: number,
    patch: Partial<{
      title: string;
      summary: string;
      spec: StatuteSpec | null;
      rendered_text: string | null;
      status: BillStatus;
      revision: number;
      review_feedback: ConstitutionalReviewOutput[];
      thread_id: string | null;
      deliberation_ends_at: number | null;
      deliberation_done: boolean;
      ballot_message_id: string | null;
      ballot_opens_at: number | null;
      ballot_ends_at: number | null;
      roster: string[];
      votes: BallotVote[];
      enacted_statute_id: number | null;
      retry_after: number | null;
      failure_count: number;
      last_error: string | null;
    }>,
    now = Date.now(),
  ): BillRecord {
    const sets: string[] = ['updated_at=@updated_at'];
    const params: Record<string, unknown> = { id, updated_at: now };
    const mapField = (col: string, val: unknown) => {
      sets.push(`${col}=@${col}`);
      params[col] = val;
    };
    if (patch.title !== undefined) mapField('title', patch.title.slice(0, 100));
    if (patch.summary !== undefined) mapField('summary', patch.summary.slice(0, 600));
    if (patch.spec !== undefined) mapField('spec_json', patch.spec ? canonicalJson(patch.spec) : null);
    if (patch.rendered_text !== undefined) mapField('rendered_text', patch.rendered_text);
    if (patch.status !== undefined) mapField('status', patch.status);
    if (patch.revision !== undefined) mapField('revision', patch.revision);
    if (patch.review_feedback !== undefined) mapField('review_feedback_json', JSON.stringify(patch.review_feedback));
    if (patch.thread_id !== undefined) mapField('thread_id', patch.thread_id);
    if (patch.deliberation_ends_at !== undefined) mapField('deliberation_ends_at', patch.deliberation_ends_at);
    if (patch.deliberation_done !== undefined) mapField('deliberation_done', patch.deliberation_done ? 1 : 0);
    if (patch.ballot_message_id !== undefined) mapField('ballot_message_id', patch.ballot_message_id);
    if (patch.ballot_opens_at !== undefined) mapField('ballot_opens_at', patch.ballot_opens_at);
    if (patch.ballot_ends_at !== undefined) mapField('ballot_ends_at', patch.ballot_ends_at);
    if (patch.roster !== undefined) mapField('roster_json', JSON.stringify(patch.roster));
    if (patch.votes !== undefined) mapField('votes_json', JSON.stringify(patch.votes));
    if (patch.enacted_statute_id !== undefined) mapField('enacted_statute_id', patch.enacted_statute_id);
    if (patch.retry_after !== undefined) mapField('retry_after', patch.retry_after);
    if (patch.failure_count !== undefined) mapField('failure_count', patch.failure_count);
    if (patch.last_error !== undefined) mapField('last_error', patch.last_error);
    db.prepare(`UPDATE gov3_bills SET ${sets.join(', ')} WHERE id=@id`).run(params);
    return this.getBill(id)!;
  },
  extendActiveBallots(guildId: string, extendMs: number, now = Date.now()): number {
    const b = db
      .prepare(
        "UPDATE gov3_bills SET ballot_ends_at=MAX(ballot_ends_at, ?), updated_at=? WHERE guild_id=? AND status='ballot' AND ballot_ends_at IS NOT NULL",
      )
      .run(now + extendMs, now, guildId).changes;
    const d = db
      .prepare(
        "UPDATE gov3_bills SET deliberation_ends_at=MAX(deliberation_ends_at, ?), updated_at=? WHERE guild_id=? AND status='deliberating' AND deliberation_ends_at IS NOT NULL",
      )
      .run(now + extendMs, now, guildId).changes;
    return b + d;
  },

  // ---- Cases ----
  getCase(id: number): CaseRecord | null {
    const row = db.prepare<[number], Record<string, unknown>>('SELECT * FROM gov3_cases WHERE id=?').get(id);
    return toCase(row);
  },
  getCaseByPoliceKey(key: string): CaseRecord | null {
    const row = db
      .prepare<[string], Record<string, unknown>>('SELECT * FROM gov3_cases WHERE police_event_key=?')
      .get(key);
    return toCase(row);
  },
  hasRecentCase(guildId: string, accusedId: string, statuteId: number, sinceMs: number): boolean {
    return Boolean(
      db
        .prepare<[string, string, number, number], { ok: number }>(
          "SELECT 1 AS ok FROM gov3_cases WHERE guild_id=? AND kind='criminal' AND accused_id=? AND statute_id=? AND created_at>=? LIMIT 1",
        )
        .get(guildId, accusedId, statuteId, sinceMs),
    );
  },
  hasActiveOrRecentChallenge(guildId: string, statuteId: number, sinceMs: number): boolean {
    return Boolean(
      db
        .prepare<[string, number, number], { ok: number }>(
          "SELECT 1 AS ok FROM gov3_cases WHERE guild_id=? AND kind='constitutional' AND statute_id=? AND (status NOT IN ('finalized','acquitted','dismissed') OR created_at>=?) LIMIT 1",
        )
        .get(guildId, statuteId, sinceMs),
    );
  },
  countUserChallengesSince(guildId: string, userId: string, sinceMs: number): number {
    return (
      db
        .prepare<[string, string, number], { n: number }>(
          "SELECT COUNT(*) AS n FROM gov3_cases WHERE guild_id=? AND kind='constitutional' AND reporter_id=? AND created_at>=?",
        )
        .get(guildId, userId, sinceMs)?.n ?? 0
    );
  },
  listCases(guildId: string, options: { activeOnly?: boolean; limit?: number } = {}): CaseRecord[] {
    const limit = options.limit ?? 50;
    const rows = options.activeOnly
      ? db
          .prepare<[string, number], Record<string, unknown>>(
            "SELECT * FROM gov3_cases WHERE guild_id=? AND status NOT IN ('finalized','acquitted','dismissed') ORDER BY id ASC LIMIT ?",
          )
          .all(guildId, limit)
      : db
          .prepare<[string, number], Record<string, unknown>>(
            'SELECT * FROM gov3_cases WHERE guild_id=? ORDER BY id DESC LIMIT ?',
          )
          .all(guildId, limit);
    return rows.map((r) => toCase(r)!).filter(Boolean);
  },
  createCase(input: {
    guildId: string;
    kind: CaseKind;
    status: CaseStatus;
    statuteId: number | null;
    offenseCode: string | null;
    targetCaseId?: number | null;
    reporterId: string;
    accusedId: string | null;
    summary: string;
    evidence: CaseEvidence[];
    submissions?: CaseSubmission[];
    stageEndsAt: number | null;
    policeEventKey?: string | null;
    now?: number;
  }): CaseRecord {
    const now = input.now ?? Date.now();
    const res = db
      .prepare(`
        INSERT INTO gov3_cases (
          guild_id, kind, status, statute_id, offense_code, target_case_id, reporter_id, accused_id,
          summary, evidence_json, submissions_json, stage_ends_at, police_event_key, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        input.guildId,
        input.kind,
        input.status,
        input.statuteId,
        input.offenseCode,
        input.targetCaseId ?? null,
        input.reporterId,
        input.accusedId,
        input.summary.slice(0, 600),
        JSON.stringify(input.evidence),
        JSON.stringify(input.submissions ?? []),
        input.stageEndsAt,
        input.policeEventKey ?? null,
        now,
        now,
      );
    return this.getCase(Number(res.lastInsertRowid))!;
  },
  updateCase(
    id: number,
    patch: Partial<{
      status: CaseStatus;
      evidence: CaseEvidence[];
      submissions: CaseSubmission[];
      verdicts: JudicialSeatVerdict[];
      chosen_sanction: SanctionOption | null;
      thread_id: string | null;
      stage_ends_at: number | null;
      finalized_at: number | null;
      retry_after: number | null;
      failure_count: number;
      last_error: string | null;
    }>,
    now = Date.now(),
  ): CaseRecord {
    const sets: string[] = ['updated_at=@updated_at'];
    const params: Record<string, unknown> = { id, updated_at: now };
    const mapField = (col: string, val: unknown) => {
      sets.push(`${col}=@${col}`);
      params[col] = val;
    };
    if (patch.status !== undefined) mapField('status', patch.status);
    if (patch.evidence !== undefined) mapField('evidence_json', JSON.stringify(patch.evidence));
    if (patch.submissions !== undefined) mapField('submissions_json', JSON.stringify(patch.submissions));
    if (patch.verdicts !== undefined) mapField('verdicts_json', JSON.stringify(patch.verdicts));
    if (patch.chosen_sanction !== undefined) {
      mapField('chosen_sanction_json', patch.chosen_sanction ? JSON.stringify(patch.chosen_sanction) : null);
    }
    if (patch.thread_id !== undefined) mapField('thread_id', patch.thread_id);
    if (patch.stage_ends_at !== undefined) mapField('stage_ends_at', patch.stage_ends_at);
    if (patch.finalized_at !== undefined) mapField('finalized_at', patch.finalized_at);
    if (patch.retry_after !== undefined) mapField('retry_after', patch.retry_after);
    if (patch.failure_count !== undefined) mapField('failure_count', patch.failure_count);
    if (patch.last_error !== undefined) mapField('last_error', patch.last_error);
    db.prepare(`UPDATE gov3_cases SET ${sets.join(', ')} WHERE id=@id`).run(params);
    return this.getCase(id)!;
  },

  // ---- Sanctions ----
  createSanction(input: {
    caseId: number;
    guildId: string;
    userId: string;
    statuteId: number;
    kind: SanctionKind;
    roleId: string | null;
    durationSeconds: number | null;
    startedAt: number;
    status: SanctionRecord['status'];
  }): SanctionRecord {
    const endsAt = input.durationSeconds ? input.startedAt + input.durationSeconds * 1000 : null;
    const res = db
      .prepare(`
        INSERT INTO gov3_sanctions
          (case_id, guild_id, user_id, statute_id, kind, role_id, duration_seconds, started_at, ends_at, status, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        input.caseId,
        input.guildId,
        input.userId,
        input.statuteId,
        input.kind,
        input.roleId,
        input.durationSeconds,
        input.startedAt,
        endsAt,
        input.status,
        input.startedAt,
      );
    return db.prepare<[number], SanctionRecord>('SELECT * FROM gov3_sanctions WHERE id=?').get(Number(res.lastInsertRowid))!;
  },
  getSanction(id: number): SanctionRecord | null {
    return db.prepare<[number], SanctionRecord>('SELECT * FROM gov3_sanctions WHERE id=?').get(id) ?? null;
  },
  getSanctionByCaseId(caseId: number): SanctionRecord | null {
    return db.prepare<[number], SanctionRecord>('SELECT * FROM gov3_sanctions WHERE case_id=? ORDER BY id DESC LIMIT 1').get(caseId) ?? null;
  },
  hasOtherActiveSanctionWithRole(guildId: string, userId: string, roleId: string, excludeSanctionId: number): boolean {
    return Boolean(
      db
        .prepare<[string, string, string, number], { ok: number }>(
          "SELECT 1 AS ok FROM gov3_sanctions WHERE guild_id=? AND user_id=? AND role_id=? AND status='active' AND id<>? LIMIT 1",
        )
        .get(guildId, userId, roleId, excludeSanctionId),
    );
  },
  listActiveSanctions(guildId: string, userId?: string): SanctionRecord[] {
    if (userId) {
      return db
        .prepare<[string, string], SanctionRecord>(
          "SELECT * FROM gov3_sanctions WHERE guild_id=? AND user_id=? AND status='active' ORDER BY id ASC",
        )
        .all(guildId, userId);
    }
    return db
      .prepare<[string], SanctionRecord>(
        "SELECT * FROM gov3_sanctions WHERE guild_id=? AND status='active' ORDER BY id ASC",
      )
      .all(guildId);
  },
  listDueSanctions(guildId: string, now: number): SanctionRecord[] {
    return db
      .prepare<[string, number], SanctionRecord>(
        "SELECT * FROM gov3_sanctions WHERE guild_id=? AND status='active' AND ends_at IS NOT NULL AND ends_at<=?",
      )
      .all(guildId, now);
  },
  listActiveSanctionsByStatute(guildId: string, statuteId: number): SanctionRecord[] {
    return db
      .prepare<[string, number], SanctionRecord>(
        "SELECT * FROM gov3_sanctions WHERE guild_id=? AND statute_id=? AND status='active'",
      )
      .all(guildId, statuteId);
  },
  countUserConfirmedSanctions(guildId: string, userId: string, sinceMs: number): number {
    return (
      db
        .prepare<[string, string, number], { n: number }>(
          "SELECT COUNT(*) AS n FROM gov3_sanctions WHERE guild_id=? AND user_id=? AND status IN ('active','expired','recorded') AND started_at>=?",
        )
        .get(guildId, userId, sinceMs)?.n ?? 0
    );
  },
  updateSanctionStatus(
    id: number,
    status: SanctionRecord['status'],
    meta: { pardonedBy?: string; revokedReason?: string } = {},
    now = Date.now(),
  ): void {
    db.prepare(`
      UPDATE gov3_sanctions
      SET status=?, pardoned_by=COALESCE(?, pardoned_by), revoked_reason=COALESCE(?, revoked_reason), updated_at=?
      WHERE id=?
    `).run(status, meta.pardonedBy ?? null, meta.revokedReason ?? null, now, id);
  },

  // ---- Pardons ----
  createPardon(input: {
    guildId: string;
    caseId: number;
    sanctionId: number;
    proposerId: string;
    initialApprovals: string[];
    expiresAt: number;
    now?: number;
  }): PardonRecord {
    const now = input.now ?? Date.now();
    const res = db
      .prepare(`
        INSERT INTO gov3_pardons
          (guild_id, case_id, sanction_id, proposer_id, approvals_json, status, expires_at, created_at)
        VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)
      `)
      .run(
        input.guildId,
        input.caseId,
        input.sanctionId,
        input.proposerId,
        JSON.stringify([...new Set(input.initialApprovals)]),
        input.expiresAt,
        now,
      );
    return this.getPardon(Number(res.lastInsertRowid))!;
  },
  getPardon(id: number): PardonRecord | null {
    const row = db.prepare<[number], Record<string, unknown>>('SELECT * FROM gov3_pardons WHERE id=?').get(id);
    return toPardon(row);
  },
  findPendingPardonForCase(guildId: string, caseId: number, now: number): PardonRecord | null {
    const row = db
      .prepare<[string, number, number], Record<string, unknown>>(
        "SELECT * FROM gov3_pardons WHERE guild_id=? AND case_id=? AND status='pending' AND expires_at>? LIMIT 1",
      )
      .get(guildId, caseId, now);
    return toPardon(row);
  },
  updatePardon(
    id: number,
    patch: Partial<{ approvals: string[]; status: PardonRecord['status']; message_id: string | null }>,
  ): PardonRecord {
    const cur = this.getPardon(id)!;
    db.prepare('UPDATE gov3_pardons SET approvals_json=?, status=?, message_id=? WHERE id=?').run(
      JSON.stringify(patch.approvals ?? cur.approvals),
      patch.status ?? cur.status,
      patch.message_id !== undefined ? patch.message_id : cur.message_id,
      id,
    );
    return this.getPardon(id)!;
  },
  expirePendingPardons(guildId: string, now: number): number {
    return db
      .prepare("UPDATE gov3_pardons SET status='expired' WHERE guild_id=? AND status='pending' AND expires_at<=?")
      .run(guildId, now).changes;
  },

  // ---- Cursors ----
  getCursor(guildId: string) {
    return (
      db
        .prepare<
          [string],
          {
            guild_id: string;
            last_created_at: number;
            last_message_id: string;
            last_triaged_at: number;
            last_legislative_at: number;
            last_audit_at: number;
            parliament_last_created_at: number;
            parliament_last_message_id: string;
            parliament_last_triaged_at: number;
          }
        >('SELECT * FROM gov3_cursors WHERE guild_id=?')
        .get(guildId) ?? null
    );
  },
  upsertCursor(
    guildId: string,
    patch: Partial<{
      last_created_at: number;
      last_message_id: string;
      last_triaged_at: number;
      last_legislative_at: number;
      last_audit_at: number;
      parliament_last_created_at: number;
      parliament_last_message_id: string;
      parliament_last_triaged_at: number;
    }>,
  ): void {
    const cur = this.getCursor(guildId) ?? {
      guild_id: guildId,
      last_created_at: 0,
      last_message_id: '0',
      last_triaged_at: 0,
      last_legislative_at: 0,
      last_audit_at: 0,
      parliament_last_created_at: 0,
      parliament_last_message_id: '0',
      parliament_last_triaged_at: 0,
    };
    const next = { ...cur, ...patch };
    db.prepare(`
      INSERT INTO gov3_cursors (
        guild_id, last_created_at, last_message_id, last_triaged_at, last_legislative_at, last_audit_at,
        parliament_last_created_at, parliament_last_message_id, parliament_last_triaged_at
      )
      VALUES (
        @guild_id, @last_created_at, @last_message_id, @last_triaged_at, @last_legislative_at, @last_audit_at,
        @parliament_last_created_at, @parliament_last_message_id, @parliament_last_triaged_at
      )
      ON CONFLICT(guild_id) DO UPDATE SET
        last_created_at=excluded.last_created_at,
        last_message_id=excluded.last_message_id,
        last_triaged_at=excluded.last_triaged_at,
        last_legislative_at=excluded.last_legislative_at,
        last_audit_at=excluded.last_audit_at,
        parliament_last_created_at=excluded.parliament_last_created_at,
        parliament_last_message_id=excluded.parliament_last_message_id,
        parliament_last_triaged_at=excluded.parliament_last_triaged_at
    `).run(next);
  },
  getActivitySummaryForTelemetry(guildId: string, parliamentForumId: string, consultationThreadId: string) {
    const cur = this.getCursor(guildId);
    const genAfter = cur?.last_created_at ?? 0;
    const genId = cur?.last_message_id ?? '0';
    const parlAfter = cur?.parliament_last_created_at ?? 0;
    const parlId = cur?.parliament_last_message_id ?? '0';

    const parlRow = db
      .prepare<[string, string, string, number, number, string], { n: number; oldest: number | null; newest: number | null }>(`
        SELECT COUNT(*) AS n, MIN(created_at) AS oldest, MAX(created_at) AS newest
        FROM gov3_activity
        WHERE guild_id=? AND content<>''
          AND (parent_id=? OR channel_id=?)
          AND (created_at>? OR (created_at=? AND message_id>?))
      `)
      .get(guildId, parliamentForumId || '__none__', consultationThreadId || '__none__', parlAfter, parlAfter, parlId);

    const genRow = db
      .prepare<[string, string, string, number, number, string], { n: number; oldest: number | null; newest: number | null }>(`
        SELECT COUNT(*) AS n, MIN(created_at) AS oldest, MAX(created_at) AS newest
        FROM gov3_activity
        WHERE guild_id=? AND content<>''
          AND COALESCE(parent_id,'')<>? AND channel_id<>?
          AND (created_at>? OR (created_at=? AND message_id>?))
      `)
      .get(guildId, parliamentForumId || '__none__', consultationThreadId || '__none__', genAfter, genAfter, genId);

    return {
      cursor: cur,
      parliamentUnread: parlRow?.n ?? 0,
      parliamentOldestAt: parlRow?.oldest ?? null,
      parliamentNewestAt: parlRow?.newest ?? null,
      generalUnread: genRow?.n ?? 0,
      generalOldestAt: genRow?.oldest ?? null,
      generalNewestAt: genRow?.newest ?? null,
    };
  },
  hasRecentGovernanceActivity(guildId: string, sinceMs: number): boolean {
    const msg = db
      .prepare<[string, number], { ok: number }>('SELECT 1 AS ok FROM gov3_activity WHERE guild_id=? AND created_at>=? LIMIT 1')
      .get(guildId, sinceMs);
    if (msg) return true;
    const c = db
      .prepare<[string, number], { ok: number }>('SELECT 1 AS ok FROM gov3_cases WHERE guild_id=? AND created_at>=? LIMIT 1')
      .get(guildId, sinceMs);
    if (c) return true;
    const s = db
      .prepare<[string, number], { ok: number }>('SELECT 1 AS ok FROM gov3_statutes WHERE guild_id=? AND enacted_at>=? LIMIT 1')
      .get(guildId, sinceMs);
    return Boolean(s);
  },

  // ---- Audit ----
  audit(guildId: string, actor: string, action: string, targetType: string, targetId: string | number, detail: unknown, at = Date.now()): void {
    db.prepare(
      'INSERT INTO gov3_audit (guild_id, actor, action, target_type, target_id, detail_json, at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(guildId, actor, action, targetType, String(targetId), JSON.stringify(detail ?? {}), at);
  },

  // ---- LawSite sync ----
  getLawSiteSync(guildId: string, instrumentType: LawSiteInstrumentType, instrumentId: string) {
    return (
      db
        .prepare<[string, string, string], { content_hash: string; publication_status: string; synced_at: number }>(
          'SELECT content_hash, publication_status, synced_at FROM gov3_lawsite_sync WHERE guild_id=? AND instrument_type=? AND instrument_id=?',
        )
        .get(guildId, instrumentType, instrumentId) ?? null
    );
  },
  markLawSiteSync(
    guildId: string,
    instrumentType: LawSiteInstrumentType,
    instrumentId: string,
    contentHash: string,
    publicationStatus: string,
    now = Date.now(),
  ): void {
    db.prepare(`
      INSERT INTO gov3_lawsite_sync (guild_id, instrument_type, instrument_id, content_hash, publication_status, synced_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(guild_id, instrument_type, instrument_id) DO UPDATE SET
        content_hash=excluded.content_hash,
        publication_status=excluded.publication_status,
        synced_at=excluded.synced_at
    `).run(guildId, instrumentType, instrumentId, contentHash, publicationStatus, now);
  },
  clearLawSiteSync(guildId: string, instrumentType: LawSiteInstrumentType, instrumentId: string): void {
    db.prepare('DELETE FROM gov3_lawsite_sync WHERE guild_id=? AND instrument_type=? AND instrument_id=?').run(
      guildId,
      instrumentType,
      instrumentId,
    );
  },

  // ---- Structured Governance Reference Documents (Whitepaper Charter / Topic Dossiers / Precedents) ----
  getCharter(guildId: string): CharterRecord | null {
    return db.prepare<[string], CharterRecord>('SELECT * FROM gov3_charter WHERE guild_id=?').get(guildId) ?? null;
  },
  saveCharter(guildId: string, title: string, body: string, now = Date.now()): CharterRecord {
    const existing = this.getCharter(guildId);
    const hash = sha256(`${title}\n${body}`);
    if (existing && existing.content_hash === hash) return existing;
    const version = (existing?.version ?? 0) + 1;
    db.prepare(`
      INSERT INTO gov3_charter (guild_id, version, title, body, content_hash, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(guild_id) DO UPDATE SET
        version=excluded.version,
        title=excluded.title,
        body=excluded.body,
        content_hash=excluded.content_hash,
        updated_at=excluded.updated_at
    `).run(guildId, version, title, body, hash, now);
    return this.getCharter(guildId)!;
  },

  getDossier(guildId: string, topicKey: string): DossierRecord | null {
    const row = db
      .prepare<[string, string], Record<string, unknown>>('SELECT * FROM gov3_dossiers WHERE guild_id=? AND topic_key=?')
      .get(guildId, topicKey);
    return toDossier(row);
  },
  listDossiers(guildId: string, options: { status?: DossierStatus; limit?: number } = {}): DossierRecord[] {
    const limit = options.limit ?? 30;
    const rows = options.status
      ? db
          .prepare<[string, string, number], Record<string, unknown>>(
            'SELECT * FROM gov3_dossiers WHERE guild_id=? AND status=? ORDER BY updated_at DESC LIMIT ?',
          )
          .all(guildId, options.status, limit)
      : db
          .prepare<[string, number], Record<string, unknown>>(
            "SELECT * FROM gov3_dossiers WHERE guild_id=? ORDER BY CASE status WHEN 'open' THEN 0 WHEN 'deferred' THEN 1 ELSE 2 END, updated_at DESC LIMIT ?",
          )
          .all(guildId, limit);
    return rows.map((r) => toDossier(r)!).filter(Boolean);
  },
  upsertDossier(input: {
    guildId: string;
    topicKey: string;
    title: string;
    status: DossierStatus;
    background: string;
    proPoints: string[];
    conPoints: string[];
    history: DossierHistoryEntry[];
    assessment: string;
    observationCount?: number;
    now?: number;
  }): DossierRecord {
    const now = input.now ?? Date.now();
    const existing = this.getDossier(input.guildId, input.topicKey);
    const proJson = JSON.stringify(input.proPoints.slice(0, 8));
    const conJson = JSON.stringify(input.conPoints.slice(0, 8));
    const histJson = JSON.stringify(input.history.slice(-12));
    const obsCount = input.observationCount ?? (existing ? existing.observation_count + 1 : 1);
    const contentHash = sha256(
      canonicalJson({
        topicKey: input.topicKey,
        title: input.title,
        status: input.status,
        background: input.background,
        proPoints: input.proPoints.slice(0, 8),
        conPoints: input.conPoints.slice(0, 8),
        history: input.history.slice(-12),
        assessment: input.assessment,
      }),
    );
    db.prepare(`
      INSERT INTO gov3_dossiers (
        guild_id, topic_key, title, status, background, pro_points_json, con_points_json,
        history_json, assessment, observation_count, content_hash, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(guild_id, topic_key) DO UPDATE SET
        title=excluded.title,
        status=excluded.status,
        background=excluded.background,
        pro_points_json=excluded.pro_points_json,
        con_points_json=excluded.con_points_json,
        history_json=excluded.history_json,
        assessment=excluded.assessment,
        observation_count=excluded.observation_count,
        content_hash=excluded.content_hash,
        updated_at=excluded.updated_at
    `).run(
      input.guildId,
      input.topicKey,
      input.title,
      input.status,
      input.background,
      proJson,
      conJson,
      histJson,
      input.assessment,
      obsCount,
      contentHash,
      existing?.created_at ?? now,
      now,
    );
    return this.getDossier(input.guildId, input.topicKey)!;
  },
  deleteDossier(guildId: string, topicKey: string): boolean {
    const changes = db.prepare('DELETE FROM gov3_dossiers WHERE guild_id=? AND topic_key=?').run(guildId, topicKey).changes;
    this.clearLawSiteSync(guildId, 'dossier', topicKey);
    return changes > 0;
  },

  listPrecedents(guildId: string, options: { statuteId?: number; limit?: number } = {}): PrecedentRecord[] {
    const limit = options.limit ?? 30;
    const rows =
      options.statuteId !== undefined
        ? db
            .prepare<[string, number, number], Record<string, unknown>>(
              'SELECT * FROM gov3_precedents WHERE guild_id=? AND statute_id=? ORDER BY created_at DESC LIMIT ?',
            )
            .all(guildId, options.statuteId, limit)
        : db
            .prepare<[string, number], Record<string, unknown>>(
              'SELECT * FROM gov3_precedents WHERE guild_id=? ORDER BY created_at DESC LIMIT ?',
            )
            .all(guildId, limit);
    return rows.map((r) => toPrecedent(r)!).filter(Boolean);
  },
  upsertPrecedent(input: {
    guildId: string;
    statuteId: number | null;
    caseId: number | null;
    title: string;
    outcome: string;
    violationPattern: string;
    protectedBoundary: string;
    takeaway: string;
    now?: number;
  }): PrecedentRecord {
    const now = input.now ?? Date.now();
    const contentHash = sha256(
      canonicalJson({
        statuteId: input.statuteId,
        caseId: input.caseId,
        title: input.title,
        outcome: input.outcome,
        violationPattern: input.violationPattern,
        protectedBoundary: input.protectedBoundary,
        takeaway: input.takeaway,
      }),
    );
    if (input.caseId !== null) {
      db.prepare(`
        INSERT INTO gov3_precedents (
          guild_id, statute_id, case_id, title, outcome, violation_pattern, protected_boundary, takeaway, content_hash, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(guild_id, case_id) DO UPDATE SET
          statute_id=excluded.statute_id,
          title=excluded.title,
          outcome=excluded.outcome,
          violation_pattern=excluded.violation_pattern,
          protected_boundary=excluded.protected_boundary,
          takeaway=excluded.takeaway,
          content_hash=excluded.content_hash
      `).run(
        input.guildId,
        input.statuteId,
        input.caseId,
        input.title,
        input.outcome,
        input.violationPattern,
        input.protectedBoundary,
        input.takeaway,
        contentHash,
        now,
      );
      const row = db
        .prepare<[string, number], Record<string, unknown>>('SELECT * FROM gov3_precedents WHERE guild_id=? AND case_id=?')
        .get(input.guildId, input.caseId);
      return toPrecedent(row)!;
    }
    const res = db
      .prepare(`
        INSERT INTO gov3_precedents (
          guild_id, statute_id, case_id, title, outcome, violation_pattern, protected_boundary, takeaway, content_hash, created_at
        ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        input.guildId,
        input.statuteId,
        input.title,
        input.outcome,
        input.violationPattern,
        input.protectedBoundary,
        input.takeaway,
        contentHash,
        now,
      );
    const row = db.prepare<[number], Record<string, unknown>>('SELECT * FROM gov3_precedents WHERE id=?').get(Number(res.lastInsertRowid));
    return toPrecedent(row)!;
  },
  deletePrecedent(guildId: string, precedentId: number): boolean {
    const changes = db.prepare('DELETE FROM gov3_precedents WHERE guild_id=? AND id=?').run(guildId, precedentId).changes;
    this.clearLawSiteSync(guildId, 'precedent', String(precedentId));
    return changes > 0;
  },

  /** Atomically enact/repeal a bill, update bill status, and schedule 7-day post-enactment review. */
  commitBillEnactment(input: {
    bill: BillRecord;
    now: number;
    reviewDueAt: number;
  }): { bill: BillRecord; statute: StatuteRecord | null } {
    return db.transaction(() => {
      const current = this.getBill(input.bill.id);
      if (!current) throw new Error(`Bill #${input.bill.id} not found`);
      if (current.status === 'enacted') {
        const existingStatute = current.enacted_statute_id ? this.getStatute(current.enacted_statute_id) : null;
        return { bill: current, statute: existingStatute };
      }

      let statute: StatuteRecord | null = null;
      let enactedId: number | null = null;
      if (current.kind === 'repeal') {
        if (current.target_statute_id) {
          statute = this.endStatute(current.target_statute_id, 'repealed', input.now);
          enactedId = current.target_statute_id;
        }
      } else {
        if (!current.spec || !current.rendered_text) {
          throw new Error(`Bill #${current.id} missing spec/rendered_text at enactment`);
        }
        statute = this.enactStatute({
          guildId: current.guild_id,
          spec: current.spec,
          text: current.rendered_text,
          effectiveAt: input.now,
          enactedAt: input.now,
          supersedesId: current.kind === 'amend' ? current.target_statute_id : null,
        });
        enactedId = statute.id;
        this.recordSignal({
          guildId: current.guild_id,
          kind: 'post_enactment_review',
          dedupeKey: `post-enactment:${current.guild_id}:${statute.id}`,
          title: `施行7日後点検：${statute.title}`,
          body: `規約 #${statute.id}「${statute.title}」の施行から7日が経過しました。実際の運用状況、誤適用や萎縮などの副作用、執行上の不足がないかを点検してください。問題なければ現状維持としてください。`,
          dueAt: input.reviewDueAt,
          now: input.now,
        });
        this.upsertEvaluation({
          guildId: current.guild_id,
          statuteId: statute.id,
          issueId: null,
          objective: statute.summary,
          expectedImprovements: [`${statute.title}が対象とする摩擦・被害の低減`],
          protectedActivities: statute.spec.offense?.exceptions ?? ['通常の雑談・議論・創作共有'],
          adverseOutcomes: ['正当な発言の萎縮', '境界事例への誤適用'],
          status: 'monitoring',
          nextReviewAt: input.reviewDueAt,
          lastReport: '施行直後（監視開始）',
          now: input.now,
        });
      }

      const enacted = this.updateBill(
        current.id,
        { status: 'enacted', enacted_statute_id: enactedId, failure_count: 0, last_error: null, retry_after: null },
        input.now,
      );
      return { bill: enacted, statute };
    })();
  },

  // ---- Agent Attempts (24h per-member prompt-injection quota) ----
  reserveAgentAttempt(
    guildId: string,
    userId: string,
    eventId: string,
    limit: number,
    windowMs: number,
    now = Date.now(),
  ): { ok: true; used: number; limit: number } | { ok: false; used: number; limit: number; retryAt: number } {
    return db.transaction(() => {
      const since = now - windowMs;
      db.prepare('DELETE FROM gov3_agent_attempts WHERE guild_id=? AND user_id=? AND created_at<?').run(guildId, userId, since);
      const rows = db
        .prepare<[string, string, number], { event_id: string; created_at: number }>(
          'SELECT event_id, created_at FROM gov3_agent_attempts WHERE guild_id=? AND user_id=? AND created_at>=? ORDER BY created_at ASC',
        )
        .all(guildId, userId, since);
      if (rows.some((r) => r.event_id === eventId)) {
        return { ok: true as const, used: rows.length, limit };
      }
      if (rows.length >= limit) {
        const oldest = rows[0]?.created_at ?? now;
        return { ok: false as const, used: rows.length, limit, retryAt: oldest + windowMs };
      }
      db.prepare('INSERT INTO gov3_agent_attempts (guild_id, user_id, event_id, created_at) VALUES (?, ?, ?, ?)').run(
        guildId,
        userId,
        eventId,
        now,
      );
      return { ok: true as const, used: rows.length + 1, limit };
    })();
  },

  // ---- Generalized Batch Observations, L1 Scenes, Dependency Invalidation, L2 Issues/Claims & L3 Evaluations ----
  recordBatch(input: {
    guildId: string;
    channelId: string;
    channelName: string;
    rangeStart: number;
    rangeEnd: number;
    messageCount: number;
    status: BatchStatus;
    summary: string;
    now?: number;
  }): ObservationBatchRecord {
    const now = input.now ?? Date.now();
    const contentHash = sha256(
      canonicalJson([input.guildId, input.channelId, input.rangeStart, input.rangeEnd, input.status, input.summary]),
    );
    const res = db
      .prepare(`
        INSERT INTO gov3_batches
          (guild_id, channel_id, channel_name, range_start, range_end, message_count, status, summary, content_hash, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        input.guildId,
        input.channelId,
        input.channelName.slice(0, 80),
        input.rangeStart,
        input.rangeEnd,
        input.messageCount,
        input.status,
        input.summary.slice(0, 400),
        contentHash,
        now,
      );
    return db.prepare<[number], ObservationBatchRecord>('SELECT * FROM gov3_batches WHERE id=?').get(Number(res.lastInsertRowid))!;
  },
  getChannelLastBatchEnd(guildId: string, channelId: string): number {
    return (
      db
        .prepare<[string, string], { end_ts: number | null }>(
          "SELECT MAX(range_end) AS end_ts FROM gov3_batches WHERE guild_id=? AND channel_id=? AND status<>'failed'",
        )
        .get(guildId, channelId)?.end_ts ?? 0
    );
  },
  listRecentBatches(guildId: string, limit = 30): ObservationBatchRecord[] {
    return db
      .prepare<[string, number], ObservationBatchRecord>(
        'SELECT * FROM gov3_batches WHERE guild_id=? ORDER BY id DESC LIMIT ?',
      )
      .all(guildId, limit);
  },

  recordScene(input: {
    guildId: string;
    batchId: number;
    channelId: string;
    kind: SceneKind;
    activity: string;
    condition: string;
    obstruction: string;
    consequence: string;
    protectedActivities: string[];
    uncertainty: string;
    relatedStatuteIds: number[];
    evidenceMessageIds: string[];
    now?: number;
  }): SceneRecord {
    const now = input.now ?? Date.now();
    return db.transaction(() => {
      const res = db
        .prepare(`
          INSERT INTO gov3_scenes (
            guild_id, batch_id, channel_id, kind, activity, condition, obstruction, consequence,
            protected_activities_json, uncertainty, related_statute_ids_json, evidence_message_ids_json, invalidated, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
        `)
        .run(
          input.guildId,
          input.batchId,
          input.channelId,
          input.kind,
          input.activity.slice(0, 160),
          input.condition.slice(0, 220),
          input.obstruction.slice(0, 260),
          input.consequence.slice(0, 260),
          JSON.stringify(input.protectedActivities.slice(0, 5)),
          input.uncertainty.slice(0, 220),
          JSON.stringify(input.relatedStatuteIds.slice(0, 6)),
          JSON.stringify(input.evidenceMessageIds.slice(0, 12)),
          now,
        );
      const sceneId = Number(res.lastInsertRowid);
      const depStmt = db.prepare(
        "INSERT OR IGNORE INTO gov3_dependencies (guild_id, source_message_id, target_type, target_id) VALUES (?, ?, 'scene', ?)",
      );
      for (const mid of input.evidenceMessageIds) {
        if (mid) depStmt.run(input.guildId, mid, sceneId);
      }
      return this.getScene(sceneId)!;
    })();
  },
  getScene(id: number): SceneRecord | null {
    const r = db.prepare<[number], Record<string, unknown>>('SELECT * FROM gov3_scenes WHERE id=?').get(id);
    if (!r) return null;
    return {
      id: Number(r.id),
      guild_id: String(r.guild_id),
      batch_id: Number(r.batch_id),
      channel_id: String(r.channel_id),
      kind: r.kind as SceneKind,
      activity: String(r.activity),
      condition: String(r.condition),
      obstruction: String(r.obstruction),
      consequence: String(r.consequence),
      protected_activities: parseJson<string[]>(String(r.protected_activities_json), []),
      uncertainty: String(r.uncertainty),
      related_statute_ids: parseJson<number[]>(String(r.related_statute_ids_json), []),
      evidence_message_ids: parseJson<string[]>(String(r.evidence_message_ids_json), []),
      invalidated: Boolean(r.invalidated),
      created_at: Number(r.created_at),
    };
  },
  listActiveScenes(guildId: string, options: { limit?: number; sinceMs?: number } = {}): SceneRecord[] {
    const limit = options.limit ?? 40;
    const sinceMs = options.sinceMs ?? 0;
    const rows = db
      .prepare<[string, number, number], Record<string, unknown>>(
        'SELECT * FROM gov3_scenes WHERE guild_id=? AND invalidated=0 AND created_at>=? ORDER BY id DESC LIMIT ?',
      )
      .all(guildId, sinceMs, limit);
    return rows.map((r) => this.getScene(Number(r.id))!).filter(Boolean);
  },
  invalidateBySourceMessage(guildId: string, messageId: string): { scenesInvalidated: number; claimsInvalidated: number } {
    return db.transaction(() => {
      const deps = db
        .prepare<[string, string], { target_type: string; target_id: number }>(
          'SELECT target_type, target_id FROM gov3_dependencies WHERE guild_id=? AND source_message_id=?',
        )
        .all(guildId, messageId);
      let scenesInvalidated = 0;
      let claimsInvalidated = 0;
      const sceneIds: number[] = [];
      for (const d of deps) {
        if (d.target_type === 'scene') {
          scenesInvalidated += db.prepare('UPDATE gov3_scenes SET invalidated=1 WHERE guild_id=? AND id=? AND invalidated=0').run(guildId, d.target_id).changes;
          sceneIds.push(d.target_id);
        } else if (d.target_type === 'claim') {
          claimsInvalidated += db.prepare('UPDATE gov3_claims SET invalidated=1 WHERE guild_id=? AND id=? AND invalidated=0').run(guildId, d.target_id).changes;
        }
      }
      for (const sid of sceneIds) {
        claimsInvalidated += db.prepare('UPDATE gov3_claims SET invalidated=1 WHERE guild_id=? AND scene_id=? AND invalidated=0').run(guildId, sid).changes;
      }
      return { scenesInvalidated, claimsInvalidated };
    })();
  },

  upsertIssue(input: {
    guildId: string;
    topicKey: string;
    title: string;
    question: string;
    protectedActivity: string;
    hypothesis: string;
    status: IssueStatus;
    relatedStatuteIds: number[];
    nextReviewAt: number;
    now?: number;
  }): IssueRecord {
    const now = input.now ?? Date.now();
    db.prepare(`
      INSERT INTO gov3_issues (
        guild_id, topic_key, title, question, protected_activity, hypothesis, status, related_statute_ids_json,
        next_review_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(guild_id, topic_key) DO UPDATE SET
        title=excluded.title,
        question=excluded.question,
        protected_activity=excluded.protected_activity,
        hypothesis=excluded.hypothesis,
        status=excluded.status,
        related_statute_ids_json=excluded.related_statute_ids_json,
        next_review_at=excluded.next_review_at,
        updated_at=excluded.updated_at
    `).run(
      input.guildId,
      input.topicKey,
      input.title.slice(0, 100),
      input.question.slice(0, 260),
      input.protectedActivity.slice(0, 200),
      input.hypothesis.slice(0, 300),
      input.status,
      JSON.stringify([...new Set(input.relatedStatuteIds)].slice(0, 8)),
      input.nextReviewAt,
      now,
      now,
    );
    const r = db
      .prepare<[string, string], Record<string, unknown>>('SELECT * FROM gov3_issues WHERE guild_id=? AND topic_key=?')
      .get(input.guildId, input.topicKey)!;
    return {
      id: Number(r.id),
      guild_id: String(r.guild_id),
      topic_key: String(r.topic_key),
      title: String(r.title),
      question: String(r.question),
      protected_activity: String(r.protected_activity),
      hypothesis: String(r.hypothesis),
      status: r.status as IssueStatus,
      related_statute_ids: parseJson<number[]>(String(r.related_statute_ids_json), []),
      next_review_at: Number(r.next_review_at),
      created_at: Number(r.created_at),
      updated_at: Number(r.updated_at),
    };
  },
  listIssues(guildId: string, limit = 30): IssueRecord[] {
    const rows = db
      .prepare<[string, number], Record<string, unknown>>(
        "SELECT * FROM gov3_issues WHERE guild_id=? ORDER BY CASE status WHEN 'investigating' THEN 0 WHEN 'emerging' THEN 1 WHEN 'monitoring' THEN 2 ELSE 3 END, updated_at DESC LIMIT ?",
      )
      .all(guildId, limit);
    return rows.map((r) => ({
      id: Number(r.id),
      guild_id: String(r.guild_id),
      topic_key: String(r.topic_key),
      title: String(r.title),
      question: String(r.question),
      protected_activity: String(r.protected_activity),
      hypothesis: String(r.hypothesis),
      status: r.status as IssueStatus,
      related_statute_ids: parseJson<number[]>(String(r.related_statute_ids_json), []),
      next_review_at: Number(r.next_review_at),
      created_at: Number(r.created_at),
      updated_at: Number(r.updated_at),
    }));
  },
  recordClaim(input: {
    guildId: string;
    issueId: number;
    sceneId: number | null;
    kind: ClaimKind;
    assertion: string;
    independentKey: string;
    sourceMessageIds?: string[];
    now?: number;
  }): ClaimRecord | null {
    const now = input.now ?? Date.now();
    const res = db
      .prepare(`
        INSERT OR IGNORE INTO gov3_claims
          (guild_id, issue_id, scene_id, kind, assertion, independent_key, invalidated, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 0, ?)
      `)
      .run(
        input.guildId,
        input.issueId,
        input.sceneId,
        input.kind,
        input.assertion.slice(0, 260),
        input.independentKey.slice(0, 120),
        now,
      );
    if (!res.changes) return null;
    const claimId = Number(res.lastInsertRowid);
    if (input.sourceMessageIds?.length) {
      const dep = db.prepare(
        "INSERT OR IGNORE INTO gov3_dependencies (guild_id, source_message_id, target_type, target_id) VALUES (?, ?, 'claim', ?)",
      );
      for (const mid of input.sourceMessageIds) {
        if (mid) dep.run(input.guildId, mid, claimId);
      }
    }
    const r = db.prepare<[number], Record<string, unknown>>('SELECT * FROM gov3_claims WHERE id=?').get(claimId)!;
    return {
      id: Number(r.id),
      guild_id: String(r.guild_id),
      issue_id: Number(r.issue_id),
      scene_id: r.scene_id === null ? null : Number(r.scene_id),
      kind: r.kind as ClaimKind,
      assertion: String(r.assertion),
      independent_key: String(r.independent_key),
      invalidated: Boolean(r.invalidated),
      created_at: Number(r.created_at),
    };
  },
  listValidClaimsForIssue(guildId: string, issueId: number): ClaimRecord[] {
    const rows = db
      .prepare<[string, number], Record<string, unknown>>(
        'SELECT * FROM gov3_claims WHERE guild_id=? AND issue_id=? AND invalidated=0 ORDER BY id DESC LIMIT 40',
      )
      .all(guildId, issueId);
    return rows.map((r) => ({
      id: Number(r.id),
      guild_id: String(r.guild_id),
      issue_id: Number(r.issue_id),
      scene_id: r.scene_id === null ? null : Number(r.scene_id),
      kind: r.kind as ClaimKind,
      assertion: String(r.assertion),
      independent_key: String(r.independent_key),
      invalidated: Boolean(r.invalidated),
      created_at: Number(r.created_at),
    }));
  },

  upsertEvaluation(input: {
    guildId: string;
    statuteId: number;
    issueId: number | null;
    objective: string;
    expectedImprovements: string[];
    protectedActivities: string[];
    adverseOutcomes: string[];
    status: EvaluationStatus;
    nextReviewAt: number;
    lastReport: string;
    now?: number;
  }): EvaluationRecord {
    const now = input.now ?? Date.now();
    db.prepare(`
      INSERT INTO gov3_evaluations (
        guild_id, statute_id, issue_id, objective, expected_improvements_json, protected_activities_json,
        adverse_outcomes_json, status, next_review_at, last_report, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(statute_id) DO UPDATE SET
        issue_id=COALESCE(excluded.issue_id, issue_id),
        objective=excluded.objective,
        expected_improvements_json=excluded.expected_improvements_json,
        protected_activities_json=excluded.protected_activities_json,
        adverse_outcomes_json=excluded.adverse_outcomes_json,
        status=excluded.status,
        next_review_at=excluded.next_review_at,
        last_report=excluded.last_report,
        updated_at=excluded.updated_at
    `).run(
      input.guildId,
      input.statuteId,
      input.issueId,
      input.objective.slice(0, 300),
      JSON.stringify(input.expectedImprovements.slice(0, 6)),
      JSON.stringify(input.protectedActivities.slice(0, 6)),
      JSON.stringify(input.adverseOutcomes.slice(0, 6)),
      input.status,
      input.nextReviewAt,
      input.lastReport.slice(0, 400),
      now,
      now,
    );
    const r = db
      .prepare<[number], Record<string, unknown>>('SELECT * FROM gov3_evaluations WHERE statute_id=?')
      .get(input.statuteId)!;
    return {
      id: Number(r.id),
      guild_id: String(r.guild_id),
      statute_id: Number(r.statute_id),
      issue_id: r.issue_id === null ? null : Number(r.issue_id),
      objective: String(r.objective),
      expected_improvements: parseJson<string[]>(String(r.expected_improvements_json), []),
      protected_activities: parseJson<string[]>(String(r.protected_activities_json), []),
      adverse_outcomes: parseJson<string[]>(String(r.adverse_outcomes_json), []),
      status: r.status as EvaluationStatus,
      next_review_at: Number(r.next_review_at),
      last_report: String(r.last_report),
      created_at: Number(r.created_at),
      updated_at: Number(r.updated_at),
    };
  },
  listEvaluations(guildId: string, options: { dueBefore?: number; limit?: number } = {}): EvaluationRecord[] {
    const limit = options.limit ?? 30;
    const rows =
      options.dueBefore !== undefined
        ? db
            .prepare<[string, number, number], Record<string, unknown>>(
              "SELECT * FROM gov3_evaluations WHERE guild_id=? AND status='monitoring' AND next_review_at<=? ORDER BY next_review_at ASC LIMIT ?",
            )
            .all(guildId, options.dueBefore, limit)
        : db
            .prepare<[string, number], Record<string, unknown>>(
              'SELECT * FROM gov3_evaluations WHERE guild_id=? ORDER BY updated_at DESC LIMIT ?',
            )
            .all(guildId, limit);
    return rows.map((r) => ({
      id: Number(r.id),
      guild_id: String(r.guild_id),
      statute_id: Number(r.statute_id),
      issue_id: r.issue_id === null ? null : Number(r.issue_id),
      objective: String(r.objective),
      expected_improvements: parseJson<string[]>(String(r.expected_improvements_json), []),
      protected_activities: parseJson<string[]>(String(r.protected_activities_json), []),
      adverse_outcomes: parseJson<string[]>(String(r.adverse_outcomes_json), []),
      status: r.status as EvaluationStatus,
      next_review_at: Number(r.next_review_at),
      last_report: String(r.last_report),
      created_at: Number(r.created_at),
      updated_at: Number(r.updated_at),
    }));
  },
};
