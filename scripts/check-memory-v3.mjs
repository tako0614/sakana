import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

const dir = mkdtempSync(join(tmpdir(), 'sakana-memory-v3-'));
const archivePath = join(dir, 'source.sqlite');
const policyPath = join(dir, 'visibility.sqlite');
const candidatePath = join(dir, 'candidate.sqlite');
process.env.ARCHIVE_DB_PATH = join(dir, 'ledger.sqlite');
process.env.MEMORY_DB_PATH = candidatePath;
process.env.AGENT_RUNTIME_PATH = join(dir, 'editor-runs.sqlite');
process.env.DATABASE_PATH = join(dir, 'app.sqlite');
process.env.SEMANTIC_SEARCH = '1';

const guild = '42';
const oldAt = Date.parse('2026-01-03T00:00:00Z');
const newAt = Date.parse('2026-05-05T00:00:00Z');
const oldId = '1001';
const newId = '2001';
const primary = '11';
const followup = '12';
const oldText = '港の橋は青にする予定だったけど、中止した。';
const newText = '港の橋を青じゃなく緑にして再開した。';
const path = 'projects/港の橋';
const person = 'people/あお';

const source = new Database(archivePath);
source.exec(`CREATE TABLE messages (message_id TEXT PRIMARY KEY, guild_id TEXT, channel_id TEXT, author_id TEXT,
  author_name TEXT, content TEXT, created_at INTEGER, edited_at INTEGER, reply_to TEXT,
  extra TEXT NOT NULL DEFAULT '',
  deleted INTEGER NOT NULL DEFAULT 0, is_bot INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE channels (guild_id TEXT, channel_id TEXT, name TEXT);`);
const insert = source.prepare(`INSERT INTO messages (message_id, guild_id, channel_id, author_id, author_name, content, created_at, reply_to, deleted, is_bot)
  VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
insert.run(oldId, guild, primary, '101', 'あお', oldText, oldAt, null, 0, 0);
insert.run(newId, guild, followup, '102', 'あお', newText, newAt, oldId, 0, 0);
insert.run('2002', guild, primary, '101', 'あお', '港 FUTURE_MARK', newAt + 1000, null, 0, 0);
insert.run('1002', '43', primary, '103', '別人', '港 OTHER_GUILD', oldAt + 1, null, 0, 0);
insert.run('1003', guild, '13', '103', '別人', '港 UNSCOPED', oldAt + 2, null, 0, 0);
insert.run('1004', guild, primary, '101', 'あお', '港 DELETED', oldAt + 3, null, 1, 0);
insert.run('1005', guild, primary, '101', 'あお', '港 GENERATED', oldAt + 4, null, 0, 1);
source.prepare('INSERT INTO channels VALUES (?, ?, ?)').run(guild, primary, '企画');
source.prepare('INSERT INTO channels VALUES (?, ?, ?)').run(guild, followup, '続報');
source.close();
const policy = new Database(policyPath);
policy.exec(`CREATE TABLE public_channels (guild_id TEXT, channel_id TEXT);
  CREATE TABLE episodes (id INTEGER PRIMARY KEY); CREATE TABLE nodes (id INTEGER PRIMARY KEY);
  INSERT INTO episodes VALUES (700); INSERT INTO nodes VALUES (800);`);
policy.prepare('INSERT INTO public_channels VALUES (?, ?), (?, ?)').run(guild, primary, guild, followup);
policy.close();

const archive = new Database(archivePath, { readonly: true, fileMustExist: true });
try {
  const { initializeV3, publishV3, validateV3Draft } = await import('../laws/society/memory-wiki/lib/v3/store.ts');
  const { getCursor, getEpisode, getNode, hasTree, listChildren, memoryDb, savePublicChannels } = await import('../laws/society/memory-wiki/lib/store.ts');
  const { editV3Window, requestV3EditorWithRecovery } = await import('../laws/society/memory-wiki/lib/v3/editor.ts');
  const { nextV3Window, smallerV3Window, isV3WindowSizeFailure } = await import('../laws/society/memory-wiki/lib/v3/windows.ts');
  const { v3ResearchScope } = await import('../laws/society/memory-wiki/lib/v3/scope.ts');
  const { allClaims } = await import('../laws/society/memory-wiki/lib/claims.ts');
  const { setEmbedder, syncMemoryVectors } = await import('../laws/society/memory-wiki/lib/vectors.ts');
  const { memoryReader } = await import('../laws/society/memory-wiki/lib/recall.ts');
  const { runMemoryTool, memoryToolDefinition } = await import('../laws/society/memory-wiki/lib/tool.ts');
  const { searchArchiveSnapshot } = await import('../laws/society/archive/lib/search.ts');
  const channels = [primary, followup];
  const truncated = () => new Error('AI output was truncated');
  const modelCalls = [];
  const recovered = await requestV3EditorWithRecovery({
    messages: [{ role: 'user', content: 'original evidence' }], tools: [{ type: 'function', function: { name: 'search' } }],
    final: false
  }, async (options) => {
    modelCalls.push(options);
    if (modelCalls.length < 3) throw truncated();
    return { ok: true };
  });
  assert.deepEqual(recovered, { ok: true });
  assert.deepEqual(modelCalls.map((call) => [call.maxOutputTokens, call.jsonOnly, Boolean(call.tools)]),
    [[16_000, false, true], [32_000, false, true], [32_000, true, false]]);
  assert.equal(modelCalls[2].messages[0].content, 'original evidence', 'synthesis retains the investigation');
  assert.deepEqual(modelCalls[2].reasoning, { enabled: false });
  assert.equal(isV3WindowSizeFailure(truncated()), true);
  assert.equal(isV3WindowSizeFailure(Object.assign(new Error('limit'), { code: 'AGENT_REQUEST_LIMIT' })), false);
  assert.equal(isV3WindowSizeFailure(new Error('OpenRouter transport failed')), false);
  let finalCalls = 0;
  const finalOptions = [];
  await assert.rejects(requestV3EditorWithRecovery({ messages: [], tools: null, final: true }, async (options) => {
    finalCalls++;
    finalOptions.push(options);
    throw truncated();
  }), /AI output was truncated/);
  assert.equal(finalCalls, 2, 'a final JSON request does not gain a redundant synthesis attempt');
  assert.deepEqual(finalOptions[1].reasoning, { enabled: false });

  const splitPath = join(dir, 'split-source.sqlite');
  const splitWrite = new Database(splitPath);
  splitWrite.exec(`CREATE TABLE messages (message_id TEXT PRIMARY KEY, guild_id TEXT, channel_id TEXT,
    created_at INTEGER, edited_at INTEGER, author_id TEXT, author_name TEXT, content TEXT, reply_to TEXT,
    deleted INTEGER NOT NULL DEFAULT 0, is_bot INTEGER NOT NULL DEFAULT 0)`);
  const splitInsert = splitWrite.prepare('INSERT INTO messages (message_id,guild_id,channel_id,created_at,author_id,author_name,content) VALUES (?,?,?,?,?,?,?)');
  for (let n = 1; n <= 6; n++) splitInsert.run(String(9000 + n), guild, primary, oldAt + n, '101', 'あお', 'x'.repeat(200));
  splitWrite.close();
  const splitArchive = new Database(splitPath, { readonly: true, fileMustExist: true });
  try {
    const cursors = new Map();
    const cursorFor = (id) => cursors.get(id) ?? null;
    const full = nextV3Window(splitArchive, { guildId: guild, channelIds: [primary], cursorFor, untilMs: newAt });
    assert.equal(full.messages, 6);
    const reduced = smallerV3Window(splitArchive, { guildId: guild, current: full, cursorFor, untilMs: newAt, chars: 20_000 });
    assert.ok(reduced && reduced.selection.messages < full.messages);
    assert.equal(reduced.selection.window.fromId, full.window.fromId);
    const seen = [];
    let part = reduced.selection;
    while (part) {
      const rows = splitArchive.prepare('SELECT message_id FROM messages WHERE (created_at,message_id) >= (?,?) AND (created_at,message_id) <= (?,?) ORDER BY created_at,message_id')
        .all(part.window.fromMs, part.window.fromId, part.window.toMs, part.window.toId);
      seen.push(...rows.map((row) => row.message_id));
      cursors.set(primary, { last_id: part.window.toId, last_ms: part.window.toMs });
      part = nextV3Window(splitArchive, { guildId: guild, channelIds: [primary], cursorFor, untilMs: newAt, chars: reduced.chars });
    }
    assert.deepEqual(seen, Array.from({ length: 6 }, (_, i) => String(9001 + i)), 'smaller windows cover every source once');
    const single = nextV3Window(splitArchive, { guildId: guild, channelIds: [primary],
      cursorFor: () => null, untilMs: newAt, chars: 1 });
    assert.equal(single.messages, 1);
    assert.equal(smallerV3Window(splitArchive, { guildId: guild, current: single,
      cursorFor: () => null, untilMs: newAt, chars: 1 }), null, 'one message cannot be split');
  } finally { splitArchive.close(); }
  const before = new Date(newAt).toISOString();
  const command = ['--import', 'tsx', 'scripts/memory-v3.ts'];
  const args = ['--guild', guild, '--db', candidatePath, '--archive', archivePath, '--visibility-from', policyPath, '--until', before, '--limit', '5'];
  const cli = (subcommand) => JSON.parse(execFileSync(process.execPath, [...command, subcommand, ...args], { encoding: 'utf8' }));
  const unrelatedMemory = join(dir, 'configured-memory.sqlite');
  const repair = (...options) => JSON.parse(execFileSync(process.execPath, [...command, 'repair', '--guild', guild, '--db', candidatePath,
    '--archive', archivePath, '--until', before, '--source-id', newId, ...options], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, MEMORY_DB_PATH: unrelatedMemory }
  }));
  assert.deepEqual(cli('plan').windows.map(({ window }) => window.fromId), [oldId, newId]);
  const interleaved = nextV3Window(archive, { guildId: guild, channelIds: [primary, followup], cursorFor: () => null, untilMs: newAt + 1000 });
  assert.equal(interleaved.window.toId, newId, 'publish by cutoff so an earlier window cannot overwrite an article from the future');
  initializeV3(guild, { legacyEpisodeCeiling: 700, legacyNodeCeiling: 800 });
  savePublicChannels(guild, channels);

  const scope = { mode: 'include', ids: channels };
  const crossChannel = searchArchiveSnapshot({ guildId: guild, query: '港', channelScope: scope }, archive, { untilMs: newAt });
  assert.deepEqual(new Set(crossChannel.rows.map(({ message_id }) => message_id)), new Set([oldId, newId]));
  assert.equal(searchArchiveSnapshot({ guildId: guild, channelScope: { mode: 'include', ids: [] } }, archive, { untilMs: newAt }).rows.length, 0);
  assert.throws(() => searchArchiveSnapshot({ guildId: guild, channelScope: { mode: 'all', ids: [] } }, archive, { untilMs: newAt }), /allowlist/);

  const next = () => nextV3Window(archive, { guildId: guild, channelIds: channels, cursorFor: (id) => getCursor(guild, id), untilMs: newAt });
  const edit = ({ window, jobId }, request) => editV3Window({ archive, guildId: guild, window, channelIds: channels, jobId, request });
  const publish = ({ jobId, window }, result) => publishV3({ guildId: guild, jobId, window, ...result });
  const final = (value) => ({ choices: [{ message: { content: JSON.stringify(value) } }] });
  const tool = (name, args) => ({ choices: [{ message: { content: '', tool_calls: [{ id: name, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] });
  const old = next();
  const oldDraft = {
    events: [{ key: 'start', kind: '企画', title: '青い橋の企画が中止', summary: oldText, sourceIds: [oldId] }],
    claims: [{ text: oldText, modality: 'plain', sourceIds: [oldId], articlePath: path, eventKey: 'start' }],
    articles: [
      { path, summary: '港に橋を作る企画', aliases: ['青い橋'], paragraphs: [{ text: '[[people/あお|あお]]が橋の案を出したが、いったん中止になった。', sourceIds: [oldId] }] },
      { path: person, summary: '最初の提案者', aliases: [], paragraphs: [{ text: '港の橋を当初は青にしようとした。', sourceIds: [oldId] }] }
    ]
  };
  let draftAttempts = 0;
  let transportAttempts = 0;
  const first = await edit(old, (agentRequest) => requestV3EditorWithRecovery(agentRequest, async ({ messages }) => {
    assert.deepEqual(agentRequest.tools.map((entry) => entry.function.name).sort(), ['memory', 'memory_focus', 'read', 'search']);
    assert.ok(messages.some(({ content }) => String(content).includes(oldText)));
    assert.match(String(messages[0].content), /plain \/ self_report \/ hearsay \/ joke \/ hypothetical \/ roleplay/);
    if (transportAttempts++ < 2) throw truncated();
    if (draftAttempts++ === 0) return final({ ...oldDraft, claims: [{ ...oldDraft.claims[0], modality: 'fact' }] });
    assert.ok(messages.some(({ content }) => String(content).includes('claims[0].modality must be one of')));
    assert.ok(messages.some(({ role, content }) => role === 'assistant' && String(content).includes('"modality":"fact"')),
      'the next request can correct the rejected draft');
    return { choices: [{ message: { content: `\`\`\`json\n${JSON.stringify(oldDraft)}\n\`\`\`` } }] };
  }));
  assert.equal(transportAttempts, 4, 'same-window synthesis and schema retry complete through the agent runtime');
  assert.deepEqual(publish(old, first), { cached: false, episodes: 1, claims: 1, articles: 2 });
  assert.equal(publish(old, first).cached, true);
  const episodeId = allClaims(guild)[0].episodeId;
  assert.ok(episodeId > 700);
  assert.ok(getNode(guild, path).id > 800);
  assert.equal(hasTree(guild), true);
  assert.ok(listChildren(guild, '', 20).some(({ path }) => path === 'projects'));
  const vector = Buffer.from(new Float32Array([1, 0, 0]).buffer).toString('base64');
  setEmbedder(async (texts) => ({ dim: 3, vectors: texts.map(() => vector) }));
  assert.equal((await syncMemoryVectors(guild, { sleepMs: 0 })).remaining, 0);

  const latest = next();
  const corrected = {
    events: [{ key: 'return', kind: '続報', title: '緑の橋として再開', summary: newText, sourceIds: [oldId, newId], corrects: [episodeId], highlights: [newId] }],
    claims: [{ text: newText, modality: 'plain', sourceIds: [oldId, newId], articlePath: path, eventKey: 'return' }],
    articles: [{ path, summary: '止まった橋が緑になって戻るまで', aliases: ['青い橋', '緑の橋'], paragraphs: [
      { text: '5月、計画が復活した。橋の色は青から緑に変わった。', sourceIds: [newId] }
    ] }]
  };
  let step = 0;
  const edited = await edit(latest, async ({ messages }) => {
    const evidenceText = messages.map(({ content }) => String(content)).join('\n');
    assert.doesNotMatch(evidenceText, /FUTURE_MARK|OTHER_GUILD|UNSCOPED|DELETED|GENERATED/);
    if (step++ === 0) {
      assert.ok(evidenceText.includes('REFERENCE MEMORY'));
      return tool('search', { query: '港' });
    }
    if (step === 2) {
      assert.ok(evidenceText.includes(oldText));
      return tool('read', { at: oldId, channel: primary });
    }
    if (step === 3) return tool('memory', { episode: `e${episodeId}` });
    return final(corrected);
  });
  assert.equal(step, 4);
  const resumed = await edit(latest, () => { throw new Error('completed draft must resume without a provider call'); });
  assert.deepEqual(resumed.raw, edited.raw);
  assert.equal(edited.evidence.get(oldId).author_id, '101', 'same-name continuity uses original author IDs');
  assert.equal(edited.evidence.get(newId).author_id, '102');
  assert.throws(() => validateV3Draft({ guildId: guild, raw: corrected, evidence: new Map([[newId, edited.evidence.get(newId)]]) }), /source|evidence/i);
  const lostLink = structuredClone(corrected);
  lostLink.articles[0].paragraphs[0].text = '[[people/存在しない|あお]]が計画を立てた。';
  assert.throws(() => publish(latest, { raw: lostLink, evidence: edited.evidence }), /target|link/i);
  assert.equal(getCursor(guild, followup), null, 'failed draft did not progress cursor');
  assert.equal(publish(latest, edited).cached, false);
  assert.equal(publish(latest, edited).cached, true);
  assert.equal(next(), null);
  const latestEpisodeId = allClaims(guild).at(-1).episodeId;
  assert.equal(getEpisode(guild, latestEpisodeId).before[0].id, episodeId);
  assert.ok(getEpisode(guild, latestEpisodeId).highlights.includes(newId), 'only verified original highlight IDs are stored');
  assert.equal(allClaims(guild).at(-1).asOf, newAt, 'claim as-of is the latest supporting source');
  assert.match(getNode(guild, path).body, /緑に変わった/);
  assert.match(getNode(guild, path).body, /いったん中止になった/, 'a continuation preserves the omitted opening paragraph');
  assert.match(runMemoryTool({ guildId: guild, sourceArchive: archive }, { path }), /緑に変わった/);
  assert.equal(memoryDb().prepare('SELECT COUNT(*) AS n FROM links WHERE guild_id = ?').get(guild).n, 0);
  const historicalScope = v3ResearchScope(archive, guild, channels, oldAt);
  assert.equal(historicalScope.allowEpisode(latestEpisodeId), false);
  assert.equal(historicalScope.allowPage(path), false);
  assert.equal(v3ResearchScope(archive, guild, [followup], newAt).allowEpisode(latestEpisodeId), false);
  const currentScope = v3ResearchScope(archive, guild, channels, newAt);
  assert.equal((await syncMemoryVectors(guild, { sleepMs: 0 })).remaining, 0);
  const recalled = await memoryReader(guild, { request: '港の橋は結局どうなった？', scope: currentScope })({ observations: [] });
  assert.ok(recalled?.text.includes(`e${latestEpisodeId}`), 'automatic recall shows the correction');
  assert.match(recalled.text, /訂正|改訂/);
  assert.ok(recalled.text.includes(`原文の一言: 「${newText}」`));
  assert.ok(recalled.sourceIds.includes(newId), 'the source of the correction is attributed');
  assert.doesNotMatch(JSON.stringify(memoryToolDefinition), /publish|write|delete|update/i);
  const bodyBefore = getNode(guild, path).body;
  assert.doesNotMatch(runMemoryTool({ guildId: guild, sourceArchive: archive }, { action: 'write', path, body: '改ざん' }), /改ざん/);
  assert.equal(getNode(guild, path).body, bodyBefore);
  const readback = cli('validate');
  assert.equal(readback.caughtUp, true);
  assert.equal(readback.episodes, 2);

  const replayV2 = join(dir, 'replay-v2.sqlite');
  const replayV3 = join(dir, 'replay-v3.sqlite');
  new Database(replayV2).close();
  await memoryDb().backup(replayV3);
  const replayDb = new Database(replayV3);
  replayDb.exec('DELETE FROM memory_vectors'); // Exercise the offline fallback, without a model download.
  replayDb.close();
  const cases = join(dir, 'cases.json');
  const replayOut = join(dir, 'replay.json');
  const fakeAnswer = join(dir, 'answer.cjs');
  writeFileSync(cases, JSON.stringify([
    { id: 'bridge', category: '訂正', request: '港の橋', expected: '緑で再開', sources: [newId] },
    { id: 'follow-read', category: '途中の想起', request: 'どっち？', readTarget: '港の橋', expected: '緑で再開', sources: [newId] },
    { id: 'unknown', category: '回答不能', request: '記憶にない話', expected: '不明', sources: [] }
  ]));
  writeFileSync(fakeAnswer, `#!/usr/bin/env node
const input = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
if (input.tools?.some(({ function: tool }) => tool.name === 'read') && !input.messages.some(({ role }) => role === 'tool')) {
  console.log(JSON.stringify({ choices: [{ message: { tool_calls: [{ id: 'read-one', type: 'function', function: { name: 'read', arguments: '{}' } }] } }] }));
  process.exit(0);
}
const memory = input.messages.some(({ content }) => String(content).includes('REFERENCE MEMORY'));
console.log(JSON.stringify({ choices: [{ message: { content: memory ? '記憶あり' : '不明' } }] }));
`, { mode: 0o700 });
  execFileSync(process.execPath, ['--import', 'tsx', 'scripts/memory-pack-replay.ts', '--guild', guild, '--archive', archivePath,
    '--until', before, '--v2', replayV2, '--v3', replayV3, '--cases', cases, '--out', replayOut, '--answer-command', fakeAnswer]);
  const comparison = JSON.parse(readFileSync(replayOut, 'utf8'));
  assert.deepEqual(comparison.summary.map(({ condition, cases }) => [condition, cases]), [['v2', 3], ['v3', 3], ['none', 3]]);
  const v3Replay = comparison.rows.find((row) => row.condition === 'v3' && row.id === 'bridge');
  assert.equal(v3Replay.writtenSources, 1);
  assert.equal(v3Replay.recalledSources, 1, 'the no-vector replay finds the source through local lexical search');
  const followRead = comparison.rows.find((row) => row.condition === 'v3' && row.id === 'follow-read');
  assert.equal(followRead.recalledBeforeTools, 0);
  assert.equal(followRead.recalledSources, 1, 'the same lookup finds the evidence after the read tool result');
  const blind = JSON.parse(readFileSync(`${replayOut}.blind.json`, 'utf8'));
  assert.equal(blind.length, 9);
  assert.ok(blind.every((row) => !('condition' in row)));
  assert.equal(blind.find((row) => row.reference === v3Replay.reference).answer, '記憶あり');

  const cursor = getCursor(guild, followup);
  assert.equal(repair('--action', 'invalidate', '--reason', 'fixture withdrawal').cursorChanged, false);
  assert.equal(currentScope.allowEpisode(latestEpisodeId), false);
  assert.equal(currentScope.allowPage(path), false);
  assert.equal(repair('--action', 'restore').cursorChanged, false);
  assert.equal(currentScope.allowEpisode(latestEpisodeId), true);
  assert.equal(existsSync(unrelatedMemory), false, 'CLI --db takes precedence over the bot memory configuration');
  assert.deepEqual(getCursor(guild, followup), cursor);
  const amendedText = '港の橋を緑じゃなく赤にして再開した。';
  const changed = new Database(archivePath);
  changed.prepare('UPDATE messages SET edited_at = ?, content = ? WHERE message_id = ?').run(newAt + 99, amendedText, newId);
  changed.close();
  assert.equal(currentScope.allowEpisode(latestEpisodeId), false, 'a changed original invalidates editor use of a published episode');
  const amended = { ...edited.evidence.get(newId), content: amendedText, edited_at: newAt + 99 };
  publishV3({ guildId: guild, jobId: 'repair-amended-bridge', window: latest.window, repair: true, repairSourceId: newId,
    evidence: new Map([[newId, amended]]), raw: {
      events: [{ key: 'amend', kind: '訂正', title: '赤い橋として再開', summary: amendedText, sourceIds: [newId] }],
      claims: [{ text: amendedText, modality: 'plain', sourceIds: [newId], articlePath: path, eventKey: 'amend' }],
      articles: [{ path, summary: '港の橋が赤で再開した経緯', aliases: ['赤い橋'], paragraphs: [],
        edits: [{ ord: 1, text: '5月、港の橋は赤に変更した上で計画が復活した。', sourceIds: [newId] }] }]
    } });
  assert.deepEqual(getCursor(guild, followup), cursor, 'repairing an old message leaves the normal cursor in place');
  assert.equal(currentScope.allowPage(path), true);
  assert.match(getNode(guild, path).body, /いったん中止になった/);
  assert.match(getNode(guild, path).body, /赤に変更/);
  assert.doesNotMatch(getNode(guild, path).body, /緑に変わった/);
  assert.equal(currentScope.allowEpisode(latestEpisodeId), false);
  const afterRepair = cli('validate');
  assert.equal(afterRepair.caughtUp, true);
  assert.ok(afterRepair.visibleEpisodes >= 2);
  assert.ok(afterRepair.staleHiddenSources >= 1, 'validation surfaces retired evidence separately from visible current memory');
  console.log('memory v3 ok (history preservation, shared recall, source scope, publication, resume and three-way replay)');
} finally {
  archive.close();
  rmSync(dir, { force: true, recursive: true });
}
