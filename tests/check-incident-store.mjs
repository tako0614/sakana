import './native-storage.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PolityStorage } from '../host/physics/storage.ts';
import { insertPoliceCaseOrPrior } from '../laws/police/incident-store.ts';

const storage = new PolityStorage({
  polityDbPath: ':memory:', databaseDbPath: ':memory:', archiveDbPath: ':memory:',
});
let sequence = 0;
const record = (overrides = {}) => ({
  caseId: `case-test-${++sequence}`,
  guildId: 'guild-a',
  ruleId: 'police/member-report',
  targetUserId: 'user-a',
  channelId: 'channel-a',
  messageId: 'message-a',
  status: 'awaiting_defense',
  severity: 'medium',
  evidenceSummary: 'reported message',
  defenseText: null,
  ...overrides,
});
const insert = (value) => insertPoliceCaseOrPrior(storage, value, null, sequence);

try {
  const initial = record();
  assert.deepEqual(insert(initial), { inserted: true });
  const competing = await Promise.all([
    Promise.resolve().then(() => insert(record())),
    Promise.resolve().then(() => insert(record())),
    Promise.resolve().then(() => insert(record())),
  ]);
  assert.equal(competing.filter((result) => result.inserted).length, 0);
  assert.deepEqual(competing.map((result) => result.prior.caseId), [initial.caseId, initial.caseId, initial.caseId]);
  assert.equal(storage.polityDb.prepare('SELECT COUNT(*) AS n FROM law_cases WHERE guild_id = ? AND message_id = ?')
    .get('guild-a', 'message-a').n, 1);

  for (const [index, status] of ['sanctioned', 'acquitted', 'revoked'].entries()) {
    const source = record({ messageId: `status-message-${index}`, status });
    assert.equal(insert(source).inserted, true);
    const retry = insert(record({ messageId: source.messageId }));
    assert.equal(retry.inserted, false);
    assert.equal(retry.prior.caseId, source.caseId);
    assert.equal(retry.prior.status, status);
  }

  assert.equal(insert(record({ guildId: 'guild-b' })).inserted, true, 'message IDs are scoped to a guild');
  assert.throws(
    () => insert(record({ targetUserId: 'user-b' })),
    /already has a police case for another target/,
  );
  assert.equal(insert(record({ messageId: null })).inserted, true);
  assert.equal(insert(record({ messageId: null })).inserted, true, 'cases without source message IDs are not deduplicated');
} finally {
  storage.close();
}

const dir = mkdtempSync(join(tmpdir(), 'police-migration-'));
const open = () => new PolityStorage({
  polityDbPath: join(dir, 'fixture.sqlite'), databaseDbPath: ':memory:', archiveDbPath: ':memory:',
});
try {
  const legacy = open();
  const original = record();
  try {
    insertPoliceCaseOrPrior(legacy, original, JSON.stringify({ ongoingMessageIds: ['m2', 'm3', 'm2'] }), 1);
    insertPoliceCaseOrPrior(legacy, record({ messageId: 'other' }), '{invalid', 2);
    legacy.polityDb.exec('DROP TABLE law_case_evidence_messages');
  } finally {
    legacy.close();
  }
  for (let i = 0; i < 2; i++) {
    const reopened = open();
    try {
      for (const messageId of ['m2', 'm3']) {
        const result = insertPoliceCaseOrPrior(reopened, record({ messageId }), null, 3);
        assert.equal(result.prior?.caseId, original.caseId);
      }
      assert.equal(reopened.polityDb.prepare('SELECT COUNT(*) AS n FROM law_cases').get().n, 2);
    } finally {
      reopened.close();
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log('[PASS] atomic police incident insert, retry, scope and migration behavior');
