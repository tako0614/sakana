import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

process.env.AGENT_RUNTIME_PATH = ':memory:';
const { editArticleWindow } = await import('../laws/society/memory-wiki/lib/article-tree/editor.js');
const { ArticleTree } = await import('../laws/society/memory-wiki/lib/article-tree/store.js');
const { ArticleDraftStage, ArticleEditConflict, publishArticleDraft } = await import('../laws/society/memory-wiki/lib/article-tree/draft-stage.js');
const { requestArticleEdit, isTruncatedArticleOutput } = await import('../laws/society/memory-wiki/lib/article-tree/editor-output.js');
const { editWikiNavigation } = await import('../laws/society/memory-wiki/lib/article-tree/editorial.js');
const { readArticleOverview } = await import('../laws/society/memory-wiki/lib/article-tree/root-overview.js');
const { readArticleLead } = await import('../laws/society/memory-wiki/lib/article-tree/branch-lead.js');
const { parseQuery } = await import('../laws/society/archive/lib/query.js');

const initialMessages = [{ role: 'user', content: 'Keep the source material for this window.' }];
const attempts = [];
const truncated = new Error('AI output was truncated');
const recovered = await requestArticleEdit(initialMessages, async (messages, tokens) => {
  attempts.push(tokens);
  assert.deepEqual(messages.slice(0, initialMessages.length), initialMessages);
  if (tokens > 8000) assert.match(messages.at(-1).content, /1〜2記事/);
  if (tokens < 32000) throw truncated;
  return 'complete';
});
assert.equal(recovered, 'complete');
assert.deepEqual(attempts, [8000, 16000, 32000]);
assert.equal(initialMessages.length, 1);
let unexpectedAttempts = 0;
await assert.rejects(requestArticleEdit(initialMessages, async () => {
  unexpectedAttempts++;
  throw new Error('OpenAI HTTP 401');
}), /OpenAI HTTP 401/);
assert.equal(unexpectedAttempts, 1);
await assert.rejects(requestArticleEdit(initialMessages, async () => { throw truncated; }), isTruncatedArticleOutput);

const db = new Database(':memory:');
const tree = new ArticleTree(db, () => true);
const source = (id, content) => ({
  id, content, channelId: 'public', authorId: 'author', authorName: 'A',
  createdAt: 1000, editedAt: null, replyTo: null
});
const originals = [
  source('message-1', '橋の見回りを始めた。結果は翌日の発表を見て。'),
  source('message-2', '翌日の発表。見回りは二人で行い、異常はなかった。'),
  source('message-3', 'おつかれ！')
];
const conversations = originals.map((original, index) => ({ id: `c${index + 1}`, sources: [original] }));
const receipt = (call, name, args = {}) => ({
  choices: [{ message: { tool_calls: [{ id: `call-${call}`, type: 'function',
    function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }]
});
const lastTool = ({ messages }) => JSON.parse(messages.filter(message => message.role === 'tool').at(-1).content);
let requestCount = 0;
let validEvidence = true;
const input = {
  guildId: 'check-guild',
  windowId: 'check-tool-editor',
  tree,
  conversations,
  searchSources: () => [],
  readSources: () => [],
  assertEvidence(observed) {
    assert.ok(validEvidence, 'fixture original was revoked');
    for (const original of originals) assert.equal(observed.get(original.id)?.content, original.content);
  },
  async request(next) {
    assert.equal(next.final, false);
    await next.beforeSend();
    next.consumeRequest({ model: 'mock' });
    assert.equal(tree.hasWindow(input.windowId), false, 'staging does not publish');
    assert.equal(tree.read('topics/bridge'), null, 'staged articles are visible to the editor only');
    const round = requestCount++;
    if (round === 0) {
      const originalsInput = next.messages.find(message => message.role === 'user').content;
      assert.doesNotMatch(originalsInput, / \| aliases: /);
      assert.match(originalsInput, /u1 = author/u);
      return receipt(round, 'save_articles', { edits: [
        { path: 'topics/bridge', title: '橋の見回り', paragraphs: [{ text: '作り話。', sourceIds: ['invented'] }] },
        { path: 'topics/bridge/report', title: '翌日の発表',
          paragraphs: [{ text: '見回りは二人で行い、異常はなかった。', sourceIds: ['m2'] }] }
      ], finish: true });
    }
    if (round === 1) {
      assert.equal(lastTool(next).ok, false);
      assert.deepEqual(lastTool(next).edits.map(edit => edit.ok), [false, true]);
      return receipt(round, 'save_articles', { edits: [{ path: 'topics/bridge', title: '橋の見回り',
        paragraphs: [{ text: '橋の見回りを始めた。翌日の発表で結果が出た。', sourceIds: ['m1'],
          links: [{ text: '翌日の発表', path: 'topics/bridge/report' }] }] }], finish: true });
    }
    if (round === 2) {
      const status = lastTool(next);
      assert.equal(status.edits[0].paragraphs[0].key, 'p1');
      assert.deepEqual(status.missing, ['c3']);
      assert.deepEqual(status.pendingLinks, []);
      throw new Error('simulated process interruption after staging');
    }
    if (round === 3) return receipt(round, 'inspect_wiki', { requests: [
      { path: 'topics/bridge', paragraph: 'p1' }, { query: '発表', path: 'topics/bridge' }
    ] });
    if (round === 4) {
      const [opened, searched] = lastTool(next);
      assert.match(opened.page.paragraph.text, /橋の見回り/);
      assert.equal(opened.children[0].path, 'topics/bridge/report');
      assert.deepEqual(searched.matches.map(x => x.path), ['topics/bridge/report']);
      return receipt(round, 'save_articles', { edits: [{ path: 'topics/bridge',
        paragraphs: [{ key: 'p1', text: '橋の見回りを開始し、翌日の発表で結果を伝えた。', sourceIds: ['m1'],
          links: [{ text: '翌日の発表', path: 'topics/bridge/report' }] }] }],
        skipped: [{ id: 'c3', reason: '挨拶だけで新しい出来事がない。' }], finish: true });
    }
    assert.fail('save_articles should conclude without generating a final response');
  }
};

await assert.rejects(editArticleWindow(input), /simulated process interruption/);
assert.equal(tree.hasWindow(input.windowId), false);
const result = await editArticleWindow(input);
assert.equal(requestCount, 5);
assert.equal(result.draft.pages.length, 2);
assert.equal(result.draft.pages.find(page => page.path === 'topics/bridge').paragraphs.length, 1);
assert.match(result.draft.pages.find(page => page.path === 'topics/bridge').paragraphs[0].text, /\[\[topics\/bridge\/report\|翌日の発表\]\]/);
assert.deepEqual(result.draft.skipped.map(row => row.id), ['c3']);

// A crash after save_articles and before publication can recover the same draft
// from the editor checkpoint without asking the model to write it again.
const resumed = await editArticleWindow({ ...input, request: () => assert.fail('completed draft must be reused') });
assert.deepEqual(resumed.draft, result.draft);
validEvidence = false;
await assert.rejects(editArticleWindow(input), /fixture original was revoked/);
validEvidence = true;

const publish = () => tree.publish(input.windowId, resumed.draft, resumed.observed, conversations, { scopedPages: true });
const published = db.transaction(() => {
  resumed.assertCurrent();
  return publish();
}).immediate();
assert.throws(resumed.assertCurrent, /article page changed during editing/);
assert.deepEqual(published, publish());
assert.equal(published.covered, 2);
assert.equal(published.skipped, 1);
assert.equal(published.links, 1);
assert.equal(tree.read('topics/bridge').paragraphs.length, 1);
assert.equal(tree.hasWindow(input.windowId), true);
assert.deepEqual(new ArticleTree(db, original => original.id !== originals[0].id)
  .citingPassages('topics/bridge/report', 6), []);

// A later conversation updates the existing subject paragraph with both sets of original evidence.
{
  const nextSource = source('follow-up', '二人で見回るのは昼夜の引き継ぎのため。');
  const previous = tree.read('topics/bridge').paragraphs[0];
  const getSource = id => originals.find(original => original.id === id);
  let step = 0;
  const followup = await editArticleWindow({ ...input, windowId: 'subject-follow-up',
    conversations: [{ id: 'followup', sources: [nextSource] }], getSource, assertEvidence() {},
    async request(next) {
      await next.beforeSend();
      next.consumeRequest();
      const turn = step++;
      if (!turn) return receipt(turn, 'inspect_wiki', { requests: [{ path: 'topics/bridge/report' }] });
      if (turn === 1) {
        const [backlink] = lastTool(next)[0].citedBy;
        assert.equal(backlink.path, 'topics/bridge');
        assert.equal(backlink.paragraph, previous.id);
        assert.match(backlink.text, /翌日の発表/);
        return receipt(turn, 'inspect_wiki', { requests: [{ path: backlink.path, paragraph: backlink.paragraph, evidence: true }] });
      }
      assert.match(lastTool(next)[0].originals[0], /橋の見回りを始めた/);
      return receipt(turn, 'save_articles', { edits: [{ path: 'topics/bridge', paragraphs: [{ id: previous.id,
        text: '橋では昼夜の引き継ぎのため二人で見回る。結果は翌日の発表にまとまっている。', sourceIds: [nextSource.id, originals[0].id],
        links: [{ text: '翌日の発表', path: 'topics/bridge/report' }] }] }], finish: true });
    }
  });
  tree.publish('subject-follow-up', followup.preparePublication(), followup.observed, [{ id: 'followup', sources: [nextSource] }]);
  const revised = tree.read('topics/bridge').paragraphs;
  assert.equal(revised.length, 1);
  assert.equal(revised[0].id, previous.id);
  assert.deepEqual(new Set(revised[0].sourceIds), new Set([nextSource.id, originals[0].id]));
  assert.match(revised[0].text, /\[\[topics\/bridge\/report\|翌日の発表\]\]/u);
}

// Resume an in-flight malformed search from a checkpoint written before the fix.
{
  let oldFailure = true;
  let round = 0;
  const searchInput = { ...input, windowId: 'malformed-search', conversations: [], assertEvidence() {},
    searchSources(query) {
      if (oldFailure) throw new Error('simulated old search failure');
      parseQuery(query);
      return [];
    },
    async request(next) {
      await next.beforeSend();
      next.consumeRequest();
      const step = round++;
      if (step === 0) return receipt(step, 'search_originals', { query: '見回り )' });
      assert.match(lastTool(next).error, /検索式を解釈できません/);
      return receipt(step, 'save_articles', { finish: true });
    }
  };
  await assert.rejects(editArticleWindow(searchInput), /simulated old search failure/);
  oldFailure = false;
  assert.deepEqual((await editArticleWindow(searchInput)).draft.pages, []);
  assert.equal(round, 2, 'the in-flight search receives feedback without paying for the same model response twice');
}

// A sparse channel can produce more conversations than the editor's tool budget.
const decisions = Array.from({ length: 54 }, (_, index) => ({
  id: `sparse-${index}`, reason: '挨拶のみ。'
}));
let batchRequest = 0;
const sparse = await editArticleWindow({
  ...input,
  windowId: 'sparse-window',
  conversations: decisions.map(({ id }) => ({ id, sources: [source(`message-${id}`, 'こんにちは')] })),
  assertEvidence() {},
  async request(next) {
    await next.beforeSend();
    next.consumeRequest();
    const round = batchRequest++;
    if (round === 0) {
      return receipt(round, 'save_articles', { skipped: [decisions[0], { id: 'out-of-scope' }] });
    }
    if (round === 1) {
      assert.equal(lastTool(next).ok, false);
      return receipt(round, 'save_articles', { finish: true });
    }
    if (round === 2) {
      assert.equal(lastTool(next).skipped, 0, 'an invalid batch leaves every decision pending');
      return receipt(round, 'save_articles', { skipped: decisions, finish: true });
    }
    assert.fail('the editor should finish the entire window in three requests');
  }
});
assert.equal(batchRequest, 3);
assert.deepEqual(sparse.draft.skipped, decisions);

// Two workers can publish additions to a shared page, including when the
// second worker restores its journal after the first has already published.
const sharedPath = 'topics/shared';
const makeWriter = (id, title, edit = {}) => {
  const original = source(id, title);
  const observed = new Map([[id, original]]);
  const conversations = [{ id: 'c1', sources: [original] }];
  const stage = new ArticleDraftStage(tree, observed, conversations, true);
  const publish = (draft = stage.finish([])) => tree.publish(id, draft, observed, conversations, { scopedPages: true });
  stage.edit({ path: sharedPath, title, paragraphs: [{ text: title, sourceIds: [id], ...edit }] });
  return { stage, publish, observed, conversations };
};
const first = makeWriter('parallel-first', '最初の見出し');
const second = makeWriter('parallel-second', '別名として残る見出し');
const journal = second.stage.checkpoint();
second.stage.finish([]);
first.publish();
const restored = new ArticleDraftStage(tree, second.observed, second.conversations, true);
assert.throws(() => restored.restore(journal), ArticleEditConflict, 'a concurrent first edition must read the new article before composing');
const other = makeWriter('additional-source', '独立した節');
const updatedJournal = other.stage.checkpoint();
const parallel = makeWriter('parallel-third', '別の節');
parallel.publish();
other.stage.restore(updatedJournal);
other.publish();
assert.equal(tree.read(sharedPath).title, '別の節');
assert.ok(tree.read(sharedPath).aliases.includes('独立した節'));
assert.deepEqual(tree.read(sharedPath).paragraphs.map(p => p.sourceIds), [['parallel-first'], ['parallel-third'], ['additional-source']]);

const saved = tree.read(sharedPath).paragraphs[0].id;
const replacement = makeWriter('parallel-replace', '併行した修正', { id: saved });
const addition = makeWriter('parallel-add', '併行した追記');
addition.publish();
assert.throws(() => replacement.stage.finish([]), ArticleEditConflict);
assert.equal(tree.read(sharedPath).paragraphs[0].text, '最初の見出し');

// The head of the queue discards a completed stale checkpoint and composes
// against the latest committed article before it advances the cursor.
const recoveredSource = source('parallel-recovered', '共同作業の引き継ぎが完了した。');
let recoveryRequests = 0;
const recoveryInput = {
  tree, guildId: 'check-guild', windowId: 'parallel-recovered', appendRebase: true,
  conversations: [{ id: 'recovery', sources: [recoveredSource] }],
  searchSources: () => [], readSources: () => [], assertEvidence() {},
  async request(next) {
    await next.beforeSend();
    next.consumeRequest();
    const turn = recoveryRequests++;
    if (turn === 1) return receipt(turn, 'inspect_wiki', { requests: [{ path: sharedPath, paragraph: saved }] });
    if (turn === 2) assert.match(lastTool(next)[0].page.paragraph.text, /最新の見出し/);
    return receipt(turn, 'save_articles', { edits: [{ path: sharedPath, paragraphs: [
      { id: saved, text: recoveredSource.content, sourceIds: ['m1'] }
    ] }], finish: true });
  }
};
const stale = await editArticleWindow(recoveryInput);
makeWriter('parallel-current', '最新の見出し', { id: saved }).publish();
let recoveryConflicts = 0;
const { receipt: recoveredWindow } = await publishArticleDraft(() => Promise.resolve(stale),
  () => editArticleWindow({ ...recoveryInput, redraftCompleted: true }), edit => tree.publish(recoveryInput.windowId, edit.preparePublication(),
    edit.observed, recoveryInput.conversations, { scopedPages: true }), () => {
    assert.equal(tree.hasWindow(recoveryInput.windowId), false);
    recoveryConflicts++;
  });
assert.equal(recoveryConflicts, 1);
assert.equal(recoveryRequests, 3);
assert.equal(recoveredWindow.covered, 1);
assert.equal(tree.read(sharedPath).paragraphs[0].text, recoveredSource.content);
const exhausted = new ArticleEditConflict(sharedPath);
const rejectConflict = () => Promise.reject(exhausted);
await assert.rejects(publishArticleDraft(rejectConflict, rejectConflict, () => assert.fail('no draft'),
  () => {}), error => error === exhausted && error.retryable);
assert.deepEqual(db.pragma('foreign_key_check'), []);

db.close();

// The same tools rewrite a root and parent from originals without advancing the history cursor.
{
  const wiki = new Database(':memory:');
  const tree = new ArticleTree(wiki);
  const path = 'events/bridge';
  const parent = source('parent-original', '橋の見回りを始めた。');
  const child = source('child-original', '夜の見回りを二人で行った。');
  const known = new Map([[parent.id, parent], [child.id, child]]);
  const paragraph = (text, id) => ({ text, sourceIds: [id] });
  const page = (path, title, paragraphs) => ({ path, title, paragraphs, aliases: [], summary: '' });
  tree.publish('seed', { pages: [page('events', '出来事', [paragraph(parent.content, parent.id)]),
    page(path, '橋', [paragraph(child.content, child.id)])], skipped: [] }, known, []);
  let round = 0;
  let first = true;
  const edit = () => editWikiNavigation(wiki, tree, () => true, {
    guildId: 'navigation-proof', getSource: id => known.get(id), searchSources: () => [], readSources: () => [],
    assertEvidence: observed => { for (const [id, original] of observed) assert.deepEqual(known.get(id), original); },
    assertScope() {},
    async request(next) {
      await next.beforeSend();
      next.consumeRequest();
      const step = round++;
      if (step === 0) return receipt(step, 'inspect_wiki', { requests: [
        { path, paragraph: tree.read(path).paragraphs.at(-1).id, evidence: true }, { path: 'events' }, { path: '' }
      ] });
      if (step === 1 && first) return receipt(step, 'save_articles', { edits: [
        { path: '', paragraphs: [paragraph('根拠不明。', 'unopened')] }
      ], finish: true });
      if (first) assert.equal(lastTool(next).ok, false);
      else assert.match(lastTool(next)[0].originals[0], /m1/);
      const text = first ? child.content : '雪の日も二人で見回りをした。';
      return receipt(step, 'save_articles', { edits: [
        ...(first ? [{ path: '', paragraphs: [{ ...paragraph('夕方になると橋の様子を二人で見に行った。', 'm1'), heading: 'このサーバー',
          links: [{ text: '橋', path }] }] }] : []),
        { path: 'events', paragraphs: [{ ...paragraph('橋の記録。' + text, 'm1'), links: [{ text: '橋', path }] }] },
        ...(!first ? [{ path, paragraphs: [paragraph('雪の日も二人で担当する橋の見回り。', 'm1')] }] : [])
      ], finish: true });
    }
  });
  assert.deepEqual(await edit(), { root: 1, pages: 1 });
  const root = readArticleOverview(wiki, () => true);
  assert.match(root.text, /^## このサーバー\n\n夕方/u);
  assert.deepEqual(root.sections[0].paths, [path]);
  assert.equal(readArticleOverview(wiki, () => false).text, '');
  assert.equal(await edit(), null, 'the same descendants do not trigger another call');
  const snow = source('snow', '雪の日も二人で見回りをした。');
  known.set(snow.id, snow);
  tree.publish('snow-day', { pages: [page(path, '橋', [paragraph(snow.content, snow.id)])], skipped: [] }, known, []);
  first = false;
  round = 0;
  assert.deepEqual(await edit(), { root: 0, pages: 2 });
  assert.equal(readArticleLead(wiki, path, () => true).sections[0].text, '雪の日も二人で担当する橋の見回り。');
  const branch = readArticleLead(wiki, 'events', () => true);
  assert.match(branch.sections[0].text, /雪の日/);
  assert.doesNotMatch(branch.sections[0].text, /夜の見回り/);
  assert.equal(branch.sections.length, 1);
  assert.equal(readArticleLead(wiki, 'events', () => false).sections.length, 0);
  assert.match(tree.read('events').paragraphs[0].text, /\[\[events\/bridge\|橋\]\]/);
  assert.equal(tree.read('events').paragraphs[1].text, parent.content);
  assert.deepEqual(readArticleOverview(wiki, () => true), root);
  assert.equal(wiki.prepare('SELECT count(*) FROM article_windows').pluck().get(), 2);
  wiki.prepare('UPDATE article_root_overview SET updated_at=0 WHERE id=1').run();
  wiki.prepare('UPDATE article_pages SET updated_at=updated_at+1000 WHERE path=?').run('events');
  wiki.prepare('UPDATE article_editorial_review SET reviewed_at=0 WHERE path=?').run('');
  const review = async (args) => {
    let requests = 0;
    return editWikiNavigation(wiki, tree, () => true, {
      guildId: 'navigation-proof', getSource: () => undefined, searchSources: () => [], readSources: () => [],
      assertEvidence: observed => assert.equal(observed.size, 0), assertScope() {},
      async request(next) {
        assert.equal(++requests, 1);
        await next.beforeSend();
        next.consumeRequest();
        return receipt(0, 'save_articles', { ...args, finish: true });
      }
    });
  };
  assert.deepEqual(await review({ edits: [{ path: '', paragraphs: [{ id: 1 }] }] }), { root: 1, pages: 0 });
  assert.deepEqual(readArticleOverview(wiki, () => true), root);
  // Use a distinct due interval for the no-op review.
  wiki.prepare('UPDATE article_root_overview SET updated_at=1 WHERE id=1').run();
  wiki.prepare('UPDATE article_editorial_review SET reviewed_at=0 WHERE path=?').run('');
  tree.publish('child-only', { pages: [page(path, '橋', [paragraph('橋の道具も点検した。', child.id)])], skipped: [] }, known, []);
  assert.deepEqual(await review({}), { root: 0, pages: 0 });
  assert.equal(await review({}), null, 'reviewing without a rewrite still advances the review interval');
  assert.deepEqual(readArticleOverview(wiki, () => true), root);

  const missing = ['culture', 'projects', 'technology'];
  tree.publish('new-branches', { pages: missing.map(parentPath =>
    page(parentPath + '/child', parentPath, [paragraph(child.content, child.id)])), skipped: [] }, known, []);
  tree.publish('old-branch-edited', { pages: [page(path, '橋', [paragraph(snow.content, snow.id)])], skipped: [] }, known, []);
  await editWikiNavigation(wiki, tree, () => true, {
    guildId: 'navigation-proof', getSource: id => known.get(id), searchSources: () => [], readSources: () => [],
    assertEvidence() {}, assertScope() {},
    async request(next) {
      await next.beforeSend();
      next.consumeRequest();
      const request = next.messages.find(message => message.role === 'user').content;
      const targets = JSON.parse(request.slice(request.indexOf('\n') + 1));
      assert.deepEqual(targets.map(target => target.path), [...missing, path]);
      return receipt(0, 'save_articles', { finish: true });
    }
  });
  wiki.close();
}
// A project can identify a contributor before they have a profile. The editor gets the exact
// passages, can read their authors' originals, and writes a sourced, linkable first edition.
{
  const db = new Database(':memory:');
  const tree = new ArticleTree(db);
  const a = { ...source('source-a', '共通ライブラリの引き継ぎを担当する。'), authorId: '42', authorName: '編集者' };
  const b = { ...source('source-b', '共同開発用のリポジトリを移管した。'), authorId: '42', authorName: '編集者' };
  const known = new Map([a, b].map(item => [item.id, item]));
  const chats = [a, b].map(original => ({ id: original.id, sources: [original] }));
  const titles = ['共通ライブラリの引き継ぎ', '共同開発リポジトリの移管'];
  let ingestTurn = 0;
  const intake = await editArticleWindow({
    tree, guildId: 'cross-project', windowId: 'projects', conversations: chats, bottomUp: true,
    searchSources: () => [], readSources: () => [], assertEvidence() {},
    async request(next) {
      await next.beforeSend();
      next.consumeRequest();
      if (ingestTurn++ === 0) {
        return receipt(0, 'save_articles', { edits: [{ path: 'people/u1', title: '編集者',
          paragraphs: [{ text: a.content, sourceIds: ['m1'], subjectIds: ['u1'] }] }], finish: true });
      }
      assert.match(lastTool(next).edits[0].error, /episode or topic/);
      return receipt(1, 'save_articles', { edits: [a, b].map((item, index) => ({
        title: titles[index],
        paragraphs: [{ text: '2024年10月、' + item.content, sourceIds: ['m' + (index + 1)], subjectIds: ['u1'] }]
      })), finish: true });
    }
  });
  tree.publish('projects', intake.preparePublication(), intake.observed, chats);
  assert.equal(tree.read('people/42'), null);
  const project = tree.search(titles[0], 5)[0].path;
  assert.match(tree.read(project).paragraphs[0].text, /^2024年/u);
  let step = 0;
  const result = await editWikiNavigation(db, tree, () => true, {
    guildId: 'cross-project', bottomUp: true, searchSources: () => [], readSources: () => [], getSource: id => known.get(id),
    assertEvidence() {}, assertScope() {},
    async request(next) {
      await next.beforeSend();
      next.consumeRequest();
      const turn = step++;
      if (!turn) {
        const text = next.messages.find(m => m.role === 'user').content;
        const profile = JSON.parse(text.split('\n')[1]).find(t => t.path === 'people/42');
        assert.equal(profile.title, a.authorName);
        assert.equal(profile.passages.length, 2);
        return receipt(turn, 'inspect_wiki', { requests: profile.passages.map(item => ({ ...item, evidence: true })) });
      }
      if (turn === 1) return receipt(turn, 'save_articles', { edits: [{ path: 'people/42',
        paragraphs: [{ text: '１０月２６日、編集者が引き継ぎを担当した。', sourceIds: ['m1'] }] }], finish: true });
      assert.match(lastTool(next).edits[0].error, /Start a profile paragraph/);
      return receipt(turn, 'save_articles', { edits: [{ path: 'people/42', paragraphs: [{
        text: '共同開発に向けて引き継ぎやリポジトリの移管を担当した。', sourceIds: ['m1', 'm2'], links: [{ text: '引き継ぎ', path: project }]
      }] }, { path: '', paragraphs: [{ text: '共同開発を進めている。', sourceIds: ['m1'] }] }], finish: true });
    }
  });
  assert.equal(result.pages, 1);
  const profile = tree.read('people/42');
  assert.equal(db.prepare('SELECT 1 FROM article_hierarchy WHERE path=?').get(profile.path), undefined);
  assert.equal(profile.title, a.authorName);
  assert.deepEqual(profile.paragraphs[0].subjectIds, ['42']);
  assert.deepEqual(new Set(profile.paragraphs[0].sourceIds), new Set(known.keys()));
  assert.ok(profile.paragraphs[0].text.includes('[[' + project + '|引き継ぎ]]'));

  const first = { ...source('launch-first', '試験公開は招待だけで始める。'), authorId: '42' };
  const later = { ...source('launch-later', '試験で見つかった不具合を直し、全員に公開した。'),
    authorId: '42', createdAt: first.createdAt + 7 * 86_400_000 };
  known.set(first.id, first);
  known.set(later.id, later);
  const eventPath = 'events/launch';
  tree.publish('event', { pages: [{ path: eventPath, title: '試験公開と本公開', aliases: [], summary: '',
    paragraphs: [{ text: first.content, sourceIds: [first.id], subjectIds: ['42'] }] }], skipped: [] }, known, []);
  const windows = db.prepare('SELECT count(*) FROM article_windows').pluck().get();
  const original = tree.read(eventPath).paragraphs[0];
  const root = db.prepare('SELECT * FROM article_root_overview').all();
  let detailStep = 0;
  const details = await editWikiNavigation(db, tree, () => true, {
    guildId: 'cross-project', detailPaths: ['people/42', eventPath],
    searchSources(query) { assert.equal(query, '公開'); return [first, later]; },
    readSources: () => [], getSource: id => known.get(id), assertEvidence() {}, assertScope() {},
    async request(next) {
      await next.beforeSend();
      next.consumeRequest();
      const turn = detailStep++;
      if (!turn) {
        const text = next.messages.find(m => m.role === 'user').content;
        const targets = JSON.parse(text.slice(text.indexOf('\n') + 1));
        assert.deepEqual(new Set(targets.map(t => t.path)), new Set(['people/42', eventPath]));
        assert.match(next.messages[0].content, /発端、主要な判断や反応、決着、その後/);
        assert.doesNotMatch(next.messages[0].content, /親記事|空の path|候補は/);
        const save = next.tools.find(tool => tool.function.name === 'save_articles');
        assert.deepEqual(Object.keys(save.function.parameters.properties.edits.items.properties), ['path', 'paragraphs']);
        return receipt(turn, 'search_originals', { query: '公開' });
      }
      return receipt(turn, 'save_articles', { edits: [
        { path: 'people/42', paragraphs: [{ text: '公開を段階的に進めた。', sourceIds: ['m1', 'm2'],
          links: [{ text: '公開', path: eventPath }] }] },
        { path: eventPath, paragraphs: [
          { text: '試験から本公開へ移った。', sourceIds: ['m1', 'm2'] },
          { heading: '試験の開始', text: '当初は招待で参加者を募った。', sourceIds: ['m1'] },
          { heading: '本公開', text: '不具合を修正して参加範囲を広げた。', sourceIds: ['m2'] }
        ] }
      ], finish: true });
    }
  });
  assert.deepEqual(details, { root: 0, pages: 2 });
  const event = tree.read(eventPath);
  assert.ok(event.paragraphs.some(paragraph => paragraph.id === original.id));
  assert.ok(event.paragraphs.some(paragraph => paragraph.text.includes('本公開') && paragraph.sourceIds.includes(later.id)));
  assert.match(tree.read('people/42').paragraphs[0].text, /\[\[events\/launch\|公開\]\]/u);
  assert.equal(db.prepare('SELECT count(*) FROM article_windows').pluck().get(), windows);
  assert.deepEqual(db.prepare('SELECT * FROM article_root_overview').all(), root);
  db.close();
}
// First editions become searchable before classification. Putting them in a
// sourced parent later preserves the links and original paragraph evidence.
{
  const wiki = new Database(':memory:');
  const tree = new ArticleTree(wiki);
  const failure = source('fixture-outage', '通知が二重送信されたので、テスト中は通知を止める。');
  const nickname = source('fixture-nickname', '二重送信がきっかけで、この通知を「こだま」と呼ぶようになった。');
  const evidence = [failure, nickname];
  const scope = new Map(evidence.map(original => [original.id, original]));
  const titles = ['通知の二重送信', 'こだま'];
  const request = async next => {
    await next.beforeSend();
    next.consumeRequest();
    assert.doesNotMatch(next.messages[0].content, /企画は projects/u);
    return receipt(0, 'save_articles', { edits: evidence.map((original, i) => ({
      title: titles[i], paragraphs: [{ text: original.content, sourceIds: ['m' + (i + 1)] }]
    })), finish: true });
  };
  const input = { guildId: 'bottom-up-fixture', windowId: 'first-editions', tree, bottomUp: true,
    conversations: evidence.map(original => ({ id: original.id, sources: [original] })),
    getSource: id => scope.get(id), searchSources: () => [], readSources: () => [], assertEvidence() {}, request };
  const drafted = await editArticleWindow(input);
  tree.publish(input.windowId, drafted.preparePublication(), drafted.observed, input.conversations);
  const pages = titles.map(title => tree.search(title, 5)[0]);
  const [failurePath, nicknamePath] = pages.map(page => page.path);
  const paragraph = tree.read(failurePath).paragraphs[0];
  assert.match(failurePath, /^~articles\//);
  assert.equal(tree.parentOf(failurePath), null);
  assert.deepEqual(tree.listChildren(''), []);

  let step = 0;
  const compose = () => editWikiNavigation(wiki, tree, () => true, {
    bottomUp: true, guildId: input.guildId, getSource: input.getSource, searchSources: input.searchSources,
    readSources: input.readSources, assertEvidence() {}, assertScope() {},
    async request(next) {
      await next.beforeSend();
      next.consumeRequest();
      switch (step++) {
        case 0: return receipt(0, 'inspect_wiki', { requests: pages.map(page => ({ path: page.path, evidence: true })) });
        case 1: return receipt(1, 'save_articles', { edits: [
          { title: '通知の連続受信', paragraphs: [
            { text: '二重送信が見つかった間は通知を止めた。', sourceIds: ['m1'],
              links: [{ text: '二重送信', path: failurePath }] }
          ] }
        ], finish: true });
        case 2:
          assert.match(lastTool(next).edits[0].error, /distinct originals from at least two linked articles/);
          return receipt(2, 'save_articles', { edits: [
          { path: '', paragraphs: [
            { text: 'このサーバーでは通知ボットを試験し、二重に届いた通知を「こだま」と呼んでいた。', sourceIds: ['m1', 'm2'],
              links: [{ text: 'こだま', path: nicknamePath }] },
            { heading: '通知の試験', text: '二重送信が見つかった間は通知を止めた。', sourceIds: ['m1'] }
          ] },
          { title: '通知ボットの試験', paragraphs: [
            { text: '通知の二重送信は、「こだま」という呼び名の由来になった。', sourceIds: ['m1', 'm2'],
              links: [{ text: '通知の二重送信', path: failurePath }, { text: 'こだま', path: nicknamePath }] },
            { heading: '二重送信への対応', text: '二重送信が見つかり、テスト中の通知を停止した。', sourceIds: ['m1'] }
          ] }
        ], finish: false });
        case 3: throw new Error('interrupted after staging a sourced concept');
        case 4:
          assert.deepEqual(lastTool(next).edits.map(edit => edit.ok), [true, true]);
          return receipt(4, 'save_articles', { finish: true });
        default: assert.fail('The composition should finish through the save tool.');
      }
    }
  });
  await assert.rejects(compose(), /interrupted after staging a sourced concept/);
  assert.ok(tree.search('通知ボットの試験').every(page => page.title !== '通知ボットの試験'));
  const result = await compose();
  assert.equal(result.pages, 1);
  const topic = tree.search('通知ボットの試験').find(page => page.title === '通知ボットの試験');
  assert.ok(topic);
  for (const path of [topic.path, failurePath, nicknamePath]) assert.equal(tree.parentOf(path), null);
  assert.deepEqual(tree.read(failurePath).paragraphs[0], paragraph);
  assert.equal(tree.read(topic.path).paragraphs.length, 2);
  assert.match(tree.read(topic.path).paragraphs[0].text, /\[\[~articles\/[\da-f]+\|こだま\]\]」という呼び名/);
  const overview = readArticleOverview(wiki, () => true);
  assert.match(overview.lead, /こだま/);
  assert.doesNotMatch(overview.lead, /\[\[/);
  assert.match(overview.text, /\[\[~articles\/[\da-f]+\|こだま\]\]/);
  assert.match(overview.text, /通知を止めた/);
  const revoked = readArticleOverview(wiki, source => source.id !== nickname.id);
  assert.equal(revoked.lead, '', 'an unavailable introduction must not be replaced by a body paragraph');
  assert.doesNotMatch(revoked.text, /こだま/);

  // Revising the whole root keeps the selected entry and drops detail better left in its article.
  const revision = await editWikiNavigation(wiki, tree, () => true, {
    bottomUp: true, force: true, guildId: input.guildId, getSource: input.getSource,
    searchSources: input.searchSources, readSources: input.readSources,
    assertEvidence() {}, assertScope() {},
    async request(next) {
      await next.beforeSend();
      next.consumeRequest();
      const targets = JSON.parse(next.messages.find(message => message.role === 'user').content.split('\n')[1]);
      assert.ok(targets.find(target => target.path === '').samples.includes(nicknamePath));
      return receipt('root-edition-save', 'save_articles', { edits: [
        { path: '', paragraphs: [{ id: 1 }] }
      ], finish: true });
    }
  });
  assert.deepEqual(revision, { root: 1, pages: 0 });
  assert.deepEqual(readArticleOverview(wiki, () => true).sections, [overview.sections[0]]);
  assert.deepEqual(tree.read(failurePath).paragraphs[0], paragraph);

  const oldPaths = ['legacy-folder/one', 'legacy-folder/two'];
  tree.publish('legacy-folders', { pages: oldPaths.map((path, i) => ({
    path, title: '旧記事 ' + (i + 1), aliases: [], summary: '',
    paragraphs: [{ text: evidence[i].content, sourceIds: [evidence[i].id] }]
  })), skipped: [] }, scope, []);
  let reviewedLegacy = false;
  await editWikiNavigation(wiki, tree, () => true, {
    bottomUp: true, force: true, guildId: input.guildId, getSource: input.getSource, searchSources: input.searchSources,
    readSources: input.readSources, assertEvidence() {}, assertScope() {},
    async request(next) {
      await next.beforeSend();
      next.consumeRequest();
      const context = next.messages.find(message => message.role === 'user').content.split('\n');
      assert.ok(JSON.parse(context[1]).every(target => target.path !== 'legacy-folder'));
      const candidatePaths = JSON.parse(context[3]).map(candidate => candidate.path);
      assert.ok(oldPaths.every(path => candidatePaths.includes(path)));
      reviewedLegacy = true;
      return receipt(0, 'save_articles', { finish: true });
    }
  });
  assert.ok(reviewedLegacy);

  const rootCandidate = oldPaths[0];
  const previousParent = tree.parentOf(rootCandidate);
  tree.publish('legacy-follow-up', { pages: [{ path: rootCandidate, title: '旧記事 1', aliases: [], summary: '',
    paragraphs: [{ text: '試験中に通知を一時停止した。', sourceIds: [failure.id] }] }], skipped: [] }, scope, []);
  await editWikiNavigation(wiki, tree, () => true, {
    bottomUp: true, force: true, guildId: input.guildId, getSource: input.getSource, searchSources: input.searchSources,
    readSources: input.readSources, assertEvidence() {}, assertScope() {},
    async request(next) {
      await next.beforeSend();
      next.consumeRequest();
      if (!next.messages.some(message => message.role === 'tool')) {
        return receipt('root-inspect', 'inspect_wiki', { requests: [{ path: rootCandidate, evidence: true }] });
      }
      return receipt('root-link', 'save_articles', { edits: [
        { path: '', paragraphs: [{ text: '通知ボットの試験を行った。', sourceIds: ['m1'],
          links: [{ text: '通知ボットの試験', path: rootCandidate }] }] }
      ], finish: true });
    }
  });
  assert.equal(tree.parentOf(rootCandidate), previousParent);
  assert.ok(readArticleOverview(wiki, () => true).text.includes('[[' + rootCandidate + '|通知ボットの試験]]'));
  wiki.close();
}
// Links can point to other edits in the draft. An unfinished target is plain prose
// when the editor completes, even if the saved checkpoint still contains the marker.
{
  const windowId = 'finish-uncreated-link';
  const item = originals[0];
  const linkDb = new Database(':memory:');
  const linkTree = new ArticleTree(linkDb);
  linkTree.publish('link-target', { pages: [{ path: 'topics/bridge/report', title: '橋の発表',
    summary: '', aliases: [], paragraphs: [{ text: item.content, sourceIds: [item.id] }] }], skipped: [] },
  new Map([[item.id, item]]), []);
  const linkInput = { ...input, tree: linkTree, windowId, conversations: [{ id: 'link-case', sources: [item] }],
    assertEvidence: observed => assert.deepEqual([...observed.keys()], [item.id]) };
  const ready = await editArticleWindow({ ...linkInput,
    async request(next) {
      await next.beforeSend();
      next.consumeRequest();
      return receipt(0, 'save_articles', { edits: [{ path: 'topics/bridge-memo', title: '橋の記録',
        paragraphs: [{
          text: '橋の記録は未刊の概説と翌日の発表に触れている。',
          sourceIds: ['m1'],
          links: [{ text: '未刊の概説', path: 'topics/not-yet-written' },
            { text: '翌日の発表', path: 'topics/bridge/report' }]
        }]
      }], finish: true });
    }
  });
  const resumed = await editArticleWindow({ ...linkInput,
    request: () => assert.fail('the completed draft should replay without calling the model') });
  assert.deepEqual(resumed.preparePublication(), ready.preparePublication());
  const result = resumed.preparePublication().pages[0].paragraphs[0];
  assert.equal(result.text, '橋の記録は未刊の概説と[[topics/bridge/report|翌日の発表]]に触れている。');
  assert.deepEqual(result.sourceIds, [item.id]);
  linkDb.close();
}

console.log('article editor completion, resume, coverage, ordered appends, conflicts and bottom-up composition passed');
