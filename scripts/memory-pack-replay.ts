import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { isRecord } from '../laws/society/shared/ai/types.js';

interface Probe {
  id: string;
  category: string;
  request: string;
  reply?: string;
  readTarget?: string;
  sources: string[];
  channels?: string[];
  expected: string;
}

const conditions = ['v2', 'v3', 'none'] as const;
type Condition = typeof conditions[number];
interface Replay {
  id: string;
  written: string[];
  recalled: string[];
  recalledBeforeTools: string[];
  recallMs: number;
  answerMs?: number;
  answer?: string;
}

const argv = process.argv.slice(2);
function flag(name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  return index < 0 ? undefined : argv[index + 1];
}
function required(name: string): string {
  const value = flag(name);
  if (!value || value.startsWith('--')) throw new Error(`--${name} is required`);
  return value;
}
function ids(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string' && /^\d+$/.test(item));
}
function validCase(value: unknown): value is Probe {
  return isRecord(value) && typeof value.id === 'string' && !!value.id && typeof value.category === 'string' &&
    typeof value.request === 'string' && !!value.request.trim() && typeof value.expected === 'string' && ids(value.sources) &&
    (value.reply === undefined || typeof value.reply === 'string') &&
    (value.readTarget === undefined || typeof value.readTarget === 'string') &&
    (value.channels === undefined || ids(value.channels));
}
function readCases(): Probe[] {
  const value: unknown = JSON.parse(readFileSync(required('cases'), 'utf8'));
  if (!Array.isArray(value) || !value.length || !value.every(validCase) || new Set(value.map(({ id }) => id)).size !== value.length) {
    throw new Error('Cases require unique ids, category, request, expected and sources (an empty array is valid for no-answer cases)');
  }
  return value;
}

const cases = readCases();
const guildId = required('guild');
const untilMs = Date.parse(required('until'));
if (!/^\d+$/.test(guildId) || !Number.isFinite(untilMs)) throw new Error('Use a Discord guild ID and an ISO timestamp for --until');

async function replay(condition: Condition): Promise<Replay[]> {
  const { memoryReader } = await import('../laws/society/memory-wiki/lib/recall.js');
  const { getEpisode, loadPublicChannels, memoryDb } = await import('../laws/society/memory-wiki/lib/store.js');
  const { isV3Memory, v3ReadScope } = await import('../laws/society/memory-wiki/lib/v3/scope.js');
  const { memoryWorker, shutdown } = await import('../laws/society/shared/embed/worker.js');
  const { runAgent, withRecallTarget } = await import('../laws/society/shared/ai/runtime.js');
  const db = condition === 'none' ? null : memoryDb();
  if (db && isV3Memory(db, guildId) !== (condition === 'v3')) throw new Error(`Unexpected memory generation for ${condition}`);
  const archive = condition === 'v3' ? new Database(resolve(required('archive')), { readonly: true, fileMustExist: true }) : null;
  const channels = db ? loadPublicChannels(guildId)?.channelIds ?? [] : [];
  const sourceQueries = condition === 'v3' ? {
    v3_event_sources: 'AND EXISTS (SELECT 1 FROM episodes e WHERE e.guild_id = s.guild_id AND e.id = s.episode_id)',
    v3_claim_sources: 'AND EXISTS (SELECT 1 FROM v3_claims c WHERE c.guild_id = s.guild_id AND c.id = s.claim_id)',
    v3_article_evidence: 'AND s.revision = (SELECT MAX(revision) FROM v3_article_sources p WHERE p.guild_id = s.guild_id AND p.path = s.path)'
  } : { v2_episode_messages: '' };
  const contains = Object.entries(sourceQueries).flatMap(([table, current]) => {
    if (!db?.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)) return [];
    return [db.prepare<[string, string], { found: number }>(`SELECT 1 AS found FROM ${table} s WHERE s.guild_id = ? AND s.message_id = ? ${current} LIMIT 1`)];
  });
  const output: Replay[] = [];
  const answerCommand = flag('answer-command');
  try {
    if (db && argv.includes('--warm')) await memoryWorker().embedTexts(['warmup'], { kind: 'query' });
    for (const probe of cases) {
      const scope = archive ? v3ReadScope(archive, guildId, probe.channels ? channels.filter((id) => probe.channels?.includes(id)) : channels, { untilMs }) : undefined;
      const reader = db ? memoryReader(guildId, { request: probe.request, reply: probe.reply, scope }) : null;
      const recalled = new Set<string>();
      let recalledBeforeTools: string[] | undefined;
      let recallMs = 0;
      const read = async (input: Parameters<NonNullable<typeof reader>>[0]) => {
        if (!reader) return null;
        const start = performance.now();
        const result = await reader(input);
        recallMs += performance.now() - start;
        for (const id of result?.sourceIds ?? []) recalled.add(id);
        // Legacy memory packs cite their evidence via episode IDs.
        if (result && condition === 'v2') {
          for (const match of result.text.matchAll(/\[e(\d+)\]|(?:^|\s)e(\d+)(?=\s|$)/g)) {
            for (const id of getEpisode(guildId, Number(match[1] ?? match[2]))?.sources ?? []) recalled.add(id);
          }
        }
        recalledBeforeTools ??= [...recalled];
        return result;
      };
      let answer: string | undefined;
      let answerMs: number | undefined;
      if (answerCommand) {
        const target = probe.readTarget;
        const start = performance.now();
        const result = await runAgent({
          guildId,
          system: 'Discordで自然な日本語で簡潔に返す。根拠があれば示す。話者や当時と現在を区別し、分からないことは分からないと答える。過去の話は会話に合えば使う。',
          userContent: JSON.stringify({ request: probe.request, reply: probe.reply }),
          deadlineAt: Date.now() + 120_000,
          maximumSteps: 3,
          maximumRequests: 4,
          memory: reader ? { read } : null,
          ...(target ? { toolset: {
            readOnly: true,
            definitions: [{ type: 'function', function: { name: 'read', description: 'この話の続きの、公開されている発言を読む。', parameters: { type: 'object', properties: {} } } }],
            call: (name: string) => name === 'read' ? withRecallTarget(target, target) : '使えないツールです。'
          } } : {}),
          request: ({ messages, tools, final }) => JSON.parse(execFileSync(resolve(answerCommand), [], {
            input: JSON.stringify({ messages, tools, final }), encoding: 'utf8', timeout: 35_000, maxBuffer: 1_000_000, stdio: ['pipe', 'pipe', 'ignore']
          }))
        });
        if (typeof result.text !== 'string') throw new Error(`Answer command returned no text for ${probe.id}`);
        answer = result.text;
        answerMs = Math.round(performance.now() - start);
      } else if (reader) {
        await read({ observations: [] });
        if (probe.readTarget) await read({ observations: [], readTarget: probe.readTarget });
      }
      output.push({ id: probe.id, written: probe.sources.filter((id) => contains.some((query) => !!query.get(guildId, id))),
        recalled: [...recalled], recalledBeforeTools: recalledBeforeTools ?? [], recallMs: Math.round(recallMs),
        ...(answer !== undefined ? { answer, answerMs } : {}) });
    }
  } finally {
    archive?.close();
    shutdown();
  }
  return output;
}

async function compare(): Promise<void> {
  const out = resolve(required('out'));
  const dir = mkdtempSync(join(resolve(process.env.TMPDIR ?? '/root/dev/tmp'), 'sakana-memory-replay-'));
  try {
    const results = new Map<Condition, Replay[]>();
    for (const condition of conditions) {
      const memoryPath = join(dir, `${condition}.sqlite`);
      if (condition !== 'none') {
        const snapshot = new Database(resolve(required(condition)), { readonly: true, fileMustExist: true });
        try { await snapshot.backup(memoryPath); } finally { snapshot.close(); }
      }
      const childResult = join(dir, `${condition}.json`);
      execFileSync(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), ...argv, '--condition', condition, '--child-result', childResult], {
        env: { ...process.env, MEMORY_DB_PATH: memoryPath, ARCHIVE_DB_PATH: join(dir, 'ledger.sqlite'), DATABASE_PATH: join(dir, 'app.sqlite'), AGENT_RUNTIME_PATH: join(dir, 'runs.sqlite') },
        stdio: ['ignore', 'ignore', 'inherit']
      });
      results.set(condition, JSON.parse(readFileSync(childResult, 'utf8')) as Replay[]);
    }
    const blind: { reference: string; id: string; category: string; request: string; reply?: string; expected: string; answer: string }[] = [];
    const rows = conditions.flatMap((condition) => (results.get(condition) ?? []).map(({ id, written, recalled, recalledBeforeTools, recallMs, answer, answerMs }, index) => {
      const probe = cases[index]!;
      const reference = randomUUID();
      if (answer !== undefined) blind.push({ reference, id, category: probe.category, request: probe.request, reply: probe.reply, expected: probe.expected, answer });
      return { condition, id, reference, category: probe.category, expectedSources: probe.sources.length, writtenSources: written.length,
        recalledSources: probe.sources.filter((source) => recalled.includes(source)).length,
        recalledBeforeTools: probe.sources.filter((source) => recalledBeforeTools.includes(source)).length,
        recalledTotal: recalled.length, recallMs, answerMs };
    }));
    const summary = conditions.map((condition) => {
      const group = rows.filter((row) => row.condition === condition);
      const time = group.map(({ recallMs }) => recallMs).sort((a, b) => a - b);
      const quantile = (q: number) => time[Math.ceil(time.length * q) - 1] ?? 0;
      return { condition, cases: group.length, sourceHits: group.filter((row) => row.recalledSources > 0).length,
        noAnswerWithRecall: group.filter((row) => row.expectedSources === 0 && row.recalledTotal > 0).length, medianMs: quantile(0.5), p95Ms: quantile(0.95) };
    });
    writeFileSync(out, JSON.stringify({ summary, rows }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    if (blind.length) writeFileSync(`${out}.blind.json`,
      JSON.stringify(blind.sort((a, b) => a.reference.localeCompare(b.reference)), null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const condition = flag('condition');
if (condition) {
  if (!conditions.some((value) => value === condition)) throw new Error('Unknown replay condition');
  writeFileSync(required('child-result'), JSON.stringify(await replay(condition as Condition)), { mode: 0o600 });
} else {
  await compare();
}
