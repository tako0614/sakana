import { db } from '../db.js';
import { canonicalJson } from './policy.js';
import { inquiryKey, type InquiryResult } from './civic-inquiry.js';
import { validateCivicIssue, type CivicIssueDecision, type CivicSource } from './civic-review.js';

const DAY = 86_400_000;
const HOUR = 3_600_000;
// The proposal workflow and the lifetime of a problem are separate. A rejected
// remedy cannot close the problem, or be resubmitted using a reminder as proof.
db.exec(`
 CREATE TABLE IF NOT EXISTS governance_civic_problems (
   id INTEGER PRIMARY KEY, guild_id TEXT NOT NULL, problem_key TEXT NOT NULL,
   title TEXT NOT NULL, state TEXT NOT NULL, reason TEXT NOT NULL, reopen_when TEXT NOT NULL,
   evidence_json TEXT NOT NULL, next_at INTEGER, updated_at INTEGER NOT NULL,
   UNIQUE (guild_id,problem_key)
 );
 CREATE INDEX IF NOT EXISTS civic_problem_due ON governance_civic_problems(guild_id,state,next_at);
 CREATE TABLE IF NOT EXISTS governance_civic_findings (
   id INTEGER PRIMARY KEY, guild_id TEXT NOT NULL, problem_id INTEGER NOT NULL,
   issue_id INTEGER, proposal_id INTEGER, step TEXT NOT NULL, finding_json TEXT NOT NULL, at INTEGER NOT NULL
 );
 CREATE INDEX IF NOT EXISTS civic_finding_proposal ON governance_civic_findings(guild_id,proposal_id);
 CREATE INDEX IF NOT EXISTS civic_finding_history ON governance_civic_findings(guild_id,problem_id,id);
`);

interface Problem {
  id: number; guild_id: string; title: string; state: string; evidence_json: string;
  next_at: number | null; reopen_when: string; reason: string; updated_at: number;
}

// Old releases recorded failed independent requests as normal observations.
// Recover only the unlinked, incomplete attempt, never a substantive observation.
export function recoverIncompleteInquiries(guildId: string, since: number) {
  db.prepare(`UPDATE governance_civic_problems AS p SET state='retry', next_at=updated_at+?
    WHERE guild_id=? AND state='observing' AND updated_at>=? AND next_at=updated_at+?
      AND reason='独立調査が完了していません。' AND reopen_when='次の点検で調査を再試行します。'
      AND EXISTS (SELECT 1 FROM governance_civic_findings f WHERE f.guild_id=p.guild_id
        AND f.problem_id=p.id AND f.at=p.updated_at AND f.step='initial' AND f.proposal_id IS NULL)
      AND NOT EXISTS (SELECT 1 FROM governance_civic_findings f WHERE f.guild_id=p.guild_id
        AND f.problem_id=p.id AND f.at=p.updated_at AND f.step IN ('independent','investigate'))`)
    .run(HOUR,guildId,since,DAY);
}

export function dueRetries(guildId: string, now: number, since: number) {
  return db.prepare<[string,number,number],Problem>(`SELECT * FROM governance_civic_problems
    WHERE guild_id=? AND state='retry' AND next_at<=? AND updated_at>=?
    ORDER BY next_at,id LIMIT 20`).all(guildId,now,since);
}

// Rebuild only from currently readable, content-addressed sources. If any source
// has disappeared or changed, the old recommendation must not be acted upon.
export function retryItem(problem: Problem, sources: CivicSource[], lawIds: Set<number>) {
  if (problem.state!=='retry') return null;
  const last = db.prepare<[string,number,number],{finding_json:string}>(`SELECT finding_json
    FROM governance_civic_findings WHERE guild_id=? AND problem_id=? AND at=?
    AND step='initial' AND proposal_id IS NULL ORDER BY id DESC LIMIT 1`)
    .get(problem.guild_id,problem.id,problem.updated_at);
  if (!last) return null;
  try {
    const item = validateCivicIssue(JSON.parse(last.finding_json),new Set(sources.map(s=>s.id)),lawIds);
    return problemFor(problem.guild_id,item)?.id===problem.id ? item : null;
  } catch { return null; }
}

export function deferMissingSources(problem: Problem, now: number) {
  const note = '前回の資料または対象法を再確認できないため、改めて点検します。';
  const saved = db.prepare(`UPDATE governance_civic_problems SET state='observing',reason=?,
    reopen_when='現在の公開資料で問題を検討できるとき',next_at=?,updated_at=?
    WHERE guild_id=? AND id=? AND state='retry' AND updated_at=? AND next_at<=?`)
    .run(note,now+DAY,now,problem.guild_id,problem.id,problem.updated_at,now);
  if (saved.changes!==1) throw Error('再調査の記録が変わりました。');
  db.prepare(`INSERT INTO governance_civic_findings(guild_id,problem_id,step,finding_json,at)
    VALUES(?,?,'sources_changed',?,?)`).run(problem.guild_id,problem.id,canonicalJson({reason:note,next:now+DAY}),now);
}

function retryDelay(previous?: Problem) {
  if (previous?.state!=='retry') return HOUR;
  const failures=db.prepare<[string,number],{step:string}>(`SELECT step FROM governance_civic_findings
    WHERE guild_id=? AND problem_id=? AND step<>'initial' ORDER BY id DESC LIMIT 3`)
    .all(previous.guild_id,previous.id);
  if (failures.length<2 || failures[1]?.step!=='retry') return 3*HOUR;
  return failures[2]?.step==='retry' ? DAY : 6*HOUR;
}

export function dueProblems(guildId: string, now: number, since = 0) {
  return db.prepare<[string,number,number], Problem>(`SELECT * FROM governance_civic_problems
    WHERE guild_id=? AND state IN ('observing','followup') AND next_at<=? AND updated_at>=?
    ORDER BY next_at,id LIMIT 20`).all(guildId,now,since);
}

export function problemFor(guildId: string, item: CivicIssueDecision): Problem | undefined {
  // A pending user request may be rephrased. Its immutable id is also a key.
  // Also match an already-legislating amendment targeting the same law so reworded titles
  // cannot bypass active deliberation tracking.
  const requests = item.evidenceIds.filter(id => /^q[a-f0-9]{24}$/.test(id));
  const direct = db.prepare<unknown[], Problem>(`SELECT * FROM governance_civic_problems
    WHERE guild_id=? AND (problem_key=? OR EXISTS(
      SELECT 1 FROM json_each(evidence_json) WHERE value IN (SELECT value FROM json_each(?))))
    ORDER BY state='legislating' DESC,id DESC LIMIT 1`).get(guildId,inquiryKey(item),JSON.stringify(requests));
  if (direct || item.decision !== 'amend' || item.targetLawId === null) return direct;
  try {
    return db.prepare<[string, number], Problem>(`SELECT p.* FROM governance_civic_problems p
      WHERE p.guild_id=? AND p.state='legislating' AND EXISTS(
        SELECT 1 FROM governance_civic_findings f
        JOIN governance_civic_issues i ON i.id=f.issue_id AND i.guild_id=f.guild_id
        WHERE f.guild_id=p.guild_id AND f.problem_id=p.id
          AND i.ended_at IS NULL AND i.proposal_id IS NOT NULL
          AND json_extract(i.issue_json,'$.decision')='amend'
          AND json_extract(i.issue_json,'$.targetLawId')=?)
      ORDER BY p.id DESC LIMIT 1`).get(guildId, item.targetLawId);
  } catch {
    return undefined;
  }
}

export function problemNeedsReview(problem: Problem | undefined, item: CivicIssueDecision, now: number) {
  if (!problem) return true;
  if (problem.state === 'legislating') return false;
  const prior = new Set<string>(JSON.parse(problem.evidence_json));
  return item.evidenceIds.some(id => !prior.has(id)) ||
    (problem.next_at !== null && problem.next_at <= now);
}

// An inconclusive inquiry (including a provider error) is not a prior bill.
export function repeatsProposedEvidence(problem: Problem, item: CivicIssueDecision) {
  return !!db.prepare(`SELECT 1 FROM governance_civic_findings f
    WHERE f.guild_id=? AND f.problem_id=? AND f.step='initial' AND f.proposal_id IS NOT NULL
      AND NOT EXISTS (SELECT value FROM json_each(?) EXCEPT
        SELECT value FROM json_each(f.finding_json,'$.evidenceIds')) LIMIT 1`)
    .get(problem.guild_id,problem.id,JSON.stringify(item.evidenceIds));
}

export function saveProblem(guildId: string, result: InquiryResult, now: number,
  link?: { id: number; proposal_id: number | null }) {
  const {item, independent, followup, watch, reason} = result;
  const previous = problemFor(guildId,item);
  if (previous && !problemNeedsReview(previous,item,now)) return previous.id;
  const retry = watch && !independent && !followup && !link;
  const state = retry ? 'retry' : watch ? 'observing' : link?.proposal_id ? 'legislating' :
    item.decision === 'guidance' ? 'followup' : 'resolved';
  const revisit = watch ?? followup?.revisitWhen ?? independent?.revisitWhen ?? '新しい根拠が得られたとき';
  const next = retry ? now + retryDelay(previous) : watch ? now + DAY : state === 'followup' ? now + 30 * DAY : null;
  const evidence = canonicalJson([...new Set([...(previous ? JSON.parse(previous.evidence_json) as string[] : []),
    ...item.evidenceIds])].sort());
  const id = previous?.id ?? Number(db.prepare(`INSERT INTO governance_civic_problems
    (guild_id,problem_key,title,state,reason,reopen_when,evidence_json,next_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(guildId,inquiryKey(item),item.title,state,reason,revisit,evidence,next,now).lastInsertRowid);
  if (previous) db.prepare(`UPDATE governance_civic_problems SET state=?,reason=?,reopen_when=?,
    evidence_json=?,next_at=?,updated_at=? WHERE guild_id=? AND id=?`)
    .run(state,reason,revisit,evidence,next,now,guildId,id);
  const record = db.prepare(`INSERT INTO governance_civic_findings
    (guild_id,problem_id,issue_id,proposal_id,step,finding_json,at) VALUES(?,?,?,?,?,?,?)`);
  for (const [step, finding] of [['initial',item],['independent',independent],['investigate',followup],
    [state,{reason,revisit,next}]] as const) {
    if (finding) record.run(guildId,id,link?.id ?? null,link?.proposal_id ?? null,step,canonicalJson(finding),now);
  }
  return id;
}

export function finishProblemProposal(guildId:string, proposalId:number, conclusion:string, now:number) {
  const row = db.prepare<[string,number], {problem_id:number; issue_id:number}>(`
    SELECT problem_id,issue_id FROM governance_civic_findings WHERE guild_id=? AND proposal_id=?
    AND step='legislating' ORDER BY id DESC LIMIT 1`).get(guildId,proposalId);
  if (!row) return;
  const enacted = conclusion === 'enacted';
  const next = now + (enacted ? 30 : 1) * DAY;
  const reason = enacted ? '施行後に効果と副作用を確認する。' : '今回の案は終了。元の問題と他の対応方法を点検する。';
  const updated = db.prepare(`UPDATE governance_civic_problems SET state=?,reason=?,next_at=?,updated_at=?
    WHERE guild_id=? AND id=? AND state='legislating'`)
    .run(enacted ? 'followup' : 'observing',reason,next,now,guildId,row.problem_id);
  if (updated.changes) db.prepare(`INSERT INTO governance_civic_findings
    (guild_id,problem_id,issue_id,proposal_id,step,finding_json,at) VALUES(?,?,?,?,'proposal_ended',?,?)`)
    .run(guildId,row.problem_id,row.issue_id,proposalId,canonicalJson({conclusion,reason,next}),now);
}

// A reminder is a research question, never a source of evidence. If fresh
// sources do not warrant a decision, retain the question without resubmission.
export function rescheduleUnanswered(guildId:string, due:Problem[], now:number) {
  for (const p of due) {
    const changed = db.prepare(`UPDATE governance_civic_problems SET next_at=?,updated_at=?
      WHERE id=? AND guild_id=? AND next_at<=? AND state IN ('observing','followup')`)
      .run(now+7*DAY,now,p.id,guildId,now);
    if (changed.changes) db.prepare(`INSERT INTO governance_civic_findings
      (guild_id,problem_id,step,finding_json,at) VALUES(?,?,'still_observing',?,?)`)
      .run(guildId,p.id,canonicalJson({next:now+7*DAY,reason:'新しい根拠を確認できず、再点検を予定。'}),now);
  }
}
