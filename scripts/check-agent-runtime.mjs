import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const directory = mkdtempSync(join(tmpdir(), 'sakana-agents-'));
process.env.DATABASE_PATH = join(directory, 'main.sqlite');
process.env.ARCHIVE_DB_PATH = join(directory, 'archive.sqlite');
process.env.AGENT_RUNTIME_PATH = join(directory, 'runs.sqlite');
process.env.OPENROUTER_API_KEY = 'check';
const { db, saveMessage, markMessageDeleted } = await import('../laws/society/archive/lib/db.js');
const { toRecord } = await import('../laws/society/archive/lib/indexer.js');
const { RefTable, createConversationFormatter, fromDiscordMessage, fromArchiveRow } = await import('../laws/society/vex-bot/agent/format.js');
const { chatRunId, fetchReplyChain } = await import('../laws/society/vex-bot/agent/index.js');
const { archiveEnvelope } = await import('../laws/society/shared/conversation/message.js');
const { attachMemoryDelivery, runAgent } = await import('../laws/society/shared/ai/runtime.js');
const { db: mainDb } = await import('../laws/society/shared/db.js');
const { finalizeCall, releaseCall, reserveCall } = await import('../laws/society/vex-bot/agent/ratelimit.js');
const message = (id, text, extra = {}) => ({ id, guildId: 'g', channelId: 'c', content: text,
  author: { id: 'author', username: 'author' }, attachments: new Map(),
  createdTimestamp: 1700000000000, reactions: { cache: new Map() }, ...extra });
try {
  const chatIdentity = { guildId: 'g', channelId: 'c', memberId: 'reader', messageId: 'input-1' };
  assert.equal(chatRunId(chatIdentity), chatRunId({ ...chatIdentity }), 'one Discord input has one durable chat run ID');
  for (const key of Object.keys(chatIdentity)) assert.notEqual(chatRunId(chatIdentity),
    chatRunId({ ...chatIdentity, [key]: `${chatIdentity[key]}-other` }), `${key} must isolate chat checkpoints`);
  assert.throws(() => chatRunId({ ...chatIdentity, messageId: '' }), /requires/);

  const parent = message('parent', 'original claim');
  const reply = message('reply', 'that is wrong', { reference: { messageId: 'parent', channelId: 'c' } });
  const refs = new RefTable();
  const replySource = fromDiscordMessage(reply);
  const parentSource = fromDiscordMessage(parent);
  const formatter = createConversationFormatter([replySource, parentSource], { refs });
  const rendered = formatter.render([replySource]);
  assert.match(rendered, /u1 ↩2:/, 'reply edges work even when parent sorts after child');
  assert.equal(formatter.speakerOf(replySource), 'u1');
  assert.equal(formatter.speakerOf(parentSource), 'u1', 'the same stable author ID keeps one alias');
  assert.match(formatter.speakers, /Discord ID: author/);
  const absentFormatter = createConversationFormatter([replySource]);
  assert.match(absentFormatter.render([replySource]), /返信先:未取得/);
  assert.doesNotMatch(absentFormatter.render([replySource]), /↩\d+/,
    'an internal lookup table never emits citations that the caller cannot resolve');
  const forward = message('forward', '', { reference: { type: 1, messageId: 'elsewhere' },
    messageSnapshots: new Map([['elsewhere', { content: 'quoted secret claim' }]]) });
  const forwarded = fromDiscordMessage(forward);
  assert.equal(forwarded.structure.reference.kind, 'forward');
  assert.equal(forwarded.structure.forwarded[0].authorId, null);
  assert.equal((await fetchReplyChain(forward)).length, 0, 'forwarding is not replying');
  const record = toRecord(forward);
  assert.equal(record.content, '', 'do not attribute forwarded text to the sender');
  assert.equal(fromArchiveRow(record).structure.forwarded[0].content, 'quoted secret claim');
  const threadMessage = message('thread', 'thread body', { channel: { isThread: () => true, parentId: 'forum', name: 'topic', archived: true, locked: false } });
  assert.equal(fromDiscordMessage(threadMessage).structure.thread.parentChannelId, 'forum');

  for (const row of [parent, reply, forward, message('edited', 'golden_needle current source')]) saveMessage(toRecord(row));
  assert.doesNotThrow(() => saveMessage(toRecord(parent)), 'reindexing an already archived message must be idempotent');
  const versions = (id) => db.prepare('SELECT count(*) n FROM message_versions WHERE message_id = ?').get(id).n;
  assert.equal(versions('parent'), 0, 'an unchanged re-fetch is not an edit');
  // Embed-only notifications keep their card text as supplemental source
  // material, and an edit keeps the previous card in the audit trail.
  saveMessage(toRecord(message('embed-only', '', { author: { id: 'notifier', username: 'notifier', bot: true },
    embeds: [{ title: 'Deploy', fields: [{ name: 'result', value: 'EMBED_FIELD_PROOF' }] }] })));
  const embedRow = db.prepare('SELECT * FROM messages WHERE message_id = ?').get('embed-only');
  assert.match(archiveEnvelope(embedRow).supplemental.text, /EMBED_FIELD_PROOF/);
  assert.match(fromArchiveRow(embedRow).extra, /EMBED_FIELD_PROOF/);
  db.prepare('UPDATE messages SET extra = ? WHERE message_id = ?').run('EMBED_EDITED', 'embed-only');
  assert.match(db.prepare('SELECT extra FROM message_versions WHERE message_id = ? ORDER BY id DESC LIMIT 1')
    .get('embed-only').extra, /EMBED_FIELD_PROOF/);
  saveMessage(toRecord(message('edited', 'golden_needle corrected source', { editedTimestamp: Date.now() })));
  markMessageDeleted('edited');
  assert.equal(versions('edited'), 2, 'the edit and the deletion each keep the version they replaced');
  assert.deepEqual(db.prepare('SELECT content FROM message_versions WHERE message_id = ? ORDER BY id').all('edited')
    .map((row) => row.content), ['golden_needle current source', 'golden_needle corrected source']);

  let tools = 0;
  let staleSent = false;
  await assert.rejects(runAgent({ guildId: 'g', runId: 'stale-before-send', system: 's', userContent: 'u',
    memory: { read: async () => ({ text: 'REVOKED_SECRET' }),
      assertCurrent: async () => { throw new Error('memory revoked during recall'); } },
    toolset: { readOnly: true, definitions: [], call: async () => ({}) },
    request: async () => { staleSent = true; return { choices: [{ message: { content: 'bad' } }] }; }
  }), /revoked during recall/);
  assert.equal(staleSent, false, 'revoked recalled data must not reach the provider');
  let requests = 0;
  const options = { guildId: 'g', runId: 'resume-investigation', system: 's', userContent: 'u', maximumSteps: 4,
    toolset: { readOnly: true, definitions: [{ type: 'function', function: { name: 'read', parameters: { type: 'object' } } }],
      call: async () => { tools += 1; return { content: 'FULL evidence' }; } },
    request: async () => { requests += 1;
      if (requests === 1) return { choices: [{ message: { tool_calls: [{ id: 'read-1', function: { name: 'read', arguments: '{}' } }] } }] };
      throw new Error('HTTP 503');
    } };
  await assert.rejects(runAgent(options), /HTTP 503/);
  const result = await runAgent({ ...options, request: async ({ messages }) => {
    assert.ok(messages.some((entry) => entry.role === 'tool' && entry.content.includes('FULL evidence')));
    return { choices: [{ message: { content: 'resumed answer' } }] };
  } });
  assert.equal(tools, 1, 'checkpoint resumes after the committed tool, without repeating it');
  assert.equal(result.text, 'resumed answer');
  const independent = await runAgent({ ...options, request: async () => ({ choices: [{ message: { content: 'independent new decision' } }] }) });
  assert.equal(independent.text, 'independent new decision', 'a completed decision does not replace a new deliberation');
  assert.notEqual(independent.runId, result.runId);

  // The provider response and exact delivered refs precede the durable use
  // notification. A notification failure therefore resumes the saved response
  // with the same event instead of buying or observing another model call.
  let ackRequests = 0, ackAttempts = 0, ackCurrentChecks = 0, failAck = true;
  const accounted = new Set();
  const accountingMemory = () => ({
    read: async () => attachMemoryDelivery({ text: 'remembered body' }, ['observed-memory-ref', 'observed-memory-ref'],
      { schema: 'test.current' }),
    async assertCurrent(delivery) {
      ackCurrentChecks += 1;
      if (delivery) assert.deepEqual(delivery.refs, ['observed-memory-ref']);
    },
    recordUse(refs, { eventId }) {
      ackAttempts += 1;
      for (const ref of refs) accounted.add(`${eventId}:${ref}`);
      if (failAck) { failAck = false; throw new Error('use notification interrupted after commit'); }
    }
  });
  const ackOptions = { guildId: 'g', runId: 'resume-memory-use-final', system: 's', userContent: 'u',
    reuseCompleted: true, memory: accountingMemory(), request: async ({ messages }) => {
      ackRequests += 1;
      assert.match(messages.findLast((entry) => entry.content?.startsWith('REFERENCE MEMORY'))?.content ?? '', /remembered body/);
      assert.doesNotMatch(JSON.stringify(messages), /observed-memory-ref|memoryDelivery/,
        'host usage metadata must not enter provider messages');
      return { choices: [{ message: { content: 'saved answer' } }],
        usage: { prompt_tokens: 12, completion_tokens: 4, prompt_cache_hit_tokens: 3 } };
    } };
  const firstAckUsage = { prompt_tokens: 0, completion_tokens: 0, prompt_cache_hit_tokens: 0 };
  const firstAckReservation = reserveCall({ guildId: 'g', channelId: 'c', userId: 'runtime-use-ledger', admin: true });
  assert.ok(firstAckReservation.ok);
  await assert.rejects(runAgent({ ...ackOptions, usage: firstAckUsage }), /use notification interrupted/);
  releaseCall(firstAckReservation.id, firstAckUsage);
  assert.deepEqual(firstAckUsage,
    { prompt_tokens: 12, completion_tokens: 4, prompt_cache_hit_tokens: 3, cost: 0, rounds: 1 },
    'the failed invocation exposes exactly the provider work it observed');
  const retryAckUsage = { prompt_tokens: 0, completion_tokens: 0, prompt_cache_hit_tokens: 0 };
  const retryAckReservation = reserveCall({ guildId: 'g', channelId: 'c', userId: 'runtime-use-ledger', admin: true });
  assert.ok(retryAckReservation.ok);
  const savedAnswer = await runAgent({ ...ackOptions, memory: accountingMemory(),
    usage: retryAckUsage,
    request: async () => { throw new Error('saved response must avoid another provider call'); } });
  finalizeCall(retryAckReservation.id, { status: 'ok', ...savedAnswer.invocation });
  assert.equal(savedAnswer.text, 'saved answer');
  assert.equal(savedAnswer.rounds, 1);
  assert.deepEqual(savedAnswer.usage,
    { prompt_tokens: 12, completion_tokens: 4, prompt_cache_hit_tokens: 3, cost: 0 },
    'the durable result retains cumulative usage');
  assert.deepEqual(savedAnswer.invocation,
    { rounds: 0, usage: { prompt_tokens: 0, completion_tokens: 0, prompt_cache_hit_tokens: 0, cost: 0 } },
    'an ack-only resume has no newly chargeable provider work');
  assert.deepEqual(retryAckUsage,
    { prompt_tokens: 0, completion_tokens: 0, prompt_cache_hit_tokens: 0, cost: 0, rounds: 0 });
  assert.deepEqual(mainDb.prepare(`SELECT status,rounds,prompt_tokens,completion_tokens,cached_tokens
    FROM agent_calls WHERE id IN (?,?) ORDER BY id`).all(firstAckReservation.id, retryAckReservation.id), [
    { status: 'error', rounds: 1, prompt_tokens: 12, completion_tokens: 4, cached_tokens: 3 },
    { status: 'ok', rounds: 0, prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0 }
  ], 'the first attempt is charged once and its successful ack-only retry is zero');
  assert.equal(ackRequests, 1);
  assert.equal(ackAttempts, 2, 'the same durable notification is retried after an ambiguous acknowledgement');
  assert.equal(accounted.size, 1, 'same run/round/ref tuple is accounted once');
  assert.ok(ackCurrentChecks >= 3, 'saved delivery is rechecked under the resumed memory binding');

  let failedUseRecords = 0;
  await assert.rejects(runAgent({ guildId: 'g', runId: 'failed-memory-request', system: 's', userContent: 'u',
    memory: { read: async () => attachMemoryDelivery({ text: 'unused body' }, ['unused-ref']),
      assertCurrent: async () => {}, recordUse: () => { failedUseRecords += 1; } },
    request: async () => { throw new Error('provider unavailable'); } }), /provider unavailable/);
  assert.equal(failedUseRecords, 0, 'a failed provider request must not record memory use');

  const validationEvents = [];
  let validationRequests = 0;
  const validated = await runAgent({ guildId: 'g', runId: 'invalid-memory-answer', system: 's', userContent: 'u',
    memory: { read: async () => attachMemoryDelivery({ text: 'schema input memory' }, ['schema-ref']),
      assertCurrent: async () => {}, recordUse: (_refs, options) => validationEvents.push(options.eventId) },
    request: async () => ({ choices: [{ message: { content: ++validationRequests === 1 ? '{bad json' : '{"ok":true}' } }] }),
    validate: (providerMessage) => JSON.parse(providerMessage.content) });
  assert.deepEqual(validated.output, { ok: true });
  assert.equal(validationEvents.length, 2, 'an observed input counts even when final JSON validation rejects its answer');
  assert.match(validationEvents[0], /:model:0$/);
  assert.match(validationEvents[1], /:model:1$/);

  let toolAckRequests = 0, toolAckCalls = 0, failToolAck = true;
  const toolAccounted = new Set();
  const toolMemory = () => ({
    read: async () => attachMemoryDelivery({ text: 'automatic memory' }, ['automatic-ref']),
    assertCurrent: async () => {},
    recordUse(refs, { eventId }) {
      for (const ref of refs) toolAccounted.add(`${eventId}:${ref}`);
      if (failToolAck) { failToolAck = false; throw new Error('tool response notification interrupted'); }
    }
  });
  const toolAckOptions = { guildId: 'g', runId: 'resume-memory-use-tool', system: 's', userContent: 'u',
    memory: toolMemory(), toolset: { readOnly: true,
      definitions: [{ type: 'function', function: { name: 'memory_search', parameters: { type: 'object' } } }],
      call: async () => { toolAckCalls += 1;
        return attachMemoryDelivery({ entry: 'tool-delivered memory body' }, ['tool-memory-ref']); } },
    request: async ({ messages }) => {
      toolAckRequests += 1;
      assert.doesNotMatch(JSON.stringify(messages), /automatic-ref|tool-memory-ref|memoryDelivery/);
      if (toolAckRequests === 1) return { choices: [{ message: { tool_calls: [{ id: 'memory-1',
        function: { name: 'memory_search', arguments: '{}' } }] } }],
        usage: { prompt_tokens: 20, completion_tokens: 2, prompt_cache_hit_tokens: 5 } };
      assert.match(messages.find((entry) => entry.role === 'tool')?.content ?? '', /tool-delivered memory body/);
      return { choices: [{ message: { content: 'tool-assisted answer' } }],
        usage: { prompt_tokens: 7, completion_tokens: 3, prompt_cache_hit_tokens: 1 } };
    } };
  const firstToolUsage = { prompt_tokens: 0, completion_tokens: 0, prompt_cache_hit_tokens: 0 };
  await assert.rejects(runAgent({ ...toolAckOptions, usage: firstToolUsage }), /tool response notification interrupted/);
  assert.deepEqual(firstToolUsage,
    { prompt_tokens: 20, completion_tokens: 2, prompt_cache_hit_tokens: 5, cost: 0, rounds: 1 });
  const retryToolUsage = { prompt_tokens: 0, completion_tokens: 0, prompt_cache_hit_tokens: 0 };
  const toolAnswer = await runAgent({ ...toolAckOptions, memory: toolMemory(), usage: retryToolUsage });
  assert.equal(toolAnswer.text, 'tool-assisted answer');
  assert.deepEqual(toolAnswer.usage,
    { prompt_tokens: 27, completion_tokens: 5, prompt_cache_hit_tokens: 6, cost: 0 },
    'the durable tool result remains cumulative across both provider rounds');

  // memory_focus: モデルが示した「いま思い出したいこと」が、次の往復の前の想起 (memory.read の thought) に届く
  {
    const reads = [];
    let focusRequests = 0;
    const usage = { prompt_tokens: 5, completion_tokens: 1, prompt_cache_hit_tokens: 0 };
    const focusRun = await runAgent({ guildId: 'g', runId: 'memory-focus-wiring', system: 's', userContent: 'u',
      memory: { read: async (query) => { reads.push(query); return { text: `pointer for: ${query.thought ?? '(no focus)'}` }; } },
      toolset: { readOnly: true, definitions: [], call: async () => 'unused' },
      request: async ({ messages, tools }) => {
        focusRequests += 1;
        if (focusRequests === 1) {
          assert.ok(tools.some((tool) => tool.function.name === 'memory_focus'), 'the model is offered memory_focus when memory is attached');
          return { choices: [{ message: { tool_calls: [{ id: 'focus-1', function: { name: 'memory_focus',
            arguments: JSON.stringify({ context: '雑談', thought: 'たこのレビューの話' }) } }] } }], usage };
        }
        const seen = JSON.stringify(messages);
        assert.match(seen, /pointer for: memory_focus\.context: 雑談/, 'the focus reaches the recall before the next round');
        assert.match(seen, /memory_focus\.thought: たこのレビューの話/);
        return { choices: [{ message: { content: 'focused answer' } }], usage };
      } });
    assert.equal(focusRun.text, 'focused answer');
    assert.equal(reads.length, 2, 'recall runs before every round');
    assert.equal(reads[0].thought, undefined, 'there is no focus before the model has spoken');
    assert.match(reads[1].thought, /memory_focus\.thought: たこのレビューの話/);
    assert.deepEqual(reads[1].observations, [], 'memory_focus itself is not an observation of the world');
    assert.deepEqual(focusRun.used.map((tool) => tool.name), ['memory_focus']);
  }
  assert.deepEqual(toolAnswer.invocation,
    { rounds: 1, usage: { prompt_tokens: 7, completion_tokens: 3, prompt_cache_hit_tokens: 1, cost: 0 } },
    'the resumed invocation charges only its new post-tool model round');
  assert.deepEqual(retryToolUsage,
    { prompt_tokens: 7, completion_tokens: 3, prompt_cache_hit_tokens: 1, cost: 0, rounds: 1 });
  assert.equal(toolAckRequests, 2, 'a saved tool-call response resumes without repeating its provider round');
  assert.equal(toolAckCalls, 1);
  assert.equal(toolAccounted.size, 3,
    'automatic memory and the retained memory tool body are deduped per successful provider round');

  // 考えている途中の想起は、モデルが直前に考えたこと (CoT) も手がかりに受け取る
  {
    const seen = [];
    let rounds = 0;
    const reasoningOptions = { guildId: 'g', runId: 'reasoning-recall', system: 's', userContent: 'u',
      toolset: { readOnly: true, definitions: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }], call: async () => 'looked up' },
      memory: { read: async (query) => { seen.push({ reasoning: query.reasoning, observations: query.observations.length }); return null; } },
      request: async () => {
        rounds += 1;
        if (rounds === 1) return { choices: [{ message: { content: '', reasoning: 'さかなの過去の事件を探したい。\n\nまず検索する', tool_calls: [{ id: 'l1', function: { name: 'lookup', arguments: '{}' } }] } }] };
        if (rounds === 2) return { choices: [{ message: { content: '', reasoning_details: [{ type: 'reasoning.text', text: '結果に出た DB 削除の件を掘る' }, { type: 'reasoning.encrypted', data: 'xxxx' }], tool_calls: [{ id: 'l2', function: { name: 'lookup', arguments: '{}' } }] } }] };
        if (rounds === 3) return { choices: [{ message: { content: '', reasoning_details: [{ type: 'reasoning.encrypted', data: 'only-encrypted' }], tool_calls: [{ id: 'l3', function: { name: 'lookup', arguments: '{}' } }] } }] };
        return { choices: [{ message: { content: 'done' } }] };
      } };
    await runAgent(reasoningOptions);
    assert.equal(seen[0].reasoning, undefined, 'before the first model call there is no thinking yet');
    assert.equal(seen[1].reasoning, 'さかなの過去の事件を探したい。 まず検索する', 'the previous round\'s thinking text is handed to the recall');
    assert.equal(seen[2].reasoning, '結果に出た DB 削除の件を掘る', 'reasoning details with text are used; encrypted ones are skipped');
    assert.equal(seen[3].reasoning, undefined, 'unreadable (encrypted-only) thinking is simply absent');
    assert.ok(seen[1].observations > 0);
  }

  const generationInputs=[];
  let generationRequests=0;
  const generationOptions={guildId:'g',runId:'host-generation-input',system:'s',userContent:'current context',reuseCompleted:true,
    toolset:{readOnly:true,definitions:[{type:'function',function:{name:'lookup',parameters:{type:'object'}}}],
      call:async()=>({body:'observed source'}),
      observeModelInput:({messages,inherit})=>{
        const token=`host-input-${generationInputs.length}`;
        generationInputs.push({messages:structuredClone(messages),inherit,token});return token;
      }},
    memory:{read:async()=>({text:'current automatic recall'})},
    request:async({messages})=>{
      assert.deepEqual(generationInputs.at(-1).messages,messages,'host token covers the final provider payload');
      generationRequests++;
      return {choices:[{message:generationRequests===1?{tool_calls:[{id:'lookup',function:{name:'lookup',arguments:'{}'}}]}:{content:'finished'}}]};
    }};
  const generated=await runAgent(generationOptions);
  assert.equal(generated.inputToken,'host-input-1');
  assert.deepEqual(generationInputs[0].inherit,[]);
  assert.deepEqual(generationInputs[1].inherit,['host-input-0']);
  assert.match(JSON.stringify(generationInputs[1].messages),/observed source/);
  assert.match(JSON.stringify(generationInputs[1].messages),/current automatic recall/);
  const replayedGeneration=await runAgent(generationOptions);
  assert.equal(replayedGeneration.inputToken,generated.inputToken);
  assert.equal(generationInputs.length,2,'completed replay retains the actual generation token');
  assert.equal(generationRequests,2);

  let effects = 0;
  const effectOptions = { ...options, runId: 'uncertain-effect', toolset: { ...options.toolset, readOnly: false,
    call: async () => { effects += 1; throw new Error('connection lost after action'); } },
    request: async () => ({ choices: [{ message: { tool_calls: [{ id: 'act', function: { name: 'read', arguments: '{}' } }] } }] }) };
  await assert.rejects(runAgent(effectOptions), /connection lost/);
  await assert.rejects(runAgent(effectOptions), /automatic replay is disabled/);
  assert.equal(effects, 1, 'an uncertain external effect cannot be replayed on resume');
  console.log('agent-runtime ok (Discord edges, source attribution, edit/deletion audit, durable response/use retry)');
} finally { db.close(); rmSync(directory, { recursive: true, force: true }); }
