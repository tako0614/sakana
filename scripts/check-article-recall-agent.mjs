import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { ChannelType, MessageFlags } from 'discord.js';

const directory = mkdtempSync(join(tmpdir(), 'sakana-article-agent-'));
const guildId = '111111111111111111';
const articlePath = join(directory, 'articles.sqlite');
Object.assign(process.env, {
  DATABASE_PATH: join(directory, 'main.sqlite'),
  ARCHIVE_DB_PATH: join(directory, 'archive.sqlite'),
  MEMORY_DB_PATH: join(directory, 'memory.sqlite'),
  MEMORY_ARTICLE_TREE_DB_PATH: articlePath,
  MEMORY_ARTICLE_TREE_GUILD_ID: guildId,
  OPENROUTER_API_KEY: 'check',
  AGENT_BROWSER: '0',
  SEMANTIC_SEARCH: '0'
});

const { db: archive } = await import('../laws/society/archive/lib/db.js');
const { ArticleTree } = await import('../laws/society/memory-wiki/lib/article-tree/store.js');
const { writeArticleOverview, articleOverviewSource } = await import('../laws/society/memory-wiki/lib/article-tree/root-overview.js');
const { memoryDb, savePublicChannels } = await import('../laws/society/memory-wiki/lib/store.js');
const { articleConversationContext, buildToolset } = await import('../laws/society/vex-bot/agent/tools.js');
const { buildSystemPrompt } = await import('../laws/society/vex-bot/agent/prompt.js');
const { RefTable, expandCitationsDetailed, fromDiscordMessage } = await import('../laws/society/vex-bot/agent/format.js');
const { citeControl, handleMemoryComponent } = await import('../laws/society/memory-wiki/lib/explore.js');
const { sendLongReply, stripMention } = await import('../laws/society/vex-bot/agent/index.js');

try {
  const member = { id: '444444444444444441', displayName: 'Requester' };
  const everyone = { id: 'everyone' };
  const me = { id: '444444444444444440' };
  const replyAuthor = { id: '444444444444444442', displayName: 'Reply speaker' };
  const direct = { id: '444444444444444444', displayName: 'Mentioned member' };
  const globalMention = { id: '444444444444444445', globalName: 'Live user' };
  const fakeMention = '444444444444444446';
  const fixtures = [
    { name: 'visible', id: '222222222222222221' },
    { name: 'staff', id: '222222222222222222', denied: new Set([everyone.id]) },
    { name: 'adult', id: '222222222222222223', nsfw: true },
    { name: 'unselected', id: '222222222222222224' },
    { name: 'bot-hidden', id: '222222222222222225', denied: new Set([me.id]) },
    { name: 'requester-hidden', id: '222222222222222226', denied: new Set([member.id]) }
  ];
  const channels = fixtures.map(({ denied = new Set(), ...fixture }) => ({
    ...fixture, denied, type: ChannelType.GuildText, isThread: () => false,
    permissionsFor: ({ id }) => ({ has: () => !denied.has(id) })
  }));
  const [visible] = channels;
  const guild = { id: guildId, roles: { everyone }, members: { me, cache: new Map([[member.id, member], [direct.id, direct]]) },
    channels: { cache: new Map(channels.map(channel => [channel.id, channel])) } };
  const ctx = () => ({ guild, member, me, channel: visible, channelScope: { mode: 'all', ids: [] },
    client: { user: me, users: { cache: new Map([[globalMention.id, globalMention]]) } },
    refs: new RefTable(), browserFull: false, canAttach: false });
  const selected = channels.filter(channel => channel.name !== 'unselected').map(channel => channel.id);
  savePublicChannels(guildId, selected);

  const sources = channels.map(({ id, name }, i) => ({
    id: String(333333333333333330n + BigInt(i)), channelId: id, authorId: '444444444444444444', authorName: 'Ari',
    createdAt: 1700000000000 + i, editedAt: null, replyTo: null, content: `Original ${name} conversation`
  }));
  const saveSource = archive.prepare(`INSERT INTO messages
    (message_id,guild_id,channel_id,author_id,author_name,created_at,content) VALUES (?,?,?,?,?,?,?)`);
  for (const row of sources) saveSource.run(row.id, guildId, row.channelId, row.authorId, row.authorName, row.createdAt, row.content);
  const articleDb = new Database(articlePath);
  try {
    const tree = new ArticleTree(articleDb);
    tree.publish('test', {
      pages: channels.map(({ name }, i) => ({ path: name, title: `${name} title`, summary: '', aliases: [],
        paragraphs: [{ text: `Article passage for ${name} only`, sourceIds: [sources[i].id] }] })),
      skipped: []
    }, new Map(sources.map(row => [row.id, row])), sources.map(row => ({ id: row.id, sources: [row] })));
    writeArticleOverview(articleDb, [
      { text: 'Verified overview for everyone', sources: [articleOverviewSource(sources[0])] },
      { text: 'Private overview fixture', sources: [articleOverviewSource(sources[1])] }
    ]);
  } finally { articleDb.close(); }

  memoryDb().prepare('INSERT INTO nodes (guild_id,path,parent,body,updated_at) VALUES (?,?,?,?,?)')
    .run(guildId, '', null, 'legacy memory remains available outside article mode', Date.now());
  const first = ctx();
  const tools = await buildToolset(first);
  const memory = tools.definitions.find(tool => tool.function.name === 'memory');
  assert.deepEqual(Object.keys(memory.function.parameters.properties).sort(), ['paragraph', 'path', 'query']);
  const normalized = (seq, content, { author = member, mentions = [], channel = visible, reference,
    webhookId, snapshots, createdTimestamp = 1700000000100 + seq } = {}) => fromDiscordMessage({
    id: String(555555555555555550n + BigInt(seq)), guildId, channel, channelId: channel.id,
    content, createdTimestamp, author, member: author, reference, webhookId, messageSnapshots: snapshots,
    mentions: { users: new Map(mentions.map(user => [user.id, user])) }
  });
  const ref = (target, channel = visible) => ({ messageId: target.messageId, guildId, channelId: channel.id });
  const old = normalized(0, 'older chain post');
  const background = normalized(1, 'first relevant turn');
  const next = normalized(2, 'second relevant turn', { reference: ref(background) });
  const reply = normalized(3, 'reply body about visible', { author: replyAuthor, reference: ref(next) });
  const request = normalized(6, `<@${me.id}> visible <@!${direct.id}> <@${globalMention.id}> <@${fakeMention}>`, {
    reference: ref(reply), mentions: [me, replyAuthor, direct, globalMention]
  });
  first.requestMessage = { ...request, content: stripMention(request.content, me.id), referenceState: 'resolved' };
  first.thread = [old, background, next, reply];
  first.recent = [normalized(5, 'unrelated nearby post')];
  first.refs.add({ ...request, content: 'active request' });
  const system = buildSystemPrompt(first, tools);
  assert.match(system, /サーバーWikiの概要.*\n> Verified overview for everyone/s);
  assert.doesNotMatch(system, /Private overview fixture/);
  assert.doesNotMatch(system, /visible title/);
  const index = await tools.call('memory', {});
  assert.match(index, /visible title/);
  assert.doesNotMatch(index, /staff title/);
  for (const channel of channels.slice(1)) {
    assert.ok(!system.includes(`${channel.name} title`));
    assert.equal(await tools.call('memory', { path: channel.name }), 'そのWikiページは読めません。');
  }
  assert.match(system, /\[p:記事のパス\]/);
  assert.doesNotMatch(system, /\[e12\]|legacy memory|Article passage/);
  const conversation = articleConversationContext(first);
  assert.deepEqual(conversation.current, {
    text: first.requestMessage.content,
    speaker: { id: member.id, name: member.displayName },
    replyTo: { id: replyAuthor.id, name: replyAuthor.displayName },
    mentions: [
      { id: direct.id, name: direct.displayName },
      { id: globalMention.id, name: globalMention.globalName }
    ]
  });
  assert.deepEqual(conversation.recent.map(turn => turn.text), [background.content, next.content, reply.content]);
  assert.deepEqual(conversation.recent.at(-1).replyTo, { id: member.id, name: member.displayName });
  for (const [channel, state] of [[visible, 'unavailable'], [channels[1], 'unavailable'], [visible, 'deleted']]) {
    const unresolved = { ...first, thread: [], requestMessage: {
      ...normalized(6, 'unresolved request', { reference: ref(reply, channel) }), referenceState: state
    } };
    assert.deepEqual(articleConversationContext(unresolved), {
      current: { text: 'unresolved request', speaker: conversation.current.speaker }, recent: []
    });
  }
  const botReply = normalized(4, 'bot reply', { author: { ...me, bot: true }, reference: ref(reply) });
  const toBot = { ...first, thread: [...first.thread, botReply], requestMessage: normalized(6, 'bot continuation', { reference: ref(botReply) }) };
  assert.equal(articleConversationContext(toBot).current.replyTo, undefined);
  assert.deepEqual(articleConversationContext(toBot).recent.map(turn => turn.text), [background.content, next.content, reply.content]);

  const standalone = { ...first, requestMessage: normalized(10, 'standalone request'), recent: [
    old, background, next, reply,
    { ...normalized(4, 'deleted turn'), deleted: true },
    normalized(5, 'webhook turn', { webhookId: me.id }),
    normalized(6, '', { reference: ref(reply), snapshots: new Map([[reply.messageId, { content: 'forward snapshot' }]]) }),
    normalized(7, 'other channel', { channel: channels[1] }), botReply,
    normalized(8, 'stale turn', { createdTimestamp: 1699999000000 }),
    normalized(11, 'future turn in the same millisecond', { createdTimestamp: 1700000000110 })
  ] };
  assert.deepEqual(articleConversationContext(standalone).recent.map(turn => turn.text), [background.content, next.content, reply.content]);
  visible.denied.add(everyone.id);
  const { replyTo, ...currentWithoutReply } = conversation.current;
  assert.deepEqual(articleConversationContext(first), {
    current: currentWithoutReply, recent: []
  });
  visible.denied.delete(everyone.id);

  const requests = [];
  const fetchBefore = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    assert.equal(url, 'https://openrouter.ai/api/alpha/decisions');
    const payload = JSON.parse(init.body);
    requests.push(payload);
    const answers = Object.fromEntries(Object.entries(payload.questions).map(([name, question]) => {
      const choices = Object.keys(question.criteria);
      const choice = name === 'count' ? 'n1' : choices[0];
      return [name, { type: 'choice', choice, probabilities: Object.fromEntries(choices.map(id => [id, Number(id === choice)])) }];
    }));
    return new Response(JSON.stringify({ answers }), { status: 200 });
  };
  try {
    const recall = await tools.articleRecall.auto({ conversation, localThought: 'private reasoning fixture' });
    assert.match(recall.text, /Article passage for visible only \[2\]/);
    assert.deepEqual(recall.sourceIds, [sources[0].id]);
    assert.equal(requests.length, 1);
    const { state } = requests[0];
    assert.deepEqual(state.message, { text: 'visible @P3 @P4 @ユーザー', speaker: 'P1', replyTo: 'P2', mentions: ['P3', 'P4'] });
    assert.deepEqual(state.people, [
      { label: 'P1', name: member.displayName }, { label: 'P2', name: replyAuthor.displayName },
      { label: 'P3', name: direct.displayName }, { label: 'P4', name: globalMention.globalName }
    ]);
    assert.deepEqual(state.recent.map(turn => turn.text), [background.content, next.content, reply.content]);
    assert.deepEqual(state.memories.m000.evidence, { speakers: ['P3'], mentioned: [] });
    assert.doesNotMatch(JSON.stringify(state), /private reasoning fixture|staff title|adult title|unselected title|\d{17,20}/);
    assert.match(await tools.call('memory', { query: 'visible' }), /Article passage for visible only \[2\]/);
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1].state, { ...state, query: 'visible' });
    assert.match(await tools.call('memory', { path: 'visible' }), /Article passage for visible only \[2\]/);
  } finally {
    globalThis.fetch = fetchBefore;
  }
  assert.equal(first.refs.get(2).messageId, sources[0].id);

  const saved = JSON.parse(JSON.stringify(tools.checkpoint()));
  assert.doesNotMatch(JSON.stringify(saved), /active request|Article passage|Original visible/);
  const restarted = ctx();
  const resumed = await buildToolset(restarted);
  restarted.refs.add({ ...first.refs.get(1) });
  assert.equal(buildSystemPrompt(restarted, resumed), system);
  assert.throws(() => resumed.restore({ ...saved, article: null }), { code: 'AGENT_CONTEXT_INVALIDATED' });
  resumed.restore(saved);
  const expanded = expandCitationsDetailed('記事の根拠 [2]', restarted.refs, { labels: { below: true } });
  assert.equal(expanded.messages[0]?.url, `https://discord.com/channels/${guildId}/${visible.id}/${sources[0].id}`);
  const contextual = expandCitationsDetailed('経緯は[p:visible]にある。[p:visible]には続報もある。[p:staff]',
    restarted.refs, { labels: { below: true, article: path => resumed.articleRecall.citation(path) } });
  assert.equal(contextual.text, '経緯はvisible titleにある。visible titleには続報もある。');
  assert.deepEqual(contextual.sources, [{ kind: 'article', path: 'visible', label: 'visible title' }]);
  const articleButton = citeControl(guildId, contextual).toJSON().components[0];
  assert.equal(articleButton.label, '記事を開く');
  async function openCitedArticle() {
    let reply;
    await handleMemoryComponent({ guild, guildId, member, channel: visible,
      isStringSelectMenu: () => false, inCachedGuild: () => true, customId: articleButton.custom_id,
      reply: async value => { reply = value; } });
    assert.equal(reply.flags, MessageFlags.Ephemeral);
    return reply.embeds[0].toJSON().description;
  }
  assert.match(await openCitedArticle(), /Article passage for visible only/);
  visible.denied.add(member.id);
  assert.match(await openCitedArticle(), /読める記事はありません/);
  assert.equal(resumed.articleRecall.citation('visible'), null);
  visible.denied.delete(member.id);

  const thread = { id: 'answer-thread', parentId: visible.id, type: ChannelType.PublicThread,
    isThread: () => true, permissionsFor: visible.permissionsFor, send: () => assert.fail('revoked evidence must not be sent') };
  const channel = { ...visible, threads: { fetch: async () => { visible.denied.add(everyone.id); return thread; } } };
  await assert.rejects(sendLongReply({ id: 'request', channel, hasThread: true }, me,
    { content: 'The existing thread was fetched after the memory check.' }, () => {}, resumed.assertCurrent),
  { code: 'AGENT_CONTEXT_INVALIDATED' });
  visible.denied.delete(everyone.id);
  savePublicChannels(guildId, selected.filter(id => id !== visible.id));
  assert.throws(() => resumed.assertCurrent(), { code: 'AGENT_CONTEXT_INVALIDATED' });

  process.env.MEMORY_ARTICLE_TREE_DB_PATH = join(directory, 'missing.sqlite');
  assert.equal((await buildToolset(ctx())).memoryAvailable, false);
  delete process.env.MEMORY_ARTICLE_TREE_GUILD_ID;
  const legacy = await buildToolset(ctx());
  assert.equal(legacy.memoryAvailable, true);
  assert.equal(legacy.articleRecall, undefined);

  process.env.MEMORY_V3_ONLY = '1';
  assert.equal((await buildToolset(ctx())).memoryAvailable, false, 'a guild without an article DB cannot fall back to V2');
  process.env.MEMORY_ARTICLE_TREE_GUILD_ID = guildId;
  assert.equal((await buildToolset(ctx())).memoryAvailable, false, 'a missing article DB cannot fall back to V2');
  process.env.MEMORY_ARTICLE_TREE_DB_PATH = articlePath;
  const v3OnlyContext = ctx();
  v3OnlyContext.channelScope = { mode: 'include', ids: [visible.id] };
  const v3Only = await buildToolset(v3OnlyContext);
  assert.match(await v3Only.call('memory', { path: 'visible' }), /Article passage for visible only/);
  assert.equal(await v3Only.call('memory', { path: 'unselected' }), 'そのWikiページは読めません。');
} finally {
  rmSync(directory, { recursive: true, force: true });
}

console.log('article recall chat integration check passed');
