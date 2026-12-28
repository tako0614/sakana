import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';

const root = tmpdir();
const directory = mkdtempSync(join(root, 'sakana-rehearse-public-memory-'));
assert.equal(resolve(directory).startsWith(resolve(root) + '/'), true, 'SQLite fixture stays within the test runner scratch directory');
const archivePath = join(directory, 'archive.sqlite');
const polityPath = join(directory, 'polity.sqlite');
const asOfMs = Date.UTC(2026, 11, 28, 5, 0, 0);
const cutoffWindowMs = 30 * 24 * 60 * 60 * 1000;
const guildId = 'fixture-guild';
const publicChannelIds = ['fixture-public'];
const activeMemberIds = new Set(['u-keep', 'u-stop', 'u-expired', 'u-deleted', 'u-edited', 'u-private', 'u-bot', 'u-other-guild']);

function digest(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function makeArchive() {
  const db = new Database(archivePath);
  db.exec(`
    CREATE TABLE channels (
      channel_id TEXT PRIMARY KEY, guild_id TEXT NOT NULL, parent_id TEXT,
      is_private INTEGER NOT NULL DEFAULT 0, is_thread INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE messages (
      message_id TEXT PRIMARY KEY, guild_id TEXT NOT NULL, channel_id TEXT NOT NULL,
      author_id TEXT NOT NULL, is_bot INTEGER NOT NULL DEFAULT 0, content TEXT NOT NULL,
      created_at INTEGER NOT NULL, edited_at INTEGER, deleted INTEGER NOT NULL DEFAULT 0, reply_to TEXT
    );
  `);
  db.prepare('INSERT INTO channels (channel_id,guild_id,is_private,is_thread) VALUES (?,?,?,0)').run('fixture-public', guildId, 0);
  db.prepare('INSERT INTO channels (channel_id,guild_id,is_private,is_thread) VALUES (?,?,?,0)').run('fixture-private', guildId, 1);
  db.prepare('INSERT INTO channels (channel_id,guild_id,is_private,is_thread) VALUES (?,?,?,0)').run('fixture-other-guild', 'another-guild', 0);
  const insert = db.prepare(`INSERT INTO messages
    (message_id,guild_id,channel_id,author_id,is_bot,content,created_at,edited_at,deleted,reply_to)
    VALUES (?,?,?,?,?,?,?,?,?,?)`);
  const created = asOfMs - 2 * 24 * 60 * 60 * 1000;
  const sizes = [1800, 2100, 1700, 2500, 1000, 2600, 1200, 2800, 1600];
  sizes.forEach((size, index) => {
    const body = `KEEP_${index}_` + '日'.repeat(size - 9);
    insert.run(`public-keep-${index}`, guildId, 'fixture-public', 'u-keep', 0, body, created + index, null, 0, null);
  });
  const one = (id, guild, channel, author, content, time = created) =>
    insert.run(id, guild, channel, author, 0, content, time, null, 0, null);
  one('private-only-post', guildId, 'fixture-private', 'u-private', 'PRIVATE_MARKER');
  one('other-guild-post', 'another-guild', 'fixture-other-guild', 'u-other-guild', 'OTHER_GUILD_MARKER');
  insert.run('bot-post', guildId, 'fixture-public', 'u-bot', 1, 'BOT_MARKER', created, null, 0, null);
  insert.run('deleted-post', guildId, 'fixture-public', 'u-deleted', 0, 'DELETED_MARKER', created, null, 1, null);
  insert.run('edited-after-cutoff', guildId, 'fixture-public', 'u-edited', 0, 'LATE_EDIT_MARKER', created, asOfMs + 1, 0, null);
  one('old-expired-post', guildId, 'fixture-public', 'u-expired', 'EXPIRED_MARKER', asOfMs - cutoffWindowMs - 1);
  one('left-member-post', guildId, 'fixture-public', 'u-left', 'LEFT_MEMBER_MARKER');
  return db;
}

function makePolity() {
  const db = new Database(polityPath);
  db.exec(`CREATE TABLE citizen_contexts (
    guild_id TEXT NOT NULL, user_id TEXT NOT NULL, deleted_at_ms INTEGER,
    auto_update_enabled INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (guild_id,user_id)
  );`);
  db.prepare('INSERT INTO citizen_contexts (guild_id,user_id,deleted_at_ms,auto_update_enabled) VALUES (?,?,NULL,0)')
    .run(guildId, 'u-stop');
  return db;
}

let archiveDb, polityDb;
const oldFetch = globalThis.fetch;
let fetchCalls = 0;
try {
  archiveDb = makeArchive();
  polityDb = makePolity();
  archiveDb.close(); archiveDb = undefined;
  polityDb.close(); polityDb = undefined;
  const archiveBefore = digest(archivePath), polityBefore = digest(polityPath);
  globalThis.fetch = async () => { fetchCalls++; throw new Error('network must remain unused'); };
  const { rehearsePublicMemory } = await import('../scripts/rehearse-public-memory.mjs');
  const report = await rehearsePublicMemory({ archivePath, polityPath, guildId,
    currentMemberIds: activeMemberIds, publicChannelIds, asOfMs });

  assert.equal(report.eligible, 1, 'private, other-guild, bot, stopped, deleted, edited, expired and departed authors are excluded');
  assert.equal(report.eligibleHistory, 9, 'only the nine current public unedited originals from the active resident remain');
  assert.ok(report.selected > 1 && report.selectedChars > 12_000, 'a long, uneven history is exercised');
  assert.equal(report.initialView, report.selected, 'the first model request contains every selected original');
  assert.equal(report.asOfMs, asOfMs);

  const publicReport = JSON.stringify(report);
  for (const marker of ['u-keep', 'u-stop', 'u-expired', 'u-deleted', 'u-edited', 'u-private', 'u-bot',
    'u-other-guild', 'u-left', 'public-keep-', 'private-only-post', 'other-guild-post', 'bot-post', 'deleted-post',
    'edited-after-cutoff', 'old-expired-post', 'left-member-post', 'PRIVATE_MARKER', 'OTHER_GUILD_MARKER', 'BOT_MARKER',
    'DELETED_MARKER', 'LATE_EDIT_MARKER', 'EXPIRED_MARKER', 'LEFT_MEMBER_MARKER', 'approvalPct', 'scoreTenths']) {
    assert.equal(publicReport.includes(marker), false, `aggregate output must not contain ${marker}`);
  }
  assert.equal(fetchCalls, 0, 'rehearsal is offline and performs no network request');
  assert.equal(digest(archivePath), archiveBefore, 'read-only rehearsal leaves archive bytes unchanged');
  assert.equal(digest(polityPath), polityBefore, 'read-only rehearsal leaves participation bytes unchanged');
  console.log('[PASS] read-only, offline public-memory rehearsal filters ineligible evidence and checks the full first request');
} finally {
  if (archiveDb?.open) archiveDb.close();
  if (polityDb?.open) polityDb.close();
  globalThis.fetch = oldFetch;
  rmSync(directory, { recursive: true, force: true });
}
