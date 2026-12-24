import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { ArticleTree } from '../laws/society/memory-wiki/lib/article-tree/store.ts';

const db = new Database(':memory:');
const sources = [
  { id: '101', channelId: 'c', authorId: 'a', authorName: 'A', createdAt: 1, editedAt: null, replyTo: null, content: '橋は青い' },
  { id: '102', channelId: 'c', authorId: 'b', authorName: 'B', createdAt: 2, editedAt: null, replyTo: '101', content: '青い橋の続報' },
  { id: '103', channelId: 'c', authorId: 'b', authorName: 'B', createdAt: 3, editedAt: null, replyTo: null, content: '山の話' }
];
const observed = new Map(sources.map((s) => [s.id, s]));
let allowed = new Set(sources.map((s) => s.id));
const tree = new ArticleTree(db, (s) => allowed.has(s.id) &&
  s.digest === createHash('sha256').update(observed.get(s.id).content, 'utf8').digest('hex'));
const conversation = (id, ...ids) => ({ id, sources: ids.map((key) => observed.get(key)) });
const first = [conversation('conv1', '101', '102'), conversation('conv2', '103')];
const draft = {
  pages: [
    { path: '/場所/橋/', title: '青い橋', summary: '橋の記録', aliases: ['Bridge'], paragraphs: [
      { text: '橋は青い。[[/場所/山|山]]も参照。', sourceIds: ['101'] }
    ] },
    { path: '場所/山', title: '山', summary: '', aliases: [], paragraphs: [
      { text: '山と青い橋の話。', sourceIds: ['103'] }
    ] }
  ], skipped: []
};
assert.deepEqual(tree.publish('job1', draft, observed, first),
  { conversations: 2, covered: 2, skipped: 0, pages: 2, paragraphs: 2, links: 1 });
assert.equal(tree.hasWindow('job1'), true);
assert.equal(tree.read('場所/橋')?.paragraphs.length, 1);
assert.equal(tree.read('/場所/橋/')?.path, '場所/橋');
assert.deepEqual(tree.listChildren('').map((p) => p.path), ['場所']);
assert.deepEqual(tree.listChildren('場所').map((p) => p.path), ['場所/山', '場所/橋']);
assert.deepEqual(tree.backlinks('場所/山').map((p) => p.path), ['場所/橋']);
assert.deepEqual(tree.search('Bridge').map((p) => p.path), ['場所/橋']);
assert.equal(tree.search('橋 参照')[0]?.path, '場所/橋');
assert.equal(tree.search('未登録語 Bridge')[0]?.path, '場所/橋');
assert.deepEqual(tree.publish('job1', draft, observed, first),
  { conversations: 2, covered: 2, skipped: 0, pages: 2, paragraphs: 2, links: 1 });
assert.equal(tree.read('場所/橋')?.paragraphs.length, 1);

const bad = structuredClone(draft);
bad.pages[0].paragraphs[0].text = '未知の参照 [[知らない|unknown]]';
assert.throws(() => tree.publish('job2', bad, observed, first), /unknown article link/);
assert.equal(tree.hasWindow('job2'), false);
assert.equal(tree.read('場所/橋')?.paragraphs[0].text, draft.pages[0].paragraphs[0].text);
const missing = { pages: [{ ...draft.pages[0], paragraphs: [{ text: '橋', sourceIds: ['101'] }] }], skipped: [] };
assert.throws(() => tree.publish('job3', missing, observed, first), /conv2/);
assert.throws(() => tree.publish('job1', { ...draft, skipped: [{ id: 'conv2', reason: 'skip' }] }, observed, first), /exactly once/);
assert.deepEqual(tree.publish('skip-job', { pages: [], skipped: [{ id: 'unrelated', reason: 'No durable fact' }] },
  observed, [conversation('unrelated', '103')]),
{ conversations: 1, covered: 0, skipped: 1, pages: 0, paragraphs: 0, links: 0 });
assert.deepEqual(JSON.parse(db.prepare('SELECT coverage_json FROM article_windows WHERE id=?').get('skip-job').coverage_json),
  { covered: [], skipped: [{ id: 'unrelated', reason: 'No durable fact' }] });

const oldId = tree.read('場所/橋').paragraphs[0].id;
const append = { pages: [{ path: '場所/橋', title: '橋の続報', summary: '更新', aliases: ['Bridge'], paragraphs: [
  { text: '続報がある。', sourceIds: ['102'] }
] }], skipped: [] };
assert.equal(tree.publish('job2', append, observed, [conversation('conv3', '102')]).paragraphs, 1);
assert.equal(tree.read('場所/橋').paragraphs.length, 2);
assert.equal(tree.read('場所/橋').paragraphs[0].id, oldId);
assert.deepEqual(tree.backlinks('場所/山').map((p) => p.path), ['場所/橋']);
const edit = { pages: [{ path: '場所/橋', title: '橋の続報', summary: '更新', aliases: ['Bridge'], paragraphs: [
  { id: oldId, text: '橋は青い。', sourceIds: ['101'] }
] }], skipped: [] };
assert.equal(tree.publish('job3', edit, observed, [conversation('conv4', '101')]).paragraphs, 1);
assert.deepEqual(tree.backlinks('場所/山'), []);
const mountain = tree.read('場所/山').paragraphs[0];
const linkEdit = { path: '場所/山', paragraphId: mountain.id, before: mountain.text, after: '山と[[場所/橋|青い橋]]の話。' };
assert.throws(() => tree.applyReviewedLinks([{ ...linkEdit, after: '書き変えた。' }]), /cannot change article prose/);
assert.equal(tree.applyReviewedLinks([linkEdit]), 1);
assert.deepEqual(tree.read('場所/山').paragraphs[0].sourceIds, mountain.sourceIds);
assert.deepEqual(tree.backlinks('場所/橋').map(p => p.path), ['場所/山']);
assert.throws(() => tree.publish('job2', draft, observed, first), /already published/);

db.exec(`CREATE TRIGGER article_tree_rollback_probe BEFORE INSERT ON article_paragraphs
  WHEN NEW.path='場所/失敗' BEGIN SELECT RAISE(ABORT,'probe'); END;`);
const broken = { pages: [
  { path: '場所/前', title: '前', summary: '', aliases: [], paragraphs: [{ text: '前', sourceIds: ['101'] }] },
  { path: '場所/失敗', title: '失敗', summary: '', aliases: [], paragraphs: [{ text: '失敗', sourceIds: ['103'] }] }
], skipped: [] };
assert.throws(() => tree.publish('job4', broken, observed, [conversation('conv5', '101'), conversation('conv6', '103')]), /probe/);
assert.equal(tree.hasWindow('job4'), false);
assert.equal(db.prepare('SELECT 1 FROM article_pages WHERE path=?').get('場所/前'), undefined);

allowed.delete('101');
assert.equal(tree.read('場所/橋'), null);
allowed.delete('102');
assert.equal(tree.read('場所/橋'), null);
assert.deepEqual(tree.search('Bridge'), []);
assert.deepEqual(tree.listChildren('場所').map((p) => p.path), ['場所/山']);
observed.set('103', { ...observed.get('103'), content: '編集後の山の話', editedAt: 4 });
assert.equal(tree.read('場所/山'), null);
assert.deepEqual(tree.listChildren(''), []);
db.close();
console.log('article tree store ok');
