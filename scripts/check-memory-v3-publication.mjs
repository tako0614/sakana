import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'sakana-v3-publication-'));
process.env.ARCHIVE_DB_PATH = join(dir, 'archive.sqlite');
process.env.MEMORY_DB_PATH = join(dir, 'memory.sqlite');
const guild = '1255999999999999911';
const channel = '910000000000000011';
const id = '1360000000000000011';
const at = Date.UTC(2026, 0, 1);
try {
  const { db: archive } = await import('../laws/society/archive/lib/db.js');
  const { memoryDb, savePublicChannels, setState } = await import('../laws/society/memory-wiki/lib/store.js');
  const { initializeV3, invalidateV3Source, restoreV3Source, publishV3 } = await import('../laws/society/memory-wiki/lib/v3/store.js');
  const { v3ReadScope } = await import('../laws/society/memory-wiki/lib/v3/scope.js');
  const { runMemoryTool } = await import('../laws/society/memory-wiki/lib/tool.js');
  const { viewFor } = await import('../laws/society/memory-wiki/lib/explore.js');
  const { buildSnapshot, syncSite } = await import('./memory-site-sync.ts');
  const { createD1 } = await import('../worker/test/d1-shim.ts');
  const { handleIngest } = await import('../worker/src/wiki/ingest.ts');
  const { handleWiki, defaultDeps } = await import('../worker/src/wiki/router.ts');

  archive.prepare('INSERT INTO channels (channel_id, guild_id, name) VALUES (?, ?, ?)').run(channel, guild, '一般');
  archive.prepare(`INSERT INTO messages (message_id, guild_id, channel_id, author_id, author_name, content, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, guild, channel, 'user1', 'あお', '青い橋を作る', at);
  const evidence = { message_id: id, channel_id: channel, author_id: 'user1', created_at: at, edited_at: null, content: '青い橋を作る' };
  initializeV3(guild);
  savePublicChannels(guild, [channel]);
  setState(`site-public-channels:${guild}`, { at: Date.now(), channelIds: [channel] });
  publishV3({
    guildId: guild, jobId: 'source', window: { channelId: channel, fromId: id, toId: id, fromMs: at, toMs: at },
    raw: {
      events: [{ key: 'bridge', kind: '企画', title: '青い橋', summary: '橋を作る', sourceIds: [id] }],
      claims: [{ text: '青い橋を作る', modality: 'plain', sourceIds: [id], articlePath: 'projects/橋', eventKey: 'bridge' }],
      articles: [{ path: 'projects/橋', summary: '橋の計画', aliases: [], paragraphs: [{ text: '青い橋を作る。', sourceIds: [id] }] }]
    }, evidence: new Map([[id, evidence]])
  });
  const scope = v3ReadScope(archive, guild, [channel]);
  assert.equal(scope.allowPage('projects/橋'), true);
  assert.match(runMemoryTool({ guildId: guild, ...scope }, { path: 'projects/橋' }), /段落の原文: ¶1/);
  const initial = buildSnapshot(memoryDb(), archive, guild);
  assert.equal(initial.v3, true);
  assert.equal(initial.episodes.length, 1);
  assert.equal(initial.nodes.some((node) => node.path === 'projects/橋'), true);
  assert.deepEqual(initial.nodes.find((node) => node.path === 'projects/橋').sourceLinks[0].sources, [{ messageId: id, channelId: channel }]);
  const articleId = initial.nodes.find((node) => node.path === 'projects/橋').id;
  assert.match(viewFor(guild, `n:${articleId}`, { canQuote: () => true }).embeds[0].data.description, /青い橋を作る/);
  setState(`site-public-channels:${guild}`, { at: Date.now(), channelIds: [] });
  assert.equal(buildSnapshot(memoryDb(), archive, guild).episodes.length, 0, 'site policy change withdraws V3 events');
  assert.equal(buildSnapshot(memoryDb(), archive, guild).nodes.some((node) => node.path === 'projects/橋'), false);
  setState(`site-public-channels:${guild}`, { at: Date.now(), channelIds: [channel] });

  const d1 = createD1();
  const env = { LAWS: d1, GOVERNANCE_LAW_API_TOKEN: 'test', MEMORY_GUILD_IDS: guild, MEMORY_ACCESS: 'public' };
  const fetchImpl = (input, init) => handleIngest(new Request(input, init), env, Date.now());
  const options = { url: 'https://site.test', token: 'test', guildId: guild, fetchImpl };
  const articleUrl = `https://site.test/${guild}/wiki/projects/%E6%A9%8B`;
  await syncSite(initial, options);
  const page = await handleWiki(new Request(articleUrl), env);
  assert.equal(page.status, 200);
  const pageText = await page.text();
  assert.match(pageText, /段落の原文/);
  assert.ok(pageText.includes(`https://discord.com/channels/${guild}/${channel}/${id}`), 'paragraph points to the exact original');
  const obsoleteFormat = structuredClone(initial);
  delete obsoleteFormat.v3;
  obsoleteFormat.nodes.find((node) => node.path === 'projects/橋').contentHash = 'old-format';
  await assert.rejects(syncSite(obsoleteFormat, options), /409/, 'old serialized format cannot mutate a V3 site');
  const stale = await handleWiki(new Request(articleUrl), env, { ...defaultDeps, now: () => Date.now() + 46 * 60_000 });
  assert.equal(stale.status, 404, 'V3 site publication expires without revalidation');
  const interrupted = structuredClone(initial);
  const article = interrupted.nodes.find((node) => node.path === 'projects/橋');
  article.summary = '更新途中';
  article.contentHash = 'interrupted';
  await assert.rejects(syncSite(interrupted, { ...options, fetchImpl: async (input, init) => {
    if (new URL(input).pathname === '/v1/memory/batch') return new Response('offline', { status: 503 });
    return fetchImpl(input, init);
  } }), /503/);
  assert.equal((await handleWiki(new Request(articleUrl), env)).status, 404, 'interrupted upload stays closed');
  await syncSite(initial, options);
  assert.equal((await handleWiki(new Request(articleUrl), env)).status, 200);

  invalidateV3Source(guild, id, 'defensive fixture withdrawal');
  assert.equal(scope.allowPage('projects/橋'), false, 'held scope rechecks invalidations');
  assert.equal(scope.allowEpisode(initial.episodes[0].id), false);
  assert.doesNotMatch(viewFor(guild, `n:${articleId}`, { canQuote: () => true }).embeds[0].data.description, /青い橋を作る/);
  const withdrawn = buildSnapshot(memoryDb(), archive, guild);
  assert.equal(withdrawn.nodes.some((node) => node.path === 'projects/橋'), false);
  assert.equal(withdrawn.episodes.length, 0);
  await syncSite(withdrawn, options);
  assert.equal(d1.raw.prepare('SELECT COUNT(*) AS n FROM memory_episodes WHERE guild_id = ?').get(guild).n, 0);
  assert.equal(d1.raw.prepare("SELECT COUNT(*) AS n FROM memory_nodes WHERE guild_id = ? AND path = 'projects/橋'").get(guild).n, 0);
  assert.equal((await handleWiki(new Request(articleUrl), env)).status, 404);

  restoreV3Source(guild, evidence);
  assert.equal(scope.allowPage('projects/橋'), true);
  archive.prepare('UPDATE messages SET deleted = 1 WHERE message_id = ?').run(id);
  assert.equal(scope.allowPage('projects/橋'), false, 'held scope rechecks raw source deletion');
  assert.equal(buildSnapshot(memoryDb(), archive, guild).episodes.length, 0);
  console.log('V3 publication ok (paragraph links, withdrawal/prune, held-scope revalidation, site expiry)');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
