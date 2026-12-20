import { civicProposalPolicy, getProposal, governanceDatabase as db } from './db.js';
import { publicationState } from './lawsite.js';
import { canonicalJson, sha256 } from './policy.js';
import { isLawProvisions, isRecord, type LawProvisions } from './types.js';

export type HistoryKind = 'deliberations' | 'laws' | 'precedents';
export interface HistoryArgs {
  kind: HistoryKind;
  id?: number;
  query?: string;
  lawId?: number;
  at?: number;
  includeProvisions?: boolean;
  beforeId?: number;
  limit?: number;
}
export interface HistoryOptions {
  excludeCaseId?: number;
  /** Caller supplies thread IDs after checking live channel read permission. */
  visibleThreadIds?: readonly string[];
  visibleStatuteThreadIds?: readonly string[];
  visibleProcedureChannelId?: string;
}

export class HistoryArgumentError extends Error {}

export function parseHistoryArgs(args: Record<string, unknown> | HistoryArgs): HistoryArgs {
  const kind = args.kind;
  if (kind !== 'deliberations' && kind !== 'laws' && kind !== 'precedents') {
    throw new HistoryArgumentError('kind が不正です。');
  }
  const result: HistoryArgs = { kind };
  for (const key of ['id', 'lawId', 'beforeId', 'at', 'limit'] as const) {
    const value = args[key];
    if (value === undefined || value === null) continue;
    if (
      typeof value !== 'number' || !Number.isSafeInteger(value) || value < (key === 'at' ? 0 : 1) ||
      (key === 'limit' && value > 20)
    ) throw new HistoryArgumentError(`${key} が不正です。`);
    result[key] = value;
  }
  if (args.query !== undefined && args.query !== null) {
    if (typeof args.query !== 'string' || args.query.length > 100) {
      throw new HistoryArgumentError('query が不正です。');
    }
    const query = args.query.trim();
    if (query) result.query = query;
  }
  if (result.at !== undefined && kind !== 'laws') {
    throw new HistoryArgumentError('at は法律の沿革だけに指定できます。');
  }
  if (args.includeProvisions !== undefined && args.includeProvisions !== null) {
    if (
      typeof args.includeProvisions !== 'boolean' || (args.includeProvisions && (kind !== 'laws' || !result.id))
    ) {
      throw new HistoryArgumentError('includeProvisions には法律の版の id が必要です。');
    }
    if (args.includeProvisions) result.includeProvisions = true;
  }
  return result;
}

type Row = Record<string, string | number | null>;
const publicStates = JSON.stringify(Object.fromEntries(
  ['active', 'superseded', 'repealed', 'suspended', 'unconstitutional']
    .map((status) => [status, publicationState('law', status)]),
));

// A version can be announced via the website or a legacy statute forum. An amendment
// changes status independently of the text hash. Require both to match the publication.
const publicLaws = `WITH public_laws AS (
  SELECT l.id, l.proposal_id, l.root_law_id, l.supersedes_law_id, l.version, l.code, l.title,
    l.content_hash, l.status, l.effective_at, l.ended_at, sp.forum_thread_id AS source_thread_id
  FROM governance_laws l
  JOIN json_each(@publicStates) label ON label.key = l.status
  LEFT JOIN governance_statute_publications sp
    ON sp.guild_id = l.guild_id AND sp.instrument_type = 'law' AND sp.instrument_id = CAST(l.id AS TEXT)
      AND sp.content_hash = l.content_hash AND sp.publication_status = label.value
      AND sp.forum_thread_id IN (SELECT value FROM json_each(@statuteThreads))
  LEFT JOIN governance_law_publications wp
    ON wp.guild_id = l.guild_id AND wp.instrument_type = 'law' AND wp.instrument_id = CAST(l.id AS TEXT)
      AND wp.content_hash = l.content_hash AND wp.publication_status = label.value
  WHERE l.guild_id = @guild AND (wp.instrument_id IS NOT NULL OR sp.forum_thread_id IS NOT NULL)
), family AS (
  SELECT COALESCE(root_law_id, id) AS root FROM public_laws WHERE id = @lawId
)`;

const terminal = new Set([
  'final',
  'acquitted',
  'overturned',
  'unenforceable',
  'constitutional_uncertain',
  'dismissed',
  'exhausted',
]);
// Select only categorical milestones from the recorded procedure. Free text,
// internal deliberation, and voter identity are intentionally outside this view.
const milestones = [
  'created',
  'legal.adopted',
  'legal.drafted',
  'legal.approved',
  'legal.revision',
  'legal.constitutional',
  'legal.passed',
  'legal.rejected',
  'legal.enacted',
  'legal.exhausted',
  'legal.stale',
  'legal.rebased',
  'vote.superseded',
];
const verdicts = new Set([
  'responsible',
  'not_responsible',
  'insufficient',
  'constitutional',
  'unconstitutional',
  'uncertain',
  'undetermined',
]);
const phases = new Set(['police', 'trial', 'appeal']);
const tableExists = (name: string) => db.prepare<[string], { present: number }>(
  "SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name=?",
).get(name) !== undefined;
const publicCaseStates = JSON.stringify([
  'filing',
  'defense',
  'deliberation',
  'trial',
  'appeal_window',
  'appeal',
  'execution',
  ...terminal,
]);

// A recorded tally belongs to that deliberation and its rules. Never apply
// today's voting formula, fetch live ballots, or return the electorate snapshot.
function closedVote(row: Row) {
  if (row.passed !== 'true' && row.passed !== 'false') return null;
  if (![row.yes, row.no, row.abstain].every((n) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0)) {
    return null;
  }
  return {
    yes: row.yes,
    no: row.no,
    abstain: row.abstain,
    passed: row.passed === 'true',
    vetoed: row.vetoed === 'true' ? true : row.vetoed === 'false' ? false : null,
  };
}

const civicConclusions = new Set(['enacted', 'rejected', 'withdrawn', 'incomplete', 'interrupted', 'superseded', 'owner_restart']);

function publicCivicHistory(row: Row): Record<string, unknown> | null {
  const times = [row.civic_opened_at, row.civic_opinion_until, row.civic_review_until];
  if (
    row.civic_issue_id === null || !times.every((n) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0) ||
    Number(row.civic_opened_at) > Date.now() || Number(row.civic_opinion_until) < Number(row.civic_opened_at) ||
    Number(row.civic_review_until) < Number(row.civic_opinion_until) ||
    typeof row.civic_thread_id !== 'string' || row.civic_thread_id !== row.forum_thread_id
  ) return null;
  const result: Record<string, unknown> = {
    threadId: row.civic_thread_id,
    openedAt: row.civic_opened_at,
    opinionUntil: row.civic_opinion_until,
    reviewUntil: row.civic_review_until,
  };
  if (typeof row.civic_ended_at === 'number' && Number.isSafeInteger(row.civic_ended_at) &&
    row.civic_ended_at >= Number(row.civic_opened_at) && row.civic_ended_at <= Date.now() &&
    civicConclusions.has(String(row.civic_conclusion))) {
    result.conclusion = row.civic_conclusion;
    result.endedAt = row.civic_ended_at;
  }
  if (row.civic_target_law_id !== null && row.civic_target_law_version !== null) {
    result.priorLaw = { id: row.civic_target_law_id, version: row.civic_target_law_version };
  }
  return result;
}

function publicObserverResult(
  proposalId: number,
  guildId: string,
  procedureChannelId:string,
): Record<string, unknown> | null {
  // The tally snapshot is recorded when the ballot closes. Return it only after the
  // Discord result notice has been recorded for the same guild and proposal.
  const published = db.prepare<[string, number, string], Row>(`
    SELECT b.result_notice_at, b.status, b.result,
      (SELECT e.detail FROM governance_civic_events e
       WHERE e.ballot_id=b.id AND e.event='closed' ORDER BY e.id DESC LIMIT 1) AS closed_tally,
      (SELECT e.created_at FROM governance_civic_events e
       WHERE e.ballot_id=b.id AND e.event='closed' ORDER BY e.id DESC LIMIT 1) AS closed_at,
      (SELECT e.detail FROM governance_civic_events e
       WHERE e.ballot_id=b.id AND e.event='result.published' ORDER BY e.id DESC LIMIT 1) AS result_message
    FROM governance_civic_ballots b
    WHERE b.guild_id=? AND b.proposal_id=? AND b.status='closed' AND b.result_notice_at IS NOT NULL
      AND CASE WHEN json_valid(b.policy_json) THEN json_extract(b.policy_json,'$.voteMode') END='observer'
      AND b.channel_id=? AND b.opened_at IS NOT NULL AND b.deadline>b.opened_at AND b.result_notice_at >= b.deadline
    ORDER BY b.id DESC LIMIT 1`).get(guildId, proposalId, procedureChannelId);
  if (!published || typeof published.result_message !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(published.result_message) ||
    typeof published.result_notice_at !== 'number' ||
    published.result_notice_at > Date.now() || typeof published.closed_at !== 'number' ||
    published.closed_at > Date.now() || published.result_notice_at < published.closed_at ||
    typeof published.closed_tally !== 'string') return null;
  let tally: unknown;
  try { tally = JSON.parse(published.closed_tally); } catch { return null; }
  if (!tally || typeof tally !== 'object' || Array.isArray(tally)) return null;
  const value = tally as Record<string, unknown>;
  const counts = [value.yes, value.no, value.abstain];
  if (!counts.every((n) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0)) return null;
  const yes=Number(value.yes),no=Number(value.no),abstain=Number(value.abstain);
  if(!Number.isSafeInteger(value.electorate) || Number(value.electorate)<1 || yes+no+abstain>Number(value.electorate) ||
    value.result!==(no>yes?'vetoed':yes>no?'approved':'no_veto') || value.result!==published.result)return null;
  return {
    mode: 'observer',
    result: value.result,
    yes: value.yes,
    no: value.no,
    abstain: value.abstain,
    publishedAt: published.result_notice_at,
    source:`https://discord.com/channels/${guildId}/${procedureChannelId}/${published.result_message}`,
  };
}

/** Use only the frozen, announced result. Never reconstruct a past election from today's law or its members. */
function publicAllResult(proposalId:number,guildId:string,procedureChannelId:string):Record<string,unknown>|null{
  try{
    const proposal=getProposal(proposalId);
    if(!proposal || proposal.guild_id!==guildId || civicProposalPolicy(proposal)?.voteMode!=='all')return null;
    const vote=proposal.workflow_context.publicVote;
    if(!vote || vote.announced!==true || vote.closed!==true || !isRecord(vote.card) ||
      vote.card.channelId!==procedureChannelId || !vote.card.messageId || !vote.card.rosterHash ||
      vote.targetHash!==sha256(canonicalJson(proposal.body)) || !isRecord(vote.summary) || !isRecord(vote.result) ||
      typeof vote.result.passed!=='boolean' || typeof vote.resultMessageId!=='string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(vote.resultMessageId) ||
      typeof vote.resultPublishedAt!=='number' || !Number.isSafeInteger(vote.resultPublishedAt) ||
      !Number.isSafeInteger(vote.openedAt) || vote.openedAt>vote.resultPublishedAt || vote.resultPublishedAt>Date.now())return null;
    const {yes,no,abstain,electorate}=vote.summary;
    if(![yes,no,abstain,electorate].every(n=>typeof n==='number' && Number.isSafeInteger(n) && n>=0)
      || Number(electorate)===0 || Number(yes)+Number(no)+Number(abstain)>Number(electorate))return null;
    return {mode:'all',result:vote.result.passed?'passed':'rejected',yes,no,abstain,publishedAt:vote.resultPublishedAt,
      source:`https://discord.com/channels/${guildId}/${procedureChannelId}/${vote.resultMessageId}`};
  }catch{return null;}
}

function precedent(row: Row): Record<string, unknown> {
  // Some older cases closed on appeal while the appeal row remained pending.
  // A constitutional review can also overturn a judgment, so do not infer its cause.
  const closed = row.finalized_at !== null && terminal.has(String(row.status));
  const overturned = row.status === 'overturned' || row.appeal_status === 'overturned';
  const appealClosed = row.appeal_id === null || (row.appeal_decided_at !== null &&
    ['upheld', 'overturned', 'withdrawn', 'rejected'].includes(String(row.appeal_status)));
  const final = closed && (appealClosed || row.status === 'overturned' || row.status === 'dismissed');
  const phase = phases.has(String(row.phase)) ? row.phase : null;
  const derived = final && row.status === 'overturned' && phase === 'appeal' && row.appeal_status === 'pending' &&
    ['not_responsible', 'insufficient'].includes(String(row.verdict));
  const outcome = overturned
    ? 'overturned'
    : row.status === 'acquitted'
    ? 'no_liability'
    : row.status === 'constitutional_uncertain'
    ? 'uncertain'
    : row.status === 'dismissed'
    ? 'dismissed'
    : row.status === 'exhausted'
    ? 'undetermined'
    : verdicts.has(String(row.verdict))
    ? row.verdict
    : null;
  return {
    id: row.id,
    sourceThreadId: row.public_thread_id,
    kind: row.kind,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finalizedAt: row.finalized_at,
    finality: final ? 'final' : 'unconfirmed',
    outcome: final ? outcome : null,
    overturned,
    phase,
    lawId: row.law_id,
    lawCode: row.law_code,
    lawTitle: row.law_title,
    lawVersion: row.law_version,
    lawContentHash: row.law_content_hash,
    lawStatusNow: row.law_status,
    offenseCode: row.offense_code,
    appeal: row.appeal_id === null ? null : {
      status: derived ? 'overturned' : row.appeal_status,
      derivedFromJudgment: derived,
      createdAt: row.appeal_created_at,
      decidedAt: derived ? row.finalized_at : row.appeal_decided_at,
    },
  };
}

const civicFeatures = new Set(['attachments', 'threads', 'stream', 'soundboard', 'voice_messages', 'invites']);
const civicTerminalStates = new Set([
  'reprimanded',
  'suspended',
  'active',
  'expired',
  'simulated',
  'overturned',
  'unenforceable',
  'revoked', 'pardoned',
]);

/** Project only the public sentence category and its official term from a finalized civic case. */
function civicPenalty(row: Row, finality: unknown, now = Date.now()): Record<string, unknown> | null {
  if (row.kind !== 'criminal' || finality !== 'final' || !civicTerminalStates.has(String(row.civic_state))) {
    return null;
  }
  if (row.civic_live !== 0 && row.civic_live !== 1) return null;
  if (typeof row.civic_sentence_json !== 'string') return null;

  let sentence: unknown;
  try {
    const chain: unknown = JSON.parse(row.civic_sentence_json);
    if (!Array.isArray(chain) || chain.length < 2 || chain.length > 4) return null;
    const finalProof = chain.at(-1);
    if (finalProof === null || typeof finalProof !== 'object' || Array.isArray(finalProof)) return null;
    sentence = (finalProof as Record<string, unknown>).sentence;
  } catch {
    return null;
  }
  if (sentence === null || typeof sentence !== 'object' || Array.isArray(sentence)) return null;
  const value = sentence as Record<string, unknown>;
  let intended: string;
  let feature: string | undefined;
  let durationSeconds: number | undefined;
  let probationSeconds: number | undefined;
  if (value.kind === 'reprimand') {
    intended = 'reprimand';
  } else if (
    value.kind === 'prison' && Number.isSafeInteger(value.durationSeconds) && Number(value.durationSeconds) > 0
  ) {
    intended = 'prison';
    durationSeconds = Number(value.durationSeconds);
  } else if (
    value.kind === 'life' && value.reviewSeconds === null && value.approvals === 0
  ) {
    intended = 'life';
  } else if (
    value.kind === 'life' && Number.isSafeInteger(value.reviewSeconds) && Number(value.reviewSeconds) > 0
  ) {
    intended = 'life';
    probationSeconds = Number(value.reviewSeconds);
  } else if (
    value.kind === 'suspended' && civicFeatures.has(String(value.effect)) &&
    Number.isSafeInteger(value.durationSeconds) && Number(value.durationSeconds) > 0 &&
    Number.isSafeInteger(value.probationSeconds) && Number(value.probationSeconds) > 0
  ) {
    intended = 'restriction';
    feature = String(value.effect);
    durationSeconds = Number(value.durationSeconds);
    probationSeconds = Number(value.probationSeconds);
  } else if (
    civicFeatures.has(String(value.kind)) &&
    Number.isSafeInteger(value.durationSeconds) && Number(value.durationSeconds) > 0
  ) {
    intended = 'restriction';
    feature = String(value.kind);
    durationSeconds = Number(value.durationSeconds);
  } else {
    return null;
  }

  const state = String(row.civic_state);
  if (row.civic_live === 0 && !['simulated','overturned','unenforceable'].includes(state)) return null;
  const kind = String(value.kind);
  const disposition = state === 'overturned'
    ? 'overturned'
    : state === 'simulated'
    ? 'simulated'
    : state === 'unenforceable'
    ? 'unenforceable'
    : state === 'pardoned' ? 'pardoned'
    : state === 'revoked'
    ? 'revoked'
    : state === 'reprimanded'
    ? 'reprimand'
    : state === 'suspended'
    ? 'suspended'
    : state === 'expired'
    ? kind === 'life' ? 'life_review_ended' : kind === 'prison' ? 'prison_ended' : 'restriction_ended'
    : state === 'active' && row.civic_resumed_by !== null
    ? 'probation_revoked'
    : state === 'active' && kind === 'prison'
    ? 'prison'
    : state === 'active' && kind === 'life'
    ? row.civic_ends_at !== null && Number(row.civic_ends_at) <= now ? 'life_review_due' : 'life'
    : state === 'active'
    ? 'restriction'
    : null;
  if (!disposition) return null;
  const result: Record<string, unknown> = { disposition };
  if (['simulated', 'unenforceable'].includes(disposition)) result.intendedDisposition = intended;
  if (disposition === 'life_review_due' || disposition === 'life_review_ended') {
    result.intendedDisposition = 'life';
  }
  if (['prison', 'prison_ended'].includes(disposition)) {
    result.durationSeconds = durationSeconds;
  }
  if (['life', 'life_review_due', 'life_review_ended'].includes(disposition)) {
    result.reviewSeconds = probationSeconds;
  }
  if (
    ![
      'overturned',
      'reprimand',
      'prison',
      'prison_ended',
      'life',
      'life_review_due',
      'life_review_ended',
      'revoked',
    ].includes(disposition)
  ) {
    if (feature) result.feature = feature;
    if (durationSeconds !== undefined) result.durationSeconds = durationSeconds;
    if (probationSeconds !== undefined) result.probationSeconds = probationSeconds;
  }
  if (['life', 'life_review_due'].includes(disposition)) {
    if (row.civic_started_at !== null) result.startedAt = row.civic_started_at;
    if (row.civic_ends_at !== null) result.reviewAt = row.civic_ends_at;
  } else if (disposition === 'life_review_ended') {
    if (row.civic_started_at !== null) result.startedAt = row.civic_started_at;
    if (row.civic_ends_at !== null) result.reviewAt = row.civic_ends_at;
  } else if (['prison', 'restriction', 'suspended'].includes(disposition)) {
    if (row.civic_started_at !== null) result.startedAt = row.civic_started_at;
    if (row.civic_ends_at !== null) result.endsAt = row.civic_ends_at;
  } else if (disposition === 'prison_ended') {
    if (row.civic_started_at !== null) result.startedAt = row.civic_started_at;
    if (row.civic_ends_at !== null) result.endsAt = row.civic_ends_at;
  }
  if (
    row.civic_role_release_pending === 1 || (row.civic_release_pending === 1 &&
    ['prison', 'prison_ended', 'life', 'life_review_due', 'life_review_ended'].includes(disposition))
  ) {
    result.disposition = 'release_pending';
    result.intendedDisposition = kind;
  }
  return result;
}

/** Only published sources in this guild. Apply visibility and search before paging. */
export function readGovernanceHistory(
  guildId: string,
  rawArgs: HistoryArgs,
  options: HistoryOptions = {},
): { kind: HistoryKind; items: Record<string, unknown>[]; nextBeforeId: number | null } {
  const { kind, id, lawId, at, includeProvisions, beforeId, query, limit = 10 } = parseHistoryArgs(rawArgs);
  const threads = JSON.stringify(options.visibleThreadIds ?? []);
  const statuteThreads = JSON.stringify(options.visibleStatuteThreadIds ?? []);
  const common = {
    guild: guildId,
    publicStates,
    threads,
    statuteThreads,
    id: id ?? null,
    lawId: lawId ?? null,
    before: beforeId ?? null,
    take: limit + 1,
    q: query ? `%${query.replace(/[\\%_]/g, '\\$&')}%` : null,
  };
  const page = (rows: Row[], project: (row: Row) => Record<string, unknown>) => ({
    kind,
    items: rows.slice(0, limit).map(project),
    nextBeforeId: rows.length > limit ? Number(rows[limit - 1]?.id) : null,
  });
  if (kind === 'laws') {
    const rows = db.prepare(`${publicLaws}
      SELECT l.*, root.id AS visible_root, previous.id AS visible_previous,
        detail.text, detail.provisions_json
      FROM public_laws l
      LEFT JOIN governance_laws detail ON detail.id = l.id AND detail.id = @id AND detail.guild_id = @guild
      LEFT JOIN public_laws root ON root.id = COALESCE(l.root_law_id, l.id)
      LEFT JOIN public_laws previous ON previous.id = l.supersedes_law_id
        AND COALESCE(previous.root_law_id, previous.id) = COALESCE(l.root_law_id, l.id)
      WHERE (@id IS NULL OR l.id = @id) AND (@before IS NULL OR l.id < @before)
        AND (@lawId IS NULL OR COALESCE(l.root_law_id, l.id) = (SELECT root FROM family))
        AND (@at IS NULL OR (l.effective_at <= @at AND (l.ended_at IS NULL OR @at < l.ended_at)
          AND (l.status = 'active' OR l.ended_at IS NOT NULL)))
        AND (@q IS NULL OR l.code LIKE @q ESCAPE '\\' OR l.title LIKE @q ESCAPE '\\')
      ORDER BY l.id DESC LIMIT @take`).all({ ...common, at: at ?? null }) as Row[];
    // enactLaw hashes the text and canonical provisions together. The list only
    // needs metadata. Verify the actual body before returning an individual version.
    let provisions: LawProvisions | null | undefined;
    if (id !== undefined && rows.length) {
      const law = rows[0]!;
      if (
        typeof law.text !== 'string' || typeof law.provisions_json !== 'string' ||
        sha256(law.text + '\n' + law.provisions_json) !== law.content_hash
      ) {
        return { kind, items: [], nextBeforeId: null };
      }
      if (includeProvisions) {
        let value: unknown;
        try {
          value = JSON.parse(law.provisions_json);
        } catch {
          value = null;
        }
        provisions = isLawProvisions(value)
          ? {
            articles: value.articles,
            offenses: value.offenses,
            sanctionDefinitions: value.sanctionDefinitions,
            governance: value.governance,
          }
          : null;
      }
    }
    return page(rows, (r) => ({
      id: r.id,
      sourceThreadId: r.source_thread_id,
      rootLawId: r.visible_root,
      supersedesLawId: r.visible_previous,
      version: r.version,
      code: r.code,
      title: r.title,
      statusNow: r.status,
      withinEffectivePeriodAt: at ?? null,
      effectiveAt: r.effective_at,
      endedAt: r.ended_at,
      contentHash: r.content_hash,
      text: r.text,
      provisions,
    }));
  }
  if (kind === 'deliberations') {
    const hasCivicIssues = tableExists('governance_civic_issues');
    const rows = db.prepare(`${publicLaws}
      SELECT p.id, p.kind, p.title, p.summary, p.status, p.revision, p.forum_thread_id, p.created_at, p.updated_at,
        target.id AS target_law_id, enacted.id AS enacted_law_id,
        ${hasCivicIssues ? `ci.id AS civic_issue_id, ci.thread_id AS civic_thread_id, ci.opened_at AS civic_opened_at,
          ci.opinion_until AS civic_opinion_until, ci.review_until AS civic_review_until,
          ci.ended_at AS civic_ended_at, ci.conclusion AS civic_conclusion,
          prior.id AS civic_target_law_id, prior.version AS civic_target_law_version` : `NULL AS civic_issue_id,
          NULL AS civic_thread_id, NULL AS civic_opened_at, NULL AS civic_opinion_until,
          NULL AS civic_review_until, NULL AS civic_ended_at, NULL AS civic_conclusion,
          NULL AS civic_target_law_id, NULL AS civic_target_law_version`}
      FROM governance_proposals p
      LEFT JOIN public_laws target ON p.target_type = 'law' AND p.target_id = CAST(target.id AS TEXT)
      LEFT JOIN public_laws enacted ON enacted.proposal_id = p.id
        AND enacted.id = (SELECT MAX(id) FROM public_laws WHERE proposal_id = p.id)
      ${hasCivicIssues ? `LEFT JOIN governance_civic_issues ci ON ci.guild_id=p.guild_id AND ci.proposal_id=p.id
        AND ci.thread_id=p.forum_thread_id AND ci.thread_id IN (SELECT value FROM json_each(@threads))
        LEFT JOIN public_laws prior ON prior.id=CASE
          WHEN json_type(CASE WHEN json_valid(ci.issue_json) THEN ci.issue_json ELSE '{}' END,'$.targetLawId')='integer'
          THEN json_extract(ci.issue_json,'$.targetLawId') END` : ''}
      WHERE p.guild_id = @guild AND p.forum_thread_id IN (SELECT value FROM json_each(@threads))
        AND (@id IS NULL OR p.id = @id) AND (@before IS NULL OR p.id < @before)
        AND (@q IS NULL OR p.title LIKE @q ESCAPE '\\' OR p.summary LIKE @q ESCAPE '\\')
        AND (@lawId IS NULL OR COALESCE(target.root_law_id, target.id) = (SELECT root FROM family)
          OR COALESCE(enacted.root_law_id, enacted.id) = (SELECT root FROM family))
      ORDER BY p.id DESC LIMIT @take`).all(common) as Row[];
    const timeline = id === undefined ? undefined : db.prepare<[string, string, string], Row>(`
      SELECT e.id, e.event_type, e.created_at
      FROM governance_workflow_instances w JOIN governance_workflow_events e ON e.workflow_instance_id = w.id
      WHERE w.guild_id = ? AND w.subject_type = 'proposal' AND w.subject_id = ?
        AND e.event_type IN (SELECT value FROM json_each(?))
      ORDER BY e.id`);
    const decisions = db.prepare<[number, number], Row>(`
      WITH decisions AS (
        SELECT id, revision, outcome, created_at,
          CASE WHEN ? AND json_valid(decision_json) THEN decision_json END AS decision
        FROM governance_proposal_deliberations WHERE proposal_id = ?
      ), closed AS (
        SELECT id, revision, outcome, created_at,
          CASE WHEN json_type(decision, '$.publicVote.announced') = 'true'
                AND json_type(decision, '$.publicVote.closed') = 'true'
            THEN decision END AS snapshot FROM decisions
      )
      SELECT id, revision, outcome, created_at,
        json_extract(snapshot, '$.publicVote.summary.yes') AS yes,
        json_extract(snapshot, '$.publicVote.summary.no') AS no,
        json_extract(snapshot, '$.publicVote.summary.abstain') AS abstain,
        json_type(snapshot, '$.publicVote.result.passed') AS passed,
        json_type(snapshot, '$.publicVote.result.vetoed') AS vetoed
      FROM closed ORDER BY id`);
    return page(rows, (r) => {
      const item: Record<string, unknown> = {
        id: r.id,
        sourceThreadId: r.forum_thread_id,
        kind: r.kind,
        title: r.title,
        summary: r.summary,
        status: r.status,
        revision: r.revision,
        targetLawId: r.target_law_id,
        enactedLawId: r.enacted_law_id,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        timeline: timeline?.all(guildId, String(r.id), JSON.stringify(milestones)).map((event) => ({
          id: event.id,
          event: event.event_type,
          createdAt: event.created_at,
        })),
        deliberations: decisions.all(id === undefined ? 0 : 1, Number(r.id)).map((d) => ({
          id: d.id,
          revision: d.revision,
          outcome: d.outcome,
          createdAt: d.created_at,
          vote: id === undefined ? undefined : closedVote(d),
        })),
      };
      const civic = publicCivicHistory(r);
      if (civic) {
        item.civicDeliberation = civic;
        if (civic.conclusion === 'owner_restart') item.status = 'owner_restart';
        const procedure=options.visibleProcedureChannelId;
        if (procedure) {
          const observer=tableExists('governance_civic_ballots') && tableExists('governance_civic_events') ?
            publicObserverResult(Number(r.id), guildId, procedure) : null;
          const ballot=observer??publicAllResult(Number(r.id),guildId,procedure);
          if (ballot) civic.ballot = ballot;
        }
      }
      return item;
    });
  }
  // Only the categorical verdict and phase are projected, never the raw decision,
  // witness evidence, parties, grounds, private submissions or model transcripts.
  const readableCases = `readable_cases AS (
    SELECT id, kind, challenged_type, challenged_id FROM governance_cases
    WHERE guild_id = @guild AND public_thread_id IN (SELECT value FROM json_each(@threads))
      AND (@exclude IS NULL OR id <> @exclude)
  )`;
  const params = { ...common, exclude: options.excludeCaseId ?? null };
  const rows = db.prepare(`${publicLaws}, ${readableCases}
    SELECT c.id, c.kind, c.status, c.public_thread_id, c.created_at, c.updated_at,
      CASE WHEN l.id IS NOT NULL THEN c.offense_code END AS offense_code, c.finalized_at,
      j.state AS civic_state, j.live AS civic_live, j.panels_json AS civic_sentence_json,
      j.started_at AS civic_started_at, j.ends_at AS civic_ends_at, j.resumed_by AS civic_resumed_by,
      EXISTS(SELECT 1 FROM civic_preservations cp
        WHERE cp.case_id=c.id AND cp.guild_id=c.guild_id AND cp.user_id=j.user_id
          AND (cp.state='releasing' OR (cp.stop_requested_at IS NOT NULL
            AND cp.state IN ('requested','applying','active')))) AS civic_release_pending,
      EXISTS(SELECT 1 FROM civic_pending_releases pending WHERE pending.case_id=j.case_id AND
        pending.guild_id=j.guild_id AND pending.user_id=j.user_id) AS civic_role_release_pending,
      CASE WHEN json_valid(c.verdict_json) THEN json_extract(c.verdict_json,'$.verdict') END AS verdict,
      CASE WHEN json_valid(c.verdict_json) THEN json_extract(c.verdict_json,'$.phase') END AS phase,
      l.id AS law_id, l.code AS law_code, l.title AS law_title, l.version AS law_version,
      l.content_hash AS law_content_hash, l.status AS law_status,
      a.id AS appeal_id, a.status AS appeal_status, a.created_at AS appeal_created_at, a.decided_at AS appeal_decided_at
    FROM governance_cases c
    LEFT JOIN public_laws l ON l.id = c.law_id
      OR (c.law_id IS NULL AND c.challenged_type = 'law' AND c.challenged_id = CAST(l.id AS TEXT))
    LEFT JOIN (SELECT id,case_id,status,created_at,decided_at FROM governance_appeals
      UNION ALL SELECT id,case_id,status,created_at,decided_at FROM civic_reviews r
      WHERE NOT EXISTS(SELECT 1 FROM civic_reviews x WHERE x.case_id=r.case_id AND x.level>r.level)) a ON a.case_id = c.id
    LEFT JOIN governance_civic_judgments j ON j.case_id = c.id AND j.guild_id = c.guild_id
      AND c.kind = 'criminal'
    WHERE c.id IN (SELECT id FROM readable_cases)
      AND (@id IS NULL OR c.id = @id) AND (@before IS NULL OR c.id < @before)
      AND (@q IS NULL OR (l.id IS NOT NULL AND c.offense_code LIKE @q ESCAPE '\\')
        OR l.code LIKE @q ESCAPE '\\' OR l.title LIKE @q ESCAPE '\\')
      AND (@lawId IS NULL OR COALESCE(l.root_law_id, l.id) = (SELECT root FROM family))
    ORDER BY c.id DESC LIMIT @take`).all(params) as Row[];
  if (id === undefined || !rows.length) {
    return page(rows, (row) => {
      const item: Record<string, unknown> = precedent(row);
      const penalty = civicPenalty(row, item.finality);
      if (penalty) item.civicPenalty = penalty;
      return item;
    });
  }

  // Both ends of a link must be readable. A review of a case is a separate
  // proceeding from an appeal, even if both eventually overturn the same ruling.
  const reviews = db.prepare(`WITH ${readableCases}
    SELECT review.id AS review_id, subject.id AS subject_id
    FROM readable_cases review JOIN readable_cases subject
      ON review.kind = 'constitutional' AND review.challenged_type = 'case'
      AND review.challenged_id = CAST(subject.id AS TEXT) AND review.id <> subject.id
    WHERE review.id = @id OR subject.id = @id ORDER BY review.id`).all(params) as Row[];
  const events = db.prepare<[string, string, string], Row>(`
    SELECT e.to_state, e.created_at FROM governance_workflow_instances w
    JOIN governance_workflow_events e ON e.workflow_instance_id = w.id
    WHERE w.guild_id = ? AND w.subject_type = 'case' AND w.subject_id = ?
      AND e.event_type IN ('created', 'case.state_changed') AND e.from_state IS NOT e.to_state
      AND e.to_state IN (SELECT value FROM json_each(?))
    ORDER BY e.id`).all(guildId, String(id), publicCaseStates);
  return page(rows, (row) => {
    const item: Record<string, unknown> = {
      ...precedent(row),
      reviewedCaseId: reviews.find((r) => r.review_id === id)?.subject_id ?? null,
      constitutionalReviewIds: reviews.filter((r) => r.subject_id === id).map((r) => r.review_id),
      timeline: events.map((e) => ({ state: e.to_state, createdAt: e.created_at })),
    };
    const penalty = civicPenalty(row, item.finality);
    if (penalty) item.civicPenalty = penalty;
    return item;
  });
}
