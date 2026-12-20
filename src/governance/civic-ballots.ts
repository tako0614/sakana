import { db } from '../db.js';
import { canonicalJson, sha256 } from './policy.js';
import { getActiveConstitution, getGovernanceGuild, getProposal, getWorkflowInstance } from './db.js';
import { validateCivicPolicy } from './civic-policy.js';
import { governanceActionAllowed } from './restrictions.js';
import type { CivicPolicy } from './types.js';

export type CivicChoice = 'yes' | 'no' | 'abstain';
export type CivicBallotStatus =
  | 'preparing'
  | 'posting'
  | 'open'
  | 'blocked'
  | 'closed'
  | 'retired';
export interface CivicBallotRow {
  id: number;
  guild_id: string;
  proposal_id: number;
  target_hash: string;
  legal_hash: string;
  policy_json: string;
  status: CivicBallotStatus;
  epoch: number;
  channel_id: string;
  message_id: string | null;
  opened_at: number | null;
  deadline: number | null;
  lease_until: number | null;
  fault: string | null;
  result: string | null;
  result_notice_at: number | null;
}
export interface CivicTally {
  yes: number;
  no: number;
  abstain: number;
  electorate: number;
  result: 'approved' | 'no_veto' | 'vetoed';
}

// This is a separate ballot from legacy governance_votes: it cannot inherit trusted votes or early closure.
db.exec(`
  CREATE TABLE IF NOT EXISTS governance_civic_ballots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL, proposal_id INTEGER NOT NULL, target_hash TEXT NOT NULL,
    legal_hash TEXT NOT NULL, policy_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('preparing','posting','open','blocked','closed','retired')),
    epoch INTEGER NOT NULL DEFAULT 1, channel_id TEXT NOT NULL, message_id TEXT,
    opened_at INTEGER, deadline INTEGER, lease_until INTEGER, fault TEXT, result TEXT, result_notice_at INTEGER,
    UNIQUE(guild_id, proposal_id, target_hash, legal_hash)
  );
  CREATE INDEX IF NOT EXISTS governance_civic_ballots_active ON governance_civic_ballots(guild_id,status);
  CREATE TABLE IF NOT EXISTS governance_civic_electors (
    ballot_id INTEGER NOT NULL REFERENCES governance_civic_ballots(id),
    user_id TEXT NOT NULL, PRIMARY KEY(ballot_id,user_id)
  );
  CREATE TABLE IF NOT EXISTS governance_civic_votes (
    ballot_id INTEGER NOT NULL REFERENCES governance_civic_ballots(id),
    user_id TEXT NOT NULL, choice TEXT NOT NULL CHECK(choice IN ('yes','no','abstain')),
    operation_id TEXT NOT NULL, updated_at INTEGER NOT NULL,
    PRIMARY KEY(ballot_id,user_id)
  );
  CREATE TABLE IF NOT EXISTS governance_civic_operations (
    operation_id TEXT PRIMARY KEY, ballot_id INTEGER NOT NULL, user_id TEXT NOT NULL,
    choice TEXT NOT NULL, accepted INTEGER NOT NULL, created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS governance_civic_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ballot_id INTEGER NOT NULL,
    event TEXT NOT NULL, detail TEXT, created_at INTEGER NOT NULL
  );
`);

const ballotById = db.prepare<[number], CivicBallotRow>(
  'SELECT * FROM governance_civic_ballots WHERE id = ?',
);
const ballotByIdentity = db.prepare<
  [string, number, string, string],
  CivicBallotRow
>(`SELECT * FROM governance_civic_ballots WHERE guild_id=? AND proposal_id=? AND target_hash=? AND legal_hash=?`);
const electors = db.prepare<[number], { user_id: string }>(
  'SELECT user_id FROM governance_civic_electors WHERE ballot_id=? ORDER BY user_id',
);
function event(
  id: number,
  name: string,
  detail: string | null,
  now: number,
): void {
  db.prepare(
    'INSERT INTO governance_civic_events(ballot_id,event,detail,created_at) VALUES(?,?,?,?)',
  ).run(id, name, detail, now);
}
export function getCivicBallot(id: number): CivicBallotRow | null {
  return ballotById.get(id) ?? null;
}
export function getCivicBallotForProposal(
  guildId: string,
  proposalId: number,
  targetHash: string,
  legalHash: string,
): CivicBallotRow | null {
  return ballotByIdentity.get(guildId, proposalId, targetHash, legalHash) ??
    null;
}
export function civicElectorIds(ballotId: number): string[] {
  return electors.all(ballotId).map((row) => row.user_id);
}
type CivicPhase = 'public_vote' | 'law_enactment';

function pinnedPolicy(guildId: string, legalHash: string): {
  policy: CivicPolicy;
  rules: Record<string, unknown>;
  constitutionId: number;
} {
  const row = db.prepare<
    [string],
    { guild_id: string; constitution_id: number; content_json: string }
  >(
    'SELECT guild_id, constitution_id, content_json FROM governance_legal_snapshots WHERE hash = ?',
  ).get(legalHash);
  if (!row || row.guild_id !== guildId) {
    throw new Error('適用法令の固定記録がありません。');
  }
  let content: unknown;
  try {
    content = JSON.parse(row.content_json);
  } catch {
    throw new Error('適用法令の固定記録が壊れています。');
  }
  if (!content || typeof content !== 'object' || Array.isArray(content)) {
    throw new Error('適用法令の固定記録が壊れています。');
  }
  if (sha256(canonicalJson({ guildId, ...content })) !== legalHash) {
    throw new Error('適用法令の固定記録のhashが一致しません。');
  }
  if (
    (content as { constitutionId?: unknown }).constitutionId !==
      row.constitution_id
  ) {
    throw new Error('適用法令の憲法版が一致しません。');
  }
  const rules = (content as { rules?: unknown }).rules;
  if (!rules || typeof rules !== 'object' || Array.isArray(rules)) {
    throw new Error('適用法令の実行定義がありません。');
  }
  const civic = (rules as { parliament?: { civic?: unknown } }).parliament
    ?.civic;
  const policy = validateCivicPolicy(civic);
  if (policy.voteMode !== 'observer') {
    throw new Error('専用採決はobserver方式に限ります。');
  }
  return {
    policy,
    rules: rules as Record<string, unknown>,
    constitutionId: row.constitution_id,
  };
}

function assertIdentity(
  guildId: string,
  proposalId: number,
  targetHash: string,
  legalHash: string,
  phase: CivicPhase,
  expectedPolicy?: CivicPolicy,
  ballot?: CivicBallotRow,
): CivicPolicy {
  const governance = getGovernanceGuild(guildId);
  const active = getActiveConstitution(guildId);
  if (
    !governance || governance.status !== 'active' || !active?.rules ||
    active.rules.recovery
  ) {
    throw new Error('サーバーの手続または法制度が一時停止しています。');
  }
  const proposal = getProposal(proposalId);
  const workflow = getWorkflowInstance('proposal', proposalId);
  if (
    !proposal || proposal.guild_id !== guildId || proposal.kind !== 'law' ||
    !proposal.body ||
    sha256(canonicalJson(proposal.body)) !== targetHash ||
    workflow?.guild_id !== guildId ||
    workflow.legal_snapshot_hash !== legalHash ||
    workflow.status !== 'active' || proposal.status !== workflow.current_state
  ) {
    throw new Error('法案または適用法令の版が採決記録と一致しません。');
  }
  const { policy, rules, constitutionId } = pinnedPolicy(guildId, legalHash);
  if (workflow.constitution_id !== constitutionId) {
    throw new Error('案件の憲法版が適用法令と一致しません。');
  }
  const workflowRules = (rules.workflows as {
    law?: { states?: Record<string, { handler?: string }> };
  } | undefined)?.law;
  if (workflowRules?.states?.[workflow.current_state]?.handler !== phase) {
    throw new Error('法案の手続段階が採決記録と一致しません。');
  }
  const canonical = canonicalJson(policy);
  if (expectedPolicy && canonicalJson(expectedPolicy) !== canonical) {
    throw new Error('呼出元の採決設定が適用法令と一致しません。');
  }
  if (ballot && ballot.policy_json !== canonical) {
    throw new Error('保存済み採決設定が適用法令と一致しません。');
  }
  return policy;
}

export function assertCivicBallotContext(input: {
  guildId: string;
  proposalId: number;
  targetHash: string;
  legalHash: string;
  policy: CivicPolicy;
  phase: CivicPhase;
  ballot?: CivicBallotRow;
}): void {
  assertIdentity(
    input.guildId,
    input.proposalId,
    input.targetHash,
    input.legalHash,
    input.phase,
    input.policy,
    input.ballot,
  );
}

export function reserveCivicBallot(
  input: {
    guildId: string;
    proposalId: number;
    targetHash: string;
    legalHash: string;
    policy: CivicPolicy;
    channelId: string;
    electorate: readonly string[];
    now: number;
  },
): CivicBallotRow | null {
  return db.transaction(() => {
    const {
      guildId,
      proposalId,
      targetHash,
      legalHash,
      policy,
      channelId,
      electorate,
      now,
    } = input;
    assertIdentity(
      guildId,
      proposalId,
      targetHash,
      legalHash,
      'public_vote',
      policy,
    );
    const existing = getCivicBallotForProposal(
      guildId,
      proposalId,
      targetHash,
      legalHash,
    );
    if (existing) {
      assertIdentity(
        guildId,
        proposalId,
        targetHash,
        legalHash,
        'public_vote',
        policy,
        existing,
      );
      return existing;
    }
    if (
      policy.ballotHours < 12 || policy.maxBallots < 1 ||
      policy.maxBallots > 5 || !channelId
    ) throw new Error('採決の法定設定が不正です。');
    if (
      electorate.length === 0 || new Set(electorate).size !== electorate.length
    ) throw new Error('有効な人間の名簿を確定できません。');
    const active = db.prepare<[string], { n: number }>(
      `SELECT COUNT(*) AS n FROM governance_civic_ballots WHERE guild_id=? AND status IN ('preparing','posting','open','blocked')`,
    ).get(guildId)?.n ?? 0;
    if (active >= policy.maxBallots) return null;
    const conflict = db.prepare<[string, number], { id: number }>(
      `SELECT id FROM governance_civic_ballots WHERE guild_id=? AND proposal_id=? AND status IN ('preparing','posting','open','blocked')`,
    ).get(guildId, proposalId);
    if (conflict) throw new Error('同一法案の別版が既に採決中です。');
    const id = Number(
      db.prepare(
        `INSERT INTO governance_civic_ballots(guild_id,proposal_id,target_hash,legal_hash,policy_json,status,channel_id) VALUES(?,?,?,?,?,'preparing',?)`,
      ).run(
        guildId,
        proposalId,
        targetHash,
        legalHash,
        canonicalJson(policy),
        channelId,
      ).lastInsertRowid,
    );
    const insert = db.prepare(
      'INSERT INTO governance_civic_electors(ballot_id,user_id) VALUES(?,?)',
    );
    for (const userId of electorate) insert.run(id, userId);
    event(id, 'reserved', `electors=${electorate.length}`, now);
    return getCivicBallot(id)!;
  })();
}
export function claimCivicNotice(
  id: number,
  now: number,
): CivicBallotRow | null {
  return db.transaction(() => {
    const row = getCivicBallot(id);
    if (
      !row || !['preparing', 'posting', 'blocked'].includes(row.status) ||
      (row.lease_until ?? 0) > now
    ) return null;
    assertIdentity(
      row.guild_id,
      row.proposal_id,
      row.target_hash,
      row.legal_hash,
      'public_vote',
      undefined,
      row,
    );
    db.prepare(
      `UPDATE governance_civic_ballots SET status='posting',lease_until=?,fault=NULL WHERE id=?`,
    ).run(now + 300_000, id);
    event(id, 'notice.claimed', null, now);
    return getCivicBallot(id);
  })();
}
export function openCivicBallot(
  id: number,
  epoch: number,
  channelId: string,
  messageId: string,
  deadline: number,
  now: number,
): CivicBallotRow {
  return db.transaction(() => {
    const row = getCivicBallot(id);
    if (!row || row.status !== 'posting' || row.epoch !== epoch || !messageId) {
      throw new Error('採決の公示予約が変わりました。');
    }
    assertIdentity(
      row.guild_id,
      row.proposal_id,
      row.target_hash,
      row.legal_hash,
      'public_vote',
      undefined,
      row,
    );
    const stagedAt = Math.max(now, Date.now());
    const policy = JSON.parse(row.policy_json) as CivicPolicy;
    if (
      !Number.isSafeInteger(deadline) ||
      deadline - stagedAt < policy.ballotHours * 3_600_000
    ) {
      throw new Error(`公示後の${policy.ballotHours}時間を確保できません。`);
    }
    db.prepare(
      `UPDATE governance_civic_ballots SET status='open',channel_id=?,message_id=?,opened_at=NULL,deadline=?,lease_until=NULL,fault=NULL WHERE id=?`,
    ).run(channelId, messageId, deadline, id);
    event(
      id,
      'notice.staged',
      `message=${messageId};deadline=${deadline}`,
      stagedAt,
    );
    return getCivicBallot(id)!;
  })();
}

export function confirmCivicBallot(
  id: number,
  epoch: number,
  now: number,
): CivicBallotRow {
  return db.transaction(() => {
    const row = getCivicBallot(id);
    if (
      !row || row.status !== 'open' || row.epoch !== epoch ||
      row.deadline === null
    ) {
      throw new Error('採決の開始状態を確認できません。');
    }
    assertIdentity(
      row.guild_id,
      row.proposal_id,
      row.target_hash,
      row.legal_hash,
      'public_vote',
      undefined,
      row,
    );
    if (row.opened_at !== null) return row;
    const confirmedAt = Math.max(now, Date.now());
    const policy = JSON.parse(row.policy_json) as CivicPolicy;
    if (row.deadline - confirmedAt < policy.ballotHours * 3_600_000) {
      throw new Error(`受付開始から${policy.ballotHours}時間を確保できません。`);
    }
    db.prepare('UPDATE governance_civic_ballots SET opened_at=? WHERE id=?')
      .run(confirmedAt, id);
    event(id, 'opened', `deadline=${row.deadline}`, confirmedAt);
    return getCivicBallot(id)!;
  })();
}
export function blockCivicBallot(
  id: number,
  reason: string,
  now: number,
): void {
  db.transaction(() => {
    const row = getCivicBallot(id);
    if (!row || row.status === 'closed' || row.status === 'retired') return;
    // Invalidate old buttons. Preserve the electorate and accepted votes for a fresh full window.
    db.prepare(
      `UPDATE governance_civic_ballots SET status='blocked',epoch=epoch+1,message_id=NULL,opened_at=NULL,deadline=NULL,lease_until=NULL,result=NULL,result_notice_at=NULL,fault=? WHERE id=?`,
    ).run(reason.slice(0, 500), id);
    event(id, 'blocked', reason.slice(0, 500), now);
  })();
}
export function retireCivicBallot(
  guildId: string,
  proposalId: number,
  reason: string,
): void {
  db.transaction(() => {
    const rows = db.prepare<[string, number], CivicBallotRow>(
      `SELECT * FROM governance_civic_ballots WHERE guild_id=? AND proposal_id=? AND status IN ('preparing','posting','open','blocked')`,
    ).all(guildId, proposalId);
    for (const row of rows) {
      db.prepare(
        `UPDATE governance_civic_ballots SET status='retired',epoch=epoch+1,lease_until=NULL,fault=? WHERE id=?`,
      ).run(reason.slice(0, 500), row.id);
      event(row.id, 'retired', reason.slice(0, 500), Date.now());
    }
  })();
}
export function civicTally(ballotId: number): CivicTally {
  const row = getCivicBallot(ballotId);
  if (!row) throw new Error('採決記録がありません。');
  const electorate = db.prepare<[number], { n: number }>(
    'SELECT COUNT(*) AS n FROM governance_civic_electors WHERE ballot_id=?',
  ).get(ballotId)?.n ?? 0;
  const counts = db.prepare<[number], { choice: string; n: number }>(
    `SELECT v.choice,COUNT(*) AS n FROM governance_civic_votes v JOIN governance_civic_electors e ON e.ballot_id=v.ballot_id AND e.user_id=v.user_id WHERE v.ballot_id=? GROUP BY v.choice`,
  ).all(ballotId);
  const by = Object.fromEntries(counts.map((r) => [r.choice, r.n]));
  const yes = by['yes'] ?? 0, no = by['no'] ?? 0, abstain = by['abstain'] ?? 0;
  if (electorate === 0 || yes + no + abstain > electorate) {
    throw new Error('確定名簿と票を検算できません。');
  }
  return {
    yes,
    no,
    abstain,
    electorate,
    result: no > yes ? 'vetoed' : yes > no ? 'approved' : 'no_veto',
  };
}
export function closeCivicBallot(id: number, now: number): CivicTally | null {
  return db.transaction(() => {
    const row = getCivicBallot(id);
    if (
      !row || row.status !== 'open' || row.opened_at === null ||
      row.deadline === null ||
      now < row.deadline
    ) return null;
    assertIdentity(
      row.guild_id,
      row.proposal_id,
      row.target_hash,
      row.legal_hash,
      'public_vote',
      undefined,
      row,
    );
    const tally = civicTally(id);
    db.prepare(
      `UPDATE governance_civic_ballots SET status='closed',result=? WHERE id=?`,
    ).run(tally.result, id);
    event(id, 'closed', JSON.stringify(tally), now);
    return tally;
  })();
}
export function civicResultMessage(id: number): string | null {
  return db.prepare<[number], { detail: string }>(
    "SELECT detail FROM governance_civic_events WHERE ballot_id=? AND event='result.published' ORDER BY id DESC LIMIT 1",
  ).get(id)?.detail ?? null;
}

export function markCivicResultPublished(
  id: number,
  messageId: string,
  now: number,
  resultMessageId: string = messageId,
): void {
  db.transaction(() => {
    const row = getCivicBallot(id);
    if (
      !row || row.status !== 'closed' || row.message_id !== messageId ||
      !row.result
    ) throw new Error('公開する採決結果を確認できません。');
    if (!resultMessageId || !row.deadline || now < row.deadline) {
      throw new Error('締切結果の公示を確認できません。');
    }
    if (row.result_notice_at !== null && civicResultMessage(id) === resultMessageId) return;
    db.prepare(
      'UPDATE governance_civic_ballots SET result_notice_at=? WHERE id=?',
    ).run(now, id);
    event(id, 'result.published', resultMessageId, now);
  })();
}
export function castCivicVote(
  input: {
    ballotId: number;
    epoch: number;
    guildId: string;
    messageId: string;
    channelId: string;
    userId: string;
    choice: CivicChoice;
    operationId: string;
    now: number;
  },
): 'accepted' | 'duplicate' | 'stale' {
  return db.transaction(() => {
    const {
      ballotId,
      epoch,
      guildId,
      messageId,
      channelId,
      userId,
      choice,
      operationId,
      now,
    } = input;
    const recordedAt = Math.max(now, Date.now());
    const row = getCivicBallot(ballotId);
    if (
      !row || row.guild_id !== guildId || row.status !== 'open' ||
      row.epoch !== epoch || row.message_id !== messageId ||
      row.channel_id !== channelId || row.opened_at === null ||
      row.deadline === null || recordedAt < row.opened_at ||
      recordedAt >= row.deadline
    ) throw new Error('この採決は受付中ではありません。');
    assertIdentity(
      row.guild_id,
      row.proposal_id,
      row.target_hash,
      row.legal_hash,
      'public_vote',
      undefined,
      row,
    );
    if (
      !['yes', 'no', 'abstain'].includes(choice) ||
      !/^\d{15,22}$/.test(operationId)
    ) throw new Error('投票操作が不正です。');
    const eligible = db.prepare<[number, string], { user_id: string }>(
      'SELECT user_id FROM governance_civic_electors WHERE ballot_id=? AND user_id=?',
    ).get(ballotId, userId);
    if (!eligible) throw new Error('確定名簿に投票資格がありません。');
    if (!governanceActionAllowed(guildId, userId, 'vote', recordedAt)) {
      throw new Error('現在の法定投票権を確認できません。');
    }
    const repeated = db.prepare<[string], { operation_id: string }>(
      'SELECT operation_id FROM governance_civic_operations WHERE operation_id=?',
    ).get(operationId);
    if (repeated) return 'duplicate';
    const previous = db.prepare<[number, string], { operation_id: string }>(
      'SELECT operation_id FROM governance_civic_votes WHERE ballot_id=? AND user_id=?',
    ).get(ballotId, userId);
    const stale = !!previous &&
      BigInt(operationId) <= BigInt(previous.operation_id);
    db.prepare(
      'INSERT INTO governance_civic_operations(operation_id,ballot_id,user_id,choice,accepted,created_at) VALUES(?,?,?,?,?,?)',
    ).run(operationId, ballotId, userId, choice, stale ? 0 : 1, recordedAt);
    if (stale) return 'stale';
    db.prepare(
      `INSERT INTO governance_civic_votes(ballot_id,user_id,choice,operation_id,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(ballot_id,user_id) DO UPDATE SET choice=excluded.choice,operation_id=excluded.operation_id,updated_at=excluded.updated_at`,
    ).run(ballotId, userId, choice, operationId, recordedAt);
    return 'accepted';
  })();
}
export function assertCivicBallotEnactable(
  input: {
    guildId: string;
    proposalId: number;
    legalHash: string;
    targetHash: string;
    policy: CivicPolicy;
    now: number;
  },
): CivicTally {
  return db.transaction(() => {
    const { guildId, proposalId, legalHash, targetHash, policy, now } = input;
    assertIdentity(
      guildId,
      proposalId,
      targetHash,
      legalHash,
      'law_enactment',
      policy,
    );
    const row = getCivicBallotForProposal(
      guildId,
      proposalId,
      targetHash,
      legalHash,
    );
    if (row) {
      assertIdentity(
        guildId,
        proposalId,
        targetHash,
        legalHash,
        'law_enactment',
        policy,
        row,
      );
    }
    if (
      !row || row.status !== 'closed' || row.opened_at === null ||
      row.deadline === null ||
      row.deadline - row.opened_at < policy.ballotHours * 3_600_000 ||
      now < row.deadline || !row.message_id || row.result_notice_at === null || !civicResultMessage(row.id)
    ) throw new Error('人間の採決が完了していません。');
    const tally = civicTally(row.id);
    if (tally.result !== row.result || tally.result === 'vetoed') {
      throw new Error('人間の拒否または集計不一致により成立できません。');
    }
    return tally;
  })();
}
