import { activateConduct } from '../laws/conduct/effect.ts';
import assert from 'node:assert/strict';
import { runPolicePatrol } from '../laws/police/patrol.ts';

const now = Date.now();
const longText = (n) => `msg-${n} ` + 'long-body-'.repeat(600);
const messages = Array.from({ length: 180 }, (_, i) => ({
  id: `patrol-${String(i).padStart(3, '0')}`, guildId: 'coverage-guild', channelId: 'public',
  authorId: `author-${i}`, content: longText(i), createdAtMs: now - 20_000 + Math.floor(i / 3),
}));
const kv = new Map();
const storage = {
  polityDb: { prepare: () => ({ get: () => undefined, all: () => [] }) },
  getLawKv: (_domain, key) => kv.get(key), setLawKv: (_domain, key, value) => kv.set(key, value),
};
activateConduct(storage, now - 60_000, 'fixture-genesis');
const archive = {
  getArchiveDbPath: () => ':memory:',
  getRecentPublicMessages: (_guildId, options = {}) => messages.filter((m) => m.createdAtMs >= (options.sinceMs ?? 0))
    .sort((a, b) => b.createdAtMs - a.createdAtMs || b.id.localeCompare(a.id)).slice(0, options.limit ?? 80),
  getPublicMessagesAfter: (_guildId, options) => {
    const cursor = messages.find((m) => m.id === options.afterId);
    return messages.filter((m) => m.createdAtMs >= options.sinceMs && m.createdAtMs <= options.untilMs)
      .filter((m) => !cursor || m.createdAtMs > cursor.createdAtMs || (m.createdAtMs === cursor.createdAtMs && m.id > cursor.id))
      .sort((a, b) => a.createdAtMs - b.createdAtMs || a.id.localeCompare(b.id)).slice(0, options.limit);
  },
  getMessagesInWindow: () => [], searchPublicMessages: () => [], getChannelActivity: () => [],
  getArchiveAtlas: () => ({}), sampleHistoricalStrata: () => [],
};
const context = (canonicalAi) => ({
  host: { canonicalAi, repoDir: process.cwd(), discord: null },
  services: { get: (name) => name === 'society/archive' ? archive : undefined }, now: () => now, log: () => {},
});
const usage = { promptTokens: 0, completionTokens: 0, cachedTokens: 0, estimatedUsd: 0 };
let turns = 0;
const capturedIds = [];
const patrolCtx = context(async (req) => {
  turns += 1;
  if (turns === 1) {
    const prompt = String(req.messages.find((m) => m.role === 'user')?.content ?? '');
    for (const match of prompt.matchAll(/\[msgId=(patrol-\d+)/g)) capturedIds.push(match[1]);
    assert.match(prompt, /excerpt 180\//);
    assert.match(prompt, /read_patrol_message/);
    assert.ok(!prompt.includes(longText(0)), 'long bodies are available through the message tool');
    if (!prompt.includes('patrol-000')) return { provider: 'test', model: 'test', text: '', usage, finishReason: 'tool_calls', toolCalls: [
      { id: 'finish-backlog', type: 'function', function: { name: 'finish_patrol', arguments: JSON.stringify({ summary: 'remaining page checked' }) } },
    ] };
    return { provider: 'test', model: 'test', text: '', usage, finishReason: 'tool_calls', toolCalls: [
      { id: 'read-long', type: 'function', function: { name: 'read_patrol_message', arguments: JSON.stringify({ messageId: 'patrol-000' }) } },
    ] };
  }
  if (turns === 2) {
    const result = String(req.messages.filter((m) => m.role === 'tool').at(-1)?.content ?? '');
    assert.match(result, /"complete":false/);
    assert.match(result, /"nextOffset":4000/);
    return { provider: 'test', model: 'test', text: '', usage, finishReason: 'tool_calls', toolCalls: [
      { id: 'finish', type: 'function', function: { name: 'finish_patrol', arguments: JSON.stringify({ summary: 'coverage page checked' }) } },
    ] };
  }
  return { provider: 'test', model: 'test', text: 'model returned no patrol result', toolCalls: [], usage, finishReason: 'stop' };
});

const first = await runPolicePatrol(patrolCtx, storage, 'coverage-guild', { force: true });
assert.equal(first.scannedMessages, 160, 'the bounded first page exceeds the old 80-message cap');
assert.equal(new Set(capturedIds).size, 160, 'each selected ID appears in the model input');
assert.equal(kv.get('patrol_position:coverage-guild')?.id, 'patrol-159');
turns = 0;
capturedIds.length = 0;
const second = await runPolicePatrol(patrolCtx, storage, 'coverage-guild', { force: true });
assert.equal(second.scannedMessages, 20, 'the remaining backlog is processed by the next finite run');
assert.equal(capturedIds.length, 20);
assert.equal(kv.get('patrol_position:coverage-guild')?.id, 'patrol-179');

const noResult = await runPolicePatrol(context(async () => ({
  provider: 'test', model: 'test', text: '', toolCalls: [], usage, finishReason: 'stop',
})), storage, 'uncompleted-guild', { force: true });
assert.equal(noResult.ran, true);
assert.equal(kv.has('patrol_position:uncompleted-guild'), false, 'no model result must not advance the cursor');
console.log('[PASS] patrol pages cover long-message backlogs, tied timestamps, and preserve the cursor without a completed model result');
