import assert from 'node:assert/strict';
import { selectArticleMemories } from '../laws/society/memory-wiki/lib/article-tree/jev.ts';

const conversation = {
  request: '前に決めた名前と、名前を訂正した流れを教えて',
  recent: ['数日前の発言', '何の話？', '青い橋の話', 'そういえば訂正してたね']
};
const cards = [
  { title: '青い橋', text: '最初は緑橋と呼んでいた。' },
  { title: '青い橋の正式名称', text: '翌日に青い橋と訂正が確認された。' },
  { title: '橋の祭り', text: '橋の近くで開かれていた。' },
  { title: '赤い橋', text: '所在の異なる橋。' }
];
const apiKey = 'test-key-only-in-authorization';

function decision(payload, count, winner = 'm000', probabilities = { [winner]: 1 }) {
  const choice = (question, selected, scores) => ({
    type: 'choice',
    choice: selected,
    probabilities: Object.fromEntries(Object.keys(question.criteria).map((id) => [id, scores[id] ?? 0])),
    confidence: 1
  });
  return {
    model: 'typesafe/jev-1.14-20261014',
    answers: {
      count: choice(payload.questions.count, `n${count}`, { [`n${count}`]: 1 }),
      ...(payload.questions.rank ? { rank: choice(payload.questions.rank, winner, probabilities) } : {})
    }
  };
}

function mockProvider(reply) {
  const calls = [];
  const fetchImpl = async (url, request) => {
    const payload = JSON.parse(request.body);
    calls.push({ url, request, payload });
    return reply(payload, request);
  };
  return { calls, fetchImpl, apiKey };
}

const maxCards = Array.from({ length: 255 }, (_, index) => ({
  title: `${index} 記録 ${'記'.repeat(100)}`,
  text: '選択'.repeat(100)
}));
maxCards[0] = { title: '𠮷'.repeat(40), text: '𠮷'.repeat(120) };
maxCards[1] = { title: '訂正', text: '確認\n\tした\u0000訂正' };
const full = mockProvider((payload) => Response.json(decision(payload, 12, 'm254', { m254: 0.6, m132: 0.3, m058: 0.09, m000: 0.01 })));
assert.deepEqual(await selectArticleMemories(maxCards, conversation, full), [254, 132, 58, 0, 1, 2, 3, 4, 5, 6, 7, 8]);
assert.equal(full.calls.length, 1);
const [{ url, request, payload }] = full.calls;
assert.equal(url, 'https://openrouter.ai/api/alpha/decisions');
assert.equal(request.method, 'POST');
assert.equal(request.headers.authorization, `Bearer ${apiKey}`);
assert.ok(!request.body.includes(apiKey));
assert.equal(payload.model, 'typesafe/jev-1.14');
assert.deepEqual(Object.keys(payload.questions).sort(), ['count', 'rank']);
assert.deepEqual(Object.keys(payload.questions.count.criteria), Array.from({ length: 13 }, (_, n) => `n${n}`));
assert.equal(payload.questions.count.type, 'choice');
assert.equal(payload.questions.rank.type, 'choice');
assert.equal(payload.state.message, conversation.request);
assert.deepEqual(payload.state.recent, conversation.recent.slice(-3));
assert.deepEqual(Object.keys(payload.state).sort(), ['memories', 'message', 'recent']);
assert.equal(Object.keys(payload.state.memories).length, 255);
assert.deepEqual(Object.entries(payload.questions.rank.criteria), Object.keys(payload.state.memories).map((id) => [id, id]));
assert.equal(payload.state.memories.m000, `${'𠮷'.repeat(27)} | ${'𠮷'.repeat(84)}`);
assert.equal(payload.state.memories.m001, '訂正 | 確認 した 訂正');
assert.ok(Buffer.byteLength(request.body) < 135_000);

const hostId = '444444444444444444';
const structuredConversation = {
  request: {
    text: '@P3 の名前の件、前にあなたが訂正した？',
    speaker: 'P1',
    replyTo: 'P2',
    mentions: ['P3', hostId, 'P3', 'P7', ' P4'],
    authorId: hostId
  },
  recent: [
    { text: '会話より前の発言', speaker: 'P6' },
    'そのときの呼び名はどうだった？',
    { text: '最初は緑橋だったよ', speaker: 'P3', replyTo: 'P1' },
    { text: '青い橋が正式だよ', speaker: 'P2', replyTo: hostId, mentions: ['P3'] }
  ],
  people: [
    { label: 'P1', name: ' 葵 ', id: hostId },
    { label: 'P2', name: '桜' },
    { label: hostId, name: '対象外' },
    { label: 'P3', name: '楓' },
    { label: 'P3', name: '別名' },
    { label: 'P4', name: ' ' },
    { label: 'P7', name: '上限外' }
  ],
  query: '青い橋の呼び名\n訂正の経緯'
};
const structuredCards = [
  { ...cards[0], evidence: { speakers: ['P2', hostId, 'P2'], mentioned: ['P3', 'P7'] } },
  { ...cards[1], evidence: { speakers: [hostId], mentioned: [] } },
  { ...cards[2], evidence: { speakers: [], mentioned: ['P4'] } }
];
const structured = mockProvider((payload) => Response.json(decision(payload, 1)));
assert.deepEqual(await selectArticleMemories(structuredCards, structuredConversation, structured), [0]);
assert.equal(structured.calls.length, 1);
const { payload: withPeople, request: withPeopleRequest } = structured.calls[0];
assert.deepEqual(withPeople.state.message, {
  text: structuredConversation.request.text, speaker: 'P1', replyTo: 'P2', mentions: ['P3']
});
assert.deepEqual(withPeople.state.recent, [
  structuredConversation.recent[1],
  structuredConversation.recent[2],
  { text: '青い橋が正式だよ', speaker: 'P2', mentions: ['P3'] }
]);
assert.deepEqual(withPeople.state.people, [
  { label: 'P1', name: '葵' }, { label: 'P2', name: '桜' }, { label: 'P3', name: '楓' }
]);
assert.equal(withPeople.state.query, '青い橋の呼び名 訂正の経緯');
assert.deepEqual(withPeople.state.memories, {
  m000: { ...cards[0], evidence: { speakers: ['P2'], mentioned: ['P3'] } },
  m001: `${cards[1].title} | ${cards[1].text}`,
  m002: { ...cards[2], evidence: { speakers: [], mentioned: ['P4'] } }
});
assert.ok(!withPeopleRequest.body.includes(hostId));
for (const question of Object.values(withPeople.questions)) {
  assert.match(question.instructions, /speaker は発言者、replyTo は返信先、mentions は言及先/u);
  assert.match(question.instructions, /evidence\.speakers は出典の発言者、evidence\.mentioned は出典で言及された人物/u);
  assert.match(question.instructions, /人物ラベルや名前の一致だけで思い出さず/u);
}

const allLabels = ['P1', 'P2', 'P3', 'P4', 'P5', 'P6'];
const largeText = '\\"𠮷青'.repeat(800);
const longTurn = { text: largeText, speaker: 'P1', replyTo: 'P2', mentions: allLabels };
const maxStructured = mockProvider((payload) => Response.json(decision(payload, 12)));
assert.equal((await selectArticleMemories(
  maxCards.map(() => ({ title: largeText, text: largeText, evidence: { speakers: allLabels, mentioned: allLabels } })),
  { request: longTurn, recent: [longTurn, longTurn, longTurn], query: largeText, people: allLabels.map((label) => ({ label, name: largeText })) },
  maxStructured
)).length, 12);
assert.equal(maxStructured.calls.length, 1);
const { payload: maxState, request: maxRequest } = maxStructured.calls[0];
assert.ok(Buffer.byteLength(maxRequest.body) < 135_000, 'structured 255-card payload fits the request byte budget');
assert.ok(Buffer.byteLength(JSON.stringify(maxState.state.memories.m254)) <= 449);
assert.ok([...maxState.state.message.text].length <= 1200);
assert.ok([...maxState.state.recent[2].text].length <= 500);
assert.ok([...maxState.state.query].length <= 500);
assert.ok([...maxState.state.people[5].name].length <= 32);

for (const [count, expected] of [[0, []], [1, [2]], [2, [2, 0]], [3, [2, 0, 1]], [4, [2, 0, 1, 3]]]) {
  const tied = mockProvider((payload) => Response.json(decision(payload, count, 'm002', { m000: 0.3, m001: 0.3, m002: 0.3, m003: 0.1 })));
  assert.deepEqual(await selectArticleMemories(cards, conversation, tied), expected);
  assert.equal(tied.calls.length, 1);
}
const seven = mockProvider((payload) => Response.json(decision(payload, 7)));
assert.deepEqual(await selectArticleMemories(maxCards.slice(0, 7), conversation, seven), [0, 1, 2, 3, 4, 5, 6]);
assert.equal(Object.keys(seven.calls[0].payload.questions.count.criteria).at(-1), 'n7');
for (const [count, expected] of [[0, []], [1, [0]]]) {
  const single = mockProvider((payload) => Response.json(decision(payload, count)));
  assert.deepEqual(await selectArticleMemories(cards.slice(0, 1), conversation, single), expected);
  assert.equal(single.calls.length, 1);
  assert.deepEqual(Object.keys(single.calls[0].payload.questions), ['count']);
  assert.deepEqual(Object.keys(single.calls[0].payload.questions.count.criteria), ['n0', 'n1']);
  assert.deepEqual(Object.keys(single.calls[0].payload.state.memories), ['m000']);
}

const pair = mockProvider((payload) => {
  const result = decision(payload, 2, 'm001', { m000: 0.45, m001: 0.55 });
  result.answers.rank.probabilities = { m001: 0.55, m000: 0.45 };
  return Response.json(result);
});
assert.deepEqual(await selectArticleMemories(cards.slice(0, 2), conversation, pair), [1, 0]);
assert.equal(pair.calls.length, 1);
assert.deepEqual(Object.keys(pair.calls[0].payload.questions.count.criteria), ['n0', 'n1', 'n2']);
assert.deepEqual(Object.keys(pair.calls[0].payload.questions.rank.criteria), ['m000', 'm001']);

const never = mockProvider(() => assert.fail('provider should not be called'));
assert.deepEqual(await selectArticleMemories([], conversation, { ...never, apiKey: '' }), []);
await assert.rejects(selectArticleMemories([...maxCards, cards[0]], conversation, never), /at most 255 cards/);
await assert.rejects(selectArticleMemories(cards, conversation, { ...never, apiKey: '' }), /requires OPENROUTER_API_KEY/);
const preAborted = AbortSignal.abort(new Error('secret abort reason'));
await assert.rejects(selectArticleMemories(cards, conversation, { ...never, signal: preAborted }), /^Error: Article memory selection aborted$/);
assert.equal(never.calls.length, 0);

for (const corrupt of [
  () => null,
  (result) => { result.answers = []; return result; },
  (result) => { delete result.answers.rank; return result; },
  (result) => { result.answers.rank.type = 'noul'; return result; },
  (result) => { result.answers.rank.choice = 'm004'; return result; },
  (result) => { result.answers.count.choice = 'n5'; return result; },
  (result) => { result.answers.count.probabilities.n0 = NaN; return result; },
  (result) => { result.answers.rank.probabilities.m000 = null; return result; },
  (result) => { result.answers.rank.probabilities.m000 = Infinity; return result; },
  (result) => { result.answers.rank.probabilities.m000 = -0.01; return result; },
  (result) => { result.answers.rank.probabilities.m000 = 1.01; return result; },
  (result) => { delete result.answers.rank.probabilities.m003; return result; },
  (result) => { delete result.answers.rank.probabilities.m003; result.answers.rank.probabilities.m004 = 0; return result; }
]) {
  const malformed = mockProvider((payload) => ({ ok: true, json: () => corrupt(decision(payload, 0)) }));
  await assert.rejects(selectArticleMemories(cards, conversation, malformed), /Invalid article memory selection response/);
  assert.equal(malformed.calls.length, 1);
}
const excessive = mockProvider((payload) => Response.json(decision(payload, 4)));
await assert.rejects(selectArticleMemories(cards.slice(0, 1), conversation, excessive), /Invalid article memory selection response/);

for (const failedReply of [
  () => new Response(apiKey, { status: 429 }),
  () => new Response(apiKey),
  () => { throw new Error(apiKey); }
]) {
  const failed = mockProvider(failedReply);
  await assert.rejects(selectArticleMemories(cards, conversation, failed), /^Error: Article memory selection request failed$/);
  assert.equal(failed.calls.length, 1);
}

const caller = new AbortController();
const waiting = mockProvider(() => new Promise(() => {}));
const pending = selectArticleMemories(cards, conversation, { ...waiting, signal: caller.signal });
caller.abort(new Error('secret abort reason'));
await assert.rejects(pending, /^Error: Article memory selection aborted$/);
assert.equal(waiting.calls.length, 1);
assert.equal(waiting.calls[0].request.signal.aborted, true);

const stalledBody = mockProvider(() => ({ ok: true, json: () => new Promise(() => {}) }));
await assert.rejects(selectArticleMemories(cards, conversation, stalledBody), /^Error: Article memory selection aborted$/);
assert.equal(stalledBody.calls.length, 1);
assert.equal(stalledBody.calls[0].request.signal.aborted, true);

console.log('article recall Jev check passed');
