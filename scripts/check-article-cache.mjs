import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { ArticleTree } from '../laws/society/memory-wiki/lib/article-tree/store.js';
import { ArticleRecallIndex } from '../laws/society/memory-wiki/lib/article-tree/recall-index.js';
import { articleOverviewSource, readArticleOverview, writeArticleOverview } from '../laws/society/memory-wiki/lib/article-tree/root-overview.js';

const directory = mkdtempSync(join(tmpdir(), 'article-cache-check-'));
const path = join(directory, 'articles.sqlite');
const db = new Database(path);
const tree = new ArticleTree(db);
const author = '123456789123456789', subject = '234567891234567891';
const original = (id, channelId, authorId, content) => ({ id, channelId, authorId, authorName: '同じ表示名', content,
  createdAt: 1, editedAt: null, replyTo: null });
const originals = [original('1', 'visible', author, '雑誌の表紙を描きたい'), original('2', 'visible', author, `<@${subject}> の表紙を見た`),
  original('3', 'private', subject, '限定公開の話')];
function write(source, path, text, ids = []) {
  const drafts = [{ path, title: '未公開の見出し', summary: '非公開の要約', aliases: ['非公開の別名'],
    paragraphs: [{ text, sourceIds: [source.id], subjectIds: ids }] }];
  return tree.publish('source-' + source.id, { pages: drafts, skipped: [] }, new Map([[source.id,source]]), [{ id: 'c1', sources: [source] }]);
}
let reader, index;
try {
  assert.throws(() => write(originals[0], 'people/' + subject, '自分が描いた', [subject]), /cite a message/);
  write(originals[0], 'people/' + author, '表紙を描きたいという予定。', [author]);
  write(originals[1], 'projects/雑誌', '参加者の表紙が話題になった。', [subject]);
  write(originals[2], 'projects/雑誌', '限定公開の話', [subject]);
  const scope = source => source.channelId !== 'private';
  reader = new Database(path, { readonly: true });
  const scoped = new ArticleTree(reader, scope);
  const excerpt = scoped.search('表紙が話題')[0];
  assert.match(excerpt.path, /^~excerpt\//);
  assert.match(excerpt.summary, /参加者の表紙が話題/);
  assert.equal(scoped.search('非公開の別名').some(item => item.path === excerpt.path), false);
  assert.deepEqual(scoped.read(excerpt.path).paragraphs.map(p => p.sourceIds), [['2']]);
  assert.deepEqual(scoped.listChildren('').map(page => page.path), ['people']);
  index = new ArticleRecallIndex(path);
  assert.deepEqual(index.children('', scope).map(page => page.path), ['people']);
  writeArticleOverview(db, [
    { heading: '主な企画', text: '公開されている表紙の話。', sources: [articleOverviewSource(originals[1])],
      paths: ['projects/雑誌'], links: [{ text: '表紙', path: 'projects/雑誌' }] },
    { heading: '主な企画', text: '限定公開の別企画。', sources: [articleOverviewSource(originals[2])] },
    { heading: '制作会議', text: '限定公開の会議記録。', sources: [articleOverviewSource(originals[2])] },
    { heading: '主な人物', text: '表紙の作者。', sources: [articleOverviewSource(originals[0])],
      paths: ['people/' + author], links: [{ text: '表紙の作者', path: 'people/' + author }] }
  ]);
  assert.equal(readArticleOverview(reader, scope).text,
    `## 主な企画\n\n公開されている表紙の話。\n\n## 主な人物\n\n[[people/${author}|表紙の作者]]。`);
  const hit = (await index.ranked('星空', 8, scope, undefined, { ids: [subject] })).find(p => p.path === excerpt.path);
  assert.ok(hit, 'the subject can lead to a paragraph in another article');
  assert.deepEqual(hit.participantEvidence, { authorIds: [], mentionedIds: [], subjectIds: [subject] });
  assert.doesNotMatch(JSON.stringify(hit), /未公開の見出し|projects\/雑誌|限定公開の話/u);
  assert.equal(index.current([hit], () => false), false);
  console.log('subject attribution, same-name IDs and partial page visibility passed');
} finally { index?.close(); reader?.close(); db.close(); rmSync(directory, { recursive: true, force: true }); }

// Read an archived original, revoke it between model calls, and restore from its checkpoint.
process.env.ARCHIVE_DB_PATH = ':memory:';
const { HistoryGuard } = await import('../laws/society/vex-bot/agent/history-guard.js');
const { formatMessageLines, RefTable } = await import('../laws/society/vex-bot/agent/format.js');
const { db: archive } = await import('../laws/society/archive/lib/db.js');
const { relatedArchiveMessages } = await import('../laws/society/archive/lib/search.js');
archive.prepare('INSERT INTO messages(message_id,guild_id,channel_id,author_id,content,created_at) VALUES(?,?,?,?,?,?)')
  .run('cache-fixture-1', 'cache-fixture', 'a', author, '絵文字を増やすので数秒落ちます', 1);
archive.prepare('INSERT INTO messages(message_id,guild_id,channel_id,author_id,content,created_at) VALUES(?,?,?,?,?,?)')
  .run('cache-fixture-2', 'cache-fixture', 'b', author, '秘密の絵文字を増やす', 2);
const query = { guildId: 'cache-fixture', query: '絵文字 メンテ', channelScope: { mode: 'include', ids: ['a'] } };
assert.deepEqual(relatedArchiveMessages(query, archive, 2, 5).map(r => r.message_id), ['cache-fixture-1']);
assert.deepEqual(relatedArchiveMessages({ ...query, query: '絵文字 -秘密' }, archive, 2, 5), []);
let open = true;
const guard = new HistoryGuard('cache-fixture', channel => open && channel === 'a');
const indicator = '-# thinking <t:1:R>';
archive.prepare('INSERT INTO messages(message_id,guild_id,channel_id,author_id,content,created_at,is_bot) VALUES(?,?,?,?,?,?,1)')
  .run('progress', 'cache-fixture', 'a', 'vex', indicator, 3);
const refs = new RefTable();
const lines = formatMessageLines([
  { channelId: 'a', messageId: 'progress', authorId: 'vex', content: indicator },
  { channelId: 'a', messageId: 'cache-fixture-1', authorId: author, content: '絵文字を増やすので数秒落ちます' },
  { channelId: 'a', messageId: 'human', authorId: author, content: '-# thinking 人間の発言' }
], { refs: guard.refs(refs), selfId: 'vex' });
assert.match(lines, /絵文字を増やすので数秒落ちます/u);
assert.match(lines, /人間の発言/u);
assert.doesNotMatch(lines, /thinking <t:1:R>/u);
assert.equal(refs.byMessageId.has('progress'), false);
archive.prepare("UPDATE messages SET content=content||' · 読み込み',edited_at=4 WHERE message_id='progress'").run();
guard.assertCurrent();
archive.prepare("UPDATE messages SET deleted=1 WHERE message_id='progress'").run();
guard.assertCurrent();
const proof = guard.checkpoint();
open = false;
assert.throws(() => guard.assertCurrent(), /history changed/);
open = true;
new HistoryGuard('cache-fixture', () => true).restore(proof);
archive.prepare("UPDATE messages SET content='変更後',edited_at=3 WHERE message_id=?").run('cache-fixture-1');
assert.throws(() => guard.assertCurrent(), /history changed/);
assert.throws(() => new HistoryGuard('cache-fixture', () => true).restore(proof), /history changed/);
console.log('bounded archive fallback and source revocation passed');
