import assert from 'node:assert/strict';
import { proposeArticleLinks } from '../laws/society/memory-wiki/lib/article-tree/link-review.ts';

const page = (path, title, aliases, paragraphs, summary = '') => ({
  path, title, aliases, summary, paragraphs: paragraphs.map(([id, text, sourceIds]) => ({ id, text, sourceIds }))
});
const tick = String.fromCharCode(96);
const pages = [
  page('story', 'Story', [], [
    [1, 'Ocean connects to the harbor project and Blue joined the harbor team.', ['m1']],
    [2, 'Blue later shared another harbor update.', ['m2']]
  ]),
  page('ocean', 'Ocean', [], [[3, 'Ocean details.', ['m1']]]),
  page('ocean-review', 'Ocean review', [], [[4, 'A separate review.', ['m9']]]),
  page('blue', 'Blue', [], [[5, 'Blue joined the harbor team.', ['m1', 'm2']]], 'Harbor project updates'),
  page('alias-a', 'First', ['Shared'], [[6, 'Shared details.', ['m4']]]),
  page('alias-b', 'Second', ['Shared'], [[7, 'Shared details.', ['m5']]]),
  page('guarded', 'Guarded', [], [[8, 'Only ' + tick + 'Blue' + tick + ' appears at https://example.test/Blue.', ['m6']]]),
  page('linked', 'Linked', [], [
    [9, '[[blue|Blue]] is already linked.', ['m7']],
    [10, 'Blue is mentioned again.', ['m7']]
  ])
];

const candidates = proposeArticleLinks(pages);
assert.equal(candidates.filter(candidate => candidate.path === 'story' && candidate.targetPath === 'ocean').length, 1,
  'a page pair gets only one candidate even across paragraphs');
assert.equal(candidates.some(candidate => candidate.path === 'story' && candidate.targetPath === 'ocean-review'), false,
  'an exact title owner beats another page title term');
assert.equal(candidates.some(candidate => candidate.label === 'Shared'), false, 'ambiguous aliases are excluded');
assert.equal(candidates.some(candidate => candidate.path === 'guarded'), false, 'code and URL spans are excluded');
assert.equal(candidates.some(candidate => candidate.path === 'linked' && candidate.targetPath === 'blue'), false,
  'an existing page link suppresses duplicate candidates throughout the page');

const exactBlue = candidates.find(candidate => candidate.path === 'story' && candidate.targetPath === 'blue');
assert.ok(exactBlue);
assert.equal(exactBlue.match, 'name');
assert.equal(exactBlue.sharedSources, 1);
assert.ok(exactBlue.contextMatches >= 1);
assert.equal(exactBlue.paragraphId, 1, 'the stronger shared-source paragraph wins page-pair deduplication');
assert.equal(exactBlue.text.slice(exactBlue.start, exactBlue.start + exactBlue.label.length), exactBlue.label,
  'every proposed label is a literal source span');
assert.deepEqual(candidates, proposeArticleLinks(pages), 'candidate IDs and order are deterministic');

console.log('article tree link-candidate check passed');
