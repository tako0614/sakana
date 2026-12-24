import 'dotenv/config';
import { readFileSync } from 'node:fs';
import Database from 'better-sqlite3';

// 会話エージェントと同じ自動想起を試す。依頼ごとに、何が思い出されるかを表示する。
//
//   MEMORY_DB_PATH=… node --import tsx scripts/memory-pack-try.ts --guild ID --text "たこって Rust 好きだっけ？"
//   MEMORY_DB_PATH=… node --import tsx scripts/memory-pack-try.ts --guild ID --file requests.txt     (1 行 1 依頼)

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 ? args[at + 1] : undefined;
};
const guildId = flag('guild');
if (!guildId || !process.env.MEMORY_DB_PATH) throw new Error('使い方: MEMORY_DB_PATH=… memory-pack-try.ts --guild ID (--text 依頼 | --file 依頼の一覧 | --gold 評価JSON)');
interface Probe { request: string; reply?: string; sources?: string[] }
function probes(): Probe[] {
  const goldPath = flag('gold');
  if (goldPath) {
    const examples: unknown = JSON.parse(readFileSync(goldPath, 'utf8'));
    if (!Array.isArray(examples) || examples.length === 0 || examples.some((row) =>
      !row || typeof row.request !== 'string' || !row.request.trim() || (row.reply !== undefined && typeof row.reply !== 'string') ||
      !Array.isArray(row.sources) || !row.sources.length || row.sources.some((id: unknown) => typeof id !== 'string' || !/^\d+$/.test(id)))) {
      throw new Error('--gold は {request, reply?, sources: [message_id, ...]} の配列');
    }
    return examples as Probe[];
  }
  const input = flag('file');
  return (input ? readFileSync(input, 'utf8').split('\n').map((line) => line.trim()).filter(Boolean) : [flag('text') ?? ''])
    .map((request) => ({ request }));
}
const requests = probes();

const { memoryReader } = await import('../laws/society/memory-wiki/lib/recall.js');
const { getEpisode, loadPublicChannels, memoryDb } = await import('../laws/society/memory-wiki/lib/store.js');
const { shutdown, memoryWorker } = await import('../laws/society/shared/embed/worker.js');
const { isV3Memory, v3ReadScope } = await import('../laws/society/memory-wiki/lib/v3/scope.js');
const archivePath = flag('archive') ?? process.env.ARCHIVE_DB_PATH;
const v3 = isV3Memory(memoryDb(), guildId);
if (v3 && !archivePath) throw new Error('V3 の確認には --archive または ARCHIVE_DB_PATH が要ります');
const archive = v3 && archivePath ? new Database(archivePath, { readonly: true, fileMustExist: true }) : null;
const cut = flag('until');
const untilMs = cut ? Date.parse(cut) : Infinity;
if (Number.isNaN(untilMs)) throw new Error('--until は ISO 日時で指定してください');
const scope = archive ? v3ReadScope(archive, guildId, loadPublicChannels(guildId)?.channelIds ?? [], { untilMs }) : undefined;
const evaluation = Boolean(flag('gold'));
const rows: { ms: number; found: number; expected: number }[] = [];
// モデルの読み込みを先に済ませる (bot では常駐しているので、最初の 1 回だけ質問側が間に合わない)
try {
  await memoryWorker().embedTexts(['warmup'], { kind: 'query' });
  for (const { request, reply, sources } of requests) {
    const started = performance.now();
    const result = await memoryReader(guildId, { request, reply, scope })({ observations: [] });
    const ms = performance.now() - started;
    if (!sources) {
      console.log(`\n### ${request}  (${Math.round(ms)}ms)`);
      console.log(result?.text ?? '(想起なし)');
      continue;
    }
    // Score archived message IDs so both generations can use their own episode IDs.
    const episodeIds = new Set([...(result?.text ?? '').matchAll(/\[e(\d+)\]|(?:^|\s)e(\d+)(?=\s|$)/g)].map((match) => Number(match[1] ?? match[2])));
    const seen = v3 ? new Set(result?.sourceIds ?? [])
      : new Set([...episodeIds].flatMap((id) => getEpisode(guildId, id)?.sources ?? []));
    const db = memoryDb();
    const has = (name: string) => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
    for (const table of v3 ? [] : ['v2_episode_messages']) {
      if (!has(table)) continue;
      const stmt = db.prepare<[string, number], { message_id: string }>(`SELECT s.message_id FROM ${table} s JOIN episodes e ON e.id = s.episode_id WHERE e.guild_id = ? AND e.id = ?`);
      for (const id of episodeIds) for (const row of stmt.all(guildId, id)) seen.add(row.message_id);
    }
    const expected = new Set(sources);
    rows.push({ ms, found: [...expected].filter((id) => seen.has(id)).length, expected: expected.size });
  }
  if (evaluation) {
    const times = rows.map(({ ms }) => ms).sort((a, b) => a - b);
    const quantile = (q: number) => Math.round(times[Math.ceil(times.length * q) - 1] ?? 0);
    console.log(JSON.stringify({ probes: rows.length, hits: rows.filter((row) => row.found).length,
      sourceCoverage: rows.reduce((n, row) => n + row.found / row.expected, 0) / rows.length,
      medianMs: quantile(0.5), p95Ms: quantile(0.95) }));
  }
} finally {
  archive?.close();
  shutdown();
}
