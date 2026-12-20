import { finishProblemProposal } from './civic-problems.js';
import { randomUUID } from 'node:crypto';
import { db } from '../db.js';
import { canonicalJson, sha256 } from './policy.js';
import type { CivicIssueDecision, CivicSource, NecessityReview } from './civic-review.js';
import type { CivicPolicy } from './types.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

// A lease is only for a worker retry. The public deadlines never follow its clock.
db.exec(`
  CREATE TABLE IF NOT EXISTS governance_civic_challenges (
    guild_id TEXT NOT NULL, event_key TEXT NOT NULL, case_id INTEGER NOT NULL UNIQUE,
    PRIMARY KEY (guild_id, event_key)
  );
  CREATE TABLE IF NOT EXISTS governance_civic_days (
    guild_id TEXT NOT NULL, local_day TEXT NOT NULL, due_at INTEGER NOT NULL,
    claimed_at INTEGER NOT NULL, lease_until INTEGER NOT NULL, owner TEXT NOT NULL,
    session_id INTEGER, minutes TEXT, minutes_message_id TEXT,
    PRIMARY KEY (guild_id, local_day)
  );
  CREATE TABLE IF NOT EXISTS governance_civic_issues (
    id INTEGER PRIMARY KEY, guild_id TEXT NOT NULL, day TEXT NOT NULL, issue_key TEXT NOT NULL,
    issue_json TEXT NOT NULL, issue_hash TEXT NOT NULL, sources_json TEXT NOT NULL, evidence_hash TEXT NOT NULL,
    proposal_id INTEGER UNIQUE, legal_hash TEXT, created_at INTEGER NOT NULL,
    opened_at INTEGER, opinion_until INTEGER, review_until INTEGER,
    thread_id TEXT, opinions_json TEXT, opinion_hash TEXT, necessity_json TEXT,
    ready_at INTEGER, slot_at INTEGER, conclusion TEXT, ended_at INTEGER, notice_at INTEGER
  );
  CREATE UNIQUE INDEX IF NOT EXISTS civic_issue_current ON governance_civic_issues(guild_id,issue_key)
    WHERE ended_at IS NULL;
  CREATE INDEX IF NOT EXISTS civic_issue_backlog ON governance_civic_issues(guild_id,ended_at,ready_at,id);
  CREATE INDEX IF NOT EXISTS civic_issue_evidence ON governance_civic_issues(guild_id,evidence_hash);
  CREATE TABLE IF NOT EXISTS governance_civic_evidence (
    issue_id INTEGER PRIMARY KEY, body_hash TEXT NOT NULL, expired_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS governance_civic_extra_sessions (
    id TEXT PRIMARY KEY, guild_id TEXT NOT NULL, requester_id TEXT NOT NULL, observer_role_id TEXT NOT NULL,
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, status TEXT NOT NULL,
    approvals_json TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, lease_until INTEGER NOT NULL DEFAULT 0,
    session_id INTEGER, minutes TEXT, completed_at INTEGER, minutes_message_id TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS civic_extra_one_active ON governance_civic_extra_sessions(guild_id)
    WHERE status IN ('pending','running');
  CREATE INDEX IF NOT EXISTS civic_extra_completed ON governance_civic_extra_sessions(guild_id,completed_at);
  CREATE TABLE IF NOT EXISTS governance_civic_decisions (
    id INTEGER PRIMARY KEY, guild_id TEXT NOT NULL, issue_id INTEGER NOT NULL,
    event TEXT NOT NULL, detail_json TEXT NOT NULL, at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS civic_discussion_interruption ON governance_civic_decisions(issue_id)
    WHERE event='discussion_interrupted';
`);

export function civicChallengeForEvent(guildId: string, eventKey: string): number | null {
  return db.prepare<[string, string], { case_id: number }>(`SELECT case_id FROM governance_civic_challenges
    WHERE guild_id=? AND event_key=?`).get(guildId, eventKey)?.case_id ?? null;
}

export function rememberCivicChallenge(guildId: string, eventKey: string, caseId: number): void {
  db.prepare('INSERT INTO governance_civic_challenges(guild_id,event_key,case_id) VALUES(?,?,?)').run(
    guildId,
    eventKey,
    caseId,
  );
}

export interface CivicDay {
  guildId: string;
  day: string;
  dueAt: number;
  owner: string;
}

export interface CivicExtraSessionRequest {
  id: string;
  guild_id: string;
  requester_id: string;
  observer_role_id: string;
  created_at: number;
  expires_at: number;
  status: 'pending' | 'running' | 'completed' | 'expired' | 'failed';
  approvals_json: string;
  attempts: number;
  lease_until: number;
  session_id: number | null;
  minutes: string | null;
  completed_at: number | null;
  minutes_message_id: string | null;
}

export type CivicExtraStatus = 'pending' | 'convened' | 'completed' | 'expired' | 'unavailable';
export interface CivicExtraState {
  id: string;
  status: CivicExtraStatus;
  approvals: number;
  expiresAt: number | null;
  sessionId?: number;
  attempt?: number;
  claimed?: boolean;
}

function civicExtraState(row: CivicExtraSessionRequest): CivicExtraState {
  const approvals = JSON.parse(row.approvals_json) as string[];
  const status: CivicExtraStatus = row.status === 'running' ? 'convened'
    : row.status === 'failed' ? 'unavailable' : row.status;
  return {
    id: row.id,
    status,
    approvals: approvals.length,
    expiresAt: row.expires_at,
    ...(row.session_id === null ? {} : { sessionId: row.session_id }),
  };
}

export function createCivicExtraRequest(input: {
  guildId: string; requesterId: string; observerRoleId: string; now: number; id: string;
}): CivicExtraState {
  const { guildId, requesterId, observerRoleId, now, id } = input;
  return db.transaction((): CivicExtraState => {
    db.prepare(`UPDATE governance_civic_extra_sessions SET status='expired',lease_until=0
      WHERE guild_id=? AND status IN ('pending','running') AND expires_at<=?`).run(guildId, now);
    const active = db.prepare<[string], CivicExtraSessionRequest>(`SELECT * FROM governance_civic_extra_sessions
      WHERE guild_id=? AND status IN ('pending','running') ORDER BY created_at DESC LIMIT 1`).get(guildId);
    if (active) return civicExtraState(active);
    const recent = db.prepare<[string, number], CivicExtraSessionRequest>(`SELECT * FROM governance_civic_extra_sessions
      WHERE guild_id=? AND status='completed' AND completed_at>? ORDER BY completed_at DESC LIMIT 1`)
      .get(guildId, now - 86_400_000);
    if (recent) return civicExtraState(recent);
    const row = db.prepare<unknown[], CivicExtraSessionRequest>(`INSERT INTO governance_civic_extra_sessions
      (id,guild_id,requester_id,observer_role_id,created_at,expires_at,status,approvals_json)
      VALUES(?,?,?,?,?,?,'pending',?) RETURNING *`).get(
      id, guildId, requesterId, observerRoleId, now, now + 3_600_000, JSON.stringify([requesterId]),
    );
    if (!row) throw new Error('臨時国会の申請を保存できませんでした。');
    return civicExtraState(row);
  })();
}

export function getCivicExtraRequest(id: string): CivicExtraSessionRequest | null {
  return db.prepare<[string], CivicExtraSessionRequest>(
    'SELECT * FROM governance_civic_extra_sessions WHERE id=?',
  ).get(id) ?? null;
}

export function addCivicExtraApproval(input: {
  id: string; guildId: string; approverId: string; now: number;
}): CivicExtraState {
  const { id, guildId, approverId, now } = input;
  return db.transaction((): CivicExtraState => {
    const row = getCivicExtraRequest(id);
    if (!row || row.guild_id !== guildId) return { id, status: 'unavailable' as const, approvals: 0, expiresAt: null };
    if (row.status === 'completed') return civicExtraState(row);
    if (row.status === 'expired' || now >= row.expires_at) {
      db.prepare(`UPDATE governance_civic_extra_sessions SET status='expired',lease_until=0 WHERE id=?`).run(id);
      return { ...civicExtraState({ ...row, status: 'expired' }), status: 'expired' as const };
    }
    if (row.status === 'running' && row.lease_until > now) return { ...civicExtraState(row), claimed: false };
    const approvals = JSON.parse(row.approvals_json) as string[];
    if (!approvals.includes(approverId)) approvals.push(approverId);
    if (approvals.length < 2) {
      db.prepare('UPDATE governance_civic_extra_sessions SET approvals_json=? WHERE id=? AND status=?')
        .run(JSON.stringify(approvals), id, row.status);
      return { ...civicExtraState(row), approvals: approvals.length, status: 'pending' };
    }
    const recent = db.prepare<[string, number]>(`SELECT 1 FROM governance_civic_extra_sessions
      WHERE guild_id=? AND status='completed' AND completed_at>? LIMIT 1`).get(guildId, now - 86_400_000);
    if (recent) return { ...civicExtraState(row), status: 'unavailable', approvals: approvals.length };
    if (row.attempts >= 3) return { ...civicExtraState(row), status: 'unavailable', approvals: approvals.length };
    const claimed = db.prepare(`UPDATE governance_civic_extra_sessions SET approvals_json=?,status='running',
      attempts=attempts+1,lease_until=? WHERE id=? AND (status='pending' OR (status='running' AND lease_until<=?))`)
      .run(JSON.stringify(approvals), row.expires_at, id, now);
    if (!claimed.changes) return { ...civicExtraState(row), status: 'convened', approvals: approvals.length };
    return { ...civicExtraState({ ...row, status: 'running', approvals_json: JSON.stringify(approvals) }),
      status: 'convened', approvals: approvals.length, attempt: row.attempts + 1, claimed: true };
  })();
}

export function failCivicExtraRequest(guildId: string, id: string, attempt: number): void {
  const row = getCivicExtraRequest(id);
  if (!row || row.status !== 'running' || row.session_id !== null || row.attempts !== attempt) return;
  db.prepare(`UPDATE governance_civic_extra_sessions SET status='pending',lease_until=0,approvals_json=?
    WHERE guild_id=? AND id=? AND status='running' AND session_id IS NULL AND attempts=?`)
    .run(JSON.stringify([row.requester_id]), guildId, id, attempt);
}

/** Called in the same transaction that records the ordinary parliament session and issue pipeline. */
export function completeCivicExtraRequest(
  guildId: string, id: string, attempt: number, sessionId: number, minutes: string, now: number,
): void {
  const result = db.prepare(`UPDATE governance_civic_extra_sessions SET status='completed',session_id=?,minutes=?,
    completed_at=?,lease_until=0 WHERE guild_id=? AND id=? AND status='running' AND session_id IS NULL AND attempts=?`)
    .run(sessionId, minutes, now, guildId, id, attempt);
  if (!result.changes) throw new Error('臨時国会の実行記録を確認できません。');
}

export function unpublishedCivicExtraMinutes(guildId: string) {
  return db.prepare<[string], { id: string; session_id: number; minutes: string }>(
    `SELECT id,session_id,minutes FROM governance_civic_extra_sessions
      WHERE guild_id=? AND status='completed' AND minutes_message_id IS NULL ORDER BY completed_at LIMIT 5`,
  ).all(guildId);
}

export function noteCivicExtraMinutes(id: string, messageId: string): void {
  db.prepare(`UPDATE governance_civic_extra_sessions SET minutes_message_id=?
    WHERE id=? AND minutes_message_id IS NULL`).run(messageId, id);
}

export function civicSessionTime(now: number, hourJst: number) {
  const localMidnight = Math.floor((now + 9 * HOUR) / DAY) * DAY;
  const dueAt = localMidnight + (hourJst - 9) * HOUR;
  return {
    day: new Date(localMidnight).toISOString().slice(0, 10),
    dueAt,
    nextAt: now < dueAt ? dueAt : dueAt + DAY,
  };
}

export function claimCivicDay(guildId: string, now: number, policy: CivicPolicy): CivicDay | null {
  const { day, dueAt } = civicSessionTime(now, policy.hourJst);
  if (now < dueAt) return null;
  const owner = randomUUID();
  const claim = db.prepare(`INSERT INTO governance_civic_days
    (guild_id, local_day, due_at, claimed_at, lease_until, owner) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (guild_id,local_day) DO UPDATE SET owner=excluded.owner, lease_until=excluded.lease_until,
      claimed_at=excluded.claimed_at WHERE session_id IS NULL AND lease_until<=excluded.claimed_at`)
    .run(guildId, day, dueAt, now, now + 15 * 60_000, owner);
  return claim.changes ? { guildId, day, dueAt, owner } : null;
}

export function releaseCivicDay(day: CivicDay): void {
  db.prepare(
    'UPDATE governance_civic_days SET lease_until=0 WHERE guild_id=? AND local_day=? AND owner=? AND session_id IS NULL',
  )
    .run(day.guildId, day.day, day.owner);
}

// Called in the same transaction that stores the decisions and creates any new proposals.
export function completeCivicDay(day: CivicDay, sessionId: number, minutes: string): void {
  const result = db.prepare(`UPDATE governance_civic_days SET session_id=?,minutes=?,lease_until=0
    WHERE guild_id=? AND local_day=? AND owner=? AND session_id IS NULL`)
    .run(sessionId, minutes, day.guildId, day.day, day.owner);
  if (!result.changes) throw new Error('同じ日の会期が別の処理に引き継がれました。');
}

export function unpublishedCivicMinutes(guildId: string) {
  return db.prepare<[string], { session_id: number; minutes: string }>(
    `SELECT session_id,minutes FROM governance_civic_days
    WHERE guild_id=? AND session_id IS NOT NULL AND minutes_message_id IS NULL ORDER BY due_at LIMIT 5`,
  ).all(guildId);
}

export function noteCivicMinutes(sessionId: number, messageId: string): void {
  db.prepare(
    'UPDATE governance_civic_days SET minutes_message_id=? WHERE session_id=? AND minutes_message_id IS NULL',
  )
    .run(messageId, sessionId);
}

export interface CivicIssue {
  id: number;
  guild_id: string;
  day: string;
  issue_key: string;
  issue_json: string;
  issue_hash: string;
  evidence_hash: string;
  sources_json: string;
  proposal_id: number | null;
  legal_hash: string | null;
  created_at: number;
  opened_at: number | null;
  opinion_until: number | null;
  review_until: number | null;
  thread_id: string | null;
  opinions_json: string | null;
  opinion_hash: string | null;
  necessity_json: string | null;
  ready_at: number | null;
  slot_at: number | null;
  conclusion: string | null;
  ended_at: number | null;
  notice_at: number | null;
}

export function getCivicIssue(proposalId: number): CivicIssue | null {
  return db.prepare<[number], CivicIssue>('SELECT * FROM governance_civic_issues WHERE proposal_id=?').get(
    proposalId,
  ) ?? null;
}

export function civicThreadForIssue(guildId: string, issueId: number): string | null {
  return db.prepare<[string, number], { thread_id: string | null }>(
    'SELECT thread_id FROM governance_civic_issues WHERE guild_id=? AND id=?',
  ).get(guildId, issueId)?.thread_id ?? null;
}

export function listCivicIssues(guildId: string, limit = 50): CivicIssue[] {
  return db.prepare<[string, number], CivicIssue>(
    'SELECT * FROM governance_civic_issues WHERE guild_id=? ORDER BY id DESC LIMIT ?',
  )
    .all(guildId, limit);
}

export function civicEvent(
  issue: Pick<CivicIssue, 'id' | 'guild_id'>,
  event: string,
  detail: unknown,
  now: number,
): void {
  db.prepare(`INSERT INTO governance_civic_decisions(guild_id,issue_id,event,detail_json,at) VALUES(?,?,?,?,?)`)
    .run(issue.guild_id, issue.id, event, canonicalJson(detail), now);
}

/** A channel lock is an interruption, never a silent confirmation. No clock reset or change of voters. */
export function interruptCivicDiscussion(guildId: string, threadId: string | null, now: number): number {
  return db.prepare(`INSERT OR IGNORE INTO governance_civic_decisions(guild_id, issue_id, event, detail_json, at)
    SELECT guild_id,id,'discussion_interrupted','{}',@now FROM governance_civic_issues
    WHERE guild_id=@guildId AND ended_at IS NULL AND thread_id IS NOT NULL
      AND (@threadId IS NULL OR thread_id=@threadId)
      AND opened_at IS NOT NULL AND opinions_json IS NULL AND @now<=opinion_until`)
    .run({ guildId, threadId, now }).changes;
}

export function civicDiscussionInterrupted(row: Pick<CivicIssue, 'id' | 'guild_id'>): boolean {
  return Boolean(
    db.prepare(`SELECT 1 FROM governance_civic_decisions
    WHERE issue_id=? AND guild_id=? AND event='discussion_interrupted'`).get(row.id, row.guild_id),
  );
}

function keyForIssue(item: CivicIssueDecision): string {
  return sha256(
    canonicalJson([item.title.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]/gu, ''), item.targetLawId]),
  );
}

export function issueDecision(row: CivicIssue): CivicIssueDecision {
  const value = JSON.parse(row.issue_json) as CivicIssueDecision;
  if (sha256(canonicalJson(value)) !== row.issue_hash) throw new Error('事案の記録が一致しません。');
  return value;
}

export function issueEvidence(row: CivicIssue): CivicSource[] {
  const receipt = db.prepare<[number], { body_hash: string; expired_at: number | null }>(
    'SELECT body_hash,expired_at FROM governance_civic_evidence WHERE issue_id=?',
  ).get(row.id);
  if (receipt?.expired_at != null) throw new Error('資料の保存期間が終了しています。');
  if (!receipt || sha256(row.sources_json) !== receipt.body_hash) {
    throw new Error('審議資料の本文が一致しません。');
  }
  const sources = JSON.parse(row.sources_json) as CivicSource[];
  if (
    !Array.isArray(sources) || sources.some((source) => typeof source.id !== 'string') ||
    sha256(canonicalJson(sources.map((source) => source.id).sort())) !== row.evidence_hash
  ) {
    throw new Error('審議の根拠を検証できません。');
  }
  return sources;
}

export function findCivicDuplicate(guildId: string, item: CivicIssueDecision, since = 0): CivicIssue | null {
  const evidenceHash = sha256(canonicalJson([...item.evidenceIds].sort()));
  // Rewording a title without any new material must not create a second ballot.
  // Guidance and keeping a rule can concern different problems in the same public discussion.
  // Never open a second concurrent amendment targeting the same law while one is still open.
  const openLaw = item.decision === 'enact' || item.decision === 'amend';
  const openSameTarget = item.decision === 'amend' && item.targetLawId !== null;
  return db.prepare<unknown[], CivicIssue>(`SELECT * FROM governance_civic_issues
    WHERE guild_id=? AND created_at>=? AND (conclusion IS NULL OR conclusion<>'interrupted')
      AND ((issue_key=? AND (ended_at IS NULL OR evidence_hash=?))
      OR (? AND proposal_id IS NOT NULL AND evidence_hash=?
        AND json_extract(issue_json,'$.targetLawId') IS ?)
      OR (? AND ended_at IS NULL AND proposal_id IS NOT NULL
        AND json_extract(issue_json,'$.decision')='amend'
        AND json_extract(issue_json,'$.targetLawId')=?))
    ORDER BY ended_at IS NULL DESC,id DESC LIMIT 1`).get(
    guildId,
    since,
    keyForIssue(item),
    evidenceHash,
    Number(openLaw),
    evidenceHash,
    item.targetLawId,
    Number(openSameTarget),
    item.targetLawId,
  ) ?? null;
}

export function storeCivicIssue(input: {
  guildId: string;
  day: string;
  item: CivicIssueDecision;
  sources: CivicSource[];
  proposalId: number | null;
  legalHash: string | null;
  now: number;
}): CivicIssue {
  const { guildId, day, item, sources, proposalId, legalHash, now } = input;
  const evidence = sources.filter((source) => item.evidenceIds.includes(source.id));
  const closed = item.decision === 'maintain' || item.decision === 'guidance';
  if (
    evidence.length !== item.evidenceIds.length || evidence.length === 0 ||
    new Set(evidence.map((source) => source.id)).size !== evidence.length ||
    (closed ? proposalId !== null : !proposalId || !legalHash)
  ) throw new Error('事案と起案の紐付けが不正です。');
  const decision = canonicalJson(item);
  const row = db.prepare<unknown[], CivicIssue>(`INSERT INTO governance_civic_issues
    (guild_id,day,issue_key,issue_json,issue_hash,sources_json,evidence_hash,proposal_id,legal_hash,created_at,conclusion,ended_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?) RETURNING *`)
    .get(
      guildId,
      day,
      keyForIssue(item),
      decision,
      sha256(decision),
      canonicalJson(evidence),
      sha256(canonicalJson([...item.evidenceIds].sort())),
      proposalId,
      legalHash,
      now,
      closed ? item.decision : null,
      closed ? now : null,
    );
  if (!row) throw new Error('議会事案を記録できません。');
  db.prepare('INSERT INTO governance_civic_evidence(issue_id,body_hash) VALUES(?,?)').run(
    row.id,
    sha256(row.sources_json),
  );
  civicEvent(
    row,
    'daily_review',
    { decision: item.decision, evidence: item.evidenceIds, reason: item.reason },
    now,
  );
  return row;
}

export function markCivicIssueOpen(
  proposalId: number,
  threadId: string,
  openedAt: number,
  policy: CivicPolicy,
  options: { directReview?: boolean } = {},
): CivicIssue {
  const row = getCivicIssue(proposalId);
  if (!row || row.ended_at !== null || !threadId || !Number.isSafeInteger(openedAt) || openedAt < row.created_at) {
    throw new Error('議会の公示を確認できません。');
  }
  if (row.opened_at !== null) {
    if (row.thread_id !== threadId) throw new Error('別のスレッドに意見期間を移動できません。');
    return row;
  }
  const discussionMs = options.directReview ? 0 : policy.discussionHours * HOUR;
  const open = db.prepare<unknown[], CivicIssue>(
    `UPDATE governance_civic_issues SET thread_id=?,opened_at=?,opinion_until=?,review_until=?
    WHERE proposal_id=? AND opened_at IS NULL AND ended_at IS NULL RETURNING *`,
  )
    .get(
      threadId,
      openedAt,
      openedAt + discussionMs,
      openedAt + policy.reviewHours * HOUR,
      proposalId,
    );
  if (!open) throw new Error('公示の状態が変わりました。');
  civicEvent(
    open,
    'discussion_opened',
    { threadId, cutoff: open.opinion_until, reviewUntil: open.review_until },
    openedAt,
  );
  return open;
}

export function freezeCivicOpinions(row: CivicIssue, opinions: CivicSource[], now: number): CivicSource[] {
  if (!row.opinion_until || now < row.opinion_until || row.ended_at !== null) {
    throw new Error('まだ意見期間中です。');
  }
  if (civicDiscussionInterrupted(row)) throw new Error('議会の返信機会を確認できません。');
  const body = canonicalJson(opinions);
  const saved = db.prepare(`UPDATE governance_civic_issues SET opinions_json=?,opinion_hash=?
    WHERE id=? AND opinions_json IS NULL AND ended_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM governance_civic_decisions d
        WHERE d.issue_id=governance_civic_issues.id AND d.event='discussion_interrupted')`).run(
    body,
    sha256(body),
    row.id,
  );
  if (saved.changes) civicEvent(row, 'opinions_frozen', { count: opinions.length, digest: sha256(body) }, now);
  const current = row.proposal_id && getCivicIssue(row.proposal_id);
  if (!current || !current.opinions_json || sha256(current.opinions_json) !== current.opinion_hash) {
    throw new Error('意見の版が一致しません。');
  }
  return JSON.parse(current.opinions_json) as CivicSource[];
}

export function recordCivicNecessity(row: CivicIssue, decision: NecessityReview, now: number): void {
  if (
    !row.opinion_until || now < row.opinion_until || !row.review_until || now >= row.review_until ||
    !row.opinion_hash ||
    row.issue_hash !== decision.issueHash
  ) throw new Error('必要性審査の対象または期間が不正です。');
  const stored = db.prepare(`UPDATE governance_civic_issues SET necessity_json=?
    WHERE id=? AND ended_at IS NULL AND ready_at IS NULL AND issue_hash=? AND opinion_hash=?`)
    .run(canonicalJson(decision), row.id, row.issue_hash, row.opinion_hash);
  if (!stored.changes) throw new Error('必要性審査を確定できません。');
  civicEvent(row, 'necessity', decision, now);
}

export function verifyCivicReview(proposalId: number, legalHash: string, draftHash: string): CivicIssue {
  const row = getCivicIssue(proposalId);
  if (
    !row || row.legal_hash !== legalHash || !row.thread_id || !row.necessity_json || !row.opinion_hash ||
    !row.opinions_json || sha256(row.opinions_json) !== row.opinion_hash || row.ended_at !== null
  ) {
    throw new Error('公示・意見検討・必要性審査が完了していません。');
  }
  const decision = JSON.parse(row.necessity_json) as NecessityReview;
  if (
    decision.verdict !== 'proceed' || decision.draftHash !== draftHash || decision.issueHash !== row.issue_hash ||
    !row.opinion_until || !row.review_until || (row.ready_at !== null &&
      (row.ready_at < row.opinion_until || row.ready_at >= row.review_until))
  ) {
    throw new Error('同じ案に対する有効な必要性判断がありません。');
  }
  issueDecision(row);
  issueEvidence(row);
  return row;
}

export function markCivicReady(proposalId: number, legalHash: string, draftHash: string, now: number): void {
  const row = verifyCivicReview(proposalId, legalHash, draftHash);
  if (row.ready_at !== null) return;
  if (!row.opinion_until || !row.review_until || now < row.opinion_until || now >= row.review_until) {
    throw new Error('通常審議を期限内に完了できませんでした。');
  }
  const result = db.prepare(
    'UPDATE governance_civic_issues SET ready_at=? WHERE id=? AND ready_at IS NULL AND ended_at IS NULL',
  ).run(now, row.id);
  if (result.changes) civicEvent(row, 'independent_review_passed', { draftHash }, now);
}

// The readiness queue is separate from the discussion period and from the voting clock.
export const takeCivicSlot = db.transaction((proposalId: number, maximum: number, now: number): boolean => {
  const row = getCivicIssue(proposalId);
  if (
    !row?.ready_at || row.ended_at !== null || !Number.isSafeInteger(maximum) || maximum < 1 || maximum > 5 ||
    !Number.isSafeInteger(now) || now < row.ready_at
  ) return false;
  if (row.slot_at !== null) return true;
  const preceding = db.prepare<[string, number, number, number], { n: number }>(
    `SELECT COUNT(*) AS n FROM governance_civic_issues
    WHERE guild_id=? AND ended_at IS NULL AND ready_at IS NOT NULL
      AND (slot_at IS NOT NULL OR ready_at<? OR (ready_at=? AND id<?))`,
  ).get(row.guild_id, row.ready_at, row.ready_at, row.id);
  if (!preceding || preceding.n >= maximum) return false;
  return db.prepare(
    'UPDATE governance_civic_issues SET slot_at=? WHERE id=? AND slot_at IS NULL AND ended_at IS NULL',
  )
    .run(now, row.id).changes === 1;
});

export function finishCivicIssue(proposalId: number, conclusion: string, now: number): void {
  const row = getCivicIssue(proposalId);
  if (!row || row.ended_at !== null) return;
  const done = db.prepare(`UPDATE governance_civic_issues SET ended_at=?,conclusion=?
    WHERE id=? AND ended_at IS NULL`).run(now, conclusion, row.id);
  if (done.changes) {
    civicEvent(row, 'closed', { conclusion }, now);
    finishProblemProposal(row.guild_id,proposalId,conclusion,now);
  }
}

/** Keep public decisions and hashes for the audit trail. Discard source text
 * after the same retention period as activity, never while a case is open. */
export const pruneCivicEvidence = db.transaction((now: number, keepMs = 90 * DAY) => {
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(keepMs) || keepMs < 7 * DAY) {
    throw new Error('議会の資料保存期間が不正です。');
  }
  const cutoff = now - keepMs;
  const expired = db.prepare(`UPDATE governance_civic_evidence SET expired_at=?
    WHERE expired_at IS NULL AND issue_id IN (SELECT id FROM governance_civic_issues
      WHERE ended_at IS NOT NULL AND ended_at<?)`).run(now, cutoff);
  db.prepare(`UPDATE governance_civic_issues SET sources_json='[]',opinions_json=NULL
    WHERE ended_at IS NOT NULL AND ended_at<? AND (sources_json<>'[]' OR opinions_json IS NOT NULL)
      AND id IN (SELECT issue_id FROM governance_civic_evidence WHERE expired_at IS NOT NULL)`).run(cutoff);
  const active = db.prepare<[], Pick<CivicIssue, 'thread_id' | 'issue_json' | 'opinions_json'>>(
    'SELECT thread_id,issue_json,opinions_json FROM governance_civic_issues WHERE ended_at IS NULL',
  ).all();
  return {
    expired: expired.changes,
    cutoff,
    protectedThreadIds: active.flatMap((row) => row.thread_id ? [row.thread_id] : []),
    protectedSourceIds: active.flatMap((row) => [
      ...(JSON.parse(row.issue_json) as CivicIssueDecision).evidenceIds,
      ...(JSON.parse(row.opinions_json ?? '[]') as CivicSource[]).map((entry) => entry.id),
    ]),
  };
});

export function rebaseCivicIssue(proposalId: number, legalHash: string, now: number): void {
  const row = getCivicIssue(proposalId);
  if (!row || row.ended_at !== null) return;
  db.prepare(`UPDATE governance_civic_issues SET legal_hash=?,necessity_json=NULL,ready_at=NULL,slot_at=NULL
    WHERE id=? AND ended_at IS NULL`).run(legalHash, row.id);
  civicEvent(row, 'new_legal_basis', { legalHash }, now);
}
