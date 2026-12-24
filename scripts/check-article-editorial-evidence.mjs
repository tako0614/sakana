import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

process.env.AGENT_RUNTIME_PATH = ':memory:';
const { ArticleTree } = await import('../laws/society/memory-wiki/lib/article-tree/store.js');
const { editWikiNavigation } = await import('../laws/society/memory-wiki/lib/article-tree/editorial.js');
const { articleOverviewSource, writeArticleOverview } = await import('../laws/society/memory-wiki/lib/article-tree/root-overview.js');
const { writeArticleLead } = await import('../laws/society/memory-wiki/lib/article-tree/branch-lead.js');

const db = new Database(':memory:');
const tree = new ArticleTree(db);
const source = (id, content, createdAt = 1) => ({ id, content, channelId: 'editorial-evidence',
  authorId: '42', authorName: 'Editor', createdAt, editedAt: null, replyTo: null });
const conceptOriginal = source('concept-intro', 'The concept was introduced in the archive.');
const personOriginal = source('person-intro', 'Editor contributed to the archive.');
const firstEvidence = source('evidence-first', 'The group discussed the concept in an early linked passage.', 2);
const latestEvidence = source('evidence-latest', 'A later passage records an independent result without naming the concept.', 3);
const revisedEvidence = source('evidence-revised', 'The group tested the concept and recorded a later result.', 3);
const known = new Map([conceptOriginal, personOriginal, firstEvidence, latestEvidence, revisedEvidence].map(item => [item.id, item]));
const conversations = [];
const page = (path, title, paragraphs) => ({ path, title, aliases: [], summary: '', paragraphs });
const links = (content, evidenceId) => ({ text: content.replace('concept', '[[concept|concept]]'), sourceIds: [evidenceId], subjectIds: ['42'] });

// The concept already has an introduction but no ordinary body and no outline parent.
tree.replaceArticleLead('concept', 'Concept', [{ text: 'A short sourced introduction to the concept.',
  sourceIds: [conceptOriginal.id] }], new Map([[conceptOriginal.id, conceptOriginal]]));
tree.setParent('concept', null);
tree.replaceArticleLead('people/42', 'Editor', [{ text: 'A sourced profile introduction.',
  sourceIds: [personOriginal.id] }], new Map([[personOriginal.id, personOriginal]]));

const linkedPage = (evidence, id) => page('topics/source-a', 'Source A', [
  links(evidence, id), { text: latestEvidence.content, sourceIds: [latestEvidence.id], subjectIds: ['42'] }
]);
tree.publish('seed-evidence', { pages: [linkedPage(firstEvidence.content, firstEvidence.id)], skipped: [] },
  known, conversations);
assert.equal(tree.parentOf('concept'), null);
assert.equal(tree.read('concept').paragraphs.length, 1, 'the fixture concept contains only its sourced lead');
writeArticleOverview(db, [{ text: 'A stable overview of the server memory.',
  sources: [articleOverviewSource(conceptOriginal)] }]);

const targetsFrom = next => {
  const user = next.messages.find(message => message.role === 'user')?.content ?? '';
  const line = user.split('\n').find(value => value.startsWith('[{"path"'));
  assert.ok(line, 'editor request contains the selected target list');
  return JSON.parse(line);
};
const receipt = call => ({ choices: [{ message: { tool_calls: [{ id: `call-${call}`, type: 'function',
  function: { name: 'save_articles', arguments: JSON.stringify({ edits: [], finish: true }) } }] }, finish_reason: 'tool_calls' }] });
const run = async (onTargets, whileEditing, profileBatchSize) => {
  let requests = 0;
  const result = await editWikiNavigation(db, tree, () => true, {
    guildId: 'editorial-evidence-fixture', bottomUp: true, profileBatchSize, getSource: id => known.get(id),
    searchSources: () => [], readSources: () => [], assertEvidence() {}, assertScope() {},
    async request(next) {
      assert.equal(next.final, false);
      await next.beforeSend();
      next.consumeRequest({ model: 'fixture' });
      const targets = targetsFrom(next);
      onTargets(targets);
      await whileEditing?.();
      return receipt(requests++);
    }
  });
  return { result, requests };
};

const profileBatch = await run(targets => {
  assert.equal(targets.length, 1, 'profile repair mode excludes overview and topic scheduling');
  assert.equal(targets[0].path, 'people/42');
  assert.ok(targets[0].passages.length >= 1, 'profile repair includes direct evidence passages');
}, undefined, 1);
assert.equal(profileBatch.result.pages, 0, 'a truthful no-op reports no profile write');
const settledProfileBatch = await run(() => assert.fail('settled profiles are not selected again'), undefined, 1);
assert.equal(settledProfileBatch.result, null, 'profile mode returns null without an eligible pending batch');

const initial = await run(targets => {
  const concept = targets.find(target => target.path === 'concept');
  const person = targets.find(target => target.path === 'people/42');
  assert.ok(concept, 'the unparented linked concept is scheduled');
  assert.equal(concept.subject, true);
  assert.ok(concept.samples.includes('topics/source-a'), 'the concept has a linked evidence article sample');
  assert.ok(concept.passages.some(passage => passage.path === 'topics/source-a'),
    'the selected review includes the exact linked evidence paragraph');
  const latestId = tree.read('topics/source-a').paragraphs.at(-1).id;
  assert.ok(concept.passages.some(passage => passage.path === 'topics/source-a' && passage.paragraph === latestId),
    'the latest non-linked paragraph on a related source article is included');
  assert.ok(person, 'existing stable-ID subject evidence still schedules its person page');
});
assert.ok(initial.requests > 0);
assert.ok(initial.result);

const stable = await run(() => assert.fail('stable editorial fingerprints must not be reviewed again'));
assert.equal(stable.result, null);
assert.equal(stable.requests, 0);

writeArticleLead(tree, 'concept', 'Concept', [{ text: 'A revised derived introduction, with no changed body evidence.',
  sources: [articleOverviewSource(conceptOriginal)] }], () => true, id => known.get(id));
const introOnly = await run(targets => assert.ok(!targets.some(target => target.path === 'concept'),
  'changing only a derived introduction does not schedule another concept review'));
const settledIntro = await run(() => assert.fail('the introduction-only check should settle'));
assert.equal(settledIntro.result, null);

await new Promise(resolve => setTimeout(resolve, 5));
tree.publish('revised-evidence', { pages: [linkedPage(revisedEvidence.content, revisedEvidence.id)], skipped: [] },
  known, conversations);
const revised = await run(targets => {
  const concept = targets.find(target => target.path === 'concept');
  assert.ok(concept, 'changing linked ordinary evidence schedules the same existing concept again');
  assert.ok(concept.passages.some(passage => passage.path === 'topics/source-a'),
    'the changed source passage remains attached to the review');
  assert.ok(concept.samples.includes('topics/source-a'));
});
assert.ok(revised.result);

const duringFlight = source('evidence-during-flight', 'A second revision arrived while the concept was being reviewed.', 4);
const afterFlight = source('evidence-after-flight', 'A third revision arrived before that review could commit.', 5);
known.set(duringFlight.id, duringFlight);
known.set(afterFlight.id, afterFlight);
await new Promise(resolve => setTimeout(resolve, 5));
tree.publish('evidence-before-in-flight', { pages: [linkedPage(duringFlight.content, duringFlight.id)], skipped: [] },
  known, conversations);
const raceTargets = [];
let rejectedStaleSnapshot = false;
try {
  await run(targets => raceTargets.push(targets), async () => {
    await new Promise(resolve => setTimeout(resolve, 5));
    tree.publish('evidence-changed-in-flight', { pages: [linkedPage(afterFlight.content, afterFlight.id)], skipped: [] },
      known, conversations);
  });
} catch (error) {
  rejectedStaleSnapshot = true;
  assert.match(String(error), /changed|stale|revision|evidence|paragraph/iu,
    'a rejected in-flight edit identifies stale evidence');
}
const racedConcept = raceTargets.flat().find(target => target.path === 'concept');
assert.ok(rejectedStaleSnapshot || racedConcept, 'the in-flight review was rejected or was for the changed concept');
const afterRace = await run(targets => {
  assert.ok(targets.some(target => target.path === 'concept'),
    'a body revision arriving during editing remains due after that review returns');
});
assert.ok(afterRace.result);

db.close();
console.log('article editorial evidence scheduling ok');
