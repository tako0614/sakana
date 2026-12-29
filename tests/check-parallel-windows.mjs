import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PolityStorage } from '../host/physics/storage.ts';
import { advanceAllOpenProposals } from '../laws/governance/brake.ts';

const root = mkdtempSync(join(tmpdir(), 'parallel-windows-'));
const storage = new PolityStorage({
  polityDbPath: join(root, 'polity.sqlite'),
  databaseDbPath: join(root, 'database.sqlite'),
  archiveDbPath: join(root, 'archive.sqlite'),
});
try {
  const baseCommit = 'same-commit';
  const insert = storage.polityDb.prepare(`INSERT INTO proposals
    (proposal_id,guild_id,tier,status,title,summary,proposer_domain,base_commit,candidate_commit,created_at_ms)
    VALUES (?, 'g', 'ordinary', 'reviewed_approved', ?, '', 'governance', ?, ?, ?)`);
  for (let i = 0; i < 5; i++) insert.run(`p${i}`, `proposal ${i}`, baseCommit, baseCommit, i);

  let entered = 0;
  let active = 0;
  let maxActive = 0;
  let unblockFirst;
  const firstBlocked = new Promise(resolve => { unblockFirst = resolve; });
  const ctx = {
    now: () => 10_000,
    log: () => {},
    services: { get: () => undefined },
    host: {
      activeCommit: baseCommit,
      watchdog: {
        async call(method) {
          assert.equal(method, 'ping');
          entered++;
          active++;
          maxActive = Math.max(maxActive, active);
          try {
            if (entered === 1) await firstBlocked;
            await new Promise(resolve => setTimeout(resolve, 5));
            return { state: null };
          } finally { active--; }
        },
      },
    },
  };

  const advancing = advanceAllOpenProposals(ctx, storage, 'g');
  for (let attempt = 0; entered < 3 && attempt < 100; attempt++) await new Promise(resolve => setTimeout(resolve, 2));
  assert.equal(entered, 3, 'three proposals can advance while the first recovery probe is waiting');
  assert.equal(maxActive, 3, 'scheduler concurrency is bounded to three');
  unblockFirst();
  const outcomes = await advancing;
  assert.deepEqual(outcomes.map(result => result.proposalId), ['p0', 'p1', 'p2', 'p3', 'p4']);
  assert.equal(entered, 5, 'queued proposals continue after a slow proposal completes');
  assert.ok(outcomes.every(result => result.status === 'reviewed_approved'));

  // A proposal-level failure becomes an outcome without rejecting the batch.
  storage.polityDb.prepare("UPDATE proposals SET status='voting_window' WHERE proposal_id='p0'").run();
  const originalPrepare = storage.polityDb.prepare.bind(storage.polityDb);
  storage.polityDb.prepare = sql => {
    if (sql.includes('SELECT * FROM proposals WHERE proposal_id = ?')) {
      return { get: id => { if (id === 'p0') throw new Error('fixture read failure'); return originalPrepare(sql).get(id); } };
    }
    return originalPrepare(sql);
  };
  const isolated = await advanceAllOpenProposals(ctx, storage, 'g');
  assert.equal(isolated.length, 5);
  assert.match(isolated.find(result => result.proposalId === 'p0').reason, /fixture read failure/);
  assert.ok(isolated.slice(1).every(result => result.status === 'reviewed_approved'));
  console.log('[PASS] bounded parallel proposal windows, queue progress, and per-proposal error isolation');
} finally {
  storage.close();
  rmSync(root, { recursive: true, force: true });
}
