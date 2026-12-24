import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { ArticleTree } from '../laws/society/memory-wiki/lib/article-tree/store.ts';
import { proposeArticleLinks } from '../laws/society/memory-wiki/lib/article-tree/link-review.ts';
import { articleReviewSignature, rankArticleReviewCandidates, reviewArticleLinks } from '../laws/society/memory-wiki/lib/article-tree/review.ts';

const page = (path, text, sourceIds = ['1']) => ({ path, title: path, summary: '', aliases: [], paragraphs: [{ id: 1, text, sourceIds }] });
const a = page('a', 'Alpha');
const b = page('b', '[[a|Alpha]] [[a|Alpha]] Beta');
const target = page('target', 'Atlas');
const candidate = (id, path, targetPath, extra = {}) => ({ id, path, paragraphId: 1, text: path === 'a' ? 'Alpha' : b.paragraphs[0].text,
  targetPath, label: 'Alpha', start: 0, ...extra });
const ranked = rankArticleReviewCandidates([a, b, target], [
  candidate(1, 'b', 'target', { match: 'term', contextMatches: 1 }),
  candidate(2, 'a', 'target', { match: 'name', sharedSources: 1 }),
  candidate(3, 'a', 'target', { match: 'term' }),
  candidate(4, 'b', 'a', { match: 'name' })
]);
assert.equal(ranked[0].id, 2, 'sparse, grounded page first');
assert.equal(ranked.filter(item => item.path === 'a' && item.targetPath === 'target').length, 1, 'one candidate per page pair');

const before = { path: 'source', title: 'Source', summary: '', aliases: [],
  paragraphs: [{ id: 1, text: 'Atlas and Project', sourceIds: ['1'] }] };
const after = { ...before, paragraphs: [{ ...before.paragraphs[0], text: '[[other|Atlas]] and Project' }] };
const targetBefore = { path: 'atlas', title: 'Atlas', summary: '', aliases: [],
  paragraphs: [{ id: 2, text: 'Project Atlas', sourceIds: ['2'] }] };
const targetAfter = { ...targetBefore, paragraphs: [{ ...targetBefore.paragraphs[0], text: '[[other|Project]] Atlas' }] };
const mentionBefore = { id: 10, path: 'source', paragraphId: 1, text: before.paragraphs[0].text,
  targetPath: 'atlas', label: 'Project', start: 10 };
const mentionAfter = { ...mentionBefore, text: after.paragraphs[0].text, start: 20 };
assert.equal(articleReviewSignature(mentionBefore, before, targetBefore),
  articleReviewSignature(mentionAfter, after, targetAfter), 'wiki markup does not reopen identical wording');

function fixture(sharedEvidence = false) {
  const db = new Database(':memory:');
  const tree = new ArticleTree(db);
  const sources = [
    { id: '1', channelId: 'c', authorId: 'a', authorName: 'A', createdAt: 1, editedAt: null, replyTo: null, content: 'Atlas appeared.' },
    { id: '2', channelId: 'c', authorId: 'b', authorName: 'B', createdAt: 2, editedAt: null, replyTo: null, content: 'Another record.' }
  ];
  const observed = new Map(sources.map(source => [source.id, source]));
  tree.publish('w', { pages: [
    { path: 'topics/mention', title: 'Mention', summary: '', aliases: [], paragraphs: [{ text: 'Atlas appeared.', sourceIds: ['1'] }] },
    { path: 'projects/atlas', title: 'Atlas', summary: '', aliases: [], paragraphs: sharedEvidence ? [
      ...Array.from({ length: 4 }, (_, i) => ({ text: `Another record ${i}.`, sourceIds: ['2'] })),
      { text: 'Atlas appeared as a continuation.', sourceIds: ['1'] }
    ] : [{ text: 'Another record.', sourceIds: ['2'] }] }
  ], skipped: [] }, observed, sources.map((source, i) => ({ id: `c${i}`, sources: [source] })));
  return { db, tree };
}

const old = fixture();
old.db.exec(`CREATE TABLE article_link_reviews (
  signature TEXT PRIMARY KEY, accepted INTEGER NOT NULL CHECK(accepted IN (0,1)), reviewed_at INTEGER NOT NULL,
  path TEXT NOT NULL, paragraph_id INTEGER NOT NULL, target_path TEXT NOT NULL
)`);
const source = old.tree.read('topics/mention');
const destination = old.tree.read('projects/atlas');
const lead = proposeArticleLinks([source, destination]).find(item => item.path === source.path && item.targetPath === destination.path);
assert.ok(lead);
const legacy = createHash('sha256').update(JSON.stringify({
  source: { path: source.path, paragraphId: lead.paragraphId, text: lead.text, sourceIds: source.paragraphs[0].sourceIds },
  target: { path: destination.path, title: destination.title, summary: destination.summary, aliases: destination.aliases,
    paragraphs: destination.paragraphs.map(item => [item.id, item.text, item.sourceIds]) },
  mention: [lead.targetPath, lead.label, lead.start]
})).digest('hex');
old.db.prepare('INSERT INTO article_link_reviews(signature,accepted,reviewed_at,path,paragraph_id,target_path) VALUES(?,0,0,?,?,?)')
  .run(legacy, source.path, lead.paragraphId, destination.path);
let oldCalls = 0;
assert.deepEqual(await reviewArticleLinks({ ...old, assertScope: () => {}, send: async () => { oldCalls++; throw new Error('unexpected send'); } }),
  { candidates: 0, accepted: 0, added: 0 });
assert.equal(oldCalls, 0, 'legacy rejection retained without new strong evidence');
assert.equal(old.db.prepare('SELECT count(*) AS n FROM article_link_reviews').get().n, 1);
old.db.close();

const reconsider = fixture(true);
await reviewArticleLinks({ ...reconsider, assertScope: () => {}, limit: 0, send: async () => { throw new Error('unexpected send'); } });
const strongSource = reconsider.tree.read('topics/mention');
const strongTarget = reconsider.tree.read('projects/atlas');
const strongLead = proposeArticleLinks([strongSource, strongTarget]).find(item => item.path === strongSource.path && item.targetPath === strongTarget.path);
assert.ok(strongLead && strongLead.match === 'name' && strongLead.sharedSources > 0);
const strongLegacy = createHash('sha256').update(JSON.stringify({
  source: { path: strongSource.path, paragraphId: strongLead.paragraphId, text: strongLead.text, sourceIds: strongSource.paragraphs[0].sourceIds },
  target: { path: strongTarget.path, title: strongTarget.title, summary: strongTarget.summary, aliases: strongTarget.aliases,
    paragraphs: strongTarget.paragraphs.map(item => [item.id, item.text, item.sourceIds]) },
  mention: [strongLead.targetPath, strongLead.label, strongLead.start]
})).digest('hex');
reconsider.db.prepare('INSERT INTO article_link_reviews(signature,accepted,reviewed_at,path,paragraph_id,target_path) VALUES(?,0,0,?,?,?)')
  .run(strongLegacy, strongSource.path, strongLead.paragraphId, strongTarget.path);
let strongCalls = 0;
const reconsidered = await reviewArticleLinks({ ...reconsider, assertScope: () => {}, send: async () => {
  strongCalls++;
  return { choices: [{ message: { content: '{"accepted":[]}' } }] };
} });
assert.equal(reconsidered.candidates, 1, 'new shared evidence permits one reconsideration');
assert.equal(strongCalls, 1);
assert.equal((await reviewArticleLinks({ ...reconsider, assertScope: () => {}, send: async () => { throw new Error('unexpected repeat'); } })).candidates, 0);
reconsider.db.close();

const failed = fixture();
await assert.rejects(reviewArticleLinks({ ...failed, assertScope: () => {}, send: async () => ({
  choices: [{ message: { content: 'invalid' } }]
}) }), /invalid JSON/);
assert.equal(failed.db.prepare('SELECT COUNT(*) AS n FROM article_link_reviews').get().n, 0);
assert.equal(failed.db.prepare('SELECT COUNT(*) AS n FROM article_links').get().n, 0);
failed.db.close();

const accepted = fixture(true);
const result = await reviewArticleLinks({ ...accepted, assertScope: () => {}, send: async (messages, beforeSend) => {
  beforeSend();
  const review = JSON.parse(messages[1].content);
  assert.ok(review[0].target.paragraphs.some(item => item.text.includes('continuation')), 'relevant fifth paragraph selected');
  return { choices: [{ message: { content: JSON.stringify({ accepted: review.map(item => item.id) }) } }] };
} });
assert.equal(result.added, 1);
assert.equal(accepted.db.prepare('SELECT COUNT(*) AS n FROM article_link_reviews').get().n, 1);
assert.equal(accepted.db.prepare('SELECT COUNT(*) AS n FROM article_links').get().n, 1);
assert.equal((await reviewArticleLinks({ ...accepted, assertScope: () => {}, send: async () => { throw new Error('unexpected repeat'); } })).candidates, 0);
accepted.db.close();

const directory = mkdtempSync(join(tmpdir(), 'sakana-link-review-'));
const dbPath = join(directory, 'articles.sqlite');
let db = new Database(dbPath);
try {
  const names = ['Foundation', 'Beacon', 'Canopy', 'Dome', 'Ember', 'Forge', 'Grove', 'Harbor', 'Islet'];
  const sources = [names.join(', ') + ' came up together.', ...names.map(() => 'Additional details.')].map((content, i) => ({
    id: String(i + 1), channelId: 'c', authorId: 'a', authorName: 'A', createdAt: i + 1, editedAt: null, replyTo: null, content
  }));
  const tree = new ArticleTree(db);
  const pages = [{ path: 'story', title: 'Story' }, ...names.map(title => ({ path: title.toLowerCase(), title }))].map((entry, i) => ({
    ...entry, summary: '', aliases: [], paragraphs: [{ text: sources[i].content, sourceIds: [sources[i].id] }]
  }));
  tree.publish('window', { pages, skipped: [] }, new Map(sources.map(source => [source.id, source])),
    sources.map(source => ({ id: 'c' + source.id, sources: [source] })));

  const options = { assertScope: () => {} };
  const sent = [];
  const answer = ids => ({ choices: [{ message: { content: JSON.stringify({ accepted: ids }) } }] });
  const count = table => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  await assert.rejects(reviewArticleLinks({ ...options, db, tree, send: async messages => {
    const candidates = JSON.parse(messages[1].content);
    sent.push(candidates);
    if (candidates.length === 8) return answer(candidates.slice(0, -1).map(item => item.id));
    await setImmediate();
    assert.equal(count('article_link_review_pending'), 8, 'the other batch is durable before this one settles');
    throw new Error('fixture batch failed');
  } }), /fixture batch failed/);
  assert.deepEqual(sent.map(group => group.length), [8, 1]);
  assert.equal(count('article_link_reviews'), 0);
  assert.equal(count('article_links'), 0);

  db.close();
  db = new Database(dbPath);
  const reopened = new ArticleTree(db);
  const unexpectedSend = async () => assert.fail('expected a durable review decision');
  db.exec(`CREATE TRIGGER reject_link_markup BEFORE UPDATE OF text ON article_paragraphs
    BEGIN SELECT RAISE(ABORT, 'fixture markup failed'); END`);
  const onlyCached = { ...options, db, tree: reopened, limit: 1, send: unexpectedSend };
  await assert.rejects(reviewArticleLinks(onlyCached), /fixture markup failed/);
  assert.equal(count('article_link_review_pending'), 8, 'publication failure rolls back removal of the staged decision');
  assert.equal(count('article_link_reviews'), 0);
  assert.equal(count('article_links'), 0);
  db.exec('DROP TRIGGER reject_link_markup');

  assert.deepEqual(await reviewArticleLinks(onlyCached), { candidates: 1, accepted: 1, added: 1 });
  assert.match(reopened.read('story').paragraphs[0].text, /^\[\[foundation\|Foundation\]\]/);
  const resumed = [];
  assert.deepEqual(await reviewArticleLinks({ ...options, db, tree: reopened, send: async messages => {
    const candidates = JSON.parse(messages[1].content);
    resumed.push(candidates.map(item => item.target.path));
    return answer(candidates.map(item => item.id));
  } }), { candidates: 8, accepted: 7, added: 7 });
  assert.deepEqual(resumed, [sent[1].map(item => item.target.path)], 'only the failed batch is sent after reopening');
  assert.equal(count('article_link_review_pending'), 0);
  assert.equal(count('article_link_reviews'), 9);
  const reviewedText = reopened.read('story').paragraphs[0].text;
  for (const { label, target } of [...sent[0].slice(0, -1), ...sent[1]]) {
    assert.ok(reviewedText.includes(`[[${target.path}|${label}]]`), 'accepted anchors remain correct after the offset shift');
  }
  assert.equal(count('article_links'), 8, 'the durable rejection is also reused');
  assert.equal((await reviewArticleLinks({ ...options, db, tree: reopened, send: unexpectedSend })).candidates, 0);
} finally {
  if (db.open) db.close();
  rmSync(directory, { recursive: true, force: true });
}
console.log('article tree review ok');
