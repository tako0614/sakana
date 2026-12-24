import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

mkdirSync('/root/dev/tmp', { recursive: true });
const dir = mkdtempSync('/root/dev/tmp/sakana-openai-compaction-');
process.env.ARCHIVE_DB_PATH = join(dir, 'archive.sqlite');
process.env.AGENT_RUNTIME_PATH = join(dir, 'runs.sqlite');
const { db } = await import('../laws/society/archive/lib/db.js');
const { requestOpenAIResponses } = await import('../laws/society/shared/ai/openai-responses.js');
const { runAgent } = await import('../laws/society/shared/ai/runtime.js');

const compactThreshold = 40_000;
const options = { apiKey: 'fixture-key', compactThreshold, maxOutputTokens: 100 };
const developer = { role: 'developer', content: 'Retain the source ID in every answer.' };
const source = { role: 'user', content: 'Original editorial history' };
const current = { role: 'user', content: 'Keep this new instruction' };
const reasoning = { type: 'reasoning', id: 'rs_1', encrypted_content: 'fixture reasoning', summary: [] };
const firstCompaction = { type: 'compaction', id: 'cmp_1', encrypted_content: 'first opaque state' };
const latestCompaction = { type: 'compaction', id: 'cmp_2', encrypted_content: 'latest opaque state' };
const latestOutput = { ...latestCompaction, created_by: 'fixture-actor' };
const config = { type: 'configuration_update', id: 'cfg_1', reasoning: { effort: 'low' } };
const toolCall = (n) => ({ type: 'function_call', id: `fc_${n}`, call_id: `call_${n}`, name: 'read',
  arguments: JSON.stringify({ n }), status: 'completed' });
const toolOutput = (n) => ({ type: 'function_call_output', call_id: `call_${n}`, output: `source ${n}` });
const answer = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '{"pages":[]}' }] };
const outputs = [[toolCall(1)], [firstCompaction, toolCall(2)],
  [latestOutput, config, reasoning, toolCall(3)], [answer], [reasoning, toolCall(4), latestOutput]];
const originalFetch = globalThis.fetch;
const bodies = [];
globalThis.fetch = async (_url, init) => {
  bodies.push(JSON.parse(init.body));
  const output = outputs.shift() ?? [answer];
  return { ok: true, json: async () => ({ status: 'completed', output, usage: { input_tokens: 500, output_tokens: 50 } }) };
};

try {
  const result = await runAgent({ guildId: 'g', runId: 'responses-compaction-check',
    system: developer.content, userContent: source.content, maximumSteps: 3,
    request: input => requestOpenAIResponses({ ...input, ...options, jsonOnly: input.final, parallelToolCalls: false }),
    toolset: { readOnly: true, definitions: [{ type: 'function', function: { name: 'read' } }],
      call: async (_name, args) => `source ${args.n}` } });
  assert.equal(result.text, '{"pages":[]}');
  assert.deepEqual(result.used.map(call => call.args.n), [1, 2, 3]);
  assert.equal(bodies.length, 4);
  assert.ok(bodies.every(body => body.parallel_tool_calls === false));
  assert.deepEqual(bodies[0].input, [developer, source]);
  assert.deepEqual(bodies[1].input, [developer, source, toolCall(1), toolOutput(1)]);
  assert.deepEqual(bodies[2].input, [developer, firstCompaction, toolCall(2), toolOutput(2)]);
  assert.deepEqual(bodies[3].input, [{ role: 'developer', content: 'Return a JSON object.' }, developer, latestCompaction, config, reasoning, toolCall(3), toolOutput(3),
    { role: 'user', content: 'ここまでで取得できた材料だけで、いま答えを書いて。足りない部分は分からないと書いて。' }]);
  assert.deepEqual(bodies[3].text, { format: { type: 'json_object' } });

  // A compaction item following a tool call may not leave its result orphaned.
  const boundary = await requestOpenAIResponses({ ...options, messages: [developer, source] });
  const crossing = [developer, source, { role: 'assistant', ...boundary.choices[0].message },
    { role: 'tool', tool_call_id: 'call_4', content: 'source 4' }, current];
  await requestOpenAIResponses({ ...options, messages: crossing });
  assert.deepEqual(bodies.at(-1).input, [developer, source, reasoning, toolCall(4), latestCompaction, toolOutput(4), current]);

  await requestOpenAIResponses({ ...options, compactThreshold: undefined, messages: crossing });
  assert.deepEqual(bodies.at(-1).input, [developer, source, reasoning, toolCall(4), latestCompaction, toolOutput(4), current]);
  assert.equal(Object.hasOwn(bodies.at(-1), 'context_management'), false);
  assert.equal(Object.hasOwn(bodies.at(-1), 'parallel_tool_calls'), false);
  for (const body of bodies.slice(0, -1)) {
    assert.deepEqual(body.context_management, [{ type: 'compaction', compact_threshold: compactThreshold }]);
    assert.deepEqual(body.include, ['reasoning.encrypted_content']);
    assert.equal(Object.hasOwn(body, 'previous_response_id'), false);
  }
  assert.ok(bodies.every(body => body.store === false));

  const count = bodies.length;
  for (const compactThreshold of [0, 999, 1_000.5, Infinity]) {
    await assert.rejects(requestOpenAIResponses({ ...options, compactThreshold, messages: [source] }), /Invalid OpenAI compaction threshold/);
  }
  assert.equal(bodies.length, count);
  console.log('OpenAI Responses compaction: stateless replay, soft pruning, tool pairing, and opt-in compatibility passed');
} finally {
  globalThis.fetch = originalFetch;
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
