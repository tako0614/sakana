import './native-storage.mjs';
import assert from 'node:assert/strict';
import { PolityStorage } from '../host/physics/storage.ts';
import { collectPolicyOutcomes } from '../laws/governance/outcomes.ts';

const storage = new PolityStorage({ polityDbPath: ':memory:', databaseDbPath: ':memory:', archiveDbPath: ':memory:' });
const db = storage.polityDb;
const guild = 'guild-outcomes';
const foreignGuild = 'guild-foreign';
const day = 24 * 60 * 60_000;
const now = 2_000_000_000_000;
const event = now - 35 * day;
const commit = 'a'.repeat(40);

function proposal(id, status, enactedAt, resolvedAt = null, guildId = guild) {
  db.prepare(`INSERT INTO proposals
    (proposal_id,guild_id,tier,status,title,summary,proposer_domain,base_commit,candidate_commit,created_at_ms,enacted_at_ms,resolved_at_ms)
    VALUES (?,?, 'ordinary', ?, ?, 'private summary must not leak', 'governance', ?, ?, ?, ?, ?)`)
    .run(id, guildId, status, '提案 ' + id, 'b'.repeat(40), commit, event - day, enactedAt, resolvedAt);
}

function caseRow(id, at, status = 'sanctioned', verdict = '{}', guildId = guild) {
  db.prepare(`INSERT INTO law_cases
    (case_id,guild_id,rule_id,target_user_id,status,severity,evidence_summary,verdict_json,created_at_ms,updated_at_ms)
    VALUES (?, ?, 'rule', 'SECRET_USER', ?, 'low', 'SECRET_RAW_TEXT', ?, ?, ?)`)
    .run(id, guildId, status, verdict, at, at);
}

try {
  proposal('enacted', 'finalized', event);
  proposal('rolled-back', 'rolled_back', event - day, event);
  proposal('waiting', 'enacted_post_veto', now - 2 * day);
  proposal('foreign', 'finalized', event, null, foreignGuild);

  // Multiple guild-local case events before and after the enactment provide enough evidence.
  caseRow('before-1', event - 3 * day);
  caseRow('before-2', event - day);
  caseRow('before-acquitted', event - 2 * day, 'acquitted');
  caseRow('after-1', event + day);
  caseRow('after-2', event + 5 * day);
  caseRow('foreign-case', event + day, 'sanctioned', '{}', foreignGuild);
  storage.setLawKv('governance', `court_petitions:${guild}`, [
    { petitionId: 'p-before', createdAtMs: event - day, verdict: 'constitutional', petitionerUserId: 'SECRET_PETITIONER' },
    { petitionId: 'p-after', createdAtMs: event + day, verdict: 'dismissed', petitionerUserId: 'SECRET_PETITIONER' },
  ], now);
  storage.setLawKv('governance', `court_petitions:${foreignGuild}`, [
    { petitionId: 'p-foreign', createdAtMs: event + day, verdict: 'dismissed' },
  ], now);

  const results = collectPolicyOutcomes(storage, guild, now);
  assert.deepEqual(results.map((row) => row.id), ['waiting', 'rolled-back', 'enacted']);
  const enacted = results.find((row) => row.id === 'enacted');
  assert.equal(enacted.outcome, 'enacted');
  assert.equal(enacted.commit, commit);
  assert.equal(enacted.timeMs, event);
  assert.equal(enacted.windowDaysEachSide, 14);
  assert.equal(enacted.evidence, 'observed');
  assert.deepEqual(enacted.before, { cases: 3, judgments: 3, petitions: 1 });
  assert.deepEqual(enacted.after, { cases: 2, judgments: 2, petitions: 1 });
  const rolled = results.find((row) => row.id === 'rolled-back');
  assert.equal(rolled.outcome, 'rolled_back');
  assert.equal(rolled.timeMs, event, 'rollback window is anchored at actual rollback resolution');
  assert.equal(results.find((row) => row.id === 'waiting').evidence, 'wait');
  assert.equal(results.every((row) => row.causalClaim === false), true);
  const output = JSON.stringify(results);
  assert.doesNotMatch(output, /SECRET_USER|SECRET_RAW_TEXT|SECRET_PETITIONER|private summary|foreign/);

  proposal('sparse', 'finalized', now - 100 * day);
  const sparse = collectPolicyOutcomes(storage, guild, now).find((row) => row.id === 'sparse');
  assert.equal(sparse.evidence, 'insufficient');
  assert.equal(sparse.reason, 'too_few_recorded_events');

  proposal('status-only', 'finalized', null);
  assert.equal(collectPolicyOutcomes(storage, guild, now).some((row) => row.id === 'status-only'), false,
    'terminal status without a recorded enactment timestamp is not proof of enactment');
  db.prepare('DELETE FROM law_kv WHERE domain = ? AND key = ?').run('governance', `court_petitions:${guild}`);
  const petitionUnavailable = collectPolicyOutcomes(storage, guild, now).find((row) => row.id === 'enacted');
  assert.equal(petitionUnavailable.evidence, 'unavailable');
  assert.equal(petitionUnavailable.before.petitions, null);

  storage.setLawKv('governance', `court_petitions:${guild}`,
    Array.from({ length: 40 }, (_, i) => ({ createdAtMs: now - i, guildId: guild })), now);
  const one = collectPolicyOutcomes(storage, guild, now, 'enacted');
  assert.equal(one.length, 1);
  assert.equal(one[0].before.petitions, null, 'retention gap cannot imply zero petitions');
  db.exec('DROP TABLE proposals');
  assert.equal(collectPolicyOutcomes(storage, guild, now)[0].availability, 'unavailable');

  console.log('[PASS] policy outcomes: enactment, rollback, equal windows, wait, insufficient evidence, guild isolation, privacy, unavailable schema');
} finally {
  storage.close();
}
