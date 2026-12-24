import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

process.env.ARCHIVE_DB_PATH = ':memory:';
const { createArticleRecallSession, articleMemoryToolDefinition } = await import('../laws/society/memory-wiki/lib/article-tree/chat-recall.js');
const { prepareRecallConversation } = await import('../laws/society/memory-wiki/lib/article-tree/recall-conversation.js');
const sources = new Map();
const stored = new Map();
const speakerA = { id: '111111111111111111', name: '同名' };
const speakerB = { id: '222222222222222222', name: '同名' };
const subjectC = { id: '333333333333333333', name: '別の人' };
const passages = ['最初の条件', '後から訂正された条件', '関係の薄い記録'].map((text, i) => {
  const id = `message${i}`;
  const row = { id, channelId: `channel${i}`, authorId: [speakerA.id, speakerB.id, 'owner'][i], authorName: 'A', createdAt: i,
    editedAt: null, replyTo: null, content: `根拠 ${text}`, mentionedIds: i === 1 ? [subjectC.id] : [] };
  sources.set(id, row);
  stored.set(id, { id, channelId: row.channelId, authorId: row.authorId, createdAt: row.createdAt,
    editedAt: row.editedAt, digest: createHash('sha256').update(row.content).digest('hex') });
  return { paragraphId: i + 1, path: `topics/条件${i}`, title: `記録${i}`,
    text, revision: `revision${i}`, sourceIds: [id],
    links: i === 1 ? [{ path: 'topics/条件0', label: '当初の経緯' }] : [] };
});
const allowed = new Set(['channel0', 'channel1', 'channel2']);
const searches = [];
const selections = [];
const citations = [];
const traces = [];
const visible = (p, scope) => p.sourceIds.every((id) => scope(stored.get(id)));
const backend = {
  async ranked(query, limit, scope, onEmbedMs, participants, branch, strategy) {
    const ids = participants?.ids ?? [];
    searches.push({ query, limit, ids, ...(branch ? { branch } : {}), ...(strategy && strategy !== 'current' ? { strategy } : {}) });
    onEmbedMs?.(2);
    return passages.filter((p) => visible(p, scope) && (!branch || p.path === branch || p.path.startsWith(branch + '/'))).map(p => ({ ...p, participantEvidence: {
      authorIds: p.sourceIds.map(id => stored.get(id).authorId).filter(id => ids.includes(id)),
      mentionedIds: p.sourceIds.flatMap(id => participants?.mentionsOf(id) ?? []).filter(id => ids.includes(id))
    } }));
  },
  read(path, scope) { return passages.filter((p) => p.path === path && visible(p, scope)); },
  children() { assert.fail('chat navigation must not consult parent hierarchy'); },
  related(path, scope) {
    if (!path) return passages.filter(p => visible(p, scope)).slice(0, 2).map(({ path, title }) => ({ path, title }));
    if (path === passages[1].path && visible(passages[0], scope)) {
      return [{ path: passages[0].path, title: passages[0].title }];
    }
    return [];
  },
  async rankedRelated(query, limit, scope, onEmbedMs, participants, path, strategy) {
    const global = await this.ranked(query, limit, scope, onEmbedMs, participants, '', strategy);
    const preferred = new Set([path, ...this.related(path, scope).map(item => item.path)]);
    return [...global.filter(hit => preferred.has(hit.path)), ...global.filter(hit => !preferred.has(hit.path))];
  },
  current(refs, scope) {
    return refs.every((ref) => passages.some(p => p.path === ref.path && p.paragraphId === ref.paragraphId
      && p.revision === ref.revision && visible(p, scope)));
  }
};
const base = {
  getSource: (id) => sources.get(id),
  canReadChannel: (id) => allowed.has(id),
  cite: (source) => citations.push(source.id),
  async select(cards, conversation) {
    selections.push({ cards, conversation });
    return [1, 0];
  }
};
const input = { conversation: { current: { text: `結局どうなった？ <@${subjectC.id}>`, speaker: speakerA,
  replyTo: speakerB, mentions: [subjectC] }, recent: [
    { text: '新しい条件の話', speaker: speakerA }, { text: '前の条件これ', speaker: speakerB }
  ] }, onTrace: t => traces.push(t) };
const session = createArticleRecallSession(backend, base);
assert.match(session.root(), /サーバーWikiの概要/);
assert.doesNotMatch(session.root(), /topics\//);
assert.equal(session.citation(passages[1].path), null, 'a path must have been read before it can be cited');
const leadSession = createArticleRecallSession({ ...backend, overview: () => ({
  text: 'FULL ARTICLE MUST STAY OUT OF THE PROMPT',
  lead: '導入 [[private/destination|表示名]]', revision: 'overview-revision'
}) }, base);
assert.match(leadSession.root(), /導入 表示名/);
assert.doesNotMatch(leadSession.root(), /FULL ARTICLE|private\/destination|\[\[/);
const automatic = await session.auto(input);
assert.deepEqual(session.citation(passages[1].path), { path: passages[1].path, label: passages[1].title });
assert.equal(session.citation(passages[2].path), null, 'an unselected candidate cannot be cited');
allowed.delete('channel1');
assert.equal(session.citation(passages[1].path), null, 'a citation is rechecked at reply delivery');
allowed.add('channel1');
assert.match(automatic.text, /後から訂正された条件 \[1\]/);
assert.match(automatic.text, /最初の条件 \[2\]/);
assert.match(automatic.text, /当初の経緯 → topics\/条件0/);
assert.doesNotMatch(automatic.text, /関係の薄い記録/);
assert.deepEqual(automatic.sourceIds, ['message1', 'message0']);
assert.equal(await session.auto({ conversation: { current: { text: '', speaker: speakerA }, recent: [] } }), null);
await session.auto(input);
assert.equal(selections.length, 1, 'model rounds reuse a per-turn lookup');
assert.deepEqual(searches[0], { query: `新しい条件の話\n前の条件これ\n結局どうなった？ <@${subjectC.id}>`, limit: 255,
  ids: [speakerA.id, speakerB.id, subjectC.id] });
assert.deepEqual(selections[0].conversation.request, { text: '結局どうなった？ @P3', speaker: 'P1', replyTo: 'P2', mentions: ['P3'] });
assert.deepEqual(selections[0].conversation.recent.map(turn => turn.speaker), ['P1', 'P2']);
assert.deepEqual(selections[0].cards[1].evidence, { speakers: ['P2'], mentioned: ['P3'] });
assert.doesNotMatch(JSON.stringify(selections[0]), /111111111111111111|222222222222222222|333333333333333333/);
assert.deepEqual(traces[0].candidates, 3);
assert.deepEqual(traces[0].selected, 2);
assert.equal(traces[0].embedMs, 2);
await session.auto({ ...input, localThought: '内部推論の補足', readTarget: 'ローカルだけで使う読込結果' });
assert.match(searches.at(-1).query, /ローカルだけで使う読込結果/);
assert.doesNotMatch(JSON.stringify(selections.at(-1).conversation), /内部推論|ローカルだけ/);
const toolMatches = await session.tool({ query: '条件が変わった理由' }, input.conversation);
assert.match(toolMatches, /後から訂正された条件/);
assert.equal(searches.at(-1).limit, 255);
assert.match(searches.at(-1).query, /前の条件これ/);
assert.deepEqual(selections.at(-1).conversation.request, selections[0].conversation.request);
assert.equal(selections.at(-1).conversation.query, '条件が変わった理由');
assert.match(await session.tool({ path: 'topics/条件1', paragraph: 2 }), /後から訂正/);
assert.match(await session.tool({ path: 'topics/条件1' }), /関連ページ\n- 記録0 — topics\/条件0/);
assert.match(await session.tool({}), /注目記事\n- 記録0 — topics\/条件0/);
const scopedSession = createArticleRecallSession(backend, { ...base, select: async cards => cards.map((_, i) => i) });
const scopedText = await scopedSession.tool({ path: 'topics/条件1', query: '条件' });
assert.equal(searches.at(-1).branch, undefined);
assert.match(scopedText, /後から訂正/);
assert.match(scopedText, /最初の条件/);
assert.match(await scopedSession.tool({ path: 'topics/見当たらない', query: '条件' }, undefined,
  async () => assert.fail('path-scoped search uses its global fallback before query-miss')), /後から訂正された条件/);

const oneHopBackend = {
  ...backend,
  async ranked(query, limit, scope, onEmbedMs, participants, branch, strategy) {
    searches.push({ query, limit, ids: participants?.ids ?? [], ...(branch ? { branch } : {}), strategy });
    onEmbedMs?.(2);
    return [passages[1]];
  },
  within(path, branch, scope) {
    return visible(passages.find(p => p.path === path), scope)
      && (path === branch || path.startsWith(`${branch}/`));
  }
};
const oneHop = createArticleRecallSession(oneHopBackend, {
  ...base, strategy: 'rrf-links', select: async cards => cards.map((_, i) => i)
});
const oneHopResult = await oneHop.tool({ query: '変更の理由' });
assert.match(oneHopResult, /最初の条件/);
assert.match(oneHopResult, /経由: topics\/条件1 \(段落 2\)/);
assert.equal(searches.at(-1).strategy, 'rrf', 'chat replay uses the hybrid ranker');
assert.ok(searches.at(-1).limit < 255 && searches.at(-1).limit > 0, 'one-hop reserves part of the fixed candidate cap');
const branchOneHop = await oneHop.tool({ path: 'topics/条件1', query: '変更の理由' });
assert.match(branchOneHop, /後から訂正された条件/);
assert.match(branchOneHop, /最初の条件/, 'path search follows an explicit article link');

sources.set('message1', { ...sources.get('message1'), replyTo: 'message0' });
for (const [id, channelId, replyTo, content] of [
  ['message3', 'channel0', 'message1', '返信で説明された理由'],
  ['message4', 'private', 'message1', '非公開の返信'],
  ['message5', 'channel0', 'other', '無関係の返信']
]) {
  const row = { ...sources.get('message0'), id, channelId, replyTo, content };
  sources.set(id, row);
  stored.set(id, { id, channelId, authorId: row.authorId, createdAt: row.createdAt,
    editedAt: row.editedAt, digest: createHash('sha256').update(content).digest('hex') });
}
const historyPassages = [
  passages[1], passages[0],
  { ...passages[1], paragraphId: 4, path: 'topics/共有根拠', title: '同じ原文', text: '同じ発言から別の記録',
    sourceIds: ['message1'], links: [] },
  { ...passages[1], paragraphId: 5, path: 'topics/返信理由', title: '返信の記録', text: '返信で説明された理由',
    sourceIds: ['message3'], links: [] },
  { ...passages[1], paragraphId: 6, path: 'topics/非公開返信', title: '非公開の記録', text: '非公開の返信',
    sourceIds: ['message4'], links: [] },
  { ...passages[1], paragraphId: 7, path: 'topics/無関係', title: '無関係', text: '無関係の返信',
    sourceIds: ['message5'], links: [] }
];
const historyBackend = {
  ...backend,
  async ranked(query, limit, scope, onEmbedMs, participants, branch, strategy) {
    searches.push({ query, limit, strategy });
    return [historyPassages[0]];
  },
  bySources(ids, limit, scope, branch) {
    return historyPassages.filter(p => p.sourceIds.some(id => ids.includes(id)) && visible(p, scope)
      && (!branch || p.path === branch || p.path.startsWith(`${branch}/`))).slice(0, limit);
  },
  current(refs, scope) {
    return refs.every(ref => historyPassages.some(p => p.path === ref.path && p.paragraphId === ref.paragraphId
      && p.revision === ref.revision && visible(p, scope)));
  }
};
const historyOptions = { ...base, strategy: 'rrf-history-links',
  canReadChannel: id => id !== 'private',
  getReplies: id => id === 'message1' ? [sources.get('message3'), sources.get('message4'), sources.get('message5')] : [],
  select: async cards => cards.map((_, i) => i) };
const history = createArticleRecallSession(historyBackend, historyOptions);
const historyResult = await history.tool({ query: '変更の理由' });
assert.match(historyResult, /同じ発言から別の記録/);
assert.match(historyResult, /返信で説明された理由/);
assert.match(historyResult, /最初の条件/);
assert.doesNotMatch(historyResult, /非公開の返信|無関係の返信/);
assert.equal(searches.at(-1).strategy, 'rrf');
assert.equal(searches.at(-1).limit, 170, 'history expansion shares the fixed 255 candidate budget');
const historyAuto = await history.auto({ conversation: { current: { text: '変更の理由' }, recent: [] } });
assert.match(historyAuto.text, /返信で説明された理由/);
assert.doesNotMatch(historyAuto.text, /非公開の返信/);
const historyBranch = await history.tool({ path: 'topics/条件1', query: '変更の理由' });
assert.match(historyBranch, /返信で説明された理由|最初の条件/);
const changedReply = createArticleRecallSession(historyBackend, { ...historyOptions,
  select: async cards => {
    sources.set('message3', { ...sources.get('message3'), replyTo: 'other' });
    return cards.map((_, i) => i);
  } });
assert.doesNotMatch(await changedReply.tool({ query: '返信の理由' }), /返信で説明された理由/,
  'the reply edge must still exist at delivery');
sources.set('message3', { ...sources.get('message3'), replyTo: 'message1' });
const revokedReply = createArticleRecallSession(historyBackend, { ...historyOptions,
  select: async cards => {
    sources.set('message3', { ...sources.get('message3'), content: '変更された返信' });
    return cards.map((_, i) => i);
  } });
assert.doesNotMatch(await revokedReply.tool({ query: '返信の理由' }), /返信で説明された理由/,
  'target provenance must be checked again at delivery');
sources.set('message3', { ...sources.get('message3'), content: '返信で説明された理由' });
let replyReadable = true;
const revokedChannel = createArticleRecallSession(historyBackend, { ...historyOptions,
  canReadChannel: id => id !== 'private' && (id !== 'channel0' || replyReadable),
  select: async cards => {
    replyReadable = false;
    return cards.map((_, i) => i);
  } });
assert.doesNotMatch(await revokedChannel.tool({ query: '返信の理由' }), /返信で説明された理由|最初の条件/,
  'both endpoints must retain channel access at delivery');
assert.match(await session.tool({ path: '../invalid' }), /不正/);
assert.match(await session.tool({ path: 'topics/条件1', paragraph: 0 }), /正の整数/);
assert.deepEqual(Object.keys(articleMemoryToolDefinition.function.parameters.properties), ['query', 'path', 'paragraph']);
const saved = JSON.parse(JSON.stringify(session.checkpoint()));
const resumed = createArticleRecallSession(backend, base);
resumed.restore(saved);
resumed.assertCurrent();
allowed.delete('channel1');
assert.throws(() => resumed.assertCurrent(), { code: 'AGENT_CONTEXT_INVALIDATED' });
allowed.add('channel1');

assert.throws(() => createArticleRecallSession(backend, base).restore({ ...saved, branchOverviews: [['topics', 'old']] }),
  { code: 'AGENT_CONTEXT_INVALIDATED' });

const noMemory = createArticleRecallSession(backend, { ...base, select: async () => [] });
assert.equal(await noMemory.auto({ conversation: { current: { text: 'ありがとう', speaker: speakerA }, recent: [] } }), null);
const failedJev = createArticleRecallSession(backend, { ...base, select: async () => { throw new Error('test timeout'); } });
const fallback = await failedJev.auto({ conversation: { current: { text: 'あれどうした？' }, recent: [] } });
assert.match(fallback.text, /未判定/);
assert.match(fallback.text, /topics\/条件0/);
assert.doesNotMatch(fallback.text, /最初の条件|後から訂正/);
assert.deepEqual(fallback.sourceIds, []);
assert.equal(searches.at(-1).limit, 255);

const revokedDuringJev = createArticleRecallSession(backend, { ...base, select: async (cards) => {
  assert.equal(cards.length, 3);
  sources.set('message1', { ...sources.get('message1'), content: 'same timestamp, changed message' });
  return [1];
} });
assert.equal(await revokedDuringJev.auto(input), null, 'source content is rechecked after Jev');
const explicitlyScoped = createArticleRecallSession(backend, {
  ...base,
  canReadChannel: (id) => id === 'channel0',
  select: async (cards) => {
    assert.deepEqual(cards.map(p => p.title), ['記録0'], 'only readable cards are sent to Jev');
    return [0];
  }
});
assert.deepEqual((await explicitlyScoped.auto(input)).sourceIds, ['message0']);

sources.set('message1', { ...sources.get('message1'), content: '根拠 後から訂正された条件' });
let identitySelections = 0;
const identityScoped = createArticleRecallSession(backend, { ...base, select: async (cards, conversation) => {
  identitySelections++;
  const target = conversation.request.replyTo ?? conversation.request.speaker;
  const index = cards.findIndex(card => card.evidence?.speakers.includes(target));
  return index < 0 ? [] : [index];
} });
const identityInput = (speaker, replyTo) => ({ conversation: { current: { text: 'それ前もあったな', speaker, replyTo }, recent: [] } });
assert.deepEqual((await identityScoped.auto(identityInput(speakerA))).sourceIds, ['message0']);
assert.deepEqual((await identityScoped.auto(identityInput(speakerB))).sourceIds, ['message1']);
assert.deepEqual((await identityScoped.auto(identityInput(speakerA, speakerB))).sourceIds, ['message1']);
await identityScoped.auto(identityInput(speakerA, speakerB));
assert.equal(identitySelections, 3, 'speaker and reply target distinguish otherwise identical lookup keys');
const roster = prepareRecallConversation({ current: { text: 'test', speaker: speakerA, replyTo: speakerB,
  mentions: [subjectC, ...Array.from({ length: 6 }, (_, i) => ({ id: `other${i}`, name: `User${i}` }))] }, recent: [] });
assert.deepEqual(roster.ids, [speakerA.id, speakerB.id, subjectC.id, 'other0', 'other1', 'other2']);

const many = Array.from({ length: 12 }, (_, index) => {
  const id = `additional${index}`;
  const row = { ...sources.get('message0'), id, content: `根拠${index}` };
  sources.set(id, row);
  stored.set(id, { ...stored.get('message0'), id, digest: createHash('sha256').update(row.content).digest('hex') });
  return { ...passages[0], paragraphId: index + 10, path: `long/${'道'.repeat(226)}/${index}`,
    title: '長いタイトル'.repeat(18), text: `論点${index} ` + '別々の記憶を残すための長い説明。'.repeat(150),
    sourceIds: [id], links: [{ path: 'topics/条件1', label: '関連ページ' }] };
});
passages.push(...many);
const wide = createArticleRecallSession({ ...backend, ranked: async () => many }, {
  ...base, select: async (cards) => cards.map((_, i) => i)
});
const wideResult = await wide.auto({ conversation: { current: { text: '比較する過去の論点を全部出して' }, recent: [] } });
assert.deepEqual(wideResult.sourceIds, many.flatMap(p => p.sourceIds));
assert.equal((wideResult.text.match(/\(段落 /g) ?? []).length, 12);
assert.ok(wideResult.text.length <= 3600);
const wideToolResult = await wide.tool({ query: 'さらに調べたい' });
assert.equal((wideToolResult.match(/\(段落 /g) ?? []).length, 12);
assert.ok(wideToolResult.length <= 5900);
console.log('article chat recall, shared search, fallback and revocation passed');
