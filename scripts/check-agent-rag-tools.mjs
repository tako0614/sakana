import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { ChannelType } from 'discord.js';

const directory = mkdtempSync(join(process.env.TMPDIR ?? '/root/dev/tmp', 'sakana-rag-tools-'));
const guildId = '111111111111111111';
const articlePath = join(directory, 'articles.sqlite');
Object.assign(process.env, {
  DATABASE_PATH: join(directory, 'main.sqlite'), ARCHIVE_DB_PATH: join(directory, 'archive.sqlite'),
  MEMORY_DB_PATH: join(directory, 'memory.sqlite'), MEMORY_ARTICLE_TREE_DB_PATH: articlePath,
  MEMORY_ARTICLE_TREE_GUILD_ID: guildId, AGENT_RAG_ENABLED: '0', AGENT_BROWSER: '0', SEMANTIC_SEARCH: '0'
});

const { db: archive } = await import('../laws/society/archive/lib/db.js');
const { ArticleTree } = await import('../laws/society/memory-wiki/lib/article-tree/store.js');
const { db: ragDb, setAgentRagEnabled } = await import('../laws/society/vex-bot/agent/rag.js');
const { buildToolset } = await import('../laws/society/vex-bot/agent/tools.js');
const { savePublicChannels } = await import('../laws/society/memory-wiki/lib/store.js');
const { RefTable } = await import('../laws/society/vex-bot/agent/format.js');

try {
  const guild = { id: guildId, roles: { everyone: { id: 'everyone' } }, members: { me: { id: 'bot' }, cache: new Map() },
    channels: { cache: new Map() } };
  const allowed = { id: '222222222222222221', name: 'allowed', type: ChannelType.GuildText,
    isThread: () => false, permissionsFor: () => ({ has: () => true }) };
  const denied = { id: '222222222222222222', name: 'denied', type: ChannelType.GuildText,
    isThread: () => false, permissionsFor: ({ id }) => ({ has: () => id !== 'everyone' && id !== 'bot' }) };
  guild.channels.cache.set(allowed.id, allowed);
  guild.channels.cache.set(denied.id, denied);
  savePublicChannels(guildId, [allowed.id, denied.id]);
  const member = { id: 'user', displayName: 'User' };
  guild.members.cache.set(member.id, member);
  const ctx = () => ({ guild, channel: allowed, member, me: guild.members.me,
    channelScope: { mode: 'all', ids: [] }, viewer: { id: 'user' }, refs: new RefTable(), browserFull: false, canAttach: false });

  archive.prepare(`INSERT INTO guild_index_state (guild_id, status) VALUES (?, 'complete')`).run(guildId);
  const insert = archive.prepare(`INSERT INTO messages (message_id,guild_id,channel_id,author_id,author_name,created_at,content)
    VALUES (?,?,?,?,?,?,?)`);
  insert.run('333333333333333331', guildId, allowed.id, 'user', 'User', Date.now(), 'rawlog searchable needle');
  insert.run('333333333333333332', guildId, denied.id, 'user', 'User', Date.now(), 'private needle');
  const observed = [
    { id: '333333333333333331', channelId: allowed.id, authorId: 'user', authorName: 'User', createdAt: Date.now(), editedAt: null, content: 'rawlog searchable needle' },
    { id: '333333333333333332', channelId: denied.id, authorId: 'user', authorName: 'User', createdAt: Date.now(), editedAt: null, content: 'private needle' }
  ];
  const articleDb = new Database(articlePath);
  try {
    new ArticleTree(articleDb).publish('rag-check', { pages: [
      { path: 'allowed', title: 'Allowed memory title', summary: '', aliases: [], paragraphs: [{ text: 'Allowed article recall content', sourceIds: [observed[0].id] }] },
      { path: 'denied', title: 'Denied memory title', summary: '', aliases: [], paragraphs: [{ text: 'Private article recall content', sourceIds: [observed[1].id] }] }
    ], skipped: [] }, new Map(observed.map(row => [row.id, row])), observed.map(row => ({ id: row.id, sources: [row] }))); 
  } finally { articleDb.close(); }

  // Configured article database stays inert while RAG is OFF; archive retrieval remains usable.
  const off = await buildToolset(ctx());
  assert.equal(off.ragState.enabled, false);
  assert.equal(off.memoryAvailable, false);
  assert.equal(off.semanticAvailable, false);
  assert.equal(off.definitions.some(item => item.function.name === 'memory'), false);
  assert.equal(off.definitions.some(item => item.function.name === 'search'
    && item.function.parameters.properties.mode?.enum?.includes('meaning')), false);
  assert.match(await off.call('search', { query: 'needle', source: 'archive' }), /rawlog searchable needle/);
  assert.doesNotMatch(await off.call('search', { query: 'needle', source: 'archive' }), /private needle/);
  assert.throws(() => off.restore({ refs: [], article: null }), { code: 'AGENT_CONTEXT_INVALIDATED' });

  // ON exposes article recall while preserving its source channel ACL.
  setAgentRagEnabled(guildId, true, 'check');
  const on = await buildToolset(ctx());
  assert.equal(on.ragState.enabled, true);
  assert.equal(on.memoryAvailable, true);
  assert.ok(on.definitions.some(item => item.function.name === 'memory'));
  assert.match(await on.call('memory', { path: 'allowed' }), /Allowed article recall content/);
  assert.equal(await on.call('memory', { path: 'denied' }), 'そのWikiページは読めません。');
  const checkpoint = on.checkpoint();
  const stateOn = on.ragState;

  // Both OFF and a subsequent ON invalidate a run/checkpoint from the earlier ON revision.
  setAgentRagEnabled(guildId, false, 'check');
  assert.throws(() => on.assertCurrent(), { code: 'AGENT_CONTEXT_INVALIDATED' });
  const offAgain = await buildToolset(ctx());
  assert.throws(() => offAgain.restore(checkpoint), { code: 'AGENT_CONTEXT_INVALIDATED' });
  assert.equal(offAgain.memoryAvailable, false);
  setAgentRagEnabled(guildId, true, 'check');
  const onAgain = await buildToolset(ctx());
  assert.notEqual(onAgain.ragState.revision, stateOn.revision);
  assert.throws(() => onAgain.restore(checkpoint), { code: 'AGENT_CONTEXT_INVALIDATED' });

  const otherGuild = '111111111111111112';
  const isolated = await buildToolset({ ...ctx(), guild: { ...guild, id: otherGuild } });
  assert.equal(isolated.ragState.enabled, false);
  console.log('agent RAG tool gating ok');
} finally {
  try { ragDb.exec('DROP TABLE IF EXISTS agent_rag_settings'); } catch {}
  rmSync(directory, { recursive: true, force: true });
}
