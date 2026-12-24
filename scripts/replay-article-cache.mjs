// Evaluate cache construction, automatic recall and archive-assisted answers separately.
// Inputs live in a private workspace. The archive must be a scoped sample with its FTS tables.
import 'dotenv/config';
import Database from 'better-sqlite3';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';

const { values: args } = parseArgs({ options: {
  ...Object.fromEntries(['work', 'guild', 'archive', 'cases', 'db', 'baseline', 'max-cost', 'until', 'strategy']
    .map(key => [key, { type: 'string' }])),
  'raw-only': { type: 'boolean' },
  'without-jev': { type: 'boolean' }
} });
const rawOnly = args['raw-only'] === true;
const strategy = args.strategy ?? 'current';
const cutoff = args.until ? Date.parse(args.until) : Infinity;
if (!args.work || !args.guild || !args.archive || !args.cases ||
    [args.db, args.baseline, rawOnly].filter(Boolean).length !== 1 || !(Number(args['max-cost']) > 0))
  throw new Error('Provide --work, --guild, --archive, --cases, --max-cost and one of --db, --baseline or --raw-only.');
if (!['current', 'rrf', 'rrf-links', 'rrf-history-links'].includes(strategy) || (rawOnly && args.strategy) || Number.isNaN(cutoff))
  throw new Error('Use a valid --until timestamp and a Wiki strategy of current, rrf, rrf-links or rrf-history-links.');
const dir = mkdtempSync(join(resolve(args.work), 'replay-'));
console.log(JSON.stringify({ dir }));
process.env.ARCHIVE_DB_PATH = join(dir, 'ledger.sqlite');
process.env.AGENT_RUNTIME_PATH = join(dir, 'agents.sqlite');
const apiKey = readFileSync(join(process.env.CREDENTIALS_DIRECTORY, 'openai-api-key'), 'utf8').trim();
const [{ ArticleTree }, { ArticleRecallIndex }, { createArticleRecallSession, articleMemoryToolDefinition }, { articleArchive },
  { runAgent, withRecallTarget }, { requestOpenAIResponses }, { ensureModelBudget, modelBudgetStatus }, { memoryWorker, shutdown }] = await Promise.all([
  import('../laws/society/memory-wiki/lib/article-tree/store.js'), import('../laws/society/memory-wiki/lib/article-tree/recall-index.js'),
  import('../laws/society/memory-wiki/lib/article-tree/chat-recall.js'), import('../laws/society/memory-wiki/lib/article-tree/archive.js'),
  import('../laws/society/shared/ai/runtime.js'), import('../laws/society/shared/ai/openai-responses.js'), import('../laws/society/shared/ai/cost.js'), import('../laws/society/shared/embed/worker.js')
]);
const { buildSystemPrompt } = await import('../laws/society/vex-bot/agent/prompt.js');
const guild = args.guild;
const archive = new Database(args.archive, { fileMustExist: true, readonly: true });
const rows = archive.prepare(`SELECT message_id AS id,channel_id AS channelId,author_id AS authorId,author_name AS authorName,
  created_at AS createdAt,edited_at AS editedAt,reply_to AS replyTo,content FROM messages WHERE guild_id=? AND is_bot=0 AND deleted=0`).all(guild);
if (!rows.length || rows.length > 20000) throw new Error('Use a small, explicitly scoped evaluation archive.');
if (rows.some(row => Math.max(row.createdAt, row.editedAt ?? 0) > cutoff))
  throw new Error('Use an archive snapshot whose original messages and edits are within --until.');
const sources = new Map(rows.map(r => [r.id, r]));
const replies = new Map();
for (const row of rows) {
  if (!row.replyTo) continue;
  const group = replies.get(row.replyTo) ?? [];
  group.push(row);
  replies.set(row.replyTo, group);
}
for (const [id, group] of replies) replies.set(id, group.sort((a, b) => a.createdAt - b.createdAt).slice(0, 8));
const channels = [...new Set(rows.map(row => row.channelId))];
const until = Math.max(...rows.map(row => row.createdAt));
const dbPath = args.db ?? join(dir, 'baseline.sqlite');
if (args.baseline) {
  // Common retrieval backend isolates the V2 material from changes to the retriever.
  const db = new Database(dbPath);
  try {
    const tree = new ArticleTree(db);
    for (const [n, [name, text, ids]] of JSON.parse(readFileSync(args.baseline, 'utf8')).entries()) {
      const evidence = ids.map(id => sources.get(id));
      if (evidence.some(source => !source)) throw new Error('V2 baseline evidence is outside the sample.');
      const title = name || '話題';
      tree.publish(String(n), { pages: [{ path: 'v2/' + n, title, summary: '', aliases: [],
        paragraphs: [{ text, sourceIds: ids }] }], skipped: [] }, sources, [{ id: 'sample', sources: evidence }]);
    }
  } finally { db.close(); }
}
const indexPath = join(dir, 'index.sqlite');
const index = rawOnly ? null : new ArticleRecallIndex(dbPath, { indexPath });
const db = rawOnly ? null : new Database(dbPath, { readonly: true, fileMustExist: true });
const budget = ensureModelBudget({ id: 'article-cache-replay', guildId: guild, limitUsd: Number(args['max-cost']) });
const cases = JSON.parse(readFileSync(args.cases, 'utf8'));
if (!Array.isArray(cases) || cases.some(probe => !probe.id || typeof probe.request !== 'string' ||
    (probe.channels !== undefined && (!Array.isArray(probe.channels) || !probe.channels.length ||
      probe.channels.some(channel => !channels.includes(channel)))) ||
    !Array.isArray(probe.sources) || probe.sources.some(id => !sources.has(id) ||
      (probe.channels && !probe.channels.includes(sources.get(id).channelId)))))
  throw new Error('Every case needs an ID, request, and available source IDs in its declared read scope.');
const result = [];
try {
  if (index) {
    await memoryWorker().embedTexts(['想起の準備'], { kind: 'query' });
    index.warm();
    const count = db.prepare('SELECT count(*) AS n FROM article_paragraphs').get().n;
    const deadline = Date.now() + 120000;
    while (count) {
      await delay(200);
      let cache;
      try {
        cache = new Database(indexPath, { readonly: true, fileMustExist: true });
        if (cache.prepare('SELECT count(*) AS n FROM article_recall_vectors').get().n >= count) break;
      } catch {} finally { cache?.close(); }
      if (Date.now() >= deadline) throw new Error('Embedding index did not warm up');
    }
  }
  for (const probe of cases) {
    const readable = probe.channels ?? channels;
    const raw = articleArchive(archive, guild, readable, { id: 'replay', channelId: readable[0], fromId: '', fromMs: 0,
      toId: '9'.repeat(20), toMs: until });
    const turn = { current: { text: probe.request, ...(probe.subject ? { mentions: [probe.subject] } : {}) },
      recent: probe.recent ? [{ text: probe.recent, speaker: probe.subject }] : [] };
    const refs = new Map();
    const number = source => {
      if (!refs.has(source.id)) refs.set(source.id, refs.size + 1);
      return refs.get(source.id);
    };
    const session = index && createArticleRecallSession(index, { getSource: id => sources.get(id),
      getReplies: id => replies.get(id) ?? [],
      canReadChannel: id => readable.includes(id), cite: number, strategy,
      ...(args['without-jev'] ? { select: async cards => cards.slice(0, 6).map((_, position) => position) } : {}) });
    try {
      let trace;
      const start = performance.now();
      const initial = await session?.auto({ conversation: turn, onTrace: value => { trace = value; } });
      const recallMs = Math.round(performance.now() - start);
      if (session && (!trace || ['jev_unavailable','index_error'].includes(trace.status))) throw new Error('Recall dependency unavailable: ' + trace?.status);
      const calls = [];
      const rawIds = new Set();
      function original(source) {
        rawIds.add(source.id);
        return '[' + number(source) + '] ' + source.authorName + ' ' + source.content;
      }
      const response = await runAgent({ guildId: guild, budgetId: budget.id,
        system: buildSystemPrompt({ browserFull: false, guild: { id: guild } }, {
          archiveAvailable: true, memoryAvailable: Boolean(session), articleRecall: session ?? undefined }),
        userContent: JSON.stringify({ participant: probe.subject?.name, recent: probe.recent, request: probe.request }),
        ...(session ? { memory: { read: ({ thought, readTarget }) => session.auto({ conversation: turn, thought, readTarget }) } } : {}),
        toolset: { readOnly: true, definitions: [...(session ? [articleMemoryToolDefinition] : []), ...['search','read'].map(name => ({ type: 'function', function: { name,
          description: name === 'search' ? '履歴を語句で検索する。' : '発言番号を指定して当時の前後の会話を読む。',
          parameters: { type: 'object', properties: name === 'search' ? { query: { type: 'string' } } : { ref: { type: 'integer' } },
            required: [name === 'search' ? 'query' : 'ref'] } } }))],
          call: async (name, args) => {
            calls.push(name);
            if (name === 'memory' && session) return session.tool(args, turn, async query => {
              calls.push('search');
              return raw.searchSources(query).map(original).join('\n') || '該当なし';
            });
            if (name === 'search') return raw.searchSources(String(args.query)).map(original).join('\n') || '該当なし';
            const anchor = [...refs].find(([,ref]) => ref === args.ref)?.[0];
            return anchor ? withRecallTarget(raw.readSources(anchor).map(original).join('\n'), sources.get(anchor)?.content ?? '') : '発言番号を指定してください。';
          } }, maximumRequests: 8, maximumSteps: 6,
        request: request => requestOpenAIResponses({ apiKey, messages: request.messages, tools: request.tools, guildId: guild, role: 'memory-cache-replay',
          budgetId: budget.id, reasoning: { effort: 'low' }, maxOutputTokens: 1200, beforeSend: request.beforeSend, consumeRequest: request.consumeRequest }) });
      session?.assertCurrent();
      const written = probe.sources.filter(id => db?.prepare('SELECT 1 FROM article_sources WHERE message_id=? LIMIT 1').get(id));
      const found = new Set([...(initial?.sourceIds ?? []), ...refs.keys(), ...rawIds]);
      result.push({ id: probe.id, written: written.length, recalled: probe.sources.filter(id => initial?.sourceIds.includes(id)).length,
        reached: probe.sources.filter(id => rawIds.has(id)).length, recallMs, calls, trace,
        availableSources: [...found], expectedSources: probe.sources, candidateMode: rawOnly ? 'raw' : strategy,
        initial: initial?.text, answer: response.text, spent: modelBudgetStatus(budget.id).spentUsd });
      console.log(JSON.stringify({ id: probe.id, recallMs, search: calls.filter(name => name === 'search').length }));
    } catch (error) {
      result.push({ id: probe.id, error: error.code ?? error.name, expectedSources: probe.sources });
    } finally {
      writeFileSync(join(dir, 'result.json'), JSON.stringify(result), { mode: 0o600 });
    }
  }
} finally { index?.close(); db?.close(); archive.close(); shutdown(); }
