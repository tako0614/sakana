import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';

// The archive search module opens its own global database on import. Keep this fixture isolated.
process.env.ARCHIVE_DB_PATH = ':memory:';
process.env.AGENT_RUNTIME_PATH = ':memory:';
const [{ ArticleTree }, { ArticleSourceRevisionQueue }, { articleLiveArchive }, { editArticleWindow }] = await Promise.all([
  import('../laws/society/memory-wiki/lib/article-tree/store.ts'),
  import('../laws/society/memory-wiki/lib/article-tree/revision-repair.ts'),
  import('../laws/society/memory-wiki/lib/article-tree/archive.ts'),
  import('../laws/society/memory-wiki/lib/article-tree/editor.ts')
]);

const directory = mkdtempSync('/root/dev/tmp/sakana-article-revisions-');
const archivePath = join(directory, 'archive.sqlite');
const articlePath = join(directory, 'articles.sqlite');
let writer;
let archive;
let articles;
try {
  writer = new Database(archivePath);
  writer.exec(`CREATE TABLE messages (
    message_id TEXT PRIMARY KEY,guild_id TEXT NOT NULL,channel_id TEXT NOT NULL,
    author_id TEXT NOT NULL,author_name TEXT NOT NULL,created_at INTEGER NOT NULL,
    edited_at INTEGER,reply_to TEXT,content TEXT NOT NULL,is_bot INTEGER NOT NULL DEFAULT 0,
    deleted INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE message_versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,message_id TEXT NOT NULL,content TEXT NOT NULL,
    edited_at INTEGER,deleted INTEGER NOT NULL,observed_until INTEGER NOT NULL
  );
  CREATE TRIGGER messages_history_au BEFORE UPDATE ON messages
    WHEN old.content IS NOT new.content OR old.edited_at IS NOT new.edited_at OR old.deleted IS NOT new.deleted
  BEGIN
    INSERT INTO message_versions(message_id,content,edited_at,deleted,observed_until)
      VALUES(old.message_id,old.content,old.edited_at,old.deleted,unixepoch('subsec')*1000);
  END;`);
  writer.prepare(`INSERT INTO messages(message_id,guild_id,channel_id,author_id,author_name,created_at,content)
    VALUES(?,?,?,?,?,?,?)`).run('101', 'guild', 'channel', 'author', 'A', 1, '橋は青い');
  writer.prepare(`INSERT INTO messages(message_id,guild_id,channel_id,author_id,author_name,created_at,content)
    VALUES(?,?,?,?,?,?,?)`).run('102', 'guild', 'channel', '22', 'B', 2, '橋の場所');
  writer.prepare(`INSERT INTO messages(message_id,guild_id,channel_id,author_id,author_name,created_at,content)
    VALUES(?,?,?,?,?,?,?)`).run('900', 'other', 'other-channel', 'other', 'O', 3, '関係ない');
  archive = new Database(archivePath, { readonly: true, fileMustExist: true });
  articles = new Database(articlePath);
  const live = articleLiveArchive(archive, 'guild', ['channel']);
  const tree = new ArticleTree(articles, live.canReadSource);
  const originals = new Map(['101', '102'].map(id => [id, live.getSource(id)]));
  tree.publish('initial', { pages: [{ path: '橋', title: '青い橋', summary: '青い橋の記録', aliases: ['bridge'], paragraphs: [
    { text: '橋は青い。', sourceIds: ['101'] }, { text: '橋の場所はここ。', sourceIds: ['102'], subjectIds: ['22'] }
  ] }], skipped: [] }, originals, [{ id: 'c1', sources: [...originals.values()] }]);
  const staleId = tree.read('橋').paragraphs[0].id;
  let queue = new ArticleSourceRevisionQueue(archive, articles, 'guild', ['channel']);
  const firstHead = queue.latestId();
  assert.equal(firstHead, 0);
  writer.prepare('UPDATE messages SET content=?,edited_at=? WHERE message_id=?').run('橋は赤い', 5, '101');
  writer.prepare('UPDATE messages SET content=?,edited_at=? WHERE message_id=?').run('関係ない訂正', 5, '900');
  const batch = queue.next(2, queue.latestId());
  assert.equal(batch.throughId, 2);
  assert.deepEqual(batch.events.map(e => e.messageId), ['101']);
  assert.deepEqual(batch.events[0].affected.map(ref => ref.paragraphId), [staleId]);
  assert.equal('text' in batch.events[0].affected[0], false);
  assert.equal(batch.events[0].current.content, '橋は赤い');
  assert.equal(tree.read('橋'), null);
  const repairTree = new ArticleTree(articles, live.canReadSource, new Set(['橋']));
  assert.equal(repairTree.read('橋').title, '既存の記事');
  assert.equal(repairTree.read('橋').summary, '');
  assert.deepEqual(repairTree.read('橋').aliases, []);
  assert.deepEqual(repairTree.read('橋').paragraphs.map(p => p.sourceIds), [['102']]);
  assert.deepEqual(repairTree.read('橋').paragraphs[0].subjectIds, ['22']);
  assert.throws(() => repairTree.publish('bad-repair', { pages: [{ path: '橋', title: '既存の記事', summary: '', aliases: [],
    paragraphs: [{ text: '橋は赤い。', sourceIds: ['101'] }] }], skipped: [] },
  new Map([['101', live.getSource('101')]]), [{ id: 'revision', sources: [live.getSource('101')] }], { scopedPages: true }), /fresh title/);
  // A crashed editor has not advanced the cursor or removed canonical rows.
  queue = new ArticleSourceRevisionQueue(archive, articles, 'guild', ['channel']);
  assert.deepEqual(queue.next(2, 2), batch);
  assert.equal(articles.prepare('SELECT count(*) AS n FROM article_paragraphs').get().n, 2);
  const revised = live.getSource('101');
  assert.throws(() => live.assertEvidence(new Map([['101', { ...revised, content: '旧版' }]])),
    error => error?.name === 'ArticleSourceChanged' && error.retryable === true);
  const conversations = [{ id: 'revision', sources: [revised] }];
  const repairEditor = await editArticleWindow({
    ...live, guildId: 'guild', windowId: 'repair-1', conversations, tree: repairTree, bottomUp: true,
    repairPaths: new Map([['101', ['橋']]]),
    async request(next) {
      await next.beforeSend();
      next.consumeRequest();
      const input = next.messages.find(m => m.role === 'user').content;
      assert.match(input, /橋は赤い/u);
      assert.doesNotMatch(input, /橋は青い/u);
      return { choices: [{ message: { tool_calls: [{ id: 'replace-old', type: 'function',
        function: { name: 'save_articles', arguments: JSON.stringify({ edits: [
          { path: '橋', title: '赤い橋', summary: '赤い橋の記録', paragraphs: [{ text: '橋は赤い。', sourceIds: ['m1'] }] }
        ], finish: true }) } }] }, finish_reason: 'tool_calls' }] };
    }
  });
  articles.transaction(() => {
    const draft = repairEditor.preparePublication();
    assert.equal(queue.prune(batch), 1);
    repairTree.publish('repair-1', draft, repairEditor.observed, conversations, { scopedPages: true });
    queue.ack(batch);
  }).immediate();
  assert.deepEqual(tree.read('橋').paragraphs.map(p => p.sourceIds), [['102'], ['101']]);
  assert.equal(queue.next().events.length, 0);
  writer.prepare('UPDATE messages SET deleted=1 WHERE message_id=?').run('101');
  const deletion = queue.next();
  assert.equal(deletion.events.length, 1);
  assert.equal(deletion.events[0].current, null);
  articles.transaction(() => { assert.equal(queue.prune(deletion), 1); queue.ack(deletion); }).immediate();
  assert.equal(tree.read('橋').title, '既存の記事');
  assert.equal(tree.read('橋').summary, '');
  assert.deepEqual(tree.read('橋').paragraphs.map(p => p.sourceIds), [['102']]);
  assert.equal(articles.prepare('SELECT count(*) AS n FROM article_pages WHERE path=?').get('橋').n, 1);
  assert.equal(writer.prepare('SELECT count(*) AS n FROM message_versions').get().n, 3);
  // A channel permission change without an archive revision is never a deletion event.
  assert.equal(queue.next().events.length, 0);
  const changedScope = new ArticleSourceRevisionQueue(archive, articles, 'guild', ['another-channel']);
  assert.equal(changedScope.next().events.length, 0);
  const retained = articles.prepare('SELECT count(*) AS n FROM article_paragraphs').get().n;
  assert.equal(retained, 1);
  // A widely cited original still advances; it does not poison the entire cursor.
  const digest = createHash('sha256').update('橋の場所').digest('hex');
  const addParagraph = articles.prepare(`INSERT INTO article_paragraphs(path,text,created_at,updated_at) VALUES('橋','別の記録',1,1)`);
  const addSource = articles.prepare(`INSERT INTO article_sources(paragraph_id,message_id,channel_id,author_id,author_name,created_at,edited_at,digest)
    VALUES(?, '102', 'channel', '22', 'B', 2, NULL, ?)`);
  articles.transaction(() => {
    for (let i = 0; i < 260; i++) addSource.run(addParagraph.run().lastInsertRowid, digest);
  }).immediate();
  writer.prepare('UPDATE messages SET content=?,edited_at=? WHERE message_id=?').run('橋の新しい場所', 8, '102');
  const fanout = queue.next();
  assert.equal(fanout.events.length, 1);
  assert.equal(fanout.events[0].affected.length, 261);
  articles.transaction(() => { assert.equal(queue.prune(fanout), 261); queue.ack(fanout); }).immediate();
  // A source moved out of the frozen scope is filtered by normal reads, not destroyed by revision repair.
  articles.prepare(`INSERT INTO article_paragraphs(path,text,created_at,updated_at) VALUES('橋','移動前の記録',1,1)`).run();
  const movedId = articles.prepare('SELECT max(id) AS id FROM article_paragraphs').get().id;
  addSource.run(movedId, createHash('sha256').update('橋の新しい場所').digest('hex'));
  writer.prepare('UPDATE messages SET channel_id=?,content=?,edited_at=? WHERE message_id=?')
    .run('other-channel', '移動後の記録', 9, '102');
  const moved = queue.next();
  assert.equal(moved.events.length, 0);
  queue.ack(moved);
  assert.equal(articles.prepare('SELECT count(*) AS n FROM article_paragraphs WHERE id=?').get(movedId).n, 1);
} finally {
  articles?.close();
  archive?.close();
  writer?.close();
  rmSync(directory, { recursive: true, force: true });
}
console.log('article source revision repair ok');
