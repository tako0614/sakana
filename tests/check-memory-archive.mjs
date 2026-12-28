import './native-storage.mjs';
import assert from 'node:assert/strict';
import { PolityStorage } from '../host/physics/storage.ts';
import { createArchiveLaw } from '../laws/society/archive/index.ts';

process.env.POLITY_COURT_CHANNEL_ID = 'court';
process.env.POLITY_INTERNAL_CHANNEL_ID = 'internal';
const storage = new PolityStorage({ polityDbPath: ':memory:', databaseDbPath: ':memory:', archiveDbPath: ':memory:' });
try {
  const db = storage.getArchiveDb();
  db.exec(`
    CREATE TABLE channels (
      channel_id TEXT PRIMARY KEY, guild_id TEXT NOT NULL, parent_id TEXT, name TEXT NOT NULL,
      is_thread INTEGER NOT NULL DEFAULT 0, is_private INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE messages (
      message_id TEXT PRIMARY KEY, guild_id TEXT NOT NULL, channel_id TEXT NOT NULL,
      author_id TEXT NOT NULL, is_bot INTEGER, content TEXT NOT NULL, created_at INTEGER NOT NULL,
      deleted INTEGER NOT NULL DEFAULT 0, reply_to TEXT, edited_at INTEGER
    );
  `);
  storage.getArchiveDb = () => db;
  const channel = db.prepare('INSERT INTO channels (channel_id, guild_id, parent_id, name, is_thread, is_private) VALUES (?, ?, ?, ?, ?, ?)');
  channel.run('public', 'g', null, 'showcase', 0, 0);
  channel.run('court', 'g', null, 'renamed', 0, 0);
  channel.run('private', 'g', null, 'private-room', 0, 1);
  channel.run('public-thread', 'g', 'public', 'chat-thread', 1, 0);
  channel.run('court-thread', 'g', 'court', 'case-thread', 1, 0);
  channel.run('private-thread', 'g', 'public', 'private-thread', 1, 1);

  const add = db.prepare(`INSERT INTO messages
    (message_id, guild_id, channel_id, author_id, is_bot, content, created_at, deleted, reply_to)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  add.run('z', 'g', 'public', 'alice', 0, 'はい', 10, 0, null);
  add.run('a', 'g', 'public', 'bob', 0, '先に投稿', 10, 0, null);
  add.run('reply', 'g', 'public', 'alice', 0, '返信です', 11, 0, 'a');
  add.run('thread', 'g', 'public-thread', 'alice', 0, 'thread text', 12, 0, null);
  add.run('upper-bound', 'g', 'public', 'alice', 0, 'inclusive upper bound', 20, 0, null);
  add.run('before', 'g', 'public', 'alice', 0, 'too early', 9, 0, null);
  add.run('after', 'g', 'public', 'alice', 0, 'too late', 21, 0, null);
  add.run('blank', 'g', 'public', 'alice', 0, '   ', 13, 0, null);
  add.run('bot', 'g', 'public', 'bot', 1, 'bot text', 14, 0, null);
  add.run('unknown-bot', 'g', 'public', 'unknown', null, 'unknown bot status', 15, 0, null);
  add.run('deleted', 'g', 'public', 'alice', 0, 'deleted text', 16, 1, null);
  add.run('court-message', 'g', 'court', 'alice', 0, 'court private data', 17, 0, null);
  add.run('court-thread-message', 'g', 'court-thread', 'alice', 0, 'court thread private data', 18, 0, null);
  add.run('private-message', 'g', 'private', 'alice', 0, 'private data', 19, 0, null);
  add.run('private-thread-message', 'g', 'private-thread', 'alice', 0, 'private thread data', 19, 0, null);
  add.run('other-guild', 'other', 'public', 'alice', 0, 'other guild data', 19, 0, null);

  const law = createArchiveLaw();
  await law.onReconcile?.({ host: { storage } });
  const stream = law.api.streamPublicMemory;
  assert.equal(typeof stream, 'function');
  const messages = [...stream('g', { sinceMs: 10, untilMs: 20 })];
  assert.deepEqual(messages.map((message) => message.id), ['a', 'z', 'reply', 'thread', 'upper-bound']);
  assert.equal(messages.find((message) => message.id === 'z')?.content, 'はい');
  assert.equal(messages.find((message) => message.id === 'reply')?.replyToMessageId, 'a');
  assert.ok(messages.every((message) => message.guildId === 'g'));
  for (const id of ['before', 'after', 'blank', 'bot', 'unknown-bot', 'deleted', 'court-message', 'court-thread-message', 'private-message', 'private-thread-message', 'other-guild']) {
    assert.ok(!messages.some((message) => message.id === id), `unexpected archive message ${id}`);
  }

  const selected = ['z', 'a', 'reply', 'thread', 'deleted', 'court-message', 'court-thread-message',
    'private-message', 'private-thread-message', 'other-guild', 'after', 'bot', 'unknown-bot'];
  const readSelected = () => law.api.getAssessmentOriginals('g', 'alice', selected, 20);
  assert.deepEqual(readSelected().map(m => m.id), ['z', 'reply', 'thread']);
  db.prepare("UPDATE messages SET edited_at=21 WHERE message_id='reply'").run();
  assert.deepEqual(readSelected().map(m => m.id), ['z', 'thread'], 'edits after assessment are withheld');
  assert.deepEqual(law.api.getAssessmentOriginals('g', 'bob', selected, 20).map(m => m.id), ['a']);
  assert.deepEqual(law.api.getAssessmentOriginals('g', 'alice', [], 20), []);

  // Current ACL state is checked for each new stream, rather than cached with the SQL schema.
  db.prepare("UPDATE channels SET is_private = 1 WHERE channel_id = 'public'").run();
  assert.deepEqual([...stream('g', { sinceMs: 10, untilMs: 20 })], []);

  assert.deepEqual(readSelected(), [], 'changes to the parent channel also hide the thread');
  const unavailable = createArchiveLaw();
  await unavailable.onReconcile?.({ host: { storage: { getArchiveDb: () => { throw new Error('archive unavailable'); } } } });
  assert.throws(() => [...unavailable.api.streamPublicMemory('g', { sinceMs: 0, untilMs: 100 })], /unavailable/);

  const badStorage = new PolityStorage({ polityDbPath: ':memory:', databaseDbPath: ':memory:', archiveDbPath: ':memory:' });
  try {
    const badDb = badStorage.getArchiveDb();
    badDb.exec(`CREATE TABLE messages (message_id TEXT, guild_id TEXT, channel_id TEXT, author_id TEXT, content TEXT, created_at INTEGER, deleted INTEGER);
                CREATE TABLE channels (channel_id TEXT, guild_id TEXT, parent_id TEXT, name TEXT, is_thread INTEGER, is_private INTEGER);`);
    badStorage.getArchiveDb = () => badDb;
    const badLaw = createArchiveLaw();
    await badLaw.onReconcile?.({ host: { storage: badStorage } });
    assert.throws(() => [...badLaw.api.streamPublicMemory('g', { sinceMs: 0, untilMs: 100 })], /schema or ACL/);
  } finally {
    badStorage.close();
  }
} finally {
  storage.close();
}

console.log('[PASS] public memory streams ordered original human messages within bounds and fail closed on ACL/archive gaps');
