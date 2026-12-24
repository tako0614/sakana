// Explicit private integration check. Set both MIMIC_V6_* paths to the
// version-specific exported registries; this is not part of clean-checkout CI.
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';

if (!process.env.MIMIC_V6_SPEAKERS || !process.env.MIMIC_V6_CHANNELS) {
  throw new Error('MIMIC_V6_SPEAKERS and MIMIC_V6_CHANNELS are required');
}
const checkRoot = mkdtempSync(join(tmpdir(), 'sakana-mimic-v6-private-'));
process.env.DATABASE_PATH = join(checkRoot, 'database.sqlite');
process.env.ARCHIVE_DB_PATH = join(checkRoot, 'archive.sqlite');
process.on('exit', () => {
  rmSync(checkRoot, { recursive: true, force: true });
});
const { episodeSpeaker } = await import('../laws/society/vex-bot/mimic/episode.js');
const { buildMimicPrompt } = await import('../laws/society/vex-bot/mimic/respond.js');
const { episodeImpersonatePrompt, episodeImpersonateFromExamples, canUseToken, impersonate } = await import('../laws/society/vex-bot/mimic/impersonate.js');
const { speakerPool } = await import('../laws/society/vex-bot/mimic/command.js');
const { optOut, optIn } = await import('../laws/society/vex-bot/mimic/speakers.js');
const { db } = await import('../laws/society/shared/db.js');
const { db: archiveDb } = await import('../laws/society/archive/lib/db.js');
if (db.name !== process.env.DATABASE_PATH || archiveDb.name !== process.env.ARCHIVE_DB_PATH) {
  throw new Error('private mimic check opened a database outside its isolated directory');
}
const named = JSON.parse(readFileSync(process.env.MIMIC_V6_SPEAKERS, 'utf8'))[0];
const channel = JSON.parse(readFileSync(process.env.MIMIC_V6_CHANNELS, 'utf8'))[0];
if (episodeSpeaker(named.userId) !== '<|s0|>') throw new Error('evex-6-luna private speaker registry mismatch');
const oldPool = speakerPool('evex-3.5');
const newPool = speakerPool('evex-6-luna');
if (newPool.length !== 147 || newPool[0]?.userId !== named.userId || !oldPool.length) {
  throw new Error('model-specific autocomplete pool is incomplete');
}
optOut(named.userId);
try {
  if (episodeSpeaker(named.userId) !== null || speakerPool('evex-6-luna').some((row) => row.userId === named.userId)) {
    throw new Error('opt-out did not remove the person from evex-6-luna');
  }
} finally { optIn(named.userId); }
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => new Response(JSON.stringify({
  protocol: 'episode-v1', model: 'evex-6-luna', format: 'episode',
  roles: ['<|a|>'], speakers: ['<|s0|>']
}), { status: 200, headers: { 'content-type': 'application/json' } });
try {
  if (!await canUseToken(named.userId, 'evex-6-luna')) throw new Error('/as cannot use named evex-6-luna token');
} finally { globalThis.fetch = originalFetch; }
const built = await buildMimicPrompt([
  { id: 'first', authorId: 'other', content: '今日ひま？', replyToId: null },
  { id: 'second', authorId: named.userId, content: 'ひま', replyToId: 'first' }
], { engine: 'evex-6-luna', channelId: channel.id, selfId: 'bot', wanted: named.userId });
const expected = '<|c0|><|conv|>m0 <|a|><|body|>今日ひま？m1 <|s0|><|re|>m0<|body|>ひま<|s0|><|re|>m1<|body|>';
if (!built.episode || built.prompt !== expected || built.trailing !== '<|s0|>') {
  throw new Error('Discord episode prompt differs from exported corpus format');
}
const mimic = episodeImpersonatePrompt(named.userId, {
  topic: '今日ひま？', guildId: null, channelScope: null, channelId: channel.id, askerId: null
});
if (mimic.prompt !== '<|c0|><|conv|>m0 <|a|><|body|>今日ひま？<|s0|><|re|>m0<|body|>' || mimic.how !== 'token') {
  throw new Error('/mimic episode topic or learned speaker differs from exported corpus format');
}
const anonymous = episodeImpersonateFromExamples('999999999999999999', [
  { at: 1, prompt: '前の問い', reply: '前の答え' }
], { topic: '今の問い', channelId: channel.id, askerId: named.userId });
if (anonymous.episode?.turns.map((turn) => turn.speaker).join(',') !== '<|a|>,<|b|>,<|s0|>'
    || anonymous.episode.target !== '<|b|>'
    || anonymous.prompt !== '<|c0|><|conv|>m0 <|a|><|body|>前の問いm1 <|b|><|re|>m0<|body|>前の答えm2 <|s0|><|body|>今の問い<|b|><|re|>m2<|body|>') {
  throw new Error('historical example prompt was falsely attributed to the named live asker');
}
let generations = 0;
globalThis.fetch = async (_url, options) => {
  generations++;
  const sent = JSON.parse(options.body);
  const completion = generations === 1 ? '草' : '長いだけの不適切な引き直し';
  return new Response(JSON.stringify({
    text: sent.prompt + completion, completion, protocol: 'episode-v1',
    model: 'evex-6-luna', format: 'episode'
  }), { status: 200, headers: { 'content-type': 'application/json' } });
};
try {
  const result = await impersonate(named.userId, {
    engine: 'evex-6-luna', topic: 'どう？', channelId: channel.id, askerId: null
  });
  if (result.text !== '草' || result.how !== 'token' || generations !== 1) {
    throw new Error('episode /mimic discarded a usable short acknowledgment');
  }
} finally { globalThis.fetch = originalFetch; }
console.log('evex-6-luna private registry and Discord prompt ok');
