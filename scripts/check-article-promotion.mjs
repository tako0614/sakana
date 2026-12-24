// Exercise the candidate through the bot's reader using the frozen scope and current originals.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const [runPath, servingRelease] = process.argv.slice(2);
if (!runPath || !servingRelease) throw new Error('Provide the candidate run.json and serving release directory.');
const run = JSON.parse(readFileSync(runPath, 'utf8'));
const require = createRequire(join(servingRelease, 'package.json'));
require('dotenv').config({ quiet: true });
process.env.ARCHIVE_DB_PATH = ':memory:';
const Database = require('better-sqlite3');
const { ArticleRecallIndex } = await import(join(servingRelease, 'laws/society/memory-wiki/lib/article-tree/recall-index.ts'));
const { articleArchive } = await import(join(run.release, 'laws/society/memory-wiki/lib/article-tree/archive.ts'));
const { memoryWorker, shutdown } = await import(join(servingRelease, 'laws/society/shared/embed/worker.ts'));
const readonly = { readonly: true, fileMustExist: true };
const policy = new Database(run.policy, readonly);
const archive = new Database(run.archive, readonly);
const wiki = new Database(run.candidate, readonly);
const index = new ArticleRecallIndex(run.candidate);
try {
  const channels = policy.prepare('SELECT channel_id FROM public_channels WHERE guild_id=?').pluck().all(run.guild);
  const cutoff = Date.parse(run.cutoff);
  const { canReadSource } = articleArchive(archive, run.guild, channels, { id: 'readiness', channelId: channels[0],
    fromMs: cutoff + 1, fromId: '', toMs: cutoff, toId: '9'.repeat(20) });
  const overview = index.overview(canReadSource);
  assert.ok(overview.text.trim(), 'root overview must cite current originals');
  if (run.bottomUp) {
    // Serving releases before the dedicated lead field return the sourced sections.
    const [first] = JSON.parse(wiki.prepare('SELECT body FROM article_root_overview WHERE id=1').pluck().get());
    const lead = overview.lead ?? overview.sections?.[0]?.text;
    assert.ok(lead?.trim() && first?.sources?.length && first.sources.every(canReadSource),
      'the root opening must cite current originals');
  }
  assert.equal(index.overview(() => false).text, '');
  const people = run.bottomUp
    ? wiki.prepare("SELECT path,title FROM article_pages WHERE path GLOB 'people/[0-9]*' ORDER BY path").all()
      .filter(page => /^people\/\d+$/u.test(page.path))
    : index.children('people', canReadSource);
  const person = people.find(page => index.read(page.path, canReadSource).length);
  assert.ok(person, 'the Wiki must contain a readable person article');
  const paragraph = person && index.read(person.path, canReadSource)[0];
  assert.ok(paragraph?.sourceIds.length && index.current([paragraph], canReadSource), 'a person must lead to current original messages');
  assert.equal(index.current([paragraph], () => false), false);
  assert.ok(wiki.prepare('SELECT 1 FROM article_links LIMIT 1').get(), 'wiki must have cross-links');
  const target = wiki.prepare('SELECT count(*) FROM article_paragraphs').pluck().get();
  await memoryWorker().embedTexts(['想起の準備'], { kind: 'query' });
  index.warm();
  const stallMs = 8 * 60_000;
  let lastProgress = Date.now();
  let mostIndexed = 0;
  for (;;) {
    await delay(2_000);
    let cache;
    let vectors = 0;
    try {
      cache = new Database(run.candidate + '.recall.sqlite', readonly);
      vectors = cache.prepare('SELECT count(DISTINCT paragraph_id) FROM article_recall_vectors').pluck().get();
    } catch (error) {
      if (!['SQLITE_CANTOPEN','SQLITE_BUSY'].includes(error.code) && !String(error.message).includes('no such table')) throw error;
    } finally { cache?.close(); }
    if (vectors >= target) break;
    if (vectors > mostIndexed) {
      mostIndexed = vectors;
      lastProgress = Date.now();
    }
    if (Date.now() - lastProgress >= stallMs) throw new Error('candidate recall indexing stalled');
    index.warm();
  }
  let embedded = false;
  const hits = await index.ranked(person.title, 8, canReadSource, () => { embedded = true; });
  assert.ok(embedded, 'the configured embedding model must have indexed this generation');
  assert.ok(hits.length && index.current(hits, canReadSource), 'normal retrieval must produce verifiable paragraphs');
  console.log(JSON.stringify({ readablePeople: people.length, indexedParagraphs: target, retrieved: hits.length }));
} finally {
  index.close();
  wiki.close();
  archive.close();
  policy.close();
  shutdown();
}
