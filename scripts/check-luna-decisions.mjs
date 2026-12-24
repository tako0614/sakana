import assert from 'node:assert/strict';
import { providerConfig } from '../laws/society/shared/ai/provider.js';
import { loadVexConfig } from '../laws/society/vex-bot/vex/config.js';
import { decide, resetDecideState } from '../laws/society/vex-bot/vex/decide.js';
import { EMOTIONS, analyzeEmotion, loadEmotionJevConfig, resetEmotionJevState } from '../laws/society/community-life/lib/emotion-jev.js';

const response = (content) => ({
  choices: [{ message: { content: JSON.stringify(content) } }],
  usage: { cost: 0.00001 }
});

{
  resetDecideState();
  const config = { ...loadVexConfig({ VEX_FALLBACK_MODELS: 'legacy/one,legacy/two' }), directOpenAI: true, apiKey: 'test-key', timeoutMs: 1500 };
  const calls = [];
  let fetchCalls = 0;
  const result = await decide('会話の状態', {
    config,
    fetchImpl: async () => { fetchCalls += 1; throw new Error('OpenRouter must not be called'); },
    request: async (options) => { calls.push(options); return response({ join: 0.77 }); }
  });
  assert.equal(result.p, 0.77);
  assert.equal(result.model, providerConfig.model);
  assert.equal(result.costUsd, 0.00001);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, providerConfig.model);
  assert.equal(calls[0].jsonOnly, true);
  assert.deepEqual(calls[0].reasoning, { enabled: false });
  assert.match(calls[0].messages[1].content, /会話の状態/);
  assert.equal(fetchCalls, 0, 'direct Luna errors and results must not use Decisions API fallback');

  resetDecideState();
  const failed = await decide('x', { config, fetchImpl: async () => { fetchCalls += 1; }, request: async () => { throw new Error('Luna unavailable'); } });
  assert.equal(failed, null);
  assert.equal(fetchCalls, 0, 'no fallback on direct Luna failure');
}

{
  resetEmotionJevState();
  const env = { OPENROUTER_API_KEY: 'test-key', EMOTION_MODELS: 'legacy/one,legacy/two' };
  const config = { ...loadEmotionJevConfig(env), directOpenAI: true, apiKey: 'test-key', model: providerConfig.model };
  const calls = [];
  let fetchCalls = 0;
  const scores = Object.fromEntries(Object.keys(EMOTIONS).map((id, index) => [id, index / 10]));
  const result = await analyzeEmotion('夜道が怖い', {
    config,
    fetchImpl: async () => { fetchCalls += 1; throw new Error('OpenRouter must not be called'); },
    request: async (options) => { calls.push(options); return response(scores); }
  });
  assert.equal(result.emotions.length, 8);
  assert.equal(result.emotions.find(({ label }) => label === 'fear').score, scores.fear);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, providerConfig.model);
  assert.equal(calls[0].jsonOnly, true);
  assert.deepEqual(calls[0].reasoning, { enabled: false });
  assert.match(calls[0].messages[1].content, /夜道が怖い/);
  assert.equal(fetchCalls, 0);

  await assert.rejects(analyzeEmotion('x', {
    config,
    fetchImpl: async () => { fetchCalls += 1; },
    request: async () => { throw new Error('Luna unavailable'); }
  }), /Luna unavailable/);
  assert.equal(fetchCalls, 0, 'no fallback on direct Luna failure');
}

console.log('Luna decision checks passed');
