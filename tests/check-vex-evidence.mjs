import './native-storage.mjs';
import { readDefinition, searchToolDefinition } from '../engines/vex-bot/agent/tools.ts';
// Vex treats returned, useful evidence as lookup completion, not the call itself.
import assert from 'node:assert/strict';
import { countsAsLookup, hasUsableLookupResult, lookupAdvised, lookupGuard } from '../engines/vex-bot/agent/lookup.ts';
import { buildSystemPrompt } from '../engines/vex-bot/agent/prompt.ts';

assert.equal(lookupAdvised('たこの過去ログを探して'), true);
assert.equal(countsAsLookup('memory_focus'), false);
assert.equal(countsAsLookup('channels'), false);
assert.equal(countsAsLookup('image'), false);
assert.equal(countsAsLookup('search'), true);

assert.equal(hasUsableLookupResult('search', '3 件ヒット\n1) たこ: > 決定を延期する'), true);
assert.equal(hasUsableLookupResult('read', '返信の連鎖 3 件\n1) たこ: > 方針を決めた'), true);
assert.equal(hasUsableLookupResult('search', '該当するメッセージはありませんでした (検索元: ローカル)。取り込みの穴かもしれない。'), true);
assert.equal(hasUsableLookupResult('search', '(結果なし)'), false);
assert.equal(hasUsableLookupResult('search', '検索条件を1つ以上指定してください。'), false);
assert.equal(hasUsableLookupResult('image', '画像を確認しました'), false);

assert.equal(hasUsableLookupResult('read', {content:'投稿の本文',target:'lookup'}), true);
assert.equal(hasUsableLookupResult('read', {content:'閲覧できません'}), false);
let resultSeen = false;
const validate = lookupGuard({ request: 'たこの過去ログを探して', usedTool: () => resultSeen });
assert.throws(() => validate({ content: '決めたと思う' }), /lookup advised/);
// A tool invocation alone cannot change resultSeen; only a usable returned result can.
resultSeen = hasUsableLookupResult('channels', 'チャンネル一覧');
assert.equal(resultSeen, false);
resultSeen = hasUsableLookupResult('search', '1 件ヒット\n1) たこ: > 決定を延期する');
assert.equal(validate({ content: '前の記録では延期している [1]' }), '前の記録では延期している [1]');

const prompt = buildSystemPrompt({ browserFull: false, guild: { id: 'guild' } }, { archiveAvailable: true });
assert.match(prompt, /read で該当投稿・返信元・前後を開き/u);
assert.match(prompt, /先頭ページ・件数上限・省略/u);
assert.match(prompt, /取れていない範囲を、別の会話や推測で埋めない/u);

for (const [archiveAvailable, semanticAvailable] of [[false, false], [true, false], [true, true]]) {
  const flags = { archiveAvailable, semanticAvailable };
  const system = buildSystemPrompt({ browserFull: false, canAttach: false }, flags);
  const search = searchToolDefinition(flags).function;
  const read = readDefinition(archiveAvailable).function;
  assert.equal(system.includes('mode:meaning'), semanticAvailable);
  assert.equal(JSON.stringify(search).includes('mode:meaning'), semanticAvailable);
  assert.equal(system.includes('mode:count'), archiveAvailable);
  assert.equal(system.includes('direction:replies'), read.parameters.properties.direction.enum.includes('replies'));
  assert.doesNotMatch(system, /黒歴史の気配|迷わず.*過去ログ/);
}
console.log('vex evidence check ok');
