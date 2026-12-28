import assert from 'node:assert/strict';
import { PoliceRuleEngine, POLICE_THRESHOLDS as limits } from '../laws/conduct/rules.ts';

const engine = new PoliceRuleEngine();
const post = (messageId, content, nowMs, channelId = 'general') => engine.evaluate({
  guildId: 'guild', authorId: 'person', channelId, messageId, content, nowMs,
});

const conversation = [
  '今日どうする？', 'あ', 'そうだ', '先にご飯行こう', '駅で待ってるね', '駅で待ってるね',
  'ごめん二重送信', 'うん', '了解！', 'あと5分', '着いたよ', 'ここだよ',
];
for (const [i, content] of conversation.entries()) {
  assert.equal(post(String(i), content, i * 400), null, 'fast conversation including an accidental resend');
}

for (const content of [
  '一度だけの連絡です', '@here 連絡です', '遊ぼう https://discord.gg/friends',
  Array.from({ length: 5 }, (_, i) => `<@10000000000000000${i}>`).join(' '),
]) {
  engine.reset();
  for (let i = 0; i < 12; i++) {
    assert.equal(post('same', content, i * 100), null, 'one message delivered multiple times');
  }
}
engine.reset();
assert.equal(post('ping', '@here', 0), null);
assert.equal(post('ping', '@here', limits.shortBurstWindowMs - 1), null);
assert.equal(post('new', '@here', limits.shortBurstWindowMs + 1), null, 'replay must not extend the window');
assert.equal(post('next', '@everyone', limits.shortBurstWindowMs + 2)?.ruleId, 'police/mass-mention-abuse');

for (const [content, count, rule] of [
  ['流し', limits.shortBurstCount, 'police/short-burst-flood'],
  ['同一内容の繰り返し', limits.duplicateCount, 'police/duplicate-spam'],
  ['https://discord.gg/friends', limits.inviteSpamCount, 'police/invite-spam'],
]) {
  engine.reset();
  for (let i = 0; i < count - 1; i++) {
    assert.equal(post(String(i), content, i * 500), null);
    assert.equal(post(String(i), content, i * 500 + 1), null);
  }
  assert.equal(post('aside', '話題を変えよう', count * 500 - 1), null, 'unrelated text must not tip a threshold');
  assert.equal(post('last', content, count * 500)?.ruleId, rule);
}
engine.reset();
for (let i = 0; i < limits.shortBurstCount; i++) {
  assert.equal(post(String(i), '`@here example`', i * 100), null, 'code-only examples are exempt');
  assert.equal(post('', '識別できない投稿', i * 100), null, 'missing IDs cannot establish repetition');
}

engine.reset();
const wall = 'あ'.repeat(limits.charRepeatFloodCount);
assert.equal(post('first', wall, 0)?.arrestRecommended, false);
const replay = post('first', wall, limits.crossChannelWindowMs - 1);
assert.equal(replay?.suppressCase, true);
assert.equal(replay?.arrestRecommended, false);
const fresh = post('second', wall, limits.crossChannelWindowMs + 1);
assert.equal(fresh?.arrestRecommended, false, 'replay cannot prolong a past hazard');
assert.equal(fresh?.suppressCase, false);
assert.equal(post('third', wall, limits.crossChannelWindowMs + 2)?.arrestRecommended, true);
console.log('[PASS] fast chat, retransmission safety and distinct ongoing spam');
