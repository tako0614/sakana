import './native-storage.mjs';
import assert from 'node:assert/strict';
import { runRead, trimToConversation } from '../engines/vex-bot/agent/tools.ts';
import { db } from '../engines/archive/db.ts';
import { RefTable } from '../engines/vex-bot/agent/format.ts';
import { resolveAuthorFilter, resolveMemberId } from '../engines/vex-bot/agent/members.ts';

const msg = (id, createdAt) => ({ messageId: id, createdAt });
const timeline = [
  msg('old-1', 1_000), msg('old-2', 2_000), msg('old-3', 3_000),
  msg('target-1', 10_000_000), msg('target-2', 10_001_000), msg('target-3', 10_002_000),
  msg('latest-1', 20_000_000), msg('latest-2', 20_001_000), msg('latest-3', 20_002_000),
];

// Date anchors are synthetic IDs, so conversation expansion must use the requested timestamp.
const dateWindow = trimToConversation(timeline, '', 10_000_000);
assert.ok(dateWindow.messages.some((row) => row.messageId === 'target-1'));
assert.ok(!dateWindow.messages.some((row) => row.messageId === 'old-1'), 'date anchor should not center the first fetched conversation');

// No anchor means the newest messages in the fetched window are the target.
const latestWindow = trimToConversation(timeline, '');
assert.ok(latestWindow.messages.some((row) => row.messageId === 'latest-3'));
assert.ok(!latestWindow.messages.some((row) => row.messageId === 'old-1'), 'latest read should not center the oldest fetched message');

const cached = [
  { id: 'member-1', displayName: 'Tako Alpha', user: { username: 'tako-alpha', globalName: null } },
  { id: 'member-2', displayName: 'Tako Beta', user: { username: 'tako-beta', globalName: null } },
];
const context = { guild: { members: { cache: { values: () => cached.values() }, search: async () => ({ values: () => [] }) } }, channelScope: { mode: 'all', ids: [] } };
assert.equal(await resolveMemberId(context, 'Tako Alpha'), 'member-1', 'unique exact names remain resolvable');
assert.equal(await resolveMemberId(context, 'Tako'), null, 'ambiguous partial names must not silently select the first member');
await assert.rejects(resolveAuthorFilter(context, 'Tako'), /特定できません/);
assert.equal(await resolveMemberId(context, '<@12345678912345678> <@12345678912345679>'), null);
const another = { ...cached[0], id: 'member-3' };
const partialCache = { guild: { memberCount: 3, members: {
  cache: new Map([[cached[0].id, cached[0]]]), search: async () => new Map([[another.id, another]]),
} }, channelScope: context.channelScope };
assert.equal(await resolveMemberId(partialCache, 'Tako Alpha'), null);
await assert.rejects(resolveAuthorFilter(partialCache, 'Tako Alpha'), /特定できません/);
// Reply reading must explicitly expose the cap when a branch has more replies than fit.
db.prepare(`INSERT INTO channels (channel_id, guild_id, name, is_thread, is_private) VALUES ('pub', 'g', 'pub', 0, 0)`).run();
const insert = db.prepare(`INSERT INTO messages (message_id, guild_id, channel_id, author_id, author_name, content, created_at, reply_to) VALUES (?, 'g', 'pub', ?, ?, ?, ?, ?)`);
insert.run('root', 'u0', 'root author', 'root message', 1_000, null);
for (let i = 0; i < 8; i++) insert.run(`reply-${i}`, `u${i + 1}`, `reply ${i}`, `reply body ${i}`, 2_000 + i, 'root');
const refs = new RefTable();
refs.add({ guildId: 'g', channelId: 'pub', messageId: 'root', authorId: 'u0', authorName: 'root author', content: 'root message', createdAt: 1_000 });
const readContext = {
  guild: { id: 'g', channels: { cache: { get: () => null } }, members: { cache: { get: () => null } } },
  channel: { id: 'pub', name: 'pub' }, client: { user: { id: 'bot' } }, refs,
  channelScope: { mode: 'all', ids: [] }
};
const replyOutput = await runRead(readContext, { at: '1', direction: 'replies', limit: 5 });
assert.match(replyOutput, /省略/u, 'reply cap must be disclosed when later replies were not returned');
const complete = await runRead(readContext, { at: '1', direction: 'replies', limit: 9 });
assert.doesNotMatch(complete, /一部省略/);
const absent = { guild: { id: 'g', members: { cache: new Map(), search: async () => new Map() } }, channelScope: { mode: 'include', ids: ['pub'] } };
insert.run('old-person', 'first', '同じ名前', 'old', 3000, null);
for (let i = 0; i < 55; i++) insert.run('recent-' + i, 'second', '同じ名前', 'recent', 4000 + i, null);
await assert.rejects(resolveAuthorFilter(absent, '同じ名前'), /特定できません/);
db.prepare("UPDATE messages SET deleted=1 WHERE message_id='old-person'").run();
assert.equal(await resolveMemberId(absent, '同じ名前'), 'second');
console.log('[PASS] synthetic temporal expansion, ambiguous author refusal, and reply truncation disclosure');
