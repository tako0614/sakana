import './native-storage.mjs';
import assert from 'node:assert/strict';
import { PolityStorage } from '../host/physics/storage.ts';
import { createArchiveLaw } from '../laws/society/archive/index.ts';
import { readPublicMessageContext } from '../laws/shared/investigate-tools.ts';

const storage = new PolityStorage({ polityDbPath: ':memory:', databaseDbPath: ':memory:', archiveDbPath: ':memory:' });
try {
  const db = storage.getArchiveDb();
  db.exec(`
    CREATE TABLE channels (channel_id TEXT PRIMARY KEY, guild_id TEXT, parent_id TEXT, is_private INTEGER DEFAULT 0);
    CREATE TABLE messages (
      message_id TEXT PRIMARY KEY, guild_id TEXT NOT NULL, channel_id TEXT NOT NULL,
      author_id TEXT NOT NULL, is_bot INTEGER DEFAULT 0, content TEXT NOT NULL,
      created_at INTEGER NOT NULL, edited_at INTEGER, deleted INTEGER DEFAULT 0, reply_to TEXT
    );
  `);
  // The production archive opens a readonly handle. Point this fixture's reader at its isolated
  // in-memory database so the test does not create or read any on-disk database.
  storage.getArchiveDb = () => db;
  db.prepare('INSERT INTO channels (channel_id, guild_id, is_private) VALUES (?, ?, ?)').run('public', 'g', 0);
  db.prepare('INSERT INTO channels (channel_id, guild_id, is_private) VALUES (?, ?, ?)').run('secret', 'g', 1);
  const insert = db.prepare(`INSERT INTO messages
    (message_id, guild_id, channel_id, author_id, content, created_at, deleted, reply_to)
    VALUES (?, 'g', ?, ?, ?, ?, ?, ?)`);
  const old = 1_700_000_000_000;
  insert.run('parent', 'public', 'u1', 'parent context', old, 0, null);
  insert.run('before', 'public', 'u2', 'before anchor', old + 1, 0, null);
  insert.run('anchor', 'public', 'u1', 'the evidence anchor', old + 2, 0, 'parent');
  insert.run('after', 'public', 'u3', 'after anchor', old + 3, 0, null);
  insert.run('private-anchor', 'secret', 'u4', 'private evidence', old + 2, 0, null);
  insert.run('deleted-anchor', 'public', 'u5', 'deleted evidence', old + 2, 1, null);
  insert.run('secret-parent', 'secret', 'u8', 'private reply parent', old + 4, 0, null);
  insert.run('public-reply', 'public', 'u9', 'public reply to inaccessible parent', old + 5, 0, 'secret-parent');
  for (let i = 0; i < 405; i += 1) insert.run(`new-${String(i).padStart(3, '0')}`, 'public', 'u6', `new message ${i}`, old + 10_000 + i, 0, null);

  const law = createArchiveLaw();
  await law.onReconcile?.({ host: { storage } });
  const api = law.api;
  assert.ok(api.getPublicMessagesAround);
  const context = api.getPublicMessagesAround('g', 'anchor', { before: 1, after: 1, includeReplyParent: true });
  assert.deepEqual(context.map((message) => message.id), ['parent', 'before', 'anchor', 'after']);
  assert.equal(context.find((message) => message.id === 'anchor')?.replyToMessageId, 'parent');
  assert.deepEqual(api.getPublicMessagesAround('g', 'private-anchor'), []);
  assert.deepEqual(api.getPublicMessagesAround('g', 'deleted-anchor'), []);
  assert.deepEqual(api.getPublicMessagesAround('g', 'does-not-exist'), []);
  const crossChannelReply = api.getPublicMessagesAround('g', 'public-reply', { before: 0, after: 0, includeReplyParent: true });
  assert.deepEqual(crossChannelReply.map((message) => message.id), ['public-reply']);

  const helperContext = {
    services: { get: () => api },
    now: () => old + 50 * 24 * 60 * 60_000,
  };
  const read = readPublicMessageContext(helperContext, 'g', { messageId: 'anchor', limit: 4 });
  assert.deepEqual(read.map((message) => message.id), ['parent', 'before', 'anchor', 'after']);
  assert.equal(read.find((message) => message.id === 'anchor')?.replyToMessageId, 'parent');
  assert.deepEqual(readPublicMessageContext(helperContext, 'g', { messageId: 'does-not-exist' }), []);

  insert.run('tie-a', 'public', 'u7', 'tie a', old + 100_000, 0, null);
  insert.run('tie-b', 'public', 'u7', 'tie b', old + 100_000, 0, null);
  insert.run('tie-c', 'public', 'u7', 'tie c', old + 100_000, 0, null);
  const page1 = api.getPublicMessagesAfter('g', { sinceMs: old + 100_000, limit: 2, excludeBots: false });
  assert.deepEqual(page1.map((message) => message.id), ['tie-a', 'tie-b']);
  const page2 = api.getPublicMessagesAfter('g', { sinceMs: old + 100_000, afterId: 'tie-b', limit: 2, excludeBots: false });
  assert.deepEqual(page2.map((message) => message.id), ['tie-c']);
  for (let i = 0; i < 1001; ++i) {
    insert.run('extra-' + i, 'public', 'member-' + i, 'ordinary message', old + 200_000, 0, null);
  }
  const authors = api.listActivePublicAuthors('g', { sinceMs: old + 200_000, minMessages: 1, maxAuthors: 'all' });
  assert.equal(authors.length, 1001);
} finally {
  storage.close();
}

console.log('[PASS] archive evidence anchor, public ACL, reply parent and stable chronological paging');
