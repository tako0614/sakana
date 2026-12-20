import {tmpdir} from 'node:os';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'sakana-history-'));
process.env.DATABASE_PATH = join(root, 'main.sqlite');
process.env.ARCHIVE_DB_PATH = join(root, 'archive.sqlite');
process.env.MEMORY_EMBEDDINGS = '0';
try {
  const { governanceDatabase: db } = await import('../src/governance/db.js');
  const { readGovernanceHistory: read, parseHistoryArgs: parse } = await import('../src/governance/history.js');
  const { sha256 } = await import('../src/governance/policy.js');
  const oldHash = sha256('旧本文\n{}'), newHash = sha256('新本文\n{}');
  const proposal = db.prepare(`INSERT INTO governance_proposals
    (guild_id, kind, source, title, summary, status, constitution_id, forum_thread_id, created_at, updated_at)
    VALUES (?, 'law', 'fixture', ?, ?, 'enacted', 1, ?, 10, 20)`);
  const law = db.prepare(`INSERT INTO governance_laws
    (guild_id, proposal_id, code, title, text, provisions_json, content_hash, constitution_id,
     status, effective_at, ended_at, root_law_id, supersedes_law_id, version)
    VALUES (?, ?, ?, ?, ?, '{}', ?, 1, ?, ?, ?, ?, ?, ?)`);
  const web = db.prepare(`INSERT INTO governance_law_publications
    (guild_id, instrument_type, instrument_id, content_hash, publication_status, pushed_at)
    VALUES (?, 'law', ?, ?, '旧法', 10)`);
  const statute = db.prepare(`INSERT INTO governance_statute_publications
    (guild_id, instrument_type, instrument_id, forum_thread_id, forum_message_id,
     publication_status, content_hash, created_at, updated_at)
    VALUES (?, 'law', ?, ?, 'message', '現行法', ?, 10, 10)`);
  const caseInsert = db.prepare(`INSERT INTO governance_cases
    (guild_id, kind, reporter_id, accused_id, law_id, offense_code, summary, status,
     public_thread_id, private_thread_id, created_at, updated_at, finalized_at)
    VALUES (?, 'criminal', 'SECRET_REPORTER', 'SECRET_ACCUSED', ?, ?, 'SECRET_SUMMARY', ?, ?,
      'SECRET_PRIVATE_THREAD', 10, 20, ?)`);
  const p1 = Number(proposal.run('g1', '公開議案', '公開要旨', 'parliament-1').lastInsertRowid);
  const p2 = Number(proposal.run('g1', '非公開議案', 'SECRET_PROPOSAL', 'parliament-hidden').lastInsertRowid);
  const p3 = Number(proposal.run('g2', '別guild議案', 'SECRET_OTHER', 'parliament-2').lastInsertRowid);
  db.prepare(`INSERT INTO governance_proposal_deliberations
    (proposal_id, revision, outcome, discussion_json, decision_json, created_at)
    VALUES (?, 1, 'defer', '["SECRET_DISCUSSION"]', '{"reason":"SECRET_AI"}', 30)`).run(p1);
  db.prepare(`INSERT INTO governance_civic_issues
    (guild_id,day,issue_key,issue_json,issue_hash,sources_json,evidence_hash,proposal_id,legal_hash,created_at,
     opened_at,opinion_until,review_until,thread_id,ended_at,conclusion)
    VALUES('g1','2025-01-01','public','{"title":"SECRET_ISSUE","targetLawId":1}',?, '[]', 'hash', ?, 'legal', 25,
      30,40,50,'parliament-1',60,'enacted')`).run(sha256('{"title":"SECRET_ISSUE","targetLawId":1}'), p1);
  db.prepare(`INSERT INTO governance_civic_issues
    (guild_id,day,issue_key,issue_json,issue_hash,sources_json,evidence_hash,proposal_id,legal_hash,created_at,
     opened_at,opinion_until,review_until,thread_id)
    VALUES('g1','2025-01-01','private','{"title":"SECRET_PRIVATE_ISSUE"}',?, '[]', 'hash', ?, 'legal', 25,
      30,40,50,NULL)`).run(sha256('{"title":"SECRET_PRIVATE_ISSUE"}'), p2);
  db.prepare(`INSERT INTO governance_civic_issues
    (guild_id,day,issue_key,issue_json,issue_hash,sources_json,evidence_hash,proposal_id,legal_hash,created_at,
     opened_at,opinion_until,review_until,thread_id)
    VALUES('g2','2025-01-01','foreign','{"title":"SECRET_FOREIGN_ISSUE"}',?, '[]', 'hash', ?, 'legal', 25,
      30,40,50,'parliament-2')`).run(sha256('{"title":"SECRET_FOREIGN_ISSUE"}'), p3);
  const l1 = Number(
    law.run('g1', p1, 'A-1', '公開法', '旧本文', oldHash, 'superseded', 100, 200, null, null, 1).lastInsertRowid,
  );
  db.prepare('UPDATE governance_laws SET root_law_id = id WHERE id = ?').run(l1);
  const l2 = Number(
    law.run('g1', p1, 'A-2', '公開法', '新本文', newHash, 'active', 200, null, l1, l1, 2).lastInsertRowid,
  );
  const lHidden = Number(
    law.run('g1', p2, 'HIDDEN', '隠し法', 'SECRET_LAW', 'hidden-hash', 'active', 100, null, null, null, 1)
      .lastInsertRowid,
  );
  const lForeign = Number(
    law.run('g2', p3, 'FOREIGN', '他guild法', 'SECRET_FOREIGN', 'foreign-hash', 'active', 100, null, null, null, 1)
      .lastInsertRowid,
  );
  web.run('g1', String(l1), oldHash);
  statute.run('g1', String(l2), 'statute-2', newHash);
  web.run('g2', String(lForeign), 'foreign-hash');
  const c1 = Number(caseInsert.run('g1', l1, 'O1', 'final', 'court-1', 300).lastInsertRowid);
  const c2 = Number(caseInsert.run('g1', l2, 'O2', 'appeal', 'court-2', null).lastInsertRowid);
  caseInsert.run('g1', lHidden, 'SECRET_OFFENSE', 'final', null, 300);
  caseInsert.run('g2', lForeign, 'O3', 'final', 'court-foreign', 300);
  db.prepare(`INSERT INTO governance_appeals
    (case_id, appellant_id, grounds, status, created_at)
    VALUES (?, 'SECRET_APPELLANT', 'SECRET_GROUNDS', 'pending', 250)`).run(c2);
  for (let i = 0; i < 30; i++) {
    proposal.run('g1', `他スレッド ${i}`, 'SECRET_OTHER_THREAD', `hidden-${i}`);
    caseInsert.run('g1', l1, `HIDDEN-${i}`, 'final', `hidden-court-${i}`, 300);
  }

  assert.throws(() => parse({ kind: 'invalid' }), /kind/);
  for (
    const bad of [
      { kind: 'laws', limit: 0 },
      { kind: 'laws', limit: 21 },
      { kind: 'laws', id: '1' },
      { kind: 'laws', at: -1 },
      { kind: 'laws', query: 'x'.repeat(101) },
      { kind: 'laws', includeProvisions: true },
      { kind: 'laws', id: l1, includeProvisions: 1 },
      { kind: 'precedents', id: c1, includeProvisions: true },
      { kind: 'precedents', at: 123 },
    ]
  ) {
    assert.throws(() => parse(bad));
  }
  assert.deepEqual(read('g1', { kind: 'deliberations' }).items, []);
  assert.deepEqual(read('g1', { kind: 'precedents' }).items, []);
  assert.deepEqual(read('g1', { kind: 'deliberations' }, { visibleThreadIds: ['parliament-2'] }).items, []);
  assert.deepEqual(read('g1', { kind: 'precedents' }, { visibleThreadIds: ['court-foreign'] }).items, []);
  const vis = { visibleThreadIds: ['parliament-1', 'court-1', 'court-2'], visibleStatuteThreadIds: ['statute-2'] };
  const d = read('g1', { kind: 'deliberations' }, vis).items;
  assert.deepEqual(d.map((x) => x.id), [p1]);
  assert.deepEqual(d[0].civicDeliberation, {
    threadId: 'parliament-1', openedAt: 30, opinionUntil: 40, reviewUntil: 50,
    conclusion: 'enacted', endedAt: 60, priorLaw: { id: l1, version: 1 },
  });
  assert.equal(Object.hasOwn(d[0].civicDeliberation, 'title'), false);
  db.prepare("UPDATE governance_civic_issues SET conclusion='owner_restart' WHERE proposal_id=?").run(p1);
  const restart = read('g1', {kind:'deliberations',id:p1}, vis).items[0];
  assert.equal(restart.status,'owner_restart');
  assert.equal(restart.civicDeliberation.conclusion,'owner_restart');
  db.prepare("UPDATE governance_civic_issues SET conclusion='enacted' WHERE proposal_id=?").run(p1);
  assert.equal(Object.hasOwn(read('g1', { kind: 'deliberations', id: p2 },
    { visibleThreadIds: ['parliament-hidden'] }).items[0], 'civicDeliberation'), false,
    'unpublished civic issue is withheld');
  assert.deepEqual(read('g1', { kind: 'deliberations' }, { visibleThreadIds: ['parliament-2'] }).items, [],
    'wrong guild proposal is not visible');
  const ballotId = Number(db.prepare(`INSERT INTO governance_civic_ballots
    (guild_id,proposal_id,target_hash,legal_hash,policy_json,status,channel_id,opened_at,deadline,result,result_notice_at)
    VALUES('g1',?,'target','legal','{"voteMode":"observer"}','closed','procedure',30,40,'approved',70)`)
    .run(p1).lastInsertRowid);
  db.prepare(`INSERT INTO governance_civic_events(ballot_id,event,detail,created_at)
    VALUES(?, 'closed', ?, 60), (?, 'result.published', 'result-message', 70)`)
    .run(ballotId, JSON.stringify({ yes: 3, no: 1, abstain: 0, electorate: 4, result: 'approved' }), ballotId);
  const visibleProcedure={...vis,visibleProcedureChannelId:'procedure'};
  assert(!read('g1',{kind:'deliberations',id:p1},vis).items[0].civicDeliberation.ballot,'a visible forum alone does not disclose a procedure-channel tally');
  assert(!read('g1',{kind:'deliberations',id:p1},{...vis,visibleProcedureChannelId:'other'}).items[0].civicDeliberation.ballot);
  const withBallot = read('g1', { kind: 'deliberations', id: p1 }, visibleProcedure).items[0].civicDeliberation;
  assert.deepEqual(withBallot.ballot, {
    mode: 'observer', result: 'approved', yes: 3, no: 1, abstain: 0, publishedAt: 70,
    source:'https://discord.com/channels/g1/procedure/result-message',
  });
  db.prepare('UPDATE governance_civic_ballots SET result_notice_at=NULL WHERE id=?').run(ballotId);
  assert.equal(Object.hasOwn(read('g1', { kind: 'deliberations', id: p1 }, visibleProcedure).items[0].civicDeliberation, 'ballot'), false,
    'closed tally is withheld before public result notice');
  db.prepare('UPDATE governance_civic_ballots SET result_notice_at=70 WHERE id=?').run(ballotId);
  assert.deepEqual(read('g1', { kind: 'deliberations', query: '公開', limit: 1 }, vis).items.map((x) => x.id), [
    p1,
  ]);
  assert.equal(d[0].deliberations[0].outcome, 'defer');
  assert.deepEqual(read('g1', { kind: 'deliberations', query: '要旨' }, vis).items.map((x) => x.id), [p1]);
  assert.equal(read('g1', { kind: 'deliberations', lawId: l2 }, vis).items[0].id, p1);
  assert.deepEqual(read('g1', { kind: 'deliberations', lawId: lForeign }, vis).items, []);
  const setDecision = db.prepare(
    'UPDATE governance_proposal_deliberations SET decision_json = ? WHERE proposal_id = ?',
  );
  const pastVote = () => read('g1', { kind: 'deliberations', id: p1 }, vis).items[0].deliberations[0].vote;
  const closed = {
    announced: true,
    closed: true,
    result: { passed: false, vetoed: true },
    summary: { yes: 4, no: 1, abstain: 0 },
  };
  // A historical veto may be valid under a different voting rule.
  setDecision.run(JSON.stringify({ publicVote: closed }), p1);
  assert.deepEqual(pastVote(), { yes: 4, no: 1, abstain: 0, passed: false, vetoed: true });
  for (
    const publicVote of [
      { ...closed, announced: false },
      { ...closed, closed: false },
      { ...closed, result: {} },
      { ...closed, summary: { yes: 0, no: -1, abstain: 0 } },
    ]
  ) {
    setDecision.run(JSON.stringify({ publicVote }), p1);
    assert.equal(pastVote(), null);
  }
  setDecision.run('malformed', p1);
  assert.equal(pastVote(), null);
  const allLaws = read('g1', { kind: 'laws' }, vis).items;
  assert.deepEqual(allLaws.map((x) => x.id), [l2, l1]);
  assert.equal(allLaws[0].sourceThreadId, 'statute-2');
  assert.equal(allLaws[1].sourceThreadId, null);
  assert.equal(allLaws[0].text, null);
  assert.deepEqual(read('g1', { kind: 'laws' }).items.map((x) => x.id), [l1]);
  assert.equal(read('g1', { kind: 'laws' }).items[0].sourceThreadId, null);
  assert.deepEqual(read('g1', { kind: 'laws', lawId: l2, at: 199 }, vis).items.map((x) => x.id), [l1]);
  assert.deepEqual(read('g1', { kind: 'laws', lawId: l1, at: 200 }, vis).items.map((x) => x.id), [l2]);
  assert.deepEqual(read('g1', { kind: 'laws', id: l1 }, vis).items.map((x) => x.id), [l1]);
  assert.equal(read('g1', { kind: 'laws', id: l1 }, vis).items[0].text, '旧本文');
  assert.equal(read('g1', { kind: 'laws', id: l1 }, vis).items[0].provisions, undefined);
  assert.deepEqual(read('g1', { kind: 'laws', id: l1, includeProvisions: true }, vis).items.map((x) => x.id), [
    l1,
  ]);
  db.prepare('UPDATE governance_laws SET provisions_json = ? WHERE id = ?').run(
    '{"articles":[{"text":"未公示"}]}',
    l1,
  );
  assert.deepEqual(read('g1', { kind: 'laws', id: l1, includeProvisions: true }, vis).items, []);
  db.prepare("UPDATE governance_laws SET provisions_json = '{}', text = '別の条文' WHERE id = ?").run(l1);
  assert.deepEqual(read('g1', { kind: 'laws', id: l1 }, vis).items, []);
  db.prepare("UPDATE governance_laws SET text = '旧本文' WHERE id = ?").run(l1);
  assert.deepEqual(read('g1', { kind: 'laws', query: 'A-2' }, vis).items.map((x) => x.id), [l2]);
  assert.deepEqual(read('g1', { kind: 'laws', id: lHidden }).items, []);
  assert.deepEqual(read('g1', { kind: 'laws', id: lForeign }).items, []);
  const page = read('g1', { kind: 'laws', limit: 1 }, vis);
  assert.equal(page.nextBeforeId, l2);
  assert.deepEqual(read('g1', { kind: 'laws', beforeId: page.nextBeforeId }, vis).items.map((x) => x.id), [l1]);
  const cases = read('g1', { kind: 'precedents' }, vis).items;
  assert.deepEqual(cases.map((x) => x.id), [c2, c1]);
  assert.deepEqual(read('g1', { kind: 'precedents', query: 'O1', limit: 1 }, vis).items.map((x) => x.id), [c1]);
  assert.equal(cases[0].finality, 'unconfirmed');
  assert.equal(cases[1].finality, 'final');
  assert.equal(cases[1].lawVersion, 1);
  const civic = db.prepare(`INSERT INTO governance_civic_judgments
    (case_id, guild_id, user_id, law_id, law_hash, offense_code, panels_json, state, started_at, ends_at,
     resumed_by, live, reason)
    VALUES (?, 'g1', 'SECRET_CIVIC_USER', ?, 'SECRET_HASH', 'O1', ?, ?, ?, ?, ?, ?, 'SECRET_CIVIC_REASON')`);
  const panelProofs = JSON.stringify([
    { phase: 'police', panelId: 'SECRET_POLICE_PANEL' },
    {
      phase: 'trial',
      panelId: 'SECRET_TRIAL_PANEL',
      sentence: {
        kind: 'suspended',
        effect: 'attachments',
        durationSeconds: 120,
        probationSeconds: 86400,
        profileHash: 'SECRET_PROFILE_HASH',
      },
      private: 'SECRET_PANEL_JSON',
    },
  ]);
  civic.run(c1, l1, panelProofs, 'suspended', 310, 86400310, null, 1);
  const civicResult = read('g1', { kind: 'precedents', id: c1 }, vis).items[0].civicPenalty;
  assert.deepEqual(civicResult, {
    disposition: 'suspended',
    feature: 'attachments',
    durationSeconds: 120,
    probationSeconds: 86400,
    startedAt: 310,
    endsAt: 86400310,
  });
  assert.equal(Object.hasOwn(cases[1], 'civicPenalty'), false, 'ordinary precedents do not gain civic-only keys');
  for (
    const [state, live, resumedBy, expected] of [
      ['reprimanded', 1, null, 'reprimand'],
      ['active', 1, 54321, 'probation_revoked'],
      ['expired', 1, null, 'restriction_ended'],
      ['unenforceable', 1, null, 'unenforceable'],
      ['simulated', 0, null, 'simulated'],
      ['overturned', 1, null, 'overturned'],
      ['revoked', 1, null, 'revoked'],
    ]
  ) {
    db.prepare(`UPDATE governance_civic_judgments SET state=?, live=?, resumed_by=? WHERE case_id=?`)
      .run(state, live, resumedBy, c1);
    const result = read('g1', { kind: 'precedents', id: c1 }, vis).items[0].civicPenalty;
    assert.equal(result.disposition, expected);
    assert.doesNotMatch(JSON.stringify(result), /SECRET|54321/);
  }
  const lifeProof = JSON.stringify([
    { phase: 'police', panelId: 'PRIVATE_POLICE' },
    {
      phase: 'trial',
      panelId: 'PRIVATE_TRIAL',
      sentence: {
        kind: 'life',
        durationSeconds: null,
        reviewSeconds: 60,
        profileHash: 'PRIVATE_PROFILE_HASH',
        approvals: 2,
      },
      private: 'PRIVATE_REASON',
    },
  ]);
  const lifeReviewAt = Date.now() + 100_000;
  db.prepare(`UPDATE governance_civic_judgments SET state='active', live=1, resumed_by=NULL,
    panels_json=?, started_at=400, ends_at=? WHERE case_id=?`).run(lifeProof, lifeReviewAt, c1);
  const lifeResult = read('g1', { kind: 'precedents', id: c1 }, vis).items[0].civicPenalty;
  assert.deepEqual(lifeResult, {
    disposition: 'life',
    reviewSeconds: 60,
    startedAt: 400,
    reviewAt: lifeReviewAt,
  });
  assert.equal(Object.hasOwn(lifeResult, 'endsAt'), false, 'life review deadline is not a final term end');
  assert.doesNotMatch(JSON.stringify(lifeResult), /PRIVATE/);
  db.prepare('UPDATE governance_civic_judgments SET ends_at=0 WHERE case_id=?').run(c1);
  const reviewDue = read('g1', { kind: 'precedents', id: c1 }, vis).items[0].civicPenalty;
  assert.equal(reviewDue.disposition, 'life_review_due');
  assert.equal(reviewDue.reviewAt, 0);

  const prisonProof = JSON.stringify([
    { phase: 'police', panelId: 'PRIVATE_POLICE' },
    {
      phase: 'trial',
      panelId: 'PRIVATE_TRIAL',
      sentence: {
        kind: 'prison',
        durationSeconds: 120,
        reviewSeconds: null,
        profileHash: 'PRIVATE_PROFILE_HASH',
        approvals: 2,
      },
      private: 'PRIVATE_REASON',
    },
  ]);
  db.prepare(`UPDATE governance_civic_judgments SET panels_json=?, started_at=500, ends_at=620 WHERE case_id=?`)
    .run(prisonProof, c1);
  const prisonResult = read('g1', { kind: 'precedents', id: c1 }, vis).items[0].civicPenalty;
  assert.deepEqual(prisonResult, { disposition: 'prison', durationSeconds: 120, startedAt: 500, endsAt: 620 });
  db.prepare(`INSERT INTO civic_preservations
    (case_id,guild_id,user_id,state,role_id,stop_requested_at,request_json,notice_id)
    VALUES(?,'g1','SECRET_CIVIC_USER','releasing','PRIVATE_ROLE_ID',600,'{}','fixture')`).run(c1);
  const publicRelease = read('g1', { kind: 'precedents', id: c1 }, vis).items[0].civicPenalty;
  assert.equal(publicRelease.disposition, 'release_pending');
  assert.equal(publicRelease.intendedDisposition, 'prison');
  assert.doesNotMatch(JSON.stringify(publicRelease), /PRIVATE|SECRET|roleId/);
  db.prepare("UPDATE civic_preservations SET state='released', released_at=700 WHERE case_id=?").run(c1);
  db.prepare(`INSERT INTO civic_role_receipts
    (guild_id,user_id,role_id,state,registration_json,profile_json,updated_at)
    VALUES('g1','SECRET_CIVIC_USER','PRIVATE_ROLE_ID','owned','{}','{}',600)`).run();
  db.prepare(`INSERT INTO civic_effect_roles(case_id,guild_id,user_id,role_id)
    VALUES(?,'g1','SECRET_CIVIC_USER','PRIVATE_ROLE_ID')`).run(c1);
  db.prepare("UPDATE governance_civic_judgments SET state='expired',live=1 WHERE case_id=?").run(c1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM civic_pending_releases WHERE case_id=?').get(c1).n,1,
    'the expired judgment must retain its unreleased role until Discord confirms removal');
  const roleRelease = read('g1', { kind: 'precedents', id: c1 }, vis).items[0].civicPenalty;
  assert.equal(roleRelease.disposition, 'release_pending', 'effect role release is included in the public status');
  assert.equal(roleRelease.intendedDisposition, 'prison');
  assert.doesNotMatch(JSON.stringify(roleRelease), /PRIVATE|SECRET|roleId/);
  const permanentProof = JSON.stringify(['police','trial','appeal','appeal'].map(phase => ({
    phase, sentence:{kind:'life', approvals:0, reviewSeconds:null, profileHash:'PRIVATE'}
  })));
  db.prepare("UPDATE governance_civic_judgments SET state='active', panels_json=?,ends_at=NULL WHERE case_id=?").run(permanentProof,c1);
  const lifeStatus=()=>read('g1', {kind:'precedents',id:c1},vis).items[0].civicPenalty;
  assert.equal(lifeStatus().disposition, 'life');
  assert.equal(lifeStatus().reviewAt, undefined);
  db.prepare("UPDATE governance_civic_judgments SET state='pardoned' WHERE case_id=?").run(c1);
  assert.equal(lifeStatus().disposition,'release_pending','pardon cannot claim Discord has removed the role');
  assert.equal(lifeStatus().intendedDisposition,'life');
  assert.doesNotMatch(JSON.stringify(lifeStatus()),/PRIVATE|SECRET/);
  db.prepare('DELETE FROM civic_role_receipts WHERE guild_id=? AND user_id=?').run('g1', 'SECRET_CIVIC_USER');
  assert.equal(lifeStatus().disposition,'pardoned');
  db.prepare("UPDATE governance_civic_judgments SET panels_json=?,ends_at=620 WHERE case_id=?").run(prisonProof,c1);
  db.prepare("UPDATE governance_civic_judgments SET state='active',live=1 WHERE case_id=?").run(c1);
  assert.equal(read('g1', { kind: 'precedents', id: c1 }, vis).items[0].civicPenalty.disposition, 'prison');
  db.prepare("UPDATE governance_cases SET status='trial', finalized_at=NULL WHERE id=?").run(c1);
  assert.equal(
    Object.hasOwn(read('g1', { kind: 'precedents', id: c1 }, vis).items[0], 'civicPenalty'),
    false,
    'civic details require a finalized case',
  );
  db.prepare("UPDATE governance_cases SET status='final', finalized_at=300 WHERE id=?").run(c1);
  assert.doesNotMatch(JSON.stringify(read('g1', { kind: 'precedents', id: c1 }, vis).items[0]), /SECRET/);
  assert.deepEqual(read('g1', { kind: 'precedents', lawId: l2, query: 'O1' }, vis).items.map((x) => x.id), [c1]);
  assert.deepEqual(read('g1', { kind: 'precedents', lawId: lForeign }, vis).items, []);
  assert.deepEqual(read('g1', { kind: 'precedents' }, { visibleThreadIds: ['court-1'] }).items.map((x) => x.id), [
    c1,
  ]);
  assert.deepEqual(read('g1', { kind: 'precedents' }, { ...vis, excludeCaseId: c1 }).items.map((x) => x.id), [c2]);
  const constitutional = Number(
    caseInsert.run('g1', null, null, 'final', 'court-constitution', 300).lastInsertRowid,
  );
  db.prepare(`UPDATE governance_cases SET kind = 'constitutional', challenged_type = 'law', challenged_id = ?
    WHERE id = ?`).run(String(l1), constitutional);
  assert.equal(
    read('g1', { kind: 'precedents', id: constitutional }, { visibleThreadIds: ['court-constitution'] }).items[0]
      .lawVersion,
    1,
  );
  const crossGuildCase = Number(
    caseInsert.run('g1', lForeign, 'X', 'final', 'court-cross-guild', 300).lastInsertRowid,
  );
  assert.equal(
    read('g1', { kind: 'precedents', id: crossGuildCase }, { visibleThreadIds: ['court-cross-guild'] }).items[0]
      .lawId,
    null,
  );
  assert.equal(
    read('g1', { kind: 'precedents', id: crossGuildCase }, { visibleThreadIds: ['court-cross-guild'] }).items[0]
      .offenseCode,
    null,
  );
  assert.deepEqual(
    read('g1', { kind: 'precedents', query: 'X' }, { visibleThreadIds: ['court-cross-guild'] }).items,
    [],
  );
  const review = Number(caseInsert.run('g1', null, null, 'final', 'court-review', 400).lastInsertRowid);
  db.prepare(
    "UPDATE governance_cases SET kind = 'constitutional', challenged_type = 'case', challenged_id = ? WHERE id = ?",
  )
    .run(String(c1), review);
  const linked = { visibleThreadIds: ['court-1', 'court-review'] };
  const detail = (id, visibility) => read('g1', { kind: 'precedents', id }, visibility).items[0];
  assert.deepEqual(detail(c1, linked).constitutionalReviewIds, [review]);
  assert.equal(detail(review, linked).reviewedCaseId, c1);
  assert.deepEqual(detail(c1, vis).constitutionalReviewIds, []);
  assert.equal(detail(review, { ...linked, excludeCaseId: c1 }).reviewedCaseId, null);
  assert.deepEqual(detail(c1, { ...linked, excludeCaseId: review }).constitutionalReviewIds, []);
  assert.equal(detail(review, { visibleThreadIds: ['court-review'] }).reviewedCaseId, null);
  // A rejected amendment is part of deliberative history even when no law resulted.
  const rejected = Number(proposal.run('g1', '通知改正案', '改正は見送り', 'parliament-3').lastInsertRowid);
  db.prepare("UPDATE governance_proposals SET status='rejected', target_type='law', target_id=? WHERE id=?")
    .run(String(l1), rejected);
  const withRejected = { ...vis, visibleThreadIds: [...vis.visibleThreadIds, 'parliament-3'] };
  const related = read('g1', { kind: 'deliberations', lawId: l2 }, withRejected).items;
  assert.deepEqual(related.map((x) => x.id), [rejected, p1]);
  assert.equal(related[0].targetLawId, l1);
  assert.equal(related[0].enactedLawId, null);
  assert.equal(related[1].enactedLawId, l2);
  assert.equal(read('g1', { kind: 'laws', at: 199 }, vis).items[0].statusNow, 'superseded');
  assert.deepEqual(read('g1', { kind: 'laws', at: 99 }, vis).items, []);
  assert.deepEqual(read('g1', { kind: 'laws', query: '%' }, vis).items, []);
  assert.deepEqual(read('g1', { kind: 'laws', query: '_' }, vis).items, []);
  const setVerdict = db.prepare(
    'UPDATE governance_cases SET status = ?, finalized_at = ?, verdict_json = ? WHERE id = ?',
  );
  const judgment = () =>
    read('g1', { kind: 'precedents', id: constitutional }, { visibleThreadIds: ['court-constitution'] }).items[0];
  for (const result of ['constitutional', 'unconstitutional', 'uncertain']) {
    setVerdict.run(
      result === 'uncertain' ? 'constitutional_uncertain' : 'final',
      400,
      JSON.stringify({ verdict: result, private: 'SECRET_DECISION' }),
      constitutional,
    );
    assert.equal(judgment().finality, 'final');
    assert.equal(judgment().outcome, result);
    assert.doesNotMatch(JSON.stringify(judgment()), /SECRET/);
  }
  setVerdict.run('final', 400, 'bad-json', constitutional);
  assert.equal(judgment().outcome, null);
  setVerdict.run('final', 400, '{"verdict":"SECRET_DECISION"}', constitutional);
  assert.equal(judgment().outcome, null);
  setVerdict.run('final', 400, '{"verdict":"responsible","phase":"trial"}', c1);
  assert.equal(read('g1', { kind: 'precedents', id: c1 }, vis).items[0].outcome, 'responsible');
  setVerdict.run('unenforceable', 400, '{"verdict":"responsible","phase":"trial"}', c1);
  assert.equal(read('g1', { kind: 'precedents', id: c1 }, vis).items[0].status, 'unenforceable');
  setVerdict.run('overturned', 410, '{"verdict":"not_responsible","phase":"appeal"}', c2);
  const reversal = read('g1', { kind: 'precedents', id: c2 }, vis).items[0];
  assert.equal(reversal.finality, 'final');
  assert.equal(reversal.outcome, 'overturned');
  assert.equal(reversal.appeal.status, 'overturned');
  assert.equal(reversal.appeal.derivedFromJudgment, true);
  // The case can also be overturned on constitutional review. Do not assume an appeal prevailed.
  setVerdict.run('overturned', 410, '{"verdict":"responsible","phase":"trial"}', c2);
  assert.equal(read('g1', { kind: 'precedents', id: c2 }, vis).items[0].appeal.derivedFromJudgment, false);
  db.prepare("UPDATE governance_law_publications SET publication_status = '現行法' WHERE guild_id = 'g1'").run();
  assert.deepEqual(read('g1', { kind: 'laws', id: l1 }).items, [], 'status must also be published');
  assert.equal(read('g1', { kind: 'laws', id: l2 }, vis).items[0].supersedesLawId, null);
  db.prepare("UPDATE governance_law_publications SET publication_status = '旧法' WHERE guild_id = 'g1'").run();
  assert.doesNotMatch(JSON.stringify({ d, allLaws, cases }), /SECRET/);
  db.prepare(
    `UPDATE governance_law_publications SET content_hash = 'stale' WHERE guild_id = 'g1' AND instrument_id = ?`,
  ).run(String(l1));
  assert.deepEqual(read('g1', { kind: 'laws', id: l1 }).items, []);
  assert.deepEqual(read('g1', { kind: 'precedents', lawId: l1 }, vis).items, []);
  db.prepare(
    `UPDATE governance_statute_publications SET content_hash = 'stale' WHERE guild_id = 'g1' AND instrument_id = ?`,
  ).run(String(l2));
  assert.deepEqual(read('g1', { kind: 'laws', id: l2 }, vis).items, []);
  db.exec('DROP TABLE governance_civic_issues; DROP TABLE governance_civic_events; DROP TABLE governance_civic_ballots;');
  assert.equal(Object.hasOwn(read('g1', { kind: 'deliberations', id: p1 }, vis).items[0], 'civicDeliberation'), false,
    'historical databases without civic tables retain legacy history');
  db.close();
  console.log('governance history: isolated public, ACL, family, time, pagination and privacy checks passed');
} finally {
  rmSync(root, { recursive: true, force: true });
}
