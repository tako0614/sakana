import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { attachMemoryDelivery, completeAgentTool, runAgent } from '../laws/society/shared/ai/runtime.js';

const directory = mkdtempSync(join(tmpdir(), 'sakana-tool-completion-'));
process.env.AGENT_RUNTIME_PATH = join(directory, 'runs.sqlite');
const response = (message, usage = {}) => ({ choices: [{ message }], usage });
const toolCalls = (...names) => response({ tool_calls: names.map((name, index) => ({ id: `call-${index}`,
  function: { name, arguments: JSON.stringify({ index }) } })) });
const definitions = ['read', 'submit', 'later'].map((name) => ({ type: 'function', function: { name } }));
const noCall = () => assert.fail('unexpected call');
const options = { guildId: 'guild', system: 'Call submit to complete.', userContent: 'draft evidence',
  requireToolCompletion: true, reuseCompleted: true, toolset: { definitions, call: noCall }, request: noCall, validate: noCall };
const saved = (runId) => {
  const db = new Database(process.env.AGENT_RUNTIME_PATH, { readonly: true });
  try {
    const row = db.prepare('SELECT * FROM agent_runs WHERE id = ?').get(`guild:${JSON.stringify(['guild', runId])}`);
    return { ...row, state: JSON.parse(row.state) };
  } finally { db.close(); }
};

try {
  const executed = [];
  const checked = [];
  const recorded = [];
  let requests = 0;
  let host = null;
  const terminal = { ...options, runId: 'terminal', maximumSteps: 2, maximumRequests: 1, separateFinal: true,
    toolset: { definitions, readOnly: true,
      call(name) {
        executed.push(name);
        if (name === 'read') return 'record observed';
        if (name === 'submit') {
          host = { submitted: true };
          return completeAgentTool(attachMemoryDelivery({ draft: 'checked' }, ['terminal-record']), 'accepted');
        }
        return noCall();
      }, checkpoint: () => host, restore: (value) => { host = value; } },
    memory: { read: () => attachMemoryDelivery({ text: 'input memory' }, ['input-record']),
      recordUse: (refs) => recorded.push(refs), assertCurrent: (delivery) => checked.push(delivery?.refs) },
    request({ final, tools, consumeRequest }) {
      requests += 1;
      assert.equal(final, false);
      assert.deepEqual(tools.slice(0, 3), definitions);
      consumeRequest();
      return toolCalls('read', 'submit', 'later');
    } };
  const finished = await runAgent(terminal);
  assert.deepEqual(finished.output, { draft: 'checked' });
  assert.equal(finished.text, 'accepted');
  assert.equal(finished.requests, 1);
  assert.equal(finished.rounds, 1);
  assert.deepEqual(executed, ['read', 'submit']);
  assert.deepEqual(finished.used, [{ name: 'read', args: { index: 0 } }, { name: 'submit', args: { index: 1 } }]);
  assert.deepEqual(checked.at(-1), ['input-record', 'terminal-record']);
  assert.deepEqual(recorded, [['input-record']], 'no usage credit goes to completion output unseen by the provider');
  const checkpoint = saved('terminal').state;
  assert.equal(checkpoint.complete, true);
  assert.deepEqual(checkpoint.output, finished.output);
  assert.deepEqual(checkpoint.pending, []);
  assert.equal(checkpoint.toolInFlight, false);
  assert.deepEqual(checkpoint.used, finished.used);
  assert.deepEqual(checkpoint.host, { submitted: true });
  host = null;
  const reused = await runAgent(terminal);
  assert.equal(reused.runId, finished.runId);
  assert.deepEqual(reused.output, finished.output);
  assert.equal(reused.invocation.rounds, 0);
  assert.deepEqual(host, { submitted: true });
  assert.deepEqual(checked.at(-1), ['input-record', 'terminal-record']);
  assert.deepEqual(executed, ['read', 'submit']);
  assert.equal(requests, 1);

  let repairRequests = 0;
  const reasoning = [{ type: 'reasoning.encrypted', data: 'opaque' }];
  const repaired = await runAgent({ ...options, runId: 'repaired',
    toolset: { definitions, call: () => completeAgentTool('corrected') },
    request({ messages, final }) {
      assert.equal(final, false);
      repairRequests += 1;
      if (repairRequests === 1) return response({ content: '{"output":"fake completion"}', reasoning_details: reasoning });
      assert.deepEqual(messages.at(-2).reasoning_details, reasoning);
      assert.match(messages.at(-1).content, /call the completion tool/i);
      return toolCalls('submit');
    } });
  assert.equal(repaired.output, 'corrected');
  assert.equal(repaired.text, undefined);
  assert.equal(repairRequests, 2);

  let repeatedRequests = 0;
  await runAgent({ ...options, runId: 'repeated',
    toolset: { definitions, readOnly: true, call: (name) => name === 'read' ? 'full observation' : completeAgentTool('done') },
    request({ messages }) {
      repeatedRequests += 1;
      if (repeatedRequests === 1) return toolCalls('read', 'read');
      assert.deepEqual(messages.filter(({ role }) => role === 'tool').map(({ content }) => content),
        ['full observation', 'full observation'], 'a compaction step can retain either complete observation');
      return toolCalls('submit');
    } });
  assert.equal(repeatedRequests, 2);

  let proseRequests = 0;
  const prose = { ...options, runId: 'prose', request({ final }) {
    assert.equal(final, false);
    proseRequests += 1;
    return response({ content: 'plain draft' });
  } };
  await assert.rejects(runAgent(prose), /did not call a completion tool/);
  assert.equal(proseRequests, 3);
  await assert.rejects(runAgent(prose), /did not call a completion tool/);
  assert.equal(proseRequests, 3, 'a resumed run cannot reset the prose retry limit');
  assert.equal(saved('prose').state.complete, false);

  let ordinaryRequests = 0;
  await assert.rejects(runAgent({ ...options, runId: 'steps', maximumSteps: 1,
    toolset: { definitions, call: () => ({ output: 'unbranded', text: 'not a completion' }) },
    request({ final }) { assert.equal(final, false); ordinaryRequests += 1; return toolCalls('read', 'submit'); }
  }), /tool budget exhausted/);
  assert.equal(ordinaryRequests, 1);
  assert.deepEqual(saved('steps').state.used.map(({ name }) => name), ['read']);
  assert.equal(saved('steps').state.complete, false);
  await assert.rejects(runAgent({ ...options, runId: 'cost', budget: 1, weigh: ({ cost }) => cost,
    request: () => ({ ...toolCalls('submit'), usage: { cost: 1 } }) }), /tool budget exhausted/);
  const expired = { code: 'AGENT_TOOL_DEADLINE_EXPIRED', message: /deadline reached before tool completion/ };
  await assert.rejects(runAgent({ ...options, runId: 'deadline', deadlineAt: Date.now() - 1 }), expired);

  const actualTime = Date.now;
  const deadlineAt = actualTime() + 1000;
  Date.now = () => deadlineAt - 1;
  try {
    await assert.rejects(runAgent({ ...options, runId: 'terminal-deadline', deadlineAt, request: () => toolCalls('submit'),
      toolset: { definitions, readOnly: true, call() {
        Date.now = () => deadlineAt;
        return completeAgentTool('late submission');
      } } }), expired);
  } finally { Date.now = actualTime; }
  assert.equal(saved('terminal-deadline').state.complete, false);

  let now = deadlineAt - 1;
  let staged = null;
  const calls = [];
  const renewal = { ...options, runId: 'renewal', deadlineAt, maximumRequests: 1, maximumSteps: 2,
    budget: 1, weigh: ({ cost }) => cost,
    toolset: { definitions, readOnly: true, checkpoint: () => staged, restore: (host) => { staged = host; },
      call(name) {
        calls.push(name);
        if (name === 'read') {
          staged = { draft: 'saved revision' };
          now = deadlineAt;
          return 'revision staged';
        }
        return completeAgentTool(staged);
      } },
    request({ consumeRequest, deadlineAt: requestDeadline }) {
      assert.equal(requestDeadline, deadlineAt);
      consumeRequest();
      return { ...toolCalls('read', 'submit'), usage: { prompt_tokens: 8, cost: 0.3 } };
    } };
  const laterDeadline = deadlineAt + 1000;
  Date.now = () => now;
  try {
    await assert.rejects(runAgent(renewal), expired);
    const before = saved('renewal');
    assert.deepEqual(before.state.host, { draft: 'saved revision' });
    assert.equal(before.state.pendingIndex, 1);
    assert.equal(before.state.steps, 1);
    assert.equal(before.state.requests, 1);
    for (const denied of [
      { deadlineAt: laterDeadline },
      { deadlineAt: Infinity, renewExpiredDeadline: true },
      { deadlineAt: now, renewExpiredDeadline: true }
    ]) {
      await assert.rejects(runAgent({ ...renewal, ...denied, request: noCall }), expired);
      assert.equal(saved('renewal').state.deadlineAt, deadlineAt);
    }
    staged = null;
    const renewed = { ...renewal, deadlineAt: laterDeadline, renewExpiredDeadline: true, request: noCall };
    const resumed = await runAgent(renewed);
    assert.equal(resumed.runId, before.id);
    assert.deepEqual(resumed.output, { draft: 'saved revision' });
    assert.deepEqual(calls, ['read', 'submit']);
    assert.equal(resumed.rounds, 1);
    assert.equal(resumed.requests, 1);
    assert.deepEqual(resumed.usage, before.state.usage);
    assert.equal(resumed.invocation.rounds, 0);
    const after = saved('renewal');
    assert.equal(after.input_hash, before.input_hash);
    assert.equal(after.state.deadlineAt, laterDeadline);
    assert.equal(after.state.steps, 2);

    now = laterDeadline;
    staged = null;
    const reused = await runAgent({ ...renewed, deadlineAt: laterDeadline + 1000 });
    assert.deepEqual(reused.output, resumed.output);
    assert.deepEqual(calls, ['read', 'submit']);
    assert.equal(saved('renewal').state.deadlineAt, laterDeadline);
  } finally { Date.now = actualTime; }

  let durableDraft = 0;
  const durable = { ...options, runId: 'durable', budgetId: 'external-ledger',
    toolset: { definitions, readOnly: true, checkpoint: () => durableDraft, restore: (host) => { durableDraft = host ?? 0; },
      call(name) {
        if (name === 'submit') return completeAgentTool(durableDraft);
        durableDraft += 1;
        return 'revision staged';
      } }
  };
  const checkpointLimits = { maximumSteps: 1, maximumRequests: 1 };
  await assert.rejects(runAgent({ ...durable, ...checkpointLimits, deadlineAt: Date.now() + 60_000,
    request({ consumeRequest }) { consumeRequest(); return toolCalls('read'); }
  }), /tool budget exhausted/);
  const previousDraft = saved('durable');
  assert.equal(previousDraft.state.host, 1);
  assert.ok(Number.isFinite(previousDraft.state.deadlineAt));
  let durableRequests = 0;
  durableDraft = 0;
  const longDraft = await runAgent({ ...durable, durableToolCompletion: { checkpointLimits },
    request({ consumeRequest, deadlineAt: resumedDeadline, budgetId }) {
      consumeRequest();
      assert.equal(resumedDeadline, Infinity);
      assert.equal(budgetId, 'external-ledger');
      const round = ++durableRequests;
      if (round <= 4) return response({ content: 'Continue editing.' });
      return toolCalls(round <= 104 ? 'read' : 'submit');
    }
  });
  assert.equal(longDraft.runId, previousDraft.id);
  assert.equal(longDraft.rounds, 106);
  assert.equal(longDraft.output, 101);
  assert.equal(saved('durable').input_hash, previousDraft.input_hash);
  assert.equal(saved('durable').state.deadlineAt, null);

  let stale = false;
  const changed = { ...options, runId: 'changed', request: () => toolCalls('submit'),
    toolset: { definitions, readOnly: true,
      call: () => { stale = true; return completeAgentTool('stale'); },
      assertCurrent() { if (stale) throw new Error('evidence changed'); } } };
  await assert.rejects(runAgent(changed), /evidence changed/);
  assert.equal(saved('changed').state.complete, false);

  for (const readOnly of [true, false]) {
    let effects = 0;
    let checkpointFails = true;
    const interrupted = { ...options, runId: `interrupted-${readOnly}`, request: () => toolCalls('submit'),
      toolset: { definitions, readOnly,
        call: () => { effects += 1; return completeAgentTool({ effects }); },
        checkpoint() {
          if (effects && checkpointFails) {
            checkpointFails = false;
            throw new Error('checkpoint failed');
          }
          return { effects };
        } } };
    await assert.rejects(runAgent(interrupted), /checkpoint failed/);
    const state = saved(interrupted.runId).state;
    assert.equal(state.complete, false);
    assert.equal(state.toolInFlight, true);
    assert.deepEqual(state.used, []);
    if (readOnly) {
      const resumed = await runAgent({ ...interrupted, request: noCall });
      assert.deepEqual(resumed.output, { effects: 2 });
      assert.equal(resumed.invocation.rounds, 0);
    } else {
      await assert.rejects(runAgent({ ...interrupted, request: noCall }), /automatic replay is disabled/);
      assert.equal(effects, 1);
    }
  }

  const { requireToolCompletion: _mode, ...legacy } = options;
  const legacyOptions = { ...legacy, runId: 'legacy', request: () => response({ content: 'normal answer' }),
    validate: (message) => message.content };
  assert.equal((await runAgent(legacyOptions)).output, 'normal answer');
  const previousHash = createHash('sha256').update(JSON.stringify({ guildId: legacy.guildId, system: legacy.system,
    userContent: legacy.userContent, tools: definitions, maximumSteps: Infinity, separateFinal: false })).digest('hex');
  assert.equal(saved('legacy').input_hash, previousHash);
  assert.equal((await runAgent({ ...legacyOptions, requireToolCompletion: false, request: noCall })).output, 'normal answer');
  await assert.rejects(runAgent({ ...legacyOptions, requireToolCompletion: true }), /checkpoint input mismatch/);

  console.log('agent-tool-completion ok (terminal tool, authorization, budget, durable retry, deadline renewal, legacy hash)');
} finally { rmSync(directory, { recursive: true, force: true }); }
