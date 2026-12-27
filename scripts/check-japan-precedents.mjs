#!/usr/bin/env node
/**
 * Offline consistency check for the Japanese precedent registries (`scripts/check-japan-precedents.mjs`).
 *
 * Run by the weekly sync workflow before it opens a pull request, and usable locally:
 *   node scripts/check-japan-precedents.mjs
 * Verifies the JSON shape the trial tools rely on, plus the pure parsers of the fetch script. No network.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  courtLevelOf,
  extractJudgmentParts,
  isoToJapaneseEra,
  japaneseDateToIso,
  mergeSyncedEntries,
  normalizeReporter,
  parseDetailFields,
  parseListRows,
} from './fetch-japan-precedents.mjs';

const repoDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (rel) => JSON.parse(readFileSync(resolve(repoDir, rel), 'utf8'));

const STAGES = ['indict', 'arrest', 'trial', 'sentencing', 'appeal', 'constitutional_review'];
const STATUTE_IDS = ['japan-law-compliance', 'no-od-drugs', 'anti-spam-harassment', 'ai-safety', 'sharing-and-promotion', 'procedure'];
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

// 1. Curated registry: every entry carries the fields the judge prompt digest and tools read.
const curated = readJson('laws/shared/japan-precedents.json');
assert.ok(Array.isArray(curated.precedents) && curated.precedents.length >= 30, 'curated registry must hold the seed precedents');
const curatedIds = new Set();
for (const p of curated.precedents) {
  assert.match(p.id, /^[a-z0-9-]+$/, `invalid id: ${p.id}`);
  assert.ok(!curatedIds.has(p.id), `duplicate id: ${p.id}`);
  curatedIds.add(p.id);
  assert.match(p.date, ISO_DATE, `${p.id}: date`);
  for (const key of ['citation', 'court', 'issue', 'rule', 'serverUse']) {
    assert.ok(typeof p[key] === 'string' && p[key].trim(), `${p.id}: ${key} is required`);
  }
  assert.ok(Array.isArray(p.topics) && p.topics.length > 0, `${p.id}: topics`);
  assert.ok(Array.isArray(p.stages) && p.stages.length > 0 && p.stages.every((s) => STAGES.includes(s)), `${p.id}: stages`);
  assert.ok(
    Array.isArray(p.statuteIds) && p.statuteIds.length > 0 && p.statuteIds.every((s) => STATUTE_IDS.includes(s)),
    `${p.id}: statuteIds must reference statutes.ts ids or "procedure"`,
  );
  assert.ok(['supreme', 'lower'].includes(p.authority), `${p.id}: authority`);
  assert.ok(['verified', 'unverified'].includes(p.verification), `${p.id}: verification`);
  if (p.verification === 'verified') {
    assert.match(p.sourceUrl, /^https:\/\/www\.courts\.go\.jp\/hanrei\/\d+\/detail\d\/index\.html$/, `${p.id}: verified entries need the official URL`);
    assert.ok(p.caseNumber, `${p.id}: verified entries need the official case number`);
  }
}

// 2. Synced registry: official records only, bounded text sizes.
const synced = readJson('laws/shared/japan-precedents-synced.json');
assert.ok(Array.isArray(synced.precedents), 'synced registry must have a precedents array');
const syncedIds = new Set();
for (const p of synced.precedents) {
  assert.match(p.id, /^courts-\d+$/, `invalid synced id: ${p.id}`);
  assert.ok(!syncedIds.has(p.id), `duplicate synced id: ${p.id}`);
  syncedIds.add(p.id);
  assert.match(p.date, ISO_DATE, `${p.id}: date`);
  assert.ok(p.court && p.caseNumber && p.citation, `${p.id}: court / caseNumber / citation`);
  assert.ok(['supreme', 'high', 'district', 'summary', 'family', 'other'].includes(p.courtLevel), `${p.id}: courtLevel`);
  assert.match(p.sourceUrl, /^https:\/\/www\.courts\.go\.jp\/hanrei\/\d+\/detail\d\/index\.html$/, `${p.id}: sourceUrl`);
  assert.ok(p.issue || p.rule || p.summary || p.disposition, `${p.id}: must carry some usable content`);
  assert.ok(Array.isArray(p.topicKeys) && p.topicKeys.every((k) => k in synced.topics), `${p.id}: topicKeys`);
  for (const key of ['issue', 'rule']) assert.ok((p[key] ?? '').length <= 1600, `${p.id}: ${key} too long`);
  for (const key of ['disposition', 'summary', 'sentencingReason']) assert.ok((p[key] ?? '').length <= 520, `${p.id}: ${key} too long`);
  assert.ok(Array.isArray(p.excerpts) && p.excerpts.length <= 3 && p.excerpts.every((e) => e.length <= 300), `${p.id}: excerpts`);
}

// 3. Pure parsers of the fetch script.
assert.equal(japaneseDateToIso('令和8年12月21日'), '2026-12-21');
assert.equal(japaneseDateToIso('平成元年1月8日'), '1989-01-08');
assert.equal(japaneseDateToIso('昭和35年3月18日'), '1960-03-18');
assert.deepEqual(isoToJapaneseEra('1960-03-18'), { gengo: '昭和', year: 35, month: 3, day: 18 });
assert.deepEqual(isoToJapaneseEra('2019-05-01'), { gengo: '令和', year: 1, month: 5, day: 1 });
assert.equal(normalizeReporter('刑集 第14巻4号416頁'), normalizeReporter('刑集14巻4号416頁'));
assert.equal(courtLevelOf('大阪地方裁判所'), 'district');
assert.equal(courtLevelOf('知的財産高等裁判所'), 'high');
assert.equal(courtLevelOf('最高裁判所第二小法廷'), 'supreme');
assert.equal(courtLevelOf('東京簡易裁判所'), 'summary');

const rows = parseListRows(`
  <table><tbody>
  <tr><th><a href="./../96061/detail4/index.html">下級裁裁判例</a></th>
    <td><p>
      令和6(ワ)975
      損害賠償請求事件
    </p><p>
      令和8年4月24日
      大阪地方裁判所
    </p><p></p></td>
    <td class="file-col"><p><a href="./../../assets/hanrei/hanrei-pdf-96061.pdf">全文</a></p></td></tr>
  <tr><th><a href="./../97667/detail2/index.html">最高裁判例</a></th>
    <td><p>
      令和8(行ツ)192
      選挙人名簿不登録異議申出棄却決定取消請求事件
    </p><p>
      令和8年12月21日
      最高裁判所第二小法廷
      判決
      破棄自判
      高松地方裁判所  令和7(行ウ)10
    </p></td><td></td></tr>
  </tbody></table>`);
assert.equal(rows.length, 2);
assert.deepEqual(
  { ...rows[0] },
  { sourceId: '96061', detailType: 'detail4', caseNumber: '令和6(ワ)975', caseName: '損害賠償請求事件', dateJa: '令和8年4月24日', court: '大阪地方裁判所', hasPdf: true },
);
assert.equal(rows[1].court, '最高裁判所第二小法廷');
assert.equal(rows[1].hasPdf, false);

const fields = parseDetailFields('<dl><dt>事件番号</dt><dd><p>\n 令和8(行ツ)192\n</p></dd></dl><dl><dt>判示事項</dt><dd><p style="white-space: pre-line;">１ 甲\n２ 乙 &amp; 丙</p></dd></dl>');
assert.equal(fields['事件番号'], '令和8(行ツ)192');
assert.equal(fields['判示事項'], '１ 甲\n２ 乙 & 丙');

const civil = extractJudgmentParts(
  [
    '判', '決', '主', '文', '１ 被告は、原告に対し、３３万円を支払え。', '5', '２ 原告のその余の請求を棄却する。', '事実及び理由',
    '第２ 事案の概要', '本件は、被告がＳＮＳに投稿した記事により名誉感情を侵害されたと主張する原告が、', '10',
    '不法行為に基づき損害賠償を求める事案である。', '第３ 当裁判所の判断',
    '本件投稿は、原告を「詐欺師」と断定するものであり、社会通念上許される限度を超える侮辱行為に当たる。',
    'したがって、原告の名誉感情を違法に侵害するものと認められる。',
  ].join('\n'),
  ['侮辱', '名誉感情'],
);
assert.equal(civil.disposition, '１ 被告は、原告に対し、３３万円を支払え。２ 原告のその余の請求を棄却する。');
assert.match(civil.summary, /^本件は、.*事案である。$/);
assert.ok(civil.keywordHits >= 3);
assert.ok(civil.excerpts.length >= 1 && civil.excerpts[0].includes('侮辱行為'), 'excerpt must come from the court reasoning');

const criminal = extractJudgmentParts(
  ['主 文', '被告人を拘留２９日に処する。', '理 由', '（罪となるべき事実）', '被告人は、Ａを侮辱しようと考え、掲示板に「Ａは人間のくず」などと投稿し、もって公然と人を侮辱した。'.repeat(4), '（証拠の標目）', '略', '（量刑の理由）', '本件は匿名性を悪用した悪質な犯行であるが、被告人は反省している。', 'よって、主文のとおり判決する。'].join('\n'),
  ['侮辱'],
);
assert.equal(criminal.disposition, '被告人を拘留２９日に処する。');
assert.match(criminal.summary, /公然と人を侮辱した/);
assert.match(criminal.sentencingReason, /悪質な犯行/);

const merged = mergeSyncedEntries(
  [{ id: 'courts-1', date: '2024-01-01', topicKeys: ['bujoku'] }],
  [
    { id: 'courts-1', date: '2024-01-01', topicKeys: ['meiyo-kison'] },
    { id: 'courts-2', date: '2025-01-01', topicKeys: ['bujoku'] },
  ],
);
assert.equal(merged.added, 1);
assert.equal(merged.updated, 1);
assert.deepEqual(merged.merged.map((e) => e.id), ['courts-2', 'courts-1']);
assert.deepEqual(merged.merged[1].topicKeys, ['bujoku', 'meiyo-kison']);

const lower = synced.precedents.filter((p) => p.courtLevel !== 'supreme').length;
console.log(`[PASS] japan precedents: curated ${curated.precedents.length} 件 / synced ${synced.precedents.length} 件（うち下級審 ${lower} 件）`);
