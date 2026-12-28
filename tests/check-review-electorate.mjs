import './native-storage.mjs';
import assert from 'node:assert/strict';
import { ChannelType, PermissionFlagsBits as P } from 'discord.js';
import { INITIAL_CONSTITUTION } from '../constitution/charter.ts';
import { runFinalProposalBallot } from '../laws/democracy/ballot.ts';
import { setParticipation } from '../laws/democracy/store.ts';
import { PolityStorage } from '../host/physics/storage.ts';
import { fetchElectorate } from '../host/watchdog/electorate.ts';
import { createReviewArchive } from '../host/watchdog/review-archive.ts';

process.env.POLITY_COURT_CHANNEL_ID = 'court';
process.env.POLITY_INTERNAL_CHANNEL_ID = 'internal';
const perm = (value) => String(value);
const guild = '100', bot = '999';
const base = P.ViewChannel | P.ReadMessageHistory;
const overwrite = (id, type, allow = 0n, deny = 0n) => ({ id, type, allow: perm(allow), deny: perm(deny) });
const ch = (id, type = ChannelType.GuildText, parent_id = null, permission_overwrites = []) =>
  ({ id, type, parent_id, permission_overwrites });
const channels = [
  ch('public'),
  ch('court'),
  ch('internal'),
  ch('private', ChannelType.GuildText, null, [overwrite(guild, 0, 0n, P.ViewChannel)]),
  ch('category', ChannelType.GuildCategory, null, [overwrite(guild, 0, 0n, P.ViewChannel)]),
  ch('under-private', ChannelType.GuildText, 'category'),
  ch('unsynced', ChannelType.GuildText, 'category', [overwrite(guild, 0, P.ViewChannel)]),
  ch('unsynced-forum', ChannelType.GuildForum, 'category', [overwrite(guild, 0, P.SendMessages)]),
  ch('not-readable', ChannelType.GuildText, 'category', [overwrite(guild, 0, P.ViewChannel, P.ReadMessageHistory)]),
  ch('member-only', ChannelType.GuildText, 'category', [overwrite('bot-role', 0, P.ViewChannel)]),
  ch('bot-denied', ChannelType.GuildText, null, [overwrite(guild, 0, 0n, P.ViewChannel), overwrite('bot-role', 0, P.ViewChannel)]),
  ch('bot-allowed', ChannelType.GuildText, null, [overwrite('bot-role', 0, P.ViewChannel)]),
];
const replies = {
  '/users/@me': { id: bot, bot: true },
  '/guilds/100/roles': [
    { id: guild, permissions: perm(base) },
    { id: 'bot-role', permissions: perm(0n) },
  ],
  '/guilds/100/members/999': { user: { id: bot, bot: true }, roles: ['bot-role'] },
  '/guilds/100/channels': channels,
  '/guilds/100/threads/active': { threads: [
    ch('thread', ChannelType.PublicThread, 'public'),
    ch('unsynced-thread', ChannelType.PublicThread, 'unsynced-forum'),
    ch('private-child', ChannelType.PrivateThread, 'unsynced'),
    ch('court-thread', ChannelType.PublicThread, 'court'),
    ch('private-thread', ChannelType.PrivateThread, 'public'),
  ] },
  '/channels/unsynced/threads/archived/public?limit=100': { has_more: false, threads: [] },
  '/channels/unsynced-forum/threads/archived/public?limit=100': { has_more: false, threads: [] },
  '/channels/bot-allowed/threads/archived/public?limit=100': { has_more: false, threads: [] },
  '/channels/public/threads/archived/public?limit=100': { has_more: true, threads: [
    { ...ch('archived-thread', ChannelType.PublicThread, 'public'), thread_metadata: { archive_timestamp: '2026-01-01T00:00:00Z' } },
  ] },
  '/channels/public/threads/archived/public?limit=100&before=2026-01-01T00%3A00%3A00Z': {
    has_more: false, threads: [ch('older-thread', ChannelType.PublicThread, 'public')],
  },
  '/guilds/100/members?limit=1000&after=0': [
    { user: { id: '101' }, roles: [] },
    { user: { id: '102', bot: true }, roles: [] },
    { user: { id: '103', bot: false }, roles: [] },
  ],
};
const read = async route => {
  if (!(route in replies)) throw Error('Unexpected REST route ' + route);
  return replies[route];
};
const electorate = await fetchElectorate(guild, 'unused', read);
assert.deepEqual(electorate.memberIds, ['101', '103']);
assert.deepEqual(electorate.publicChannelIds, ['archived-thread', 'bot-allowed', 'older-thread', 'public', 'thread', 'unsynced', 'unsynced-forum', 'unsynced-thread']);
await assert.rejects(fetchElectorate(guild, 'unused', async route =>
  route === '/guilds/100/threads/active' ? null : read(route)), /thread source unavailable/);
await assert.rejects(fetchElectorate(guild, 'unused', async route =>
  route === '/guilds/100/members?limit=1000&after=0' ? null : read(route)), /member page unavailable/);
await assert.rejects(fetchElectorate(guild, 'unused', async route =>
  route.includes('before=') ? { has_more: true, threads: [] } : read(route)), /thread cursor unavailable/);
const firstPage = Array.from({ length: 1000 }, (_, index) =>
  ({ user: { id: String(index + 1), bot: index === 4 }, roles: [] }));
const paged = await fetchElectorate(guild, 'unused', async route => {
  if (route === '/guilds/100/members?limit=1000&after=0') return firstPage;
  if (route === '/guilds/100/members?limit=1000&after=1000') return [{ user: { id: '1001' }, roles: [] }];
  return read(route);
});
assert.equal(paged.memberIds.length, 1000);
assert.equal(paged.memberIds[0], '1');
assert.equal(paged.memberIds.at(-1), '1001');
assert.ok(!paged.memberIds.includes('5'));
await assert.rejects(fetchElectorate(guild, 'unused', async route =>
  route === '/guilds/100/roles' ? [{ id: guild, permissions: 'invalid' }] : read(route)), /permission data unavailable/);

const storage = new PolityStorage({ polityDbPath: ':memory:', databaseDbPath: ':memory:', archiveDbPath: ':memory:' });
try {
  const db = storage.getArchiveDb();
  db.exec("CREATE TABLE channels (channel_id TEXT PRIMARY KEY, guild_id TEXT, parent_id TEXT, is_thread INTEGER, is_private INTEGER);" +
    "CREATE TABLE messages (message_id TEXT PRIMARY KEY, guild_id TEXT, channel_id TEXT, author_id TEXT, is_bot INTEGER, content TEXT, created_at INTEGER, deleted INTEGER, reply_to TEXT);");
  storage.getArchiveDb = () => db;
  const addChannel = db.prepare('INSERT INTO channels VALUES (?,?,?,?,?)');
  for (const [id, parent, thread, priv] of [
    ['public', null, 0, 0], ['thread', 'public', 1, 0], ['archived-thread', 'public', 1, 0], ['stale-thread', 'public', 1, 0],
    ['court', null, 0, 0], ['court-thread', 'court', 1, 0],
    ['internal', null, 0, 0], ['private', null, 0, 1], ['private-thread', 'public', 1, 1],
  ]) addChannel.run(id, guild, parent, thread, priv);
  const addMessage = db.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?,?,?,?)');
  let time = 1;
  for (const [id, channelId, body, author = '101', isBot = 0, deleted = 0, reply = null] of [
    ['p', 'public', 'public text'], ['r', 'public', 'reply', '103', 0, 0, 'p'],
    ['t', 'thread', 'thread text'], ['a', 'archived-thread', 'archived text'],
    ['stale', 'stale-thread', 'was public once'], ['c', 'court', 'court text'], ['ct', 'court-thread', 'court thread text'],
    ['i', 'internal', 'internal text'], ['v', 'private', 'private text'],
    ['pt', 'private-thread', 'private thread text'], ['b', 'public', 'bot text', '102', 1],
    ['d', 'public', 'deleted text', '101', 0, 1],
  ]) addMessage.run(id, guild, channelId, author, isBot, body, time++, deleted, reply);
  const archive = createReviewArchive(storage, guild, electorate.publicChannelIds);
  assert.deepEqual([...archive.streamPublicMemory(guild, { sinceMs: 0, untilMs: 100 })].map(x => x.id), ['p','r','t','a']);
  assert.deepEqual(archive.getRecentPublicMessages(guild).map(x => x.id), ['p','r','t','a']);
  assert.deepEqual(archive.searchPublicMessages(guild, 'court'), []);
  assert.deepEqual(archive.getPublicMessagesAround(guild, 'r', { before: 0, after: 0, includeReplyParent: true }).map(x => x.id), ['p','r']);
  assert.deepEqual(archive.getPublicMessagesAround(guild, 'ct'), []);
  assert.deepEqual(archive.getPublicMessagesAfter(guild, { sinceMs: 0, afterId: 'r', limit: 100, excludeBots: true }).map(x => x.id), ['t','a']);
  assert.throws(() => archive.getRecentPublicMessages('other'), /guild mismatch/);
  db.prepare("UPDATE channels SET is_private=1 WHERE channel_id='public'").run();
  assert.deepEqual([...archive.streamPublicMemory(guild, { sinceMs: 0, untilMs: 100 })], []);

  // The roster is not the denominator. Only a recent public original qualifies
  // someone, after which their older originals can still inform the same reading.
  db.prepare("UPDATE channels SET is_private=0 WHERE channel_id='public'").run();
  db.exec('ALTER TABLE messages ADD COLUMN edited_at INTEGER');
  const now = 1_800_000_000_000;
  const cutoff = now - INITIAL_CONSTITUTION.activeCitizenWindowMs;
  const active = paged.memberIds.slice(-100);
  const add = db.prepare("INSERT INTO messages (message_id,guild_id,channel_id,author_id,is_bot,content,created_at,deleted) VALUES (?,?,'thread',?,0,?,?,0)");
  active.forEach((userId, i) => add.run('qualify-' + i, guild, userId, 'active-original-' + i, i ? now : cutoff));
  add.run('old-evidence', guild, active[0], 'earlier preference', cutoff - 1000);
  add.run('inactive', guild, '1', 'ineligible: dormant', cutoff - 1);
  add.run('opted-out', guild, '2', 'ineligible: opted out', now);
  setParticipation(storage, guild, '2', false, now);
  add.run('quote-only', guild, '3', '> ineligible: quote', now);
  add.run('future', guild, '4', 'ineligible: future', now + 1000);
  add.run('former', guild, '9999', 'ineligible: left', now);
  add.run('bot-author', guild, '5', 'ineligible: bot', now);
  add.run('private-only', guild, '6', 'ineligible: private', now);
  db.prepare("UPDATE messages SET channel_id='private' WHERE message_id='private-only'").run();
  add.run('deleted-only', guild, '7', 'ineligible: deleted', now);
  db.prepare("UPDATE messages SET deleted=1 WHERE message_id='deleted-only'").run();

  const requests = [];
  const assess = async (asOf, currentMemberIds = new Set(paged.memberIds)) => {
    const source = createReviewArchive(storage, guild, paged.publicChannelIds, asOf);
    const ctx = { now: () => asOf, log() {}, services: { get: name => name === 'society/archive' ? source : null },
      host: { discord: {}, canonicalAi: async req => {
        requests.push(req);
        if (req.role === 'ballot_impact_brief') return { text: JSON.stringify({
          impactBrief: '【変わること】通知をまとめる【対象・対象外】通常通知のみ【良い点】通知が減る【懸念・制約】確認が遅れる',
        }) };
        return { text: JSON.stringify({ reason: '以前の発言との比較', approvalPct: JSON.stringify(req.messages).includes('earlier preference') ? 100 : 50 }) };
      } } };
    return runFinalProposalBallot({ ctx, storage, guildId: guild, currentMemberIds,
      proposal: { proposalId: 'active-only', title: '', summary: '', diffText: '+ mergeNotices();', evaluationAtMs: asOf } });
  };
  const score = await assess(now);
  assert.equal(score.totalActiveCitizens, 100);
  assert.equal(score.evaluatedCitizens, 100);
  assert.deepEqual(score.entries.map(e => e.userId).sort(), [...active].sort());
  assert.equal(score.approvalRatePct, 50.5);
  assert.equal(score.decision, 'pass');
  assert.equal(requests.filter(r => r.role === 'citizen_slot_eval').length, 100);
  assert.equal(requests.length, 101, 'one impact brief plus one reading per active member');
  assert.doesNotMatch(JSON.stringify(requests), /ineligible:/);
  requests.length = 0;
  const expired = await assess(now + 1);
  assert.equal(expired.totalActiveCitizens, 99, 'the oldest qualifying post just left the window');
  assert.equal(expired.approvalRatePct, 50);
  assert.equal(expired.decision, 'reject');
  assert.doesNotMatch(JSON.stringify(requests), /earlier preference/);
  requests.length = 0;
  const empty = await assess(now, new Set(paged.memberIds.slice(0, -100)));
  assert.equal(empty.totalActiveCitizens, 0);
  assert.equal(empty.recommended, false);
  assert.equal(requests.length, 0, 'no active members means no paid ballot requests');
  console.log('[PASS] 1000 human members, 100 eligible readings, exact active-window boundary and zero idle calls');
} finally {
  storage.close();
}
console.log('[PASS] independent REST electorate and scoped review archive');
