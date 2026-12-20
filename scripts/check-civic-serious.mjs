import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'sakana-civic-serious-'));
process.env.DATABASE_PATH = join(root, 'governance.sqlite');
process.env.ARCHIVE_DB_PATH = join(root, 'archive.sqlite');
process.env.OPENROUTER_API_KEY = 'check';
try {
  const { db } = await import('../src/db.js');
  const { advanceSeriousApproval, requireSeriousApproval, handleSeriousApproval } = await import(
    '../src/governance/civic-serious.js'
  );
  const spec = {
    kind: 'prison',
    profileHash: 'a'.repeat(64),
    durationSeconds: 3600,
    reviewSeconds: null,
    approvals: 3,
  };
  const record = { id: 978123, guild_id: '123456789012345679' };
  assert.throws(() => requireSeriousApproval(record, spec), /独立人間承認/);
  await assert.rejects(advanceSeriousApproval({ id: record.guild_id }, record, spec), /事件・判決/);
  assert.equal(
    db.prepare(
      "SELECT count(*) AS n FROM sqlite_master WHERE name IN ('civic_serious_approvals','civic_serious_votes')",
    ).get().n,
    2,
  );
  const replies = [];
  const interaction = (customId) => ({
    customId,
    replied: false,
    deferred: false,
    user: { id: '123456789012345680', bot: false, system: false },
    reply: async (payload) => replies.push(payload),
  });
  assert.equal(await handleSeriousApproval(interaction('gov:other:978123')), false);
  assert.equal(replies.length, 0);
  assert.equal(
    await handleSeriousApproval(interaction('gov:civic-serious:978123:aaaaaaaaaaaaaaaa:approve')),
    true,
  );
  assert.match(replies[0].content, /このカードでは投票できません/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM civic_serious_votes').get().n, 0);
  console.log('civic serious fail-closed fixture ok');
} finally {
  rmSync(root, { recursive: true, force: true });
}
