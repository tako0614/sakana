import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const scratch = mkdtempSync(join(tmpdir(), 'sakana-civic-store-'));
process.env.DATABASE_PATH = join(scratch, 'main.sqlite');
process.env.ARCHIVE_DB_PATH = join(scratch, 'archive.sqlite');
process.env.MEMORY_DB_PATH = join(scratch, 'memory.sqlite');
try {
  const { db } = await import('../src/db.js');
  const store = await import('../src/governance/civic-store.js');
  const { CIVIC_LIMITS } = await import('../src/governance/civic-policy.js');
  const { sha256 } = await import('../src/governance/policy.js');
  const { agreedEarlyClosure } = await import('../src/governance/civic-review.js');
  const policy = { version: 1, voteMode: 'all', observerRoleId: null, ...CIVIC_LIMITS };
  const now = Date.UTC(2027, 0, 25);
  const HOUR = 3_600_000, DAY = 24 * HOUR;
  assert.equal(store.claimCivicDay('guild', now - 1, policy), null);
  const day = store.claimCivicDay('guild', now, policy);
  assert.equal(day.day, '2027-01-25');
  assert.equal(store.claimCivicDay('guild', now + 1, policy), null);
  const second = store.claimCivicDay('other', now, policy);
  assert.ok(second);
  store.releaseCivicDay(day);
  const retry = store.claimCivicDay('guild', now + 2, policy);
  const latest = store.claimCivicDay('guild', now + HOUR, policy);
  assert.notEqual(latest.owner, retry.owner);
  store.releaseCivicDay(retry);
  assert.equal(store.claimCivicDay('guild', now + HOUR + 1, policy), null);
  assert.throws(() => store.completeCivicDay(retry, 9, 'expired'));
  store.completeCivicDay(latest, 10, '変更なし');
  assert.equal(store.unpublishedCivicMinutes('guild').length, 1);
  store.noteCivicMinutes(10, 'minutes');
  assert.equal(store.unpublishedCivicMinutes('guild').length, 0);
  assert.equal(store.claimCivicDay('guild', now + 13 * HOUR, policy), null);
  assert.equal(store.claimCivicDay('guild', now + 17 * HOUR, policy), null, 'before 09:00 on the next JST day');
  assert.ok(store.claimCivicDay('guild', now + DAY, policy));

  const reason = {
    ground: 'disproved',
    evidenceIds: ['f1'],
    fact: '同じ告知が既にある。',
    irreparable: '重複するだけである。',
  };
  const reject = { decision: 'reject', civicClosure: reason };
  assert.equal(agreedEarlyClosure([reject, { decision: 'reject' }], 2, ['f1']), null);
  assert.equal(
    agreedEarlyClosure(
      [reject, { decision: 'reject', civicClosure: { ...reason, ground: 'outside_authority' } }],
      2,
      ['f1'],
    ),
    null,
  );
  assert.equal(
    agreedEarlyClosure([reject, { decision: 'reject', civicClosure: { ...reason, evidenceIds: ['f2'] } }], 2, [
      'f1',
      'f2',
    ]),
    null,
  );
  assert.deepEqual(agreedEarlyClosure([reject, reject], 2, ['f1']), reason);
  assert.throws(() => agreedEarlyClosure([reject, reject], 2, ['invented']));
  assert.throws(() =>
    agreedEarlyClosure([{ decision: 'reject', civicClosure: { ...reason, ground: 'no_replies' } }], 1, ['f1'])
  );

  function pending(id, guildId = 'guild') {
    const evidence = { id: 'm' + id, kind: 'forum_issue', text: '資料' + id, observedAt: now };
    const item = {
      title: '議案' + id,
      decision: 'enact',
      summary: '相談',
      reason: '確認',
      alternatives: '案内',
      targetLawId: null,
      evidenceIds: [evidence.id],
      criteria: {
        harm: '被害',
        urgency: '時期',
        rights: '影響',
        legalGap: '根拠',
        feasibility: '検証',
        waiting: '経過',
      },
    };
    const row = store.storeCivicIssue({
      guildId,
      day: day.day,
      item,
      sources: [evidence],
      proposalId: id,
      legalHash: 'law',
      now,
    });
    assert.equal(store.findCivicDuplicate(guildId, { ...item, title: '別名' + id }).id, row.id);
    assert.equal(store.findCivicDuplicate('not-the-guild', item), null);
    assert.throws(() =>
      store.issueEvidence({ ...row, sources_json: JSON.stringify([{ ...evidence, text: '改変' }]) })
    );
    assert.throws(() => store.issueDecision({ ...row, issue_json: '{}' }));
    const open = store.markCivicIssueOpen(id, 't' + id, now, policy);
    assert.equal(open.opinion_until, now + DAY);
    assert.equal(store.markCivicIssueOpen(id, 't' + id, now + HOUR, policy).review_until, now + 2 * DAY);
    assert.throws(() => store.markCivicIssueOpen(id, 'wrong', now, policy));
    assert.throws(() => store.freezeCivicOpinions(open, [], now + DAY - 1));
    const reply = { id: 'r' + id, kind: 'opinion', text: '後から変えない', observedAt: now + 1 };
    store.freezeCivicOpinions(open, [reply], now + DAY);
    assert.deepEqual(store.freezeCivicOpinions(open, [], now + DAY + 1), [reply]);
    const live = store.getCivicIssue(id);
    const review = {
      issueHash: live.issue_hash,
      draftHash: sha256('draft' + id),
      verdict: 'proceed',
      evidenceIds: [evidence.id],
    };
    assert.throws(() => store.recordCivicNecessity(live, review, now + 2 * DAY));
    store.recordCivicNecessity(live, review, now + DAY);
    assert.throws(() => store.markCivicReady(id, 'changed', review.draftHash, now + DAY));
    assert.throws(() => store.markCivicReady(id, 'law', 'changed-draft', now + DAY));
    assert.throws(() => store.markCivicReady(id, 'law', review.draftHash, now + 2 * DAY));
    store.markCivicReady(id, 'law', review.draftHash, now + DAY);
    return live;
  }
  for (let id = 1; id <= 7; id++) pending(id);
  const voteAt = now + 2 * DAY + 1;
  assert.equal(store.takeCivicSlot(1, 6, voteAt), false);
  assert.equal(store.takeCivicSlot(1, NaN, voteAt), false);
  assert.equal(store.takeCivicSlot(6, 5, voteAt), false, 'FIFO survives out-of-order processing');
  for (const id of [4, 5, 2, 1, 3, 4]) assert.equal(store.takeCivicSlot(id, 5, voteAt), true);
  assert.equal(store.takeCivicSlot(6, 5, voteAt), false);
  pending(8, 'other');
  assert.equal(store.takeCivicSlot(8, 5, voteAt), true, 'independent server slots');
  store.finishCivicIssue(2, 'enacted', voteAt + 1);
  store.finishCivicIssue(2, 'rejected', voteAt + 1);
  assert.equal(store.getCivicIssue(2).conclusion, 'enacted');
  assert.equal(store.takeCivicSlot(7, 5, voteAt + 2), false);
  assert.equal(store.takeCivicSlot(6, 5, voteAt + 2), true);
  assert.equal(store.takeCivicSlot(7, 5, voteAt + 3), false);
  const retired = store.getCivicIssue(3);
  store.rebaseCivicIssue(3, 'law2', voteAt + 4);
  const rebased = store.getCivicIssue(3);
  assert.equal(rebased.slot_at, null);
  assert.equal(rebased.ready_at, null);
  assert.equal(rebased.necessity_json, null);
  assert.equal(rebased.review_until, retired.review_until);
  assert.equal(store.takeCivicSlot(7, 5, voteAt + 5), true);
  const prune = store.pruneCivicEvidence(now + 94 * DAY);
  assert.equal(prune.expired, 1);
  assert.ok(prune.protectedThreadIds.includes('t7'));
  assert.ok(prune.protectedSourceIds.includes('m7') && prune.protectedSourceIds.includes('r7'));
  assert.throws(() => store.issueEvidence(store.getCivicIssue(2)), /保存期間/);
  assert.equal(store.getCivicIssue(2).opinions_json, null);
  assert.ok(store.getCivicIssue(2).opinion_hash);
  assert.equal(store.issueEvidence(store.getCivicIssue(7))[0].text, '資料7');
  assert.equal(store.pruneCivicEvidence(now + 95 * DAY).expired, 0);
  db.close();
  console.log(
    'civic store: JST lease, closure quorum, immutable records, 5 slots, queue, rebase, retention passed',
  );
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
