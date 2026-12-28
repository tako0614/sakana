import assert from 'node:assert/strict';
import { buildRuleGuidePayload, ruleDetailsPanel, SERVER_RULE_GUIDE_ITEMS } from '../laws/governance/rule-guide.ts';

process.env.POLITY_POLICE_DRY_RUN = '1';
const guide = buildRuleGuidePayload('test-guild', 'https://example.invalid');
const renderedText = [guide.content, ...guide.embeds.map((embed) => embed.data.description ?? '')].join('\n');

assert.equal(SERVER_RULE_GUIDE_ITEMS.length, 5, 'The public guide should stay short and scannable');
for (const item of SERVER_RULE_GUIDE_ITEMS) {
  assert.equal(item.lines.length, 1, `${item.id} should have one plain public sentence`);
  assert.ok(item.title.length <= 30, `${item.id} title should stay concise`);
  assert.ok(renderedText.includes(item.title), `${item.id} title should appear in the guide`);
  assert.ok(renderedText.includes(item.lines[0]), `${item.id} explanation should appear in the guide`);
}

assert.ok(guide.content.length <= 1980, 'Discord message content must fit the message limit');
assert.ok(renderedText.includes('### 困ったとき'), 'The guide should expose where to go for help');
assert.ok(renderedText.includes('問題の発言に `@通報`'), 'The report path should be clear');
assert.ok(renderedText.includes('弁明・異議'), 'The appeal path should be clear');
assert.match(renderedText, /テスト運用中.*参加制限は行いません/);
assert.doesNotMatch(renderedText, /先に投稿の削除/);
process.env.POLITY_POLICE_DRY_RUN = '0';
const live = JSON.stringify(buildRuleGuidePayload('test-guild'));
assert.match(live, /処分は裁判所の判決後に行います/);
assert.doesNotMatch(live, /テスト運用中/);
assert.ok(renderedText.includes('ルールの相談・改正'), 'The rule-change path should be clear');
assert.match(renderedText, /議案を見る|スレッドに返信/);
process.env.POLITY_PARLIAMENT_CHANNEL_ID = '111111111111111111';
assert.match(JSON.stringify(buildRuleGuidePayload('test-guild')), /スレッドに返信/);
assert.match(renderedText, /公開した元の発言.*50%は中立/);
assert.doesNotMatch(renderedText, /マイ方針|mycontext|編集|停止できます/);
assert.match(live, /一時制限/);
assert.match(renderedText, /嫌がらせ/);
assert.match(renderedText, /助けを求める/);
assert.ok(!renderedText.includes('プロンプトインジェクション'), 'Internal AI security jargon should not appear in the citizen guide');
assert.equal(guide.components.length, 1, 'The guide should keep one compact action row');
assert.deepEqual(
  guide.components[0].components.map((component) => component.data.label),
  ['判断基準と対象外', '自動投票', '議案を見る', '自分の案件', '使いかた'],
  'Buttons should name their destination or action plainly',
);

assert.equal(guide.components[0].components[1].data.custom_id, 'polity:participation:test-guild');
assert.ok(guide.components[0].components.every((btn) => !btn.data.url));
assert.ok(renderedText.includes('このメッセージを通報'));
for (const rule of SERVER_RULE_GUIDE_ITEMS) {
  const details = ruleDetailsPanel('test-guild', rule.id);
  assert.equal(details.embeds[0].toJSON().title, rule.title);
  assert.equal(details.components[0].toJSON().components[0].options.filter((o) => o.default).length, 1);
}
console.log('[PASS] Discord rule guide and navigation');
