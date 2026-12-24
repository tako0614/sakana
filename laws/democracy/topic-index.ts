import { createHash } from 'node:crypto';
import type { PolityStorage } from '../../host/physics/storage.js';
import type { CitizenContextSlot, WillSearchHit, WillTopicNode, WillTreeBrowseResult } from './api.js';

/**
 * Layer 2: Topic Index (`laws/democracy/topic-index.ts`)
 * - Pure topic locality ONLY — NEVER makes stance judgments or summarizes away intact C(u).
 * - Multi-paragraph C(u) gets paragraph pointers in `will_index_chunks` so multi-topic citizens
 *   are discoverable from ANY topic; every search & tree result resolves back to the intact whole C(u).
 */

export type EmbedTextsFn = (texts: readonly string[]) => Promise<number[][]>;

const MAX_PARAGRAPH_POINTERS = 6;
const PARAGRAPH_SPLIT_THRESHOLD_CHARS = 260;

function sha256Short(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 24);
}

export function fallbackLocalVector(text: string, dim = 64): number[] {
  const vec = new Float64Array(dim);
  const norm = text.toLowerCase().replace(/[\s\u3000]+/g, ' ').trim();
  if (!norm) return Array.from(vec);
  const add = (feat: string, w: number): void => {
    let h = 2166136261;
    for (let i = 0; i < feat.length; i++) {
      h ^= feat.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    const idx = (h >>> 0) % dim;
    vec[idx] = (vec[idx] ?? 0) + ((h & 1) === 0 ? 1 : -1) * w;
  };
  const compact = norm.replace(/\s+/g, '');
  for (let i = 0; i < compact.length; i++) {
    if (i + 2 <= compact.length) add(`2:${compact.slice(i, i + 2)}`, 1.0);
    if (i + 3 <= compact.length) add(`3:${compact.slice(i, i + 3)}`, 1.4);
  }
  for (const tok of norm.split(/[^a-z0-9ぁ-んァ-ヶ一-龠]+/).filter((t) => t.length >= 2)) {
    add(`w:${tok}`, 2.0);
  }
  let magSq = 0;
  for (let i = 0; i < dim; i++) magSq += (vec[i] ?? 0) ** 2;
  const mag = Math.sqrt(magSq) || 1;
  return Array.from(vec, (v) => Math.round((v / mag) * 1e6) / 1e6);
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  // Never dot-product vectors of mismatched embedding spaces/dimensions (e.g. 64-dim local vs 1536-dim OpenAI).
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i] ?? 0;
    const vb = b[i] ?? 0;
    dot += va * vb;
    magA += va * va;
    magB += vb * vb;
  }
  const denom = Math.sqrt(magA) * Math.sqrt(magB);
  return denom > 0 ? dot / denom : 0;
}

export function extractSearchPointers(wholeText: string): string[] {
  const trimmed = wholeText.trim();
  if (!trimmed) return [];
  const chunks: string[] = [trimmed];
  if (trimmed.length <= PARAGRAPH_SPLIT_THRESHOLD_CHARS) return chunks;

  const paras = trimmed
    .split(/\n+/)
    .map((p) => p.trim())
    .filter((p) => p.length >= 16);
  if (paras.length <= 1) return chunks;

  for (const para of paras.slice(0, MAX_PARAGRAPH_POINTERS - 1)) {
    if (para !== trimmed) chunks.push(para.slice(0, 600));
  }
  return chunks;
}

export async function syncLayer2TopicIndex(options: {
  readonly storage: PolityStorage;
  readonly guildId: string;
  readonly activeSlots: readonly CitizenContextSlot[];
  readonly embedTexts: EmbedTextsFn;
  readonly nowMs: number;
}): Promise<{ indexedCitizens: number; embeddedChunks: number }> {
  const { storage, guildId, activeSlots, embedTexts, nowMs } = options;
  const db = storage.polityDb;

  const activeByUser = new Map<string, { slot: CitizenContextSlot; hash: string }>();
  for (const slot of activeSlots) {
    if (!slot.effectiveText.trim()) continue;
    activeByUser.set(slot.userId, { slot, hash: sha256Short(slot.effectiveText) });
  }

  const existingRows = db
    .prepare(`SELECT user_id, context_hash, embedding_json FROM will_index_chunks WHERE guild_id = ? AND chunk_index = 0`)
    .all(guildId) as Array<{ user_id: string; context_hash: string; embedding_json: string }>;
  const existingHashByUser = new Map<string, string>();
  const existingDimByUser = new Map<string, number>();
  const dimCounts = new Map<number, number>();
  for (const r of existingRows) {
    existingHashByUser.set(r.user_id, r.context_hash);
    try {
      const parsed = JSON.parse(r.embedding_json) as unknown;
      const d = Array.isArray(parsed) ? parsed.length : 0;
      existingDimByUser.set(r.user_id, d);
      if (d > 0) dimCounts.set(d, (dimCounts.get(d) ?? 0) + 1);
    } catch {
      existingDimByUser.set(r.user_id, 0);
    }
  }
  // If multiple embedding dimensions got mixed (e.g. temporary 64-dim fallback alongside 1536-dim OpenAI),
  // prefer the highest-dimension vector space and schedule mismatched entries for clean re-embedding.
  const targetExistingDim = dimCounts.size > 1 ? Math.max(...dimCounts.keys()) : 0;

  const deleteChunksStmt = db.prepare(`DELETE FROM will_index_chunks WHERE guild_id = ? AND user_id = ?`);
  let hasWillFts = false;
  try {
    db.prepare(`SELECT 1 FROM will_fts LIMIT 1`).get();
    hasWillFts = true;
  } catch {
    hasWillFts = false;
  }

  for (const oldUserId of existingHashByUser.keys()) {
    if (!activeByUser.has(oldUserId)) {
      deleteChunksStmt.run(guildId, oldUserId);
      if (hasWillFts) db.prepare(`DELETE FROM will_fts WHERE guild_id = ? AND user_id = ?`).run(guildId, oldUserId);
    }
  }

  const toIndex: Array<{ userId: string; hash: string; pointers: string[]; wholeText: string }> = [];
  for (const [userId, item] of activeByUser.entries()) {
    const dim = existingDimByUser.get(userId) ?? 0;
    const dimMismatch = dim === 0 || (targetExistingDim > 0 && dim !== targetExistingDim);
    if (existingHashByUser.get(userId) === item.hash && !dimMismatch) continue;
    toIndex.push({
      userId,
      hash: item.hash,
      pointers: extractSearchPointers(item.slot.effectiveText),
      wholeText: item.slot.effectiveText,
    });
  }

  if (toIndex.length === 0) {
    return { indexedCitizens: activeByUser.size, embeddedChunks: 0 };
  }

  const flatTexts: string[] = [];
  for (const entry of toIndex) {
    for (const p of entry.pointers) flatTexts.push(p);
  }

  // Chunk embeddings into batches of 64 to stay strictly below OpenAI's token/input limits on large guilds.
  const EMBED_BATCH_SIZE = 64;
  const vectors: number[][] = [];
  for (let i = 0; i < flatTexts.length; i += EMBED_BATCH_SIZE) {
    const chunk = flatTexts.slice(i, i + EMBED_BATCH_SIZE);
    const batchVecs = await embedTexts(chunk);
    for (let j = 0; j < chunk.length; j += 1) {
      vectors.push(batchVecs[j] ?? fallbackLocalVector(chunk[j] ?? ''));
    }
  }
  const insertChunkStmt = db.prepare(
    `INSERT INTO will_index_chunks (guild_id, user_id, chunk_index, context_hash, text_snippet, embedding_json, updated_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );

  const tx = db.transaction(() => {
    let cursor = 0;
    for (const entry of toIndex) {
      deleteChunksStmt.run(guildId, entry.userId);
      if (hasWillFts) {
        db.prepare(`DELETE FROM will_fts WHERE guild_id = ? AND user_id = ?`).run(guildId, entry.userId);
        db.prepare(`INSERT INTO will_fts (guild_id, user_id, text) VALUES (?, ?, ?)`).run(guildId, entry.userId, entry.wholeText);
      }
      for (let i = 0; i < entry.pointers.length; i++) {
        const vec = vectors[cursor] ?? fallbackLocalVector(entry.pointers[i] ?? '');
        cursor += 1;
        insertChunkStmt.run(
          guildId,
          entry.userId,
          i,
          entry.hash,
          (entry.pointers[i] ?? '').slice(0, 400),
          JSON.stringify(vec),
          nowMs,
        );
      }
    }
  });
  tx();

  return { indexedCitizens: activeByUser.size, embeddedChunks: flatTexts.length };
}

interface VectorCitizen {
  readonly userId: string;
  readonly source: 'human' | 'auto_draft';
  readonly text: string;
  readonly vector: readonly number[];
}

function computeCentroid(items: readonly VectorCitizen[]): number[] {
  if (items.length === 0) return [];
  const dim = items[0]!.vector.length;
  const acc = new Array<number>(dim).fill(0);
  for (const it of items) {
    for (let i = 0; i < dim; i++) acc[i] = (acc[i] ?? 0) + (it.vector[i] ?? 0);
  }
  let magSq = 0;
  for (const x of acc) magSq += x * x;
  const mag = Math.sqrt(magSq) || 1;
  return acc.map((x) => x / mag);
}

function deterministicTopicPartition(items: readonly VectorCitizen[], k: number): VectorCitizen[][] {
  const sorted = [...items].sort((a, b) => a.userId.localeCompare(b.userId));
  if (sorted.length <= k || k <= 1) return sorted.map((x) => [x]);

  const seeds: VectorCitizen[] = [sorted[0]!];
  while (seeds.length < k) {
    let bestCandidate: VectorCitizen | null = null;
    let bestMinSim = Infinity;
    for (const cand of sorted) {
      if (seeds.some((s) => s.userId === cand.userId)) continue;
      let maxSim = -Infinity;
      for (const s of seeds) {
        const sim = cosineSimilarity(cand.vector, s.vector);
        if (sim > maxSim) maxSim = sim;
      }
      if (maxSim < bestMinSim) {
        bestMinSim = maxSim;
        bestCandidate = cand;
      }
    }
    if (!bestCandidate) break;
    seeds.push(bestCandidate);
  }

  let centroids = seeds.map((s) => [...s.vector]);
  let buckets: VectorCitizen[][] = [];

  for (let iter = 0; iter < 6; iter++) {
    buckets = Array.from({ length: centroids.length }, () => []);
    for (const it of sorted) {
      let bestIdx = 0;
      let bestSim = -Infinity;
      for (let c = 0; c < centroids.length; c++) {
        const sim = cosineSimilarity(it.vector, centroids[c]!);
        if (sim > bestSim) {
          bestSim = sim;
          bestIdx = c;
        }
      }
      buckets[bestIdx]!.push(it);
    }
    const nonEmpty = buckets.filter((b) => b.length > 0);
    if (nonEmpty.length === 0) break;
    centroids = nonEmpty.map((b) => computeCentroid(b));
    buckets = nonEmpty;
  }

  return buckets
    .filter((b) => b.length > 0)
    .sort((a, b) => b.length - a.length || a[0]!.userId.localeCompare(b[0]!.userId));
}

export function buildDeterministicTopicTree(items: readonly VectorCitizen[]): Map<string, WillTopicNode> {
  const nodes = new Map<string, WillTopicNode>();
  const total = items.length;
  if (total === 0) return nodes;

  const sortedAll = [...items].sort((a, b) => a.userId.localeCompare(b.userId));
  const MAX_LEAF_SIZE = 10;
  const MAX_BRANCH = 6;
  const MAX_DEPTH = 3;

  const buildNode = (nodeId: string, parentId: string | null, depth: number, subset: readonly VectorCitizen[]): WillTopicNode => {
    const childIds: string[] = [];
    if (subset.length > MAX_LEAF_SIZE && depth < MAX_DEPTH) {
      const k = Math.min(MAX_BRANCH, Math.max(2, Math.ceil(subset.length / MAX_LEAF_SIZE)));
      const parts = deterministicTopicPartition(subset, k);
      if (parts.length > 1) {
        parts.forEach((part, idx) => {
          const cid = nodeId === 'root' ? `t${idx + 1}` : `${nodeId}.${idx + 1}`;
          childIds.push(cid);
          buildNode(cid, nodeId, depth + 1, part);
        });
      }
    }

    const centroid = computeCentroid(subset);
    const sampleSnippets = [...subset]
      .sort((a, b) => cosineSimilarity(b.vector, centroid) - cosineSimilarity(a.vector, centroid) || a.userId.localeCompare(b.userId))
      .slice(0, 2)
      .map((i) => ({ userId: i.userId, text: i.text.slice(0, 260) }));

    const node: WillTopicNode = {
      nodeId,
      parentId,
      depth,
      citizenCount: subset.length,
      sharePercent: Number(((subset.length / total) * 100).toFixed(1)),
      sampleSnippets,
      childNodeIds: childIds,
      userIds: subset.map((s) => s.userId),
    };
    nodes.set(nodeId, node);
    return node;
  };

  buildNode('root', null, 0, sortedAll);
  return nodes;
}

export async function browseLayer2WillTree(options: {
  readonly storage: PolityStorage;
  readonly guildId: string;
  readonly activeSlots: readonly CitizenContextSlot[];
  readonly embedTexts: EmbedTextsFn;
  readonly nowMs: number;
  readonly nodeId?: string;
}): Promise<WillTreeBrowseResult> {
  await syncLayer2TopicIndex(options);
  const { storage, guildId, activeSlots } = options;
  if (activeSlots.length === 0) return { totalCitizens: 0, node: null, children: [], entries: [] };

  const slotByUser = new Map(activeSlots.map((s) => [s.userId, s]));
  const rows = storage.polityDb
    .prepare(`SELECT user_id, embedding_json FROM will_index_chunks WHERE guild_id = ? AND chunk_index = 0`)
    .all(guildId) as Array<{ user_id: string; embedding_json: string }>;

  const rawItems: VectorCitizen[] = [];
  const dimFreq = new Map<number, number>();
  for (const r of rows) {
    const slot = slotByUser.get(r.user_id);
    if (!slot || !slot.effectiveText || slot.source === 'unknown') continue;
    let vec: number[] = [];
    try {
      vec = JSON.parse(r.embedding_json) as number[];
    } catch {
      vec = fallbackLocalVector(slot.effectiveText);
    }
    if (!Array.isArray(vec) || vec.length === 0) vec = fallbackLocalVector(slot.effectiveText);
    dimFreq.set(vec.length, (dimFreq.get(vec.length) ?? 0) + 1);
    rawItems.push({ userId: slot.userId, source: slot.source, text: slot.effectiveText, vector: vec });
  }
  // If mixed dimensions remain (e.g. during an API outage), project all items uniformly onto
  // deterministic local 64-dim space so centroids & cosine similarities stay mathematically valid!
  const items: VectorCitizen[] =
    dimFreq.size <= 1
      ? rawItems
      : rawItems.map((it) => ({ ...it, vector: fallbackLocalVector(it.text) }));

  const tree = buildDeterministicTopicTree(items);
  const node = tree.get(options.nodeId?.trim() || 'root') ?? tree.get('root') ?? null;
  if (!node) return { totalCitizens: items.length, node: null, children: [], entries: [] };

  const children = node.childNodeIds.map((cid) => tree.get(cid)).filter((n): n is WillTopicNode => Boolean(n));
  const exposeEntries = children.length === 0 || node.citizenCount <= 20;
  const entries = exposeEntries
    ? node.userIds
        .map((uid) => slotByUser.get(uid))
        .filter((s): s is CitizenContextSlot => Boolean(s))
        .map((s) => ({ userId: s.userId, source: s.source, text: s.effectiveText }))
    : [];

  return { totalCitizens: items.length, node, children, entries };
}

export async function searchLayer2Will(options: {
  readonly storage: PolityStorage;
  readonly guildId: string;
  readonly activeSlots: readonly CitizenContextSlot[];
  readonly query: string;
  readonly embedTexts: EmbedTextsFn;
  readonly nowMs: number;
  readonly limit?: number;
}): Promise<WillSearchHit[]> {
  const query = options.query.trim();
  if (!query || options.activeSlots.length === 0) return [];
  await syncLayer2TopicIndex(options);

  const { storage, guildId, activeSlots } = options;
  const limit = Math.max(1, Math.min(200, options.limit ?? 30));
  const slotByUser = new Map(activeSlots.map((s) => [s.userId, s]));

  const tokens = query
    .toLowerCase()
    .split(/[\s　、,./|]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 1);

  const keywordScoreByUser = new Map<string, number>();
  for (const slot of activeSlots) {
    const lower = slot.effectiveText.toLowerCase();
    let matches = 0;
    for (const tok of tokens) {
      if (lower.includes(tok)) matches += 1;
    }
    if (matches > 0) keywordScoreByUser.set(slot.userId, matches / Math.max(1, tokens.length));
  }

  try {
    const ftsQuery = tokens
      .map((t) => t.replace(/["'*():]/g, ''))
      .filter((t) => t.length >= 2)
      .map((t) => `"${t}"`)
      .join(' OR ');
    if (ftsQuery) {
      const ftsRows = storage.polityDb
        .prepare(`SELECT user_id FROM will_fts WHERE guild_id = ? AND will_fts MATCH ? LIMIT 200`)
        .all(guildId, ftsQuery) as Array<{ user_id: string }>;
      for (const r of ftsRows) {
        keywordScoreByUser.set(r.user_id, Math.max(keywordScoreByUser.get(r.user_id) ?? 0, 0.75));
      }
    }
  } catch {
    // Substring match above covers non-whitespace Japanese cleanly.
  }

  const [queryVec] = await options.embedTexts([query]);
  const qVec = queryVec ?? fallbackLocalVector(query);
  const localQVec = fallbackLocalVector(query);
  const chunkRows = storage.polityDb
    .prepare(`SELECT user_id, text_snippet, embedding_json FROM will_index_chunks WHERE guild_id = ?`)
    .all(guildId) as Array<{ user_id: string; text_snippet: string; embedding_json: string }>;

  const vectorScoreByUser = new Map<string, number>();
  for (const row of chunkRows) {
    const slot = slotByUser.get(row.user_id);
    if (!slot) continue;
    try {
      const storedVec = JSON.parse(row.embedding_json) as number[];
      const sim =
        Array.isArray(storedVec) && storedVec.length === qVec.length
          ? cosineSimilarity(qVec, storedVec)
          : cosineSimilarity(localQVec, fallbackLocalVector(row.text_snippet || slot.effectiveText));
      if (sim > (vectorScoreByUser.get(row.user_id) ?? -1)) vectorScoreByUser.set(row.user_id, sim);
    } catch {
      // Ignore malformed vector
    }
  }

  const hits: WillSearchHit[] = [];
  for (const slot of activeSlots) {
    if (slot.source === 'unknown' || !slot.effectiveText.trim()) continue;
    const kw = keywordScoreByUser.get(slot.userId) ?? 0;
    const vs = Math.max(0, vectorScoreByUser.get(slot.userId) ?? 0);
    if (kw === 0 && vs < 0.22) continue;
    const relevanceScore = Number((kw * 0.65 + vs * 0.55).toFixed(4));
    hits.push({
      userId: slot.userId,
      source: slot.source,
      text: slot.effectiveText,
      relevanceScore,
      matchedVia: kw > 0 && vs >= 0.22 ? 'hybrid' : kw > 0 ? 'fts' : 'vector',
    });
  }

  hits.sort((a, b) => b.relevanceScore - a.relevanceScore || a.userId.localeCompare(b.userId));
  return hits.slice(0, limit);
}
