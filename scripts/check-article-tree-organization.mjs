import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { ArticleTree } from '../laws/society/memory-wiki/lib/article-tree/store.js';
import { ArticleRecallIndex } from '../laws/society/memory-wiki/lib/article-tree/recall-index.js';
import { articleOverviewSource, readArticleOverview, writeArticleOverview } from '../laws/society/memory-wiki/lib/article-tree/root-overview.js';
import { hasArticleDate, isDatedArticleLabel, planArticleCategories, planArticleIntroductions, planArticleOperations } from '../laws/society/memory-wiki/lib/article-tree/organization-plan.js';

const dir = mkdtempSync(join(tmpdir(), 'article-organization-'));
const path = join(dir, 'articles.sqlite');
const db = new Database(path);
const source = (id, channelId) => ({ id, channelId, authorId: '3', authorName: 'A', createdAt: 1000,
  editedAt: null, replyTo: null, content: '出典' });
const originals = [source('1', '10'), source('2', '20')];
try {
  const tree = new ArticleTree(db);
  const page = (path, title, text, id = '1') => ({ path, title, summary: '', aliases: [], paragraphs: [{ text, sourceIds: [id] }] });
  tree.publish('first', { pages: [
    page('conversations/tide', '潮位の実験', '開始。[[projects/tide|実験]]を参照。'),
    page('projects/tide', '潮位調査', '続報。[[conversations/tide|開始]]の後。'),
    page('other/safety', '安全対策', '[[conversations/tide|元記事]]を読む。'),
    page('private/tide', '潮位の非公開資料', '閲覧制限。', '2')
  ], skipped: [] }, new Map(originals.map(row => [row.id, row])),
  originals.map(row => ({ id: row.id, sources: [row] })));
  const scoped = new ArticleTree(db, source => {
    assert.notEqual(source.channelId, '20', 'a branch listing must not scan unrelated sources');
    return true;
  });
  assert.deepEqual(scoped.listChildren('projects/tide'), []);
  const sourcesBefore = db.prepare('SELECT * FROM article_sources ORDER BY paragraph_id,message_id').all();
  const snapshot = tree.organization.snapshot();
  const categories = await planArticleCategories(snapshot, async ([, input]) => {
    assert.match(input.content, /潮位の実験/);
    return JSON.stringify({ categories: [{ path: 'projects', description: '進行中の企画' }, { path: 'topics', description: '知見' }] });
  });
  const operations = await planArticleOperations(snapshot, snapshot, categories, async () => JSON.stringify({ operations: [
    { from: 'conversations/tide', kind: 'merge', to: 'projects/tide' },
    { from: 'other/safety', kind: 'move', category: 'topics' },
    { from: 'private/tide', kind: 'move', category: 'invented' }
  ] }));
  assert.equal(operations.length, 2);
  const groups = await planArticleOperations(snapshot, snapshot, categories, async ([, input]) => {
    const catalog = JSON.parse(input.content).categories;
    assert.equal(catalog.find(item => item.path === 'projects').direct, 1);
    return JSON.stringify({ operations: [
      { from: 'conversations/tide', kind: 'move', category: 'topics', subgroup: 'coast' },
      { from: 'other/safety', kind: 'move', category: 'topics', subgroup: 'coast' },
      { from: 'private/tide', kind: 'move', category: 'topics', subgroup: 'alone' }
    ] });
  });
  assert.deepEqual(groups.map(operation => operation.to), ['topics/coast/tide', 'topics/coast/safety']);
  const dated = { ...snapshot[0], page: { ...page('conversations/linejs-april', '4月12日のLineJS利用相談'),
    paragraphs: [{ id: 100, text: '移行についての相談。', sourceIds: ['7'] }] }, related: [] };
  const project = { ...snapshot[0], page: { ...page('projects/line.js', 'line.js'),
    paragraphs: [{ id: 101, text: 'ライブラリの概要。', sourceIds: ['8'] }] }, related: [] };
  const linkedProject = await planArticleOperations([dated, project], [dated], categories, async ([, input]) => {
    const [candidate] = JSON.parse(input.content).selected[0].nearby;
    assert.equal(candidate.path, project.page.path, 'a name variant in a dated title can find the main subject');
    assert.equal(candidate.sharedSources, 0);
    return JSON.stringify({ operations: [{ from: dated.page.path, kind: 'merge', to: project.page.path }] });
  });
  assert.equal(linkedProject[0].to, project.page.path);
  assert.deepEqual(tree.search('潮位', 10, 'projects').map(page => page.path), ['projects/tide']);
  const [merge, move] = operations;
  const inaccessible = snapshot.find(item => item.page.path === 'private/tide');
  assert.equal(tree.organization.apply({ ...merge, from: inaccessible.page.path, fromRevision: inaccessible.revision }), false);
  assert.equal(tree.organization.apply({ ...merge, fromRevision: 'stale' }), false);
  writeArticleOverview(db, [{ text: '潮位の実験を参照。', sources: [articleOverviewSource(originals[0])],
    links: [{ path: 'conversations/tide', text: '潮位の実験' }] }]);
  assert.equal(tree.organization.apply(merge), true);
  assert.match(readArticleOverview(db, () => true).text, /\[\[conversations\/tide\|潮位の実験\]\]/u);
  assert.equal(tree.organization.apply(move), false, 'rewriting the moved article links invalidates a stale plan');
  const newRevision = tree.organization.snapshot().find(item => item.page.path === move.from).revision;
  assert.equal(tree.organization.apply({ ...move, fromRevision: newRevision }), true);
  assert.equal(tree.resolvePath('conversations/tide'), 'projects/tide');
  assert.equal(tree.resolvePath('other/safety'), 'topics/safety');
  assert.deepEqual(tree.read('conversations/tide').paragraphs.map(row => row.id), [1, 2]);
  assert.deepEqual(tree.backlinks('projects/tide').map(row => row.path), ['topics/safety']);
  assert.match(tree.read('other/safety').paragraphs[0].text, /\[\[projects\/tide\|元記事\]\]/);
  assert.doesNotMatch(tree.read('projects/tide').paragraphs[0].text, /\[\[/);
  assert.deepEqual(db.prepare('SELECT * FROM article_sources ORDER BY paragraph_id,message_id').all(), sourcesBefore);
  assert.equal(tree.hasWindow('first'), true);
  const datedPath = 'technology/2025年2月5日のBun相談';
  tree.publish('dated', { pages: [page(datedPath, '2025年2月5日のBun相談', 'Bunを使ってライブラリを試作した。')], skipped: [] },
    new Map(originals.map(row => [row.id, row])), []);
  const datedArticle = tree.organization.snapshot().find(({ page }) => page.path === datedPath);
  assert.equal(hasArticleDate('記録: 2025-02-05 のBun相談'), true);
  assert.equal(hasArticleDate('記録: 2025年2月5日のBun相談'), true);
  assert.equal(hasArticleDate('2025年2月だけの話'), false);
  assert.equal(isDatedArticleLabel('記録: 2025年2月5日のBun相談'), false, 'existing label behavior stays anchored');
  const flatPlan = await planArticleOperations([datedArticle], [datedArticle], categories, async (messages) => {
    const input = messages.find(message => message.role === 'user');
    const body = JSON.parse(input.content).selected[0];
    assert.equal(body.path, datedPath);
    return JSON.stringify({ operations: [{ from: datedPath, kind: 'rename', title: 'Bunライブラリ試作', opening: 'Bunで試作した。' }] });
  }, 'flat');
  assert.equal(flatPlan[0].kind, 'rename');
  assert.equal(flatPlan[0].to, datedPath);
  assert.equal(flatPlan[0].opening, 'Bunで試作した。');
  const beforeFlatRename = tree.read(datedPath);
  assert.equal(tree.organization.apply(flatPlan[0]), true);
  const afterFlatRename = tree.read(datedPath);
  assert.equal(afterFlatRename.path, datedPath);
  assert.equal(afterFlatRename.title, 'Bunライブラリ試作');
  assert.ok(afterFlatRename.aliases.includes(beforeFlatRename.title));
  assert.deepEqual(afterFlatRename.paragraphs, beforeFlatRename.paragraphs);
  assert.equal(tree.organization.apply({ ...flatPlan[0], fromRevision: 'stale' }), false);
  const datedAgain = tree.organization.snapshot().find(({ page }) => page.path === datedPath);
  const [repair] = await planArticleOperations([datedAgain], [datedAgain], categories, async () => JSON.stringify({
    operations: [{ from: datedPath, kind: 'rename', title: 'Bunでのライブラリ試作' }]
  }), true);
  assert.ok(repair);
  const datedBody = tree.read(datedPath).paragraphs;
  assert.ok(tree.organization.apply(repair));
  const renamed = tree.read(datedPath);
  assert.equal(renamed.path, 'technology/Bunでのライブラリ試作');
  assert.equal(renamed.title, 'Bunでのライブラリ試作');
  assert.ok(renamed.aliases.includes('2025年2月5日のBun相談'));
  assert.deepEqual(renamed.paragraphs, datedBody);
  const [lead] = await planArticleIntroductions([datedAgain], async ([, input]) => {
    assert.match(input.content, /Bunを使ってライブラリを試作/);
    return JSON.stringify({ entries: [
      { id: 1, opening: '2025年2月5日に試作を報告した。' },
      { id: 3, opening: '対象外の記事。' },
      { id: 1, opening: 'Bunを使ったライブラリの試作。' }
    ] });
  });
  assert.equal(lead.fromRevision, datedAgain.revision);
  assert.equal(lead.opening, 'Bunを使ったライブラリの試作。');
  assert.deepEqual(db.pragma('foreign_key_check'), []);
  const recall = new ArticleRecallIndex(path);
  try {
    assert.deepEqual(recall.read('conversations/tide', () => true).map(row => row.paragraphId), [1, 2]);
    assert.deepEqual(recall.read('conversations/tide', () => false), []);
  } finally { recall.close(); }
} finally {
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
console.log('article organization planning, stale checks, ACL, redirects and evidence passed');
