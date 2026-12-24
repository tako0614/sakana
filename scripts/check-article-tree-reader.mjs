import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { ArticleTree } from '../laws/society/memory-wiki/lib/article-tree/store.ts';
import { readArticleView, recallArticleParagraphs } from '../laws/society/memory-wiki/lib/article-tree/reader.ts';
import { articleOverviewSource, writeArticleOverview } from '../laws/society/memory-wiki/lib/article-tree/root-overview.ts';

const db = new Database(':memory:');
const allowed = new Set(['m100', 'm200', 'm300']);
const tree = new ArticleTree(db, (source) => allowed.has(source.id));
const sources = new Map([
  ['m100', { id: 'm100', channelId: 'c1', authorId: 'u1', authorName: 'Ari', createdAt: 100, editedAt: null, replyTo: null, content: 'The access change was made after the review.' }],
  ['m200', { id: 'm200', channelId: 'c1', authorId: 'u2', authorName: 'Bea', createdAt: 200, editedAt: null, replyTo: null, content: 'Blue helped verify the result.' }],
  ['m300', { id: 'm300', channelId: 'c2', authorId: 'u3', authorName: 'Cam', createdAt: 300, editedAt: null, replyTo: null, content: 'The old blue bridge was discussed.' }]
]);
const conversations = [
  { id: 'conv-100', sources: [sources.get('m100')] },
  { id: 'conv-200', sources: [sources.get('m200')] },
  { id: 'conv-300', sources: [sources.get('m300')] }
];
const accessParagraphs = [
  { text: 'The access change followed [[people/blue|Blue]] checking the review.', sourceIds: ['m100'] },
  { text: 'General notes are filed for later reference.', sourceIds: ['m100'] },
  ...Array.from({ length: 82 }, (_, index) => ({ text: 'Unrelated archive note ' + index + '.', sourceIds: ['m100'] })),
  { text: 'A late paragraph records the unusual beacon signal.', sourceIds: ['m100'] }
];
tree.publish('reader-check', { pages: [
  { path: 'cases/access', title: 'Access review', summary: 'Why access changed.', aliases: [], paragraphs: accessParagraphs },
  { path: 'people/blue', title: 'Blue', summary: '', aliases: ['Blue helper'], paragraphs: [
    { text: 'Blue helped verify the result.', sourceIds: ['m200'] }
  ] },
  { path: 'places/blue-bridge', title: '青い橋', summary: '', aliases: [], paragraphs: [
    { text: '青い橋', sourceIds: ['m300'] }
  ] }
], skipped: [] }, sources, conversations);

const hits = recallArticleParagraphs(tree, 'access change', { limit: 5 });
assert.equal(hits[0]?.path, 'cases/access');
assert.equal(hits[0]?.text, 'The access change followed [[people/blue|Blue]] checking the review.');
assert.deepEqual(hits[0]?.sourceIds, ['m100']);
assert.equal(hits.some((hit) => hit.text.startsWith('General notes')), false);
const lateHit = recallArticleParagraphs(tree, 'unusual beacon signal', { limit: 5 });
assert.ok(lateHit.some((hit) => hit.text.includes('unusual beacon signal')));
const japaneseHit = recallArticleParagraphs(tree, '昔の青い橋ってどうなった？', { limit: 5 });
assert.equal(japaneseHit[0]?.path, 'places/blue-bridge');
assert.equal(japaneseHit[0]?.text, '青い橋');

const view = readArticleView(tree, 'cases/access');
assert.ok(view);
assert.deepEqual(view.paragraphs[0]?.sourceIds, ['m100']);
assert.equal(view.paragraphs.length, accessParagraphs.length);
assert.ok(view.paragraphs.at(-1)?.text.includes('unusual beacon signal'));
assert.match(view.html, /<a class="wl" href="\/wiki\/people\/blue">Blue<\/a>/);
const blueView = readArticleView(tree, 'people/blue');
assert.ok(blueView?.backlinks.some((item) => item.path === 'cases/access'));

// A former parent assignment is independent of the Wiki links used by current readers.
tree.setParent('places/blue-bridge', 'cases/access');
assert.deepEqual(tree.related('cases/access').map(page => page.path), ['people/blue']);
assert.deepEqual(tree.related('people/blue').map(page => page.path), ['cases/access']);
assert.deepEqual(tree.searchRelated('青い橋', 5, 'cases/access').map(page => page.path), ['places/blue-bridge']);
assert.deepEqual(tree.searchRelated('Blue', 5, 'cases/access').map(page => page.path), ['people/blue', 'cases/access', 'places/blue-bridge']);
writeArticleOverview(db, [{ text: 'An access review opened the Wiki.', sources: [articleOverviewSource(sources.get('m100'))],
  links: [{ text: 'access review', path: 'cases/access' }] }]);
assert.deepEqual(tree.related('', 5).map(page => page.path), ['cases/access']);
db.exec("CREATE TABLE article_path_redirects (path TEXT PRIMARY KEY, target TEXT NOT NULL); INSERT INTO article_path_redirects VALUES ('old/access','cases/access')");
assert.equal(readArticleView(tree, 'old/access').page.path, 'cases/access');
db.exec('DROP TABLE article_hierarchy');
assert.deepEqual(tree.related('old/access').map(page => page.path), ['people/blue']);
assert.deepEqual(tree.searchRelated('青い橋', 5, 'old/access').map(page => page.path), ['places/blue-bridge']);

allowed.delete('m200');
assert.deepEqual(tree.related('old/access'), []);
assert.ok(tree.searchRelated('Blue', 5, 'old/access').every(page => page.path !== 'people/blue'));
const hiddenBlue = readArticleView(tree, 'people/blue');
assert.equal(hiddenBlue, null);
const linkedButHidden = readArticleView(tree, 'cases/access');
assert.ok(linkedButHidden);
assert.match(linkedButHidden.html, /followed Blue checking/);
assert.doesNotMatch(linkedButHidden.html, /class="wl(?: missing)?"[^>]*>Blue<\/a>/);
assert.doesNotMatch(linkedButHidden.html, /class="wl" href="\/wiki\/people\/blue"/);
allowed.delete('m100');
assert.equal(readArticleView(tree, 'cases/access'), null);
assert.deepEqual(recallArticleParagraphs(tree, 'access change'), []);

db.close();
console.log('article tree read-side check passed');
