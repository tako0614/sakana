import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { ArticleRecallIndex } from '../laws/society/memory-wiki/lib/article-tree/recall-index.ts';
import { ArticleTree } from '../laws/society/memory-wiki/lib/article-tree/store.ts';

const directory = mkdtempSync(join(tmpdir(), 'sakana-article-recall-'));
const path = join(directory, 'article.sqlite');
const indexPath = path + '.recall.sqlite';
const db = new Database(path);
const tree = new ArticleTree(db);
const sources = new Map();
const blocked = new Set(['private', 'secret-link']);
const digest = text => createHash('sha256').update(text).digest('hex');
const inputBatches = [];
const queries = [];
let queryBarrier;
let queryFailure = false;
let dimensions = 2;
let index;

function source(id, channelId = 'open', authorId = 'user') {
  if (!sources.has(id)) sources.set(id, { id, channelId, authorId, authorName: 'Writer',
    createdAt: sources.size + 1, editedAt: null, replyTo: null, content: 'Original ' + id });
  return id;
}

function page(path, title, paragraphs) {
  return { path, title, summary: '', aliases: [], paragraphs };
}

function paragraph(text, ...sourceIds) {
  return { text, sourceIds };
}

function publish(window, pages) {
  const cited = [...new Set(pages.flatMap(article => article.paragraphs.flatMap(item => item.sourceIds)))];
  tree.publish(window, { pages, skipped: [] }, sources,
    cited.map(id => ({ id: 'conversation-' + id, sources: [sources.get(id)] })));
}

function scope(stored) {
  const live = sources.get(stored.id);
  return Boolean(live && !blocked.has(live.channelId) && live.channelId === stored.channelId &&
    live.authorId === stored.authorId && live.createdAt === stored.createdAt &&
    live.editedAt === stored.editedAt && digest(live.content) === stored.digest);
}

const encode = values => Buffer.from(new Float32Array(values).buffer).toString('base64');
async function embed(texts, kind) {
  if (kind === 'query') {
    queries.push(texts[0]);
    if (queryBarrier) await queryBarrier;
    if (queryFailure) throw new Error('Fixture query embed failed');
  } else {
    inputBatches.push([...texts]);
  }
  return { dim: dimensions, vectors: texts.map(text => {
    let values = [0, 1];
    if (kind === 'query' || /成層圏|秘密|観測成功/u.test(text)) values = [1, 0];
    if (/反対/u.test(text) && kind === 'passage') values = [-1, 0];
    if (/調査方針を見直そう/u.test(text) && kind === 'passage') values = [-1, 1];
    return encode(dimensions === 3 ? [...values, 0] : values);
  }) };
}

const options = { embed, modelKey: 'fixture-ruri', batchSize: 8, queryTimeoutMs: 40 };
async function waitUntil(predicate) {
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    if (predicate()) return;
    index.warm();
    await delay(5);
  }
  assert.fail('Article recall sidecar did not reach the expected state');
}

function vectors(model = options.modelKey) {
  let sidecar;
  try {
    sidecar = new Database(indexPath, { readonly: true, fileMustExist: true });
    return sidecar.prepare('SELECT paragraph_id,revision,dim FROM article_recall_vectors WHERE model_key=?')
      .all(model);
  } catch (error) {
    if (error.code === 'SQLITE_CANTOPEN') return [];
    throw error;
  } finally {
    sidecar?.close();
  }
}

try {
  for (let start = 0; start < 290; start += 80) {
    publish('bulk-' + start, Array.from({ length: Math.min(80, 290 - start) }, (_, offset) => {
      const id = String(start + offset).padStart(3, '0');
      return page('entries/' + id, '経過 ' + id, [paragraph('反対の意見 ' + id, source('entry-' + id))]);
    }));
  }
  publish('main', [
    page('mission/balloon', '気球', [
      paragraph('気球は成層圏に達した。[[mission/team]]と[[mission/hidden-path]]を参照。', source('flight')),
      paragraph('同じ観測記録で着陸時刻も確認した。', source('flight'))
    ]),
    page('mission/team', '観測チーム', [paragraph('回収設備を用意した。', source('team'))]),
    page('mission/hidden-path', '非公開の人名', [paragraph('秘密の氏名。', source('link', 'secret-link'))]),
    page('mission/private', '秘密の記録', [paragraph('成層圏の秘密。', source('private', 'private'))]),
    page('mission/mixed', '混在する見出し', [
      paragraph('成層圏への同意。', source('mix-open')),
      paragraph('秘密の情報を含む段落。', source('mix-private', 'private'))
    ]),
    page('entries/duplicate', '重複', [paragraph('  ＯＰＥＮ　ＮＯＴＥ  ', source('duplicate-one'))]),
    page('entries/duplicate-copy', '重複の写し', [paragraph('open note', source('duplicate-two'))])
  ]);
  publish('participants', [
    ...Array.from({ length: 16 }, (_, n) => page('people/general-' + n, '調査方針', [
      paragraph('調査方針の記録 ' + n, source('people-general-' + n))
    ])),
    page('people/a-early', '別の提案', [
      paragraph('反対。調査方針の経過を報告する。', source('people-a-secondary', 'open', 'speaker-a'))
    ]),
    page('people/a-late', '主な提案', [
      paragraph('反対。調査方針を見直そう。', source('people-a-primary', 'open', 'speaker-a'))
    ]),
    page('people/a-late-copy', '同じ提案', [
      paragraph(' 反対。調査方針を見直そう。 ', source('people-a-copy', 'open', 'speaker-a'))
    ]),
    page('people/b-early', '第三者からの言及', [
      paragraph('反対。調査方針の回答期限を決める。', source('people-b-mention'))
    ]),
    page('people/b-late', '主な提案', [
      paragraph('反対。調査方針を見直そう。', source('people-b-primary', 'open', 'speaker-b'))
    ]),
    page('people/private', '調査方針', [
      paragraph('観測成功。調査方針に関する非公開の提案。', source('people-private', 'private', 'speaker-a'))
    ]),
    page('people/mixed', '調査方針', [
      paragraph('観測成功。調査方針に関する資料。', source('people-mixed-open', 'open', 'speaker-a'),
        source('people-mixed-private', 'private', 'speaker-b'))
    ])
  ]);
  const total = db.prepare('SELECT count(*) AS n FROM article_paragraphs').get().n;
  index = new ArticleRecallIndex(path, options);
  index.warm();
  assert.equal(inputBatches.length, 0, 'warm must yield before opening the index or calling the worker');
  const cold = await index.ranked('回収設備', 2, scope);
  assert.equal(cold[0]?.path, 'mission/team');
  await waitUntil(() => vectors().length === total);
  assert.ok(inputBatches.every(batch => batch.length <= 8));
  assert.equal(inputBatches.flat().length, total);
  const result = await index.ranked('探査の結末を教えて', 256, scope);
  assert.equal(result.length, 255);
  assert.equal(result[0]?.path, 'mission/balloon');
  assert.equal(result[0]?.sourceIds[0], 'flight');
  assert.ok(result.some(item => item.text.includes('着陸時刻')), 'different facts may cite the same message');
  assert.equal(result.filter(item => item.text.trim().normalize('NFKC').toLowerCase() === 'open note').length, 1);
  assert.ok(result.some(item => item.text.startsWith('反対')), 'negative vectors are still eligible');
  assert.ok(result.every(item => !['mission/private', 'mission/mixed', 'mission/hidden-path'].includes(item.path)));
  assert.ok(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='article_recall_vectors'").get());

  const hybrid = await index.ranked('探査の結末を教えて', 16, scope, undefined, undefined, '', 'rrf');
  assert.equal(hybrid.length, 16);
  assert.ok(hybrid.some(item => item.path === 'mission/balloon'), 'RRF keeps the dense hit in the candidate pool');
  assert.ok(hybrid.every(item => item.sourceIds.every(id => sources.has(id))));

  const topic = '調査方針';
  const regular = await index.ranked(topic, 16, scope);
  const mentionLookups = new Set();
  const people = { ids: ['speaker-a', 'speaker-b', 'speaker-a'], mentionsOf(id) {
    mentionLookups.add(id);
    return id === 'people-b-mention' ? ['speaker-b', 'unrequested', 'speaker-b'] : [];
  } };
  const queriesBeforePeople = queries.length;
  const participantHits = await index.ranked(topic, 16, scope, undefined, people);
  assert.deepEqual(queries.slice(queriesBeforePeople), [topic], 'the participant buckets share the topic embedding');
  assert.deepEqual(participantHits.slice(0, 12), regular.slice(0, 12));
  assert.deepEqual(participantHits.slice(12).map(hit => hit.path),
    ['people/a-late', 'people/b-late', 'people/a-early', 'people/b-early']);
  assert.equal(participantHits[12].text, participantHits[13].text, 'each speaker can contribute the same statement');
  assert.deepEqual(participantHits[12].participantEvidence, { authorIds: ['speaker-a'], mentionedIds: [] });
  assert.deepEqual(participantHits[15].participantEvidence, { authorIds: [], mentionedIds: ['speaker-b'] });
  for (const sourceId of ['private', 'link', 'mix-private', 'people-private', 'people-mixed-open', 'people-mixed-private']) {
    assert.ok(!mentionLookups.has(sourceId), 'scope must be checked before looking up mentions');
  }
  const reverse = await index.ranked(topic, 8, scope, undefined, { ...people, ids: people.ids.slice(0, 2).reverse() });
  assert.deepEqual(reverse.slice(6).map(hit => hit.path), ['people/b-late', 'people/a-late']);
  const unfound = await index.ranked(topic, 16, scope, undefined, { ...people, ids: ['absent'] });
  assert.deepEqual(unfound, regular, 'empty participant buckets fill from ordinary topic results');
  assert.equal((await index.ranked(topic, 256, scope, undefined, people)).length, 255);
  queryFailure = true;
  const lexicalPeople = await index.ranked(topic, 16, scope, undefined, people);
  assert.deepEqual(lexicalPeople.slice(12).map(hit => hit.path),
    ['people/a-early', 'people/b-early', 'people/a-late', 'people/b-late']);
  queryFailure = false;

  const [flight] = index.read('mission/balloon', scope);
  assert.ok(flight);
  const sharedSource = index.bySources(['flight'], 8, scope);
  assert.equal(sharedSource.length, 2, 'the indexed source lookup finds multiple paragraphs from one message');
  assert.ok(sharedSource.every(hit => hit.sourceIds.includes('flight')));
  assert.deepEqual(index.bySources(['private', 'link'], 8, scope), [],
    'source IDs alone cannot bypass stored provenance or channel scope');
  assert.deepEqual(index.bySources(['flight'], 8, scope, 'mission/team'), [],
    'history candidates stay in a requested branch');
  assert.deepEqual(index.bySources(['mix-open'], 8, scope).map(hit => hit.path), [index.read('mission/mixed', scope)[0].path],
    'partial pages are still rendered through safe excerpts');
  assert.deepEqual(flight.links, [{ path: 'mission/team', label: '観測チーム' }]);
  assert.match(flight.text, /観測チームと関連ページ/u);
  assert.doesNotMatch(flight.text, /\[\[|hidden-path|非公開の人名/u);
  assert.equal(index.current([flight], scope), true);
  const [excerpt] = index.read('mission/mixed', scope);
  assert.deepEqual(excerpt.sourceIds, ['mix-open']);
  assert.match(excerpt.path, /^~excerpt\//u);
  assert.doesNotMatch(JSON.stringify(excerpt), /混在する見出し|mission\/mixed|mix-private/u);
  assert.deepEqual(index.read(excerpt.path, scope), [excerpt]);
  assert.equal(index.current([excerpt], scope), true);
  assert.deepEqual(index.children('mission', scope).map(item => item.path), ['mission/balloon', 'mission/team']);
  assert.deepEqual(index.related('mission/team', scope).map(item => item.path), ['mission/balloon'],
    'reverse explicit links are navigable without parent placement');
  assert.deepEqual(index.related('mission/hidden-path', scope), [], 'hidden pages have no navigation');
  const queriesBeforeRelated = queries.length;
  const nearby = await index.rankedRelated('回収設備', 8, scope, undefined, undefined, 'mission/balloon');
  assert.equal(queries.length, queriesBeforeRelated + 1, 'related search embeds once');
  assert.ok(nearby.some(hit => hit.path === 'mission/team'), 'linked pages are searched');
  assert.ok(nearby.some(hit => hit.path.startsWith('entries/')), 'global results remain available');
  assert.ok(nearby.findIndex(hit => hit.path === 'mission/team') < nearby.findIndex(hit => hit.path.startsWith('entries/')));
  queryFailure = true;
  const lexicalNearby = await index.rankedRelated('回収設備', 8, scope, undefined, undefined, 'mission/balloon');
  queryFailure = false;
  assert.ok(lexicalNearby.some(hit => hit.path === 'mission/team'));
  assert.ok(!lexicalNearby.some(hit => hit.path === 'mission/balloon'),
    'a path with no textual match is not inserted ahead of relevant results');
  const branchHits = await index.ranked('探査', 12, scope, undefined, undefined, 'mission/balloon');
  assert.ok(branchHits.length);
  assert.ok(branchHits.every(hit => hit.path === 'mission/balloon' || hit.path.startsWith('mission/balloon/')));
  assert.deepEqual(await index.ranked('探査', 12, scope, undefined, undefined, 'unknown'), []);
  publish('team-renamed', [page('mission/team', '飛行回収チーム', [])]);
  assert.equal(index.current([flight], scope), false);
  const [withTeam] = index.read('mission/balloon', scope);
  blocked.add('open');
  assert.equal(index.current([withTeam], scope), false);
  assert.deepEqual(index.children('', scope), []);
  blocked.delete('open');
  const savedTeam = sources.get('team');
  sources.delete('team');
  assert.equal(index.current([withTeam], scope), false);
  assert.deepEqual(index.read('mission/balloon', scope)[0].links, []);
  sources.set('team', savedTeam);

  await waitUntil(() => inputBatches.flat().length === total + 1);
  const oldRow = vectors().find(item => item.paragraph_id === flight.paragraphId);
  const oldSource = sources.get('flight');
  const revisedSource = { ...oldSource, content: oldSource.content + ' corrected' };
  sources.set('flight', revisedSource);
  assert.deepEqual(index.read('mission/balloon', scope), [], 'digest changes without timestamps revoke old copies');
  const allFlight = index.read('mission/balloon', () => true);
  publish('flight-edit', [page('mission/balloon', '気球', allFlight.map((item, n) => ({
    id: item.paragraphId, sourceIds: ['flight'],
    text: n ? '同じ観測記録で着陸時刻も確認した。' : '定刻に着陸した。'
  })))]);
  const beforeRefresh = await index.ranked('探査の結末を教えて', 1, scope);
  assert.notEqual(beforeRefresh[0]?.path, 'mission/balloon', 'an old vector must never score a replacement paragraph');
  assert.equal(index.current([flight], scope), false);
  await waitUntil(() => vectors().find(item => item.paragraph_id === flight.paragraphId)?.revision !== oldRow.revision);
  assert.equal(inputBatches.flat().length, total + 3);

  let releaseQuery;
  queryBarrier = new Promise(resolve => { releaseQuery = resolve; });
  const pendingMentions = new Set();
  const pending = index.ranked('着陸時刻', 20, scope, undefined, { ids: ['user'], mentionsOf(id) {
    pendingMentions.add(id);
    return ['user'];
  } });
  sources.delete('flight');
  releaseQuery();
  assert.ok((await pending).every(item => item.path !== 'mission/balloon'));
  assert.ok(!pendingMentions.has('flight'), 'revoked sources must not supply participant evidence');
  queryBarrier = undefined;
  sources.set('flight', revisedSource);
  queryFailure = true;
  assert.equal((await index.ranked('着陸時刻', 1, scope))[0]?.path, 'mission/balloon');
  queryFailure = false;

  index.close();
  const callsBeforeRestart = inputBatches.length;
  index = new ArticleRecallIndex(path, options);
  let elapsed;
  assert.equal((await index.ranked('探査の結末を教えて', 1, scope, ms => { elapsed = ms; })).length, 1);
  assert.equal(typeof elapsed, 'number', 'persisted vectors work on the first call after restart');
  await delay(60);
  assert.equal(inputBatches.length, callsBeforeRestart);

  dimensions = 3;
  await index.ranked('着陸時刻', 1, scope);
  await waitUntil(() => vectors().length === total && vectors().every(item => item.dim === 3));
  const nextModel = 'fixture-ruri-new-model';
  index.close();
  index = new ArticleRecallIndex(path, { ...options, modelKey: nextModel });
  index.warm();
  await waitUntil(() => vectors(nextModel).length === total);
  assert.ok(queries.length >= 5);

  db.prepare('INSERT OR REPLACE INTO article_hierarchy(path,parent_path) VALUES(?,?)').run('mission/balloon', '');
  db.prepare('INSERT OR REPLACE INTO article_hierarchy(path,parent_path) VALUES(?,?)').run('mission/team', 'mission/balloon');
  assert.deepEqual(index.children('mission/balloon', scope).map(item => item.path), ['mission/team']);
  assert.equal(index.within('mission/team', 'mission/balloon', scope), true);
  assert.equal(index.within('mission/balloon', 'mission/team', scope), false);
  const placedBranch = await index.ranked('探査', 16, scope, undefined, undefined, 'mission/balloon');
  assert.ok(placedBranch.some(item => item.path === 'mission/team'), 'explicit placement controls branch search');
} finally {
  index?.close();
  db.close();
  rmSync(directory, { recursive: true, force: true });
}

console.log('article recall index check passed');
