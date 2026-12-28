// 埋め込みのバックフィル。runIndexJob の作りをそのまま踏襲する。
//
// 単一フライトを indexer と共有するので、10万件のフェッチと埋め込みが同時に
// 走らない (7.8GiB のコンテナで両方走らせたくない)。/index cancel と
// /index status も無改造で効く。
//
// 2段構え: ①会話のまとまりを作る ②まとまりのベクトルを作る。
// 単位が発言ではなくまとまりなのは chunks.js に書いた理由から。
//
// cursor_rowid はバッチごとに永続化するので、落ちても1バッチ分しか戻らない
// (まとまりに移ったあとは chunk_id を入れている。AUTOINCREMENT なので単調)。

import type { Client, Guild } from 'discord.js';
import { embedConfig } from '../shared/embed/config.js';
import { embedTexts, prewarm } from '../shared/embed/worker.js';
import {
  buildGuildChunks,
  chunkCoverage,
  chunkMessages,
  chunkText,
  clearGuildChunks,
  maxChunkIdFor,
  nextChunkBatch,
  refreshStale,
  saveChunkVectors,
  type ChunkCoverage
} from './chunks.js';
import { db, getEmbedState, listEmbedGuilds, setEmbedState } from './db.js';
import { errorMessage, field } from './guards.js';
import { claimJob, getRunningJob, releaseJob } from './indexer.js';
import { isAllowedGuild } from '../shared/guilds.js';
import type { EmbedJob } from './types.js';
import { ensureModelId } from './vectors.js';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export interface ResolvedModel {
  modelId: number;
  dim: number;
  name: string;
}

let cachedModel: ResolvedModel | null = null;

/** 埋め込みワーカーの返事。ベクトルは base64 の int8 列、scales はその倍率。 */
export interface EmbedResult {
  dim: number;
  vectors: string[];
  scales: number[];
}

/** ワーカー (Python) の返事を確かめる。形が違えば失敗にする (壊れたベクトルを保存しない)。 */
export function parseEmbedResult(raw: unknown, expected: number): EmbedResult {
  const dim = field(raw, 'dim');
  const vectors = field(raw, 'vectors');
  const scales = field(raw, 'scales');

  if (typeof dim !== 'number' || !Number.isInteger(dim) || dim <= 0) throw new Error('Invalid embed output: no dimension');
  if (!Array.isArray(vectors) || !vectors.every((vector) => typeof vector === 'string')) {
    throw new Error('Invalid embed output: vectors must be base64 strings');
  }
  if (!Array.isArray(scales) || !scales.every((scale) => typeof scale === 'number' && Number.isFinite(scale))) {
    throw new Error('Invalid embed output: scales must be numbers');
  }
  if (vectors.length !== expected || scales.length !== expected) {
    throw new Error(`Invalid embed output: expected ${expected} vectors, got ${vectors.length}/${scales.length}`);
  }

  return { dim, vectors, scales };
}

/**
 * ワーカーに繋いでモデルの実際の次元を確かめ、embed_models に登録する。
 * 次元をここで確定させるのが要点 — 設定だけ信じると、モデルを差し替えたときに
 * 別の次元のベクトルが同じ model_id に混ざる。
 */
export async function resolveModel(): Promise<ResolvedModel> {
  if (cachedModel) return cachedModel;

  // 登録済みならそれを使う。以前は毎回まず1件埋め込んで次元を確かめていたので、
  // 再起動後の最初のメンションで Python (torch と E5) の起動を待ち、HDD の本番では
  // 返事まで2分かかっていた (2026-10-15)。
  const known = db.prepare<[string], { model_id: number; dim: number }>(`
    SELECT model_id, dim FROM embed_models
    WHERE name = ? AND quant = 'int8' AND prefix_query = 'query: ' AND prefix_passage = 'passage: '
    ORDER BY model_id DESC LIMIT 1
  `).get(embedConfig.modelName);
  if (known) {
    cachedModel = { modelId: known.model_id, dim: known.dim, name: embedConfig.modelName };
    return cachedModel;
  }

  // 1件だけ埋め込んで ready の情報を取る
  const probe: unknown = await embedTexts(['モデルの次元を確かめるための文'], { kind: 'passage' });
  const dim = field(probe, 'dim');
  if (typeof dim !== 'number' || !Number.isInteger(dim) || dim <= 0) throw new Error('Invalid embed output: no dimension');

  const modelId = ensureModelId({
    name: embedConfig.modelName,
    dim,
    quant: 'int8',
    prefixQuery: 'query: ',
    prefixPassage: 'passage: ',
    maxLength: embedConfig.maxLength
  });

  cachedModel = { modelId, dim, name: embedConfig.modelName };
  return cachedModel;
}

export function resetModelCache(): void {
  cachedModel = null;
}

export interface EmbedPreflight extends ChunkCoverage {
  remaining: number;
  modelId: number;
  dim: number;
  estimatedBytes: number;
  estimatedMs: number;
}

/**
 * 開始前の見積り。実際の件数を SQL で数えて出す (0.5 のような推定値を信じさせない)。
 * まとまりはまだ作っていないことがあるので、その場合は発言数から概算する。
 */
export async function embedPreflight(guildId: string): Promise<EmbedPreflight> {
  const { modelId, dim } = await resolveModel();
  const stats = chunkCoverage(guildId, modelId);
  const remaining = Math.max(0, stats.total - stats.done);

  // int8 + 行のオーバーヘッドで概ね dim + 76 バイト
  const bytes = remaining * (dim + 76);

  return {
    ...stats,
    remaining,
    modelId,
    dim,
    estimatedBytes: bytes,
    // まとまりは1件が長いので発言1件より遅い。実測前の見込みで 60 件/秒。
    estimatedMs: remaining > 0
      ? Math.round((remaining / embedConfig.batchSize) * (embedConfig.batchSize / 60 * 1000 + embedConfig.sleepMs))
      : 0
  };
}

interface PreparedChunk {
  chunkId: number;
  text: string;
}

/**
 * バッチが失敗したときに1件ずつ埋め直す。
 * 埋め込めない1件は印を残して飛ばす。印を残さないと次回も同じ行で止まり、
 * バックフィルが永久に先へ進まない。
 */
async function embedOneByOne(prepared: readonly PreparedChunk[], modelId: number, job: EmbedJob): Promise<void> {
  for (const row of prepared) {
    try {
      const single = parseEmbedResult(await embedTexts([row.text], { kind: 'passage', encode: 'int8' }), 1);
      const [vector] = single.vectors;
      const [scale] = single.scales;
      if (vector === undefined || scale === undefined) throw new Error('Invalid embed output: empty result');
      saveChunkVectors([{
        chunkId: row.chunkId,
        modelId,
        scale,
        vec: Buffer.from(vector, 'base64')
      }]);
      job.embedded += 1;
    } catch (error) {
      saveChunkVectors([{ chunkId: row.chunkId, modelId, scale: 0, vec: Buffer.alloc(0) }]);
      job.skipped += 1;
      job.failed += 1;
      console.error(`Skipping chunk ${row.chunkId}: ${errorMessage(error).slice(0, 160)}`);
    }
  }
}

export interface EmbedJobOptions {
  mode?: 'forward' | 'sweep';
  rebuild?: boolean;
  onProgress?: (job: EmbedJob) => void;
}

export async function runEmbedJob(guild: Guild, { mode = 'forward', rebuild = false, onProgress = () => {} }: EmbedJobOptions = {}): Promise<EmbedJob> {
  if (!isAllowedGuild(guild.id)) throw new Error(`Guild ${guild.id} is not allowed for archive embedding`);
  const job: EmbedJob = {
    guildId: guild.id,
    mode: `embed:${mode}`,
    cancelled: false,
    startedAt: Date.now(),
    messagesIndexed: 0, // /index status の進捗表示と語彙をそろえる
    embedded: 0,
    skipped: 0,
    channelsDone: 0,
    channelsTotal: 0,
    currentChannel: null,
    rate: 0,
    batchFailures: 0,
    failed: 0
  };

  claimJob(guild.id, job);

  try {
    const { modelId } = await resolveModel();

    if (rebuild) {
      clearGuildChunks(guild.id);
      setEmbedState(guild.id, { cursor_rowid: 0, embedded: 0, skipped: 0 });
    }

    setEmbedState(guild.id, {
      model_id: modelId,
      status: 'running',
      started_at: job.startedAt,
      finished_at: null,
      last_error: null,
      enabled: 1
    });

    // --- ① 会話のまとまりを作る ---
    job.currentChannel = '会話のまとまりを作成中';
    onProgress(job);

    if (mode === 'sweep') {
      // 編集された発言を含むまとまりを作り直す
      const { stale } = refreshStale(guild.id);
      if (stale > 0) console.log(`Refreshed ${stale} stale chunk(s) in ${guild.name}.`);
    } else {
      await buildGuildChunks(guild.id, {
        isCancelled: () => job.cancelled,
        onProgress: ({ channelsDone, channelsTotal, built }) => {
          job.channelsDone = channelsDone;
          job.channelsTotal = channelsTotal;
          job.currentChannel = `会話のまとまりを作成中 (${built} 件)`;
          onProgress(job);
        }
      });
    }

    if (job.cancelled) {
      setEmbedState(guild.id, { status: 'cancelled', finished_at: Date.now() });
      return job;
    }

    // --- ② まとまりを埋め込む ---
    const state = getEmbedState(guild.id);
    let cursor = mode === 'sweep' ? 0 : (state?.cursor_rowid ?? 0);

    // カーソルの意味が messages.rowid から chunk_id に変わったので、
    // 発言単位だった頃の値が残っていると chunk_id > 93万 で永久に0件になり、
    // 「ベクトル0件のまま正常終了」する。実在する最大より大きければ巻き戻す。
    const maxChunkId = maxChunkIdFor(guild.id);
    if (cursor > maxChunkId) {
      console.warn(`Embed cursor ${cursor} is past the last chunk ${maxChunkId}. Restarting from the beginning.`);
      cursor = 0;
      setEmbedState(guild.id, { cursor_rowid: 0, embedded: 0, skipped: 0 });
    }

    const stats = chunkCoverage(guild.id, modelId);
    job.channelsTotal = Math.max(0, stats.total - stats.done);
    job.channelsDone = 0;
    job.currentChannel = null;

    for (;;) {
      if (job.cancelled) break;

      const chunks = nextChunkBatch({
        guildId: guild.id,
        modelId,
        cursor,
        limit: embedConfig.batchSize
      });

      const lastChunk = chunks.at(-1);
      if (!lastChunk) break;

      const prepared = chunks
        .map((chunk) => ({ chunkId: chunk.chunk_id, text: chunkText(chunkMessages(chunk)) }))
        .filter((row) => row.text.length > 0);

      if (prepared.length > 0) {
        const started = Date.now();
        let result: EmbedResult | null = null;

        try {
          result = parseEmbedResult(await embedTexts(prepared.map((row) => row.text), { kind: 'passage', encode: 'int8' }), prepared.length);
        } catch (error) {
          // バッチ内の1件が悪いだけで全体を止めない。1件ずつ試して犯人を隔離する。
          console.error('Embed batch failed, retrying one by one:', errorMessage(error).slice(0, 200));
          job.batchFailures += 1;
          await embedOneByOne(prepared, modelId, job);
        }

        if (result) {
          const elapsed = Math.max(1, Date.now() - started);
          job.rate = Math.round(prepared.length / (elapsed / 1000));
          const { scales, vectors } = result;

          saveChunkVectors(prepared.map((row, index) => ({
            chunkId: row.chunkId,
            modelId,
            // 件数は parseEmbedResult で prepared と同じだと確かめてある
            scale: scales[index] ?? 0,
            vec: Buffer.from(vectors[index] ?? '', 'base64')
          })));

          job.embedded += prepared.length;
        }
      }

      job.messagesIndexed = job.embedded + job.skipped;
      job.channelsDone = job.messagesIndexed;

      cursor = lastChunk.chunk_id;
      if (mode !== 'sweep') {
        setEmbedState(guild.id, { cursor_rowid: cursor, embedded: job.embedded, skipped: job.skipped });
      }

      onProgress(job);

      // CPU を明け渡す。bot と Chrome と同居しているので占有しない。
      if (embedConfig.sleepMs > 0) await sleep(embedConfig.sleepMs);
    }

    setEmbedState(guild.id, {
      status: job.cancelled ? 'cancelled' : 'idle',
      finished_at: Date.now(),
      embedded: job.embedded,
      skipped: job.skipped,
      swept_at: mode === 'sweep' ? Date.now() : (getEmbedState(guild.id)?.swept_at ?? null)
    });

    return job;
  } catch (error) {
    setEmbedState(guild.id, {
      status: 'error',
      finished_at: Date.now(),
      last_error: errorMessage(error).slice(0, 300)
    });
    throw error;
  } finally {
    releaseJob(guild.id);
  }
}

/** 夜間スイープ。有効にしたギルドだけ、新規分と編集で崩れた分を拾う。 */
export async function sweepEnabledGuilds(client: Client): Promise<void> {
  if (!embedConfig.enabled) return;

  for (const row of listEmbedGuilds()) {
    if (!isAllowedGuild(row.guild_id)) continue;
    const guild = client.guilds.cache.get(row.guild_id);
    if (!guild) continue;
    if (getRunningJob(guild.id)) continue;

    try {
      const forward = await runEmbedJob(guild, { mode: 'forward' });
      const swept = await runEmbedJob(guild, { mode: 'sweep' });
      const total = forward.embedded + swept.embedded;
      if (total > 0) console.log(`Embedded ${total} new chunk(s) in ${guild.name}.`);
    } catch (error) {
      console.error(`Embed sweep failed for ${row.guild_id}:`, error);
    }
  }
}

export { prewarm };
