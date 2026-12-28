import './native-storage.mjs';
import assert from 'node:assert/strict';
import { PolityStorage } from '../host/physics/storage.ts';
import { createArchiveLaw } from '../laws/society/archive/index.ts';

const storage = new PolityStorage({ polityDbPath: ':memory:', databaseDbPath: ':memory:', archiveDbPath: ':memory:' });
try {
  const db = storage.getArchiveDb();
  db.exec(`
    CREATE TABLE channels (channel_id TEXT PRIMARY KEY, guild_id TEXT, parent_id TEXT, is_private INTEGER DEFAULT 0);
    CREATE TABLE messages (
      message_id TEXT PRIMARY KEY, guild_id TEXT NOT NULL, channel_id TEXT NOT NULL,
      author_id TEXT NOT NULL, is_bot INTEGER DEFAULT 0, content TEXT NOT NULL,
      created_at INTEGER NOT NULL, deleted INTEGER DEFAULT 0
    );
  `);
  // Keep this fixture isolated in memory while using the same DB handle as the archive reader.
  storage.getArchiveDb = () => db;
  db.prepare("INSERT INTO channels (channel_id, guild_id, is_private) VALUES (?, 'g', ?)").run('public', 0);
  db.prepare("INSERT INTO channels (channel_id, guild_id, is_private) VALUES (?, 'g', ?)").run('private', 1);
  const insert = db.prepare(`INSERT INTO messages
    (message_id, guild_id, channel_id, author_id, is_bot, content, created_at, deleted)
    VALUES (?, 'g', ?, ?, ?, 'not part of coverage output', ?, ?)`);
  const start = 1_700_000_000_000;
  insert.run('first', 'public', 'alice', 0, start, 0);
  insert.run('same-author', 'public', 'alice', 0, start + 10, 0);
  insert.run('second-author', 'public', 'bob', 0, start + 365 * 24 * 60 * 60_000, 0);
  insert.run('bot', 'public', 'bot-user', 1, start + 400 * 24 * 60 * 60_000, 0);
  insert.run('deleted', 'public', 'deleted-user', 0, start + 500 * 24 * 60 * 60_000, 1);
  insert.run('private', 'private', 'private-user', 0, start + 600 * 24 * 60 * 60_000, 0);

  const law = createArchiveLaw();
  assert.equal(law.api.getPublicHistoryCoverage?.('g'), null);
  await law.onReconcile?.({ host: { storage } });
  const api = law.api;
  assert.ok(api.getPublicHistoryCoverage);
  const coverage = api.getPublicHistoryCoverage('g');
  assert.ok(coverage);
  assert.equal(coverage.messageCount, 3);
  assert.equal(coverage.uniqueAuthors, 2);
  assert.equal(coverage.earliestAtMs, start);
  assert.equal(coverage.latestAtMs, start + 365 * 24 * 60 * 60_000);
  assert.ok(coverage.buckets.length > 1 && coverage.buckets.length <= 120);
  assert.equal(coverage.buckets[0]?.startMs, coverage.earliestAtMs);
  assert.equal(coverage.buckets.at(-1)?.endMs, coverage.latestAtMs);
  assert.equal(coverage.buckets.reduce((sum, bucket) => sum + bucket.messageCount, 0), coverage.messageCount);
  assert.equal(coverage.buckets.reduce((sum, bucket) => sum + bucket.uniqueAuthors, 0), 2);
  for (let index = 1; index < coverage.buckets.length; index += 1) {
    assert.equal(coverage.buckets[index]?.startMs, (coverage.buckets[index - 1]?.endMs ?? 0) + 1);
  }
  const empty = api.getPublicHistoryCoverage('empty-guild');
  assert.deepEqual(empty, { messageCount: 0, uniqueAuthors: 0, earliestAtMs: null, latestAtMs: null, buckets: [] });
} finally {
  storage.close();
}

console.log('[PASS] public history coverage filters ACL, deletion and bots; bounds dates and buckets all history');
