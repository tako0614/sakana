import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

mkdirSync('/root/dev/tmp', { recursive: true });
const dir = mkdtempSync('/root/dev/tmp/sakana-openai-responses-');
process.env.ARCHIVE_DB_PATH = join(dir, 'archive.sqlite');
process.env.AGENT_RUNTIME_PATH = join(dir, 'runs.sqlite');
const { db } = await import('../laws/society/archive/lib/db.js');
const { requestOpenAIResponses } = await import('../laws/society/shared/ai/openai-responses.js');
const { ensureModelBudget, modelBudgetStatus, modelCostReport } = await import('../laws/society/shared/ai/cost.js');
const { runAgent } = await import('../laws/society/shared/ai/runtime.js');
const originalFetch = globalThis.fetch;
let posts = 0;
const bodies = [];
let mode = 'tools';
let requestedTier = 'default';
const reasoning = { type: 'reasoning', id: 'rs_1', encrypted_content: 'opaque-secret', summary: [] };
const call = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'read', arguments: '{}', status: 'completed' };
globalThis.fetch = async (url, init) => {
  assert.equal(url, 'https://api.openai.com/v1/responses');
  assert.equal(init.headers.authorization, 'Bearer fake-local-key');
  const body = JSON.parse(init.body);
  bodies.push(body); posts++;
  assert.equal(body.store, false);
  assert.equal(body.service_tier, requestedTier);
  assert.deepEqual(body.include, ['reasoning.encrypted_content']);
  assert.equal(body.model, 'gpt-6-luna');
  if (mode === 'rate' || mode === 'quota') return new Response(JSON.stringify({ error: {
    code: mode === 'rate' ? 'rate_limit_exceeded' : 'insufficient_quota'
  } }), { status: 429, headers: { 'retry-after': '2' } });
  if (mode === 'truncated') return { ok: true, json: async () => ({ id: 'resp_truncated',
    status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [],
    usage: { input_tokens: 100, output_tokens: 50 } }) };
  if (mode === 'long') return { ok: true, json: async () => ({ id: 'resp_long', status: 'completed',
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'long' }] }],
    usage: { input_tokens: 272_001, output_tokens: 10,
      input_tokens_details: { cached_tokens: 100_000 } } }) };
  const done = body.input.some(item => item.type === 'function_call_output');
  const output = mode === 'tools' && !done ? [reasoning, call] : [{ type: 'message', role: 'assistant',
    content: [{ type: 'output_text', text: '{"claims":[]}' }] }];
  return { ok: true, json: async () => ({ id: `resp_${posts}`, model: 'gpt-6-luna', status: 'completed',
    service_tier: mode === 'flex' ? 'flex' : 'default',
    output, usage: { input_tokens: done ? 300 : 200, output_tokens: 40,
      input_tokens_details: { cached_tokens: done ? 100 : 0 } } }) };
};

try {
  ensureModelBudget({ id: 'openai-check', guildId: 'g', limitUsd: 1 });
  let effects = 0;
  const result = await runAgent({ guildId: 'g', runId: 'openai-check', system: 'system', userContent: 'user',
    maximumSteps: 2, request: input => requestOpenAIResponses({ ...input, apiKey: 'fake-local-key',
      budgetId: 'openai-check', role: 'memory-v3-editor', jsonOnly: input.final, maxOutputTokens: 100 }),
    toolset: { readOnly: true, definitions: [{ type: 'function', function: { name: 'read',
      description: 'Read evidence', parameters: { type: 'object', properties: {} } } }],
      call: async () => { effects++; return 'source evidence'; } } });
  assert.equal(result.text, '{"claims":[]}');
  assert.equal(effects, 1);
  assert.equal(posts, 2);
  assert.deepEqual(bodies[0].tools, [{ type: 'function', name: 'read', description: 'Read evidence', strict: false,
    parameters: { type: 'object', properties: {} } }]);
  assert.deepEqual(bodies[1].input.filter(item => item.type === 'reasoning' || item.type === 'function_call'), [reasoning, call]);
  assert.deepEqual(bodies[1].input.find(item => item.type === 'function_call_output'),
    { type: 'function_call_output', call_id: 'call_1', output: 'source evidence' });
  assert.equal(bodies[1].input.some(item => JSON.stringify(item).includes('openai.responses.output')), false);
  const budget = modelBudgetStatus('openai-check');
  assert.equal(budget.calls, 2);
  assert.equal(budget.unknownCalls, 0);
  assert.ok(budget.estimatedUsd > 0);
  assert.equal(budget.reportedUsd, 0);
  assert.equal(modelCostReport({ role: 'memory-v3-editor' }).calls, 2);

  const opts = { apiKey: 'fake-local-key', messages: [{ role: 'user', content: 'x' }],
    budgetId: 'openai-check', guildId: 'g', maxOutputTokens: 100 };
  mode = 'answer';
  await requestOpenAIResponses({ ...opts, jsonOnly: true, reasoning: { effort: 'low' } });
  assert.deepEqual(bodies.at(-1).text, { format: { type: 'json_object' } });
  assert.deepEqual(bodies.at(-1).reasoning, { effort: 'low' });
  mode = 'long';
  const long = await requestOpenAIResponses({ ...opts, budgetId: null });
  assert.equal(long.usage.cost, ((272_001 - 100_000) * 0.25 + 100_000 * 0.02 + 10 * 0.75) / 1e6);
  mode = 'truncated';
  await assert.rejects(requestOpenAIResponses(opts), /AI output was truncated/);
  mode = 'rate';
  await assert.rejects(requestOpenAIResponses(opts), error => error.message === 'OpenAI HTTP 429' &&
    error.status === 429 && error.retryAfterMs === 2000 && error.retryable);
  requestedTier = 'flex';
  mode = 'quota';
  await assert.rejects(requestOpenAIResponses({ ...opts, serviceTier: 'flex' }),
    error => error.status === 429 && !error.retryable);
  mode = 'flex';
  const flex = await requestOpenAIResponses({ ...opts, serviceTier: 'flex' });
  assert.equal(flex.usage.cost, ((200 * 0.125 + 40 * 0.50) / 1e6) / 2);
  assert.equal(db.prepare("SELECT json_extract(usage,'$.service_tier') AS tier FROM ai_model_calls ORDER BY rowid DESC LIMIT 1").get().tier, 'flex');
  mode = 'answer';
  const differentTier = await requestOpenAIResponses({ ...opts, serviceTier: 'flex' });
  assert.equal(differentTier.usage.cost, (200 * 0.125 + 40 * 0.50) / 1e6);
  requestedTier = 'default';
  const before = posts;
  await assert.rejects(requestOpenAIResponses({ ...opts, beforeSend: () => { throw new Error('scope revoked'); } }), /scope revoked/);
  assert.equal(posts, before);
  assert.deepEqual(db.prepare('SELECT status,reported_usd FROM ai_model_calls ORDER BY rowid DESC LIMIT 1').get(),
    { status: 'cancelled', reported_usd: 0 });
  await assert.rejects(requestOpenAIResponses({ ...opts, apiKey: '' }), /key is not configured/);
  assert.equal(posts, before);
  const { OpenAIArticleSlots } = await import('../laws/society/memory-wiki/lib/article-tree/openai-slots.js');
  const { OpenAIResponsesError } = await import('../laws/society/shared/ai/openai-responses.js');
  const throttles = [];
  const slots = new OpenAIArticleSlots(100, (limit, retryAt) => throttles.push({ limit, retryAt }));
  const disconnected = new OpenAIResponsesError('OpenAI transport failed');
  await assert.rejects(slots.run(async () => { throw disconnected; }), error => error === disconnected);
  assert.equal(throttles[0]?.limit, 50);
  assert.ok(throttles[0].retryAt > Date.now());
  const orderedSlots = new OpenAIArticleSlots(1, () => assert.fail('no throttle expected'));
  let release;
  const started = [];
  const holding = orderedSlots.run(() => new Promise(resolve => { release = resolve; }));
  const later = orderedSlots.run(async () => { started.push('later'); }, 50);
  const first = orderedSlots.run(async () => { started.push('first'); }, 0);
  await Promise.resolve();
  release();
  await Promise.all([holding, later, first]);
  assert.deepEqual(started, ['first', 'later']);
  console.log('OpenAI Responses: encrypted tool continuation, JSON, estimated budget, truncation, errors and preflight passed');
} finally {
  globalThis.fetch = originalFetch;
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
