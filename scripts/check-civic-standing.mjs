import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const directory = mkdtempSync(join(process.env.TMPDIR ?? '/root/dev/tmp', 'sakana-civic-standing-'));
process.env.DATABASE_PATH = join(directory, 'main.sqlite');
process.env.ARCHIVE_DB_PATH = join(directory, 'archive.sqlite');
try {
  const { db } = await import('../src/db.js');
  await import('../src/governance/db.js');
  const { claimStandingReview } = await import('../src/governance/civic-standing.js');
  const { getCivicRestartAt, setCivicRestartAt } = await import('../src/governance/civic-sources.js');
  const { completeCivicDay, releaseCivicDay } = await import('../src/governance/civic-store.js');
  const { CIVIC_LIMITS, standingReviewDraft } = await import('../src/governance/civic-policy.js');
  const HOUR = 3_600_000;
  const policy = { hourJst: 9 };
  const law = {
    code: 'PARLIAMENT', title: '議会手続法', text: 'A2 日次点検。',
    provisions: {
      articles: [{ code: 'A2', text: '日次点検。' }],
      governance: [{ kind: 'regulation', key: 'parliament', article: 'A2', value: {
        sessionInterval: '24h', agendaLimit: 5, logScan: true, civic: {
          version: 1, voteMode: 'all', observerRoleId: null, ...CIVIC_LIMITS,
        }, openDiscussion: true,
      } }],
    },
  };
  const amendment = standingReviewDraft(law);
  assert.equal(amendment.provisions.governance[0].value.standingReview, true);
  assert.match(amendment.provisions.articles[0].text, /1時間ごとの点検/);
  assert.equal(law.provisions.governance[0].value.standingReview, undefined, 'draft is pure');
  const now = Date.UTC(2027, 0, 25, 1, 5); // 10:05 JST
  assert.equal(getCivicRestartAt('guild'), null);
  assert.equal(setCivicRestartAt('guild', now), now);
  assert.equal(getCivicRestartAt('guild'), now);
  assert.equal(getCivicRestartAt('other-guild'), null, 'restart boundary is guild scoped');
  assert.throws(() => db.transaction(() => {
    setCivicRestartAt('rolled-back', now);
    throw new Error('abort restart');
  })());
  assert.equal(getCivicRestartAt('rolled-back'), null, 'restart boundary follows adoption transaction rollback');

  assert.equal(claimStandingReview('guild', now, policy), null, 'daily tick is owned by the daily scan');
  const proposalAt = now - 60_000;
  db.prepare(`INSERT INTO governance_proposals
    (guild_id,kind,source,title,summary,status,constitution_id,created_at,updated_at)
    VALUES(?,?,?,?,?,'pending',1,?,?)`).run('guild', 'law', 'petition', '提案', '概要', proposalAt, proposalAt);
  assert.equal(claimStandingReview('guild', now + 1, policy), null, 'pre-restart proposal is not a fresh trigger');
  const freshAt = now + 2;
  db.prepare(`INSERT INTO governance_proposals
    (guild_id,kind,source,title,summary,status,constitution_id,created_at,updated_at)
    VALUES(?,?,?,?,?,'pending',1,?,?)`).run('guild', 'law', 'petition', '新提案', '概要', freshAt, freshAt);
  const first = claimStandingReview('guild', now + 3, policy);
  assert.equal(first.day, '2027-01-25:standing-10');
  assert.equal(claimStandingReview('guild', now + 1, policy), null, 'one claim per guild and hour');
  assert.equal(claimStandingReview('other-guild', now, policy), null, 'guild data is isolated');
  releaseCivicDay(first);
  const retry = claimStandingReview('guild', now + 4, policy);
  assert.equal(retry.day, first.day, 'released claim is retried in place');
  completeCivicDay(retry, 91, '調査済み');
  assert.equal(claimStandingReview('guild', now + 5, policy), null, 'completed input is not reprocessed');

  const consultAt = now + HOUR + 1;
  db.prepare(`INSERT INTO governance_civic_forum_intakes
    (thread_id,guild_id,author_id,created_at,recorded_at,accepted)
    VALUES(?,?,?,?,?,1)`).run('thread-a', 'guild', 'member-a', consultAt, consultAt);
  assert.equal(claimStandingReview('guild', now + HOUR + 2, policy), null, 'one consultation waits to be batched');
  db.prepare(`INSERT INTO governance_civic_forum_intakes
    (thread_id,guild_id,author_id,created_at,recorded_at,accepted)
    VALUES(?,?,?,?,?,1)`).run('thread-b', 'guild', 'member-b', consultAt + 1, consultAt + 1);
  const batch = claimStandingReview('guild', now + HOUR + 2, policy);
  assert.ok(batch, 'grouped consultations trigger a standing review');
  releaseCivicDay(batch);
  const batchRetry = claimStandingReview('guild', now + HOUR + 3, policy);
  assert.ok(batchRetry, 'failed batch can retry after release');
  completeCivicDay(batchRetry, 92, '集約済み');
  db.prepare('UPDATE governance_civic_forum_intakes SET reviewed_at=? WHERE guild_id=?').run(now + HOUR + 3, 'guild');

  const courtAt = now + 2 * HOUR;
  const insertCase = db.prepare(`INSERT INTO governance_cases
    (guild_id,kind,reporter_id,summary,status,public_thread_id,created_at,updated_at,finalized_at)
    VALUES(?,'report','reporter','概要','closed','public-court',?,?,?)`);
  insertCase.run('guild', courtAt, courtAt, courtAt);
  insertCase.run('guild', courtAt + 1, courtAt + 1, courtAt + 1);
  assert.equal(claimStandingReview('guild', courtAt + 2, policy), null, 'one or two court results wait for aggregation');
  insertCase.run('guild', courtAt + 3, courtAt + 3, courtAt + 3);
  const courtBatch = claimStandingReview('guild', courtAt + 4, policy);
  assert.ok(courtBatch, 'three public, finalized court records trigger a standing review');
  releaseCivicDay(courtBatch);
  const { saveProblem } = await import('../src/governance/civic-problems.js');
  const item = {title:'保留中の案件',evidenceIds:['s1']};
  saveProblem('resume',{item,independent:null,followup:null,reason:'未完了',watch:'再試行'},now);
  assert.equal(claimStandingReview('resume',now+HOUR-1,policy),null);
  const resume = claimStandingReview('resume',now+HOUR,policy);
  assert.match(resume.day,/:resume-11$/);
  assert.equal(claimStandingReview('resume',now+HOUR,policy),null);
  releaseCivicDay(resume);
  const resumed = claimStandingReview('resume',now+HOUR+1,policy);
  assert.equal(resumed.day,resume.day);
  assert.throws(()=>completeCivicDay(resume,93,'古い処理'));
  completeCivicDay(resumed,93,'調査再開');
  assert.equal(claimStandingReview('resume',now+HOUR+2,policy),null);
  const note=db.prepare(`INSERT INTO governance_civic_forum_intakes
    (thread_id,guild_id,author_id,created_at,recorded_at,accepted) VALUES(?,'carry',?,?,?,1)`);
  note.run('old','a',now-2*HOUR,now-2*HOUR);
  note.run('new','b',now,now);
  const pair=claimStandingReview('carry',now+1,policy);
  assert.ok(pair,'unprocessed visible requests can span different review windows');
  completeCivicDay(pair,94,'確認');
  assert.equal(claimStandingReview('carry',now+HOUR,policy),null,'unchanged pair cannot loop');
  console.log('civic standing checks passed');
} finally {
  rmSync(directory, { recursive: true, force: true });
}
