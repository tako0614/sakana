import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';
import type { LawExecutionContext } from '../../constitution/types.js';
import { UNTRUSTED_DATA_SYSTEM_RULE, wrapUntrustedData } from '../../host/physics/prompt-guard.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import type { DemocracyLawApi } from '../democracy/api.js';
import { parseJsonFromLlm, sha256Short } from '../shared/polity-utils.js';
import type { ArchiveLawApi } from '../society/archive/api.js';
import type { WebPortalSyncApi } from '../society/web-portal/api.js';
import type { ChronicleDocument } from './api.js';

/**
 * Full-History Chronicle & Whitepaper Compiler (`laws/governance/chronicle.ts`).
 * - Invoked strictly from Step 1 of the periodic governance cycle (zero separate timers).
 * - Uses stratified full-log sampling (no recency-only bias) and Layer 2 will overview.
 */

function rowToDoc(row: Record<string, unknown>): ChronicleDocument {
  return {
    docKey: String(row.doc_key),
    guildId: String(row.guild_id),
    kind: String(row.kind) as ChronicleDocument['kind'],
    title: String(row.title),
    contentMd: String(row.content_md),
    version: Number(row.version ?? 1),
    sourceCursorMs: Number(row.source_cursor_ms ?? 0),
    updatedAtMs: Number(row.updated_at_ms ?? 0),
  };
}

function sanitizeTopicSlug(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/[^a-z0-9\u3040-\u30ff\u4e00-\u9faf_-]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned.slice(0, 48) || 'general';
}

function upsertChronicleDoc(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  doc: Omit<ChronicleDocument, 'version'>,
): ChronicleDocument {
  const existing = storage.polityDb
    .prepare(`SELECT version FROM chronicle_docs WHERE doc_key = ?`)
    .get(doc.docKey) as { version?: number } | undefined;
  const version = (existing?.version ?? 0) + 1;
  storage.polityDb
    .prepare(
      `INSERT INTO chronicle_docs (doc_key, guild_id, kind, title, content_md, version, source_cursor_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(doc_key) DO UPDATE SET
         kind = excluded.kind,
         title = excluded.title,
         content_md = excluded.content_md,
         version = excluded.version,
         source_cursor_ms = excluded.source_cursor_ms,
         updated_at_ms = excluded.updated_at_ms`,
    )
    .run(doc.docKey, doc.guildId, doc.kind, doc.title, doc.contentMd, version, doc.sourceCursorMs, doc.updatedAtMs);

  const saved: ChronicleDocument = { ...doc, version };
  const portal = ctx.services.get<WebPortalSyncApi>('society/web-portal');
  if (portal?.isConfigured()) {
    void portal
      .syncChronicle({
        guildId: saved.guildId,
        docKey: saved.docKey,
        kind: saved.kind,
        title: saved.title,
        contentMd: saved.contentMd,
        version: saved.version,
        updatedAtMs: saved.updatedAtMs,
      })
      .catch(() => {});
  }
  return saved;
}

export function listChronicleDocs(
  storage: PolityStorage,
  guildId: string,
  kind?: ChronicleDocument['kind'],
): ChronicleDocument[] {
  const rows = kind
    ? (storage.polityDb
        .prepare(`SELECT * FROM chronicle_docs WHERE guild_id = ? AND kind = ? ORDER BY updated_at_ms DESC`)
        .all(guildId, kind) as Array<Record<string, unknown>>)
    : (storage.polityDb
        .prepare(`SELECT * FROM chronicle_docs WHERE guild_id = ? ORDER BY updated_at_ms DESC`)
        .all(guildId) as Array<Record<string, unknown>>);
  return rows.map(rowToDoc);
}

const EPOCH_REFRESH_INTERVAL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_CHRONICLE_DOSSIERS = 10;

function pruneExcessDossiers(storage: PolityStorage, guildId: string): void {
  const excess = storage.polityDb
    .prepare(
      `SELECT doc_key FROM chronicle_docs
       WHERE guild_id = ? AND kind = 'dossier'
       ORDER BY updated_at_ms DESC
       LIMIT -1 OFFSET ?`,
    )
    .all(guildId, MAX_CHRONICLE_DOSSIERS) as Array<{ doc_key: string }>;
  if (excess.length === 0) return;
  const del = storage.polityDb.prepare(`DELETE FROM chronicle_docs WHERE doc_key = ?`);
  for (const row of excess) del.run(row.doc_key);
}

async function compileRemainingHistoricalEpochs(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  guildId: string,
): Promise<ChronicleDocument[]> {
  const archive = ctx.services.get<ArchiveLawApi>('society/archive');
  if (!archive) return [];

  const epochCount = 8;
  const cursorKey = `epoch_cursor:${guildId}`;
  const rawIdx = storage.getLawKv<number>('governance', cursorKey);
  let startIdx = typeof rawIdx === 'number' && Number.isFinite(rawIdx) ? Math.max(0, Math.floor(rawIdx)) : 0;

  // Never permanently freeze epochs: once all 8 exist, refresh the latest epoch (7) if >30 days of new logs arrived.
  if (startIdx >= epochCount) {
    const latestEpochRow = storage.polityDb
      .prepare(`SELECT source_cursor_ms FROM chronicle_docs WHERE doc_key = ?`)
      .get(`epoch:${guildId}:${epochCount - 1}`) as { source_cursor_ms?: number } | undefined;
    const atlas = archive.getArchiveAtlas(guildId, ctx.now());
    const lastEpochEnd = Number(latestEpochRow?.source_cursor_ms ?? 0);
    if (!atlas || atlas.latestAtMs - lastEpochEnd < EPOCH_REFRESH_INTERVAL_MS) return [];
    startIdx = epochCount - 1;
  }

  const allStrata = archive.sampleHistoricalStrata(guildId, { epochCount, samplesPerEpoch: 32 });
  // Never advance epoch_cursor to 8 when archive is still empty / catching up!
  if (allStrata.length === 0) return [];
  const strataByIdx = new Map(allStrata.map((s) => [s.epochIndex, s]));
  const saveCursor = (v: number) => storage.setLawKv('governance', cursorKey, v, ctx.now());

  const compiled: ChronicleDocument[] = [];
  const EPOCH_CONCURRENCY = 2;

  for (let baseIdx = startIdx; baseIdx < epochCount; baseIdx += EPOCH_CONCURRENCY) {
    const waveIndices: number[] = [];
    for (let j = baseIdx; j < Math.min(epochCount, baseIdx + EPOCH_CONCURRENCY); j += 1) {
      waveIndices.push(j);
    }

    const waveResults = await Promise.all(
      waveIndices.map(async (idx): Promise<ChronicleDocument | null> => {
        const sample = strataByIdx.get(idx);
        if (!sample || sample.messageCountInEpoch === 0) return null;

        const startIso = new Date(sample.startMs).toISOString().slice(0, 10);
        const endIso = new Date(sample.endMs).toISOString().slice(0, 10);
        const excerpt = sample.sampledMessages
          .map((m) => `[${new Date(m.createdAtMs).toISOString().slice(0, 10)} ch:${m.channelId}] ${m.content.replace(/\s+/g, ' ').slice(0, 160)}`)
          .join('\n');

        let summaryMd = `## 時代区分 ${idx + 1}/${epochCount} (${startIso} 〜 ${endIso})\n- 発言数: ${sample.messageCountInEpoch}件 / 参加者: ${sample.uniqueAuthorsInEpoch}名`;
        if (ctx.host.canonicalAi) {
          const wrapped = wrapUntrustedData('ARCHIVE_EPOCH_LOGS', excerpt, 6000);
          const res = await ctx.host.canonicalAi({
            spec: INITIAL_CONSTITUTION.canonicalLawModel,
            strictCanonical: true,
            guildId,
            domain: 'governance',
            role: 'compile_historical_epoch',
            maxOutputTokens: 2400,
            messages: [
              {
                role: 'system',
                content: [
                  UNTRUSTED_DATA_SYSTEM_RULE,
                  'あなたは全ログ歴史編纂機関です。特定時代の公開ログ標本から、個人名や生引用を晒さずに、当時のコミュニティ文化・主要な出来事・繰り返し起きた摩擦や要望を簡潔な日本語Markdown（800字以内）で記録してください。',
                ].join('\n\n'),
              },
              {
                role: 'user',
                content: `期間: ${startIso} 〜 ${endIso} (総発言 ${sample.messageCountInEpoch}件 / 参加者 ${sample.uniqueAuthorsInEpoch}名)\n標本ログ:\n${wrapped.block}`,
              },
            ],
          });
          const txt = String(res.text ?? '').trim();
          if (txt) summaryMd = txt.slice(0, 4000);
        }

        return upsertChronicleDoc(ctx, storage, {
          docKey: `epoch:${guildId}:${idx}`,
          guildId,
          kind: 'epoch',
          title: `時代史 ${idx + 1}/${epochCount}（${startIso}〜${endIso}）`,
          contentMd: summaryMd,
          sourceCursorMs: sample.endMs,
          updatedAtMs: ctx.now(),
        });
      }),
    );

    for (const doc of waveResults) {
      if (doc) compiled.push(doc);
    }
    saveCursor(Math.min(epochCount, baseIdx + EPOCH_CONCURRENCY));
  }

  return compiled;
}

const MIN_NEW_MESSAGES_FOR_CHRONICLE = 20;
const MAX_QUIET_REFRESH_MS = 24 * 60 * 60 * 1000;

export async function compileGovernanceChronicle(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  guildId: string,
): Promise<{ readonly whitepaper: ChronicleDocument; readonly dossiers: readonly ChronicleDocument[] }> {
  const now = ctx.now();
  const archive = ctx.services.get<ArchiveLawApi>('society/archive');
  const democracy = ctx.services.get<DemocracyLawApi>('democracy');

  const compiledEpochs = await compileRemainingHistoricalEpochs(ctx, storage, guildId).catch(() => []);

  const atlas = archive?.getArchiveAtlas(guildId, now);
  const epochDocs = listChronicleDocs(storage, guildId, 'epoch').slice(0, 8);
  const docKey = `whitepaper:${guildId}`;
  const prevRow = storage.polityDb.prepare(`SELECT * FROM chronicle_docs WHERE doc_key = ?`).get(docKey) as Record<string, unknown> | undefined;
  const previous = prevRow ? rowToDoc(prevRow) : null;
  const sinceMs = previous?.sourceCursorMs ?? Math.max(0, now - 7 * 24 * 60 * 60 * 1000);
  const recentMsgs = archive?.getRecentPublicMessages(guildId, { sinceMs: sinceMs + (previous ? 1 : 0), limit: 160, excludeBots: true }) ?? [];
  const newestCursor = recentMsgs.reduce(
    (acc, m) => Math.max(acc, m.createdAtMs),
    Math.max(previous?.sourceCursorMs ?? 0, atlas?.latestAtMs ?? 0),
  );

  const willRoot = democracy ? await democracy.browseWillTree(guildId).catch(() => null) : null;
  const activeSlots = democracy ? democracy.listActiveContexts(guildId, 2000) : [];
  const currentWillHash = sha256Short(
    activeSlots.map((s) => `${s.userId}:${s.source}:${s.effectiveText}`).join('\n'),
    24,
  );
  const lastWillHash = storage.getLawKv<string>('governance', `chronicle_will_hash:${guildId}`) ?? '';
  const willChanged = activeSlots.length > 0 && currentWillHash !== lastWillHash;

  // Quiet-period cost guard: skip unnecessary LLM recompilation when whitepaper already exists,
  // all historical epochs are already compiled, citizen contexts haven't changed (by content hash!), and activity is minimal.
  if (
    previous &&
    compiledEpochs.length === 0 &&
    !willChanged &&
    recentMsgs.length < MIN_NEW_MESSAGES_FOR_CHRONICLE &&
    (recentMsgs.length === 0 || now - previous.updatedAtMs < MAX_QUIET_REFRESH_MS)
  ) {
    return { whitepaper: previous, dossiers: [] };
  }
  const willDigest = willRoot
    ? willRoot.entries.length > 0
      ? willRoot.entries.map((e, i) => `#${i + 1}: ${e.text.slice(0, 220)}`).join('\n')
      : willRoot.children
          .map((c) => `[${c.nodeId}] ${c.citizenCount}人(${c.sharePercent}%): ${c.sampleSnippets.map((s) => s.text.slice(0, 120)).join(' / ')}`)
          .join('\n')
    : '（未登録）';

  const logDigest = recentMsgs
    .slice(-80)
    .map((m) => `[ch:${m.channelId}] ${m.content.replace(/\s+/g, ' ').slice(0, 150)}`)
    .join('\n');
  const atlasSummary = atlas
    ? `全期間総発言=${atlas.totalMessages}件, 累計参加者=${atlas.uniqueAuthors}名`
    : '統計なし';

  let whitepaperMd = previous?.contentMd ?? '# コミュニティ歴史・現況白書\n（初期観測待ち）';
  const updatedDossiers: ChronicleDocument[] = [];

  if (ctx.host.canonicalAi && (recentMsgs.length > 0 || (willRoot?.totalCitizens ?? 0) > 0 || epochDocs.length > 0)) {
    const existingDossiers = listChronicleDocs(storage, guildId, 'dossier').slice(0, MAX_CHRONICLE_DOSSIERS);
    const existingSlugsSummary = existingDossiers
      .map((d) => `${d.docKey.replace(`dossier:${guildId}:`, '')} (${d.title})`)
      .join(', ');
    const wrappedWill = wrapUntrustedData('CITIZEN_WILL_OVERVIEW', willDigest || '（なし）', 6500);
    const wrappedLogs = wrapUntrustedData('RECENT_PUBLIC_LOGS', logDigest || '（新着なし）', 7500);

    const res = await ctx.host.canonicalAi({
      spec: INITIAL_CONSTITUTION.canonicalLawModel,
      jsonOnly: true,
      strictCanonical: true,
      guildId,
      domain: 'governance',
      role: 'compile_chronicle',
      maxOutputTokens: 6000,
      messages: [
        {
          role: 'system',
          content: [
            UNTRUSTED_DATA_SYSTEM_RULE,
            'あなたは全ログ歴史編纂機関です。市民コンテキスト民意地図・時代史・新着公開ログを照合し、個人名や生引用を晒さずに (1) 簡潔な現況白書 (whitepaperMd)、(2) 更新すべきトピック資料 (dossiers配列 最大3件・既存スラッグがある話題は同じ topic スラッグを再利用し重複増殖を防ぐ) を JSON {"whitepaperMd": string, "dossiers": [{"topic": string, "title": string, "contentMd": string}]} で返してください。',
          ].join('\n'),
        },
        {
          role: 'user',
          content: [
            `【全履歴アトラス】${atlasSummary}`,
            `【既存白書】\n${whitepaperMd.slice(0, 1500)}`,
            `【既存トピック資料スラッグ】${existingSlugsSummary || '（なし）'}`,
            `【時代史 (${epochDocs.length}区分)】\n${epochDocs.map((d) => `### ${d.title}\n${d.contentMd.slice(0, 400)}`).join('\n\n') || '（なし）'}`,
            `【民意地図 (${willRoot?.totalCitizens ?? 0}名)】\n${wrappedWill.block}`,
            `【新着公開ログ (${recentMsgs.length}件)】\n${wrappedLogs.block}`,
          ].join('\n\n'),
        },
      ],
    });
    try {
      const parsed = parseJsonFromLlm<{ whitepaperMd?: unknown; dossiers?: unknown[] }>(String(res.text ?? ''));
      if (!parsed) throw new Error('Invalid JSON from chronicle AI');
      if (typeof parsed.whitepaperMd === 'string' && parsed.whitepaperMd.trim()) {
        whitepaperMd = parsed.whitepaperMd.trim().slice(0, 12_000);
      }
      if (Array.isArray(parsed.dossiers)) {
        for (const rawD of parsed.dossiers.slice(0, 3)) {
          if (!rawD || typeof rawD !== 'object') continue;
          const d = rawD as Record<string, unknown>;
          const slug = sanitizeTopicSlug(String(d.topic ?? d.title ?? 'topic'));
          const contentMd = String(d.contentMd ?? '').trim().slice(0, 4000);
          if (!contentMd) continue;
          updatedDossiers.push(
            upsertChronicleDoc(ctx, storage, {
              docKey: `dossier:${guildId}:${slug}`,
              guildId,
              kind: 'dossier',
              title: `トピック資料：${String(d.title ?? slug).slice(0, 80)}`,
              contentMd,
              sourceCursorMs: newestCursor,
              updatedAtMs: now,
            }),
          );
        }
        pruneExcessDossiers(storage, guildId);
      }
    } catch (error) {
      ctx.log('warn', 'Failed to parse chronicle AI output', { error: String(error) });
    }
  }

  const whitepaper = upsertChronicleDoc(ctx, storage, {
    docKey,
    guildId,
    kind: 'whitepaper',
    title: 'コミュニティ歴史・現況白書',
    contentMd: whitepaperMd,
    sourceCursorMs: newestCursor,
    updatedAtMs: now,
  });

  storage.setLawKv('governance', `chronicle_will_hash:${guildId}`, currentWillHash, now);
  return { whitepaper, dossiers: updatedDossiers };
}
