import './native-storage.mjs';
import assert from 'node:assert/strict';
import { PolityStorage } from '../host/physics/storage.ts';
import { judicialInputs } from '../host/watchdog/judicial-inputs.ts';
import { runIndependentReview } from '../host/watchdog/review-execution.ts';
import { memoryArchive } from './public-memory.mjs';

const guildId = 'demo', asOfMs = 1_800_000_000_000;
const rows = ['early', 'late'].map((authorId, i) => ({
  guildId, authorId, id: String(i), channelId: 'public', createdAtMs: asOfMs - 100 + i, content: authorId + ' notices',
}));
const archive = memoryArchive(rows);
const stream = archive.streamPublicMemory;
const scans = [];
archive.streamPublicMemory = (guild, range) => {
  scans.push(range.sinceMs);
  return stream(guild, range);
};
const storage = new PolityStorage({ polityDbPath: ':memory:', databaseDbPath: ':memory:', archiveDbPath: ':memory:' });
try {
  const calls = [], checkpoints = [];
  const ctx = { services: { get: name => name === 'society/archive' ? archive : null }, log() {},
    host: { discord: {}, canonicalAi: async req => {
      calls.push(req.role);
      if (req.role === 'ballot_impact_brief') return { text: JSON.stringify({
        impactBrief: '【変わること】通知をまとめる【対象・対象外】通常通知のみ【良い点】通知が減る【懸念・制約】確認が遅れる',
      }) };
      return { text: JSON.stringify({ reason: '通知時刻の希望', approvalPct: JSON.stringify(req.messages).includes('early notices') ? 30 : 90 }) };
    } } };
  const job = { binding: { guildId, asOfMs, proposalId: 'one', reviewId: 'r', baseCommit: 'base', tree: 'tree' },
    request: { slots: [], currentMemberIds: [], title: '', summary: '' }, changedFiles: [], diff: '+ mergeNotices();' };
  job.priorCourt = { approved: true, notes: '', inputs: judicialInputs(job, ctx, storage).snapshot() };
  let checks = 0;
  const deps = { ctx, storage, currentMemberIds: new Set(rows.map(row => row.authorId)), repoDir: '.',
    verify: () => { checks++; return { ok: true, summary: '' }; }, save: event => { checkpoints.push(event); } };
  const attempt = async extra => {
    scans.length = calls.length = checkpoints.length = 0;
    const result = await runIndependentReview({ ...job, ...extra }, deps);
    assert.equal(scans.length, 2, 'one eligibility scan and one full history scan per attempt');
    assert.ok(scans[0] > 0 && scans[1] === 0);
    return result;
  };
  const first = await attempt({});
  assert.equal(first.score.approvalRatePct, 60);
  const { assessment, impactBrief } = checkpoints[0];
  const previousAssessment = { assessment, impactBrief };
  const progress = { ...previousAssessment, records: [checkpoints[1].record], slots: [] };
  storage.polityDb.exec('DELETE FROM citizen_eval_cache');
  const resumed = await attempt({ progress });
  assert.deepEqual(resumed.score.assessment, assessment);
  assert.equal(resumed.score.approvalRatePct, 60);
  assert.deepEqual(calls, ['citizen_slot_eval']);
  assert.equal(checkpoints.length, 2);
  const repeated = await attempt({ previousAssessment });
  assert.deepEqual(repeated.score.assessment, assessment);
  assert.equal(repeated.score.approvalRatePct, 60);
  assert.equal((await attempt({ verifyOnly: previousAssessment })).inputState, 'matches');
  assert.equal(checks, 3);
  assert.deepEqual(calls, []);
  rows[0].content = 'changed preference';
  for (const extra of [{ progress }, { verifyOnly: previousAssessment }, { previousAssessment }]) {
    assert.equal((await attempt(extra)).inputState, 'changed');
    assert.equal(checks, 3);
    assert.deepEqual(calls, []);
    assert.deepEqual(checkpoints, []);
  }
  console.log('[PASS] independent review reads one ballot snapshot per attempt and revalidates on restart');
} finally {
  storage.close();
}
