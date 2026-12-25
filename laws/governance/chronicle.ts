import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';
import type { AiToolDefinition, LawExecutionContext } from '../../constitution/types.js';
import { UNTRUSTED_DATA_SYSTEM_RULE, wrapUntrustedData } from '../../host/physics/prompt-guard.js';
import { listPublicGitCommits, readPublicGitHeadInfo } from '../../host/physics/public-code.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import type { DemocracyLawApi } from '../democracy/api.js';
import { runAgentLoop } from '../shared/agent-loop.js';
import { getReadyDiscordClient } from '../shared/discord.js';
import { readPublicMessageContext } from '../shared/investigate-tools.js';
import {
  formatCaseStatusJa,
  formatProposalStatusJa,
  formatRuleNameJa,
  formatTierJa,
  parseJsonFromLlm,
  safeJsonParse,
  sha256Short,
} from '../shared/polity-utils.js';
import type { ArchiveLawApi, ArchivedPublicMessage } from '../society/archive/api.js';
import type { WebPortalSyncApi } from '../society/web-portal/api.js';
import type { ChronicleDocument } from './api.js';
import { listCitizenCourtPetitions } from './court-intake.js';

/**
 * Full-History Chronicle & Editorial Whitepaper Compiler (`laws/governance/chronicle.ts`).
 * - Compiles grounded, concrete, high-signal community overview reports from primary sources
 *   (ArchiveAtlas, real `#channel-name` activity, balanced 30d public logs, 8 historical epochs,
 *   equal-weight active citizen contexts, Git/legislative history, judicial rulings & police stats).
 * - Never recycles the previous whitepaper text into the next prompt (prevents recursive hedge degradation).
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

function resolveChannelNameMap(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  guildId: string,
): Map<string, string> {
  const names = new Map<string, string>();
  try {
    const archDb = storage.getArchiveDb(true);
    const rows = archDb
      .prepare(`SELECT channel_id, name FROM channels WHERE guild_id = ? AND name IS NOT NULL AND TRIM(name) != ''`)
      .all(guildId) as Array<{ channel_id: string; name: string }>;
    for (const r of rows) {
      names.set(String(r.channel_id), String(r.name).trim());
    }
  } catch {
    // Archive DB unavailable in minimal unit tests
  }
  const client = getReadyDiscordClient(ctx);
  const guild = client?.guilds?.cache?.get(guildId);
  if (guild?.channels?.cache) {
    for (const [id, ch] of guild.channels.cache) {
      if ('name' in ch && typeof ch.name === 'string' && ch.name.trim()) {
        names.set(String(id), ch.name.trim());
      }
    }
  }
  return names;
}

function channelLabel(names: ReadonlyMap<string, string>, channelId: string): string {
  const n = names.get(channelId);
  return n ? `#${n}` : `#ch-${channelId.slice(-4)}`;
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
const MAX_CHRONICLE_DOSSIERS = 6;
const V2_CLEANUP_KV_PREFIX = 'chronicle_v2_cleanup:';

function pruneExcessDossiers(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  guildId: string,
  keepOnlyKeys?: readonly string[],
): number {
  let keptKeys: string[];
  let deletedCount = 0;

  if (keepOnlyKeys && keepOnlyKeys.length > 0) {
    keptKeys = [...new Set(keepOnlyKeys.slice(0, MAX_CHRONICLE_DOSSIERS))];
    const keepSet = new Set(keptKeys);
    const existing = storage.polityDb
      .prepare(`SELECT doc_key FROM chronicle_docs WHERE guild_id = ? AND kind = 'dossier'`)
      .all(guildId) as Array<{ doc_key: string }>;
    const del = storage.polityDb.prepare(`DELETE FROM chronicle_docs WHERE doc_key = ?`);
    for (const row of existing) {
      if (!keepSet.has(row.doc_key)) {
        del.run(row.doc_key);
        deletedCount += 1;
      }
    }
  } else {
    const allDossiers = storage.polityDb
      .prepare(
        `SELECT doc_key FROM chronicle_docs
         WHERE guild_id = ? AND kind = 'dossier'
         ORDER BY updated_at_ms DESC`,
      )
      .all(guildId) as Array<{ doc_key: string }>;
    keptKeys = allDossiers.slice(0, MAX_CHRONICLE_DOSSIERS).map((r) => r.doc_key);
    const excess = allDossiers.slice(MAX_CHRONICLE_DOSSIERS);
    const del = storage.polityDb.prepare(`DELETE FROM chronicle_docs WHERE doc_key = ?`);
    for (const row of excess) {
      del.run(row.doc_key);
      deletedCount += 1;
    }
  }

  const portal = ctx.services.get<WebPortalSyncApi>('society/web-portal');
  if (portal?.isConfigured() && typeof portal.pruneChronicles === 'function' && keptKeys.length > 0) {
    void portal.pruneChronicles({ guildId, kind: 'dossier', keepDocKeys: keptKeys }).catch(() => {});
  }
  return deletedCount;
}

/**
 * One-time cleanup & historical epoch upgrade for live guilds migrating from legacy v1 chronicles:
 * - Prunes all stale pre-v2 dossiers from both local SQLite and Cloudflare D1 (keeping only the latest 3 curated v2 dossiers).
 * - Recompiles the 8 historical epochs with the upgraded concrete primary-data editorial prompt.
 */
export async function upgradeLegacyChronicleArtifacts(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  guildId: string,
): Promise<{ readonly prunedLocal: number; readonly keptDossiers: number; readonly recompiledEpochs: number }> {
  const freshDossiers = storage.polityDb
    .prepare(
      `SELECT doc_key FROM chronicle_docs
       WHERE guild_id = ? AND kind = 'dossier'
       ORDER BY updated_at_ms DESC LIMIT 3`,
    )
    .all(guildId) as Array<{ doc_key: string }>;
  const keepKeys = freshDossiers.map((r) => r.doc_key);
  const prunedLocal = keepKeys.length > 0 ? pruneExcessDossiers(ctx, storage, guildId, keepKeys) : 0;

  const channelNames = resolveChannelNameMap(ctx, storage, guildId);
  const recompiled = await compileRemainingHistoricalEpochs(ctx, storage, guildId, channelNames, true).catch(() => []);
  storage.setLawKv('governance', `${V2_CLEANUP_KV_PREFIX}${guildId}`, true, ctx.now());
  return {
    prunedLocal,
    keptDossiers: keepKeys.length,
    recompiledEpochs: recompiled.length,
  };
}

async function compileRemainingHistoricalEpochs(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  guildId: string,
  channelNames: ReadonlyMap<string, string>,
  forceAll = false,
): Promise<ChronicleDocument[]> {
  const archive = ctx.services.get<ArchiveLawApi>('society/archive');
  if (!archive) return [];

  const epochCount = 8;
  const cursorKey = `epoch_cursor:${guildId}`;
  const rawIdx = storage.getLawKv<number>('governance', cursorKey);
  let startIdx = forceAll ? 0 : typeof rawIdx === 'number' && Number.isFinite(rawIdx) ? Math.max(0, Math.floor(rawIdx)) : 0;

  if (!forceAll && startIdx >= epochCount) {
    const latestEpochRow = storage.polityDb
      .prepare(`SELECT source_cursor_ms FROM chronicle_docs WHERE doc_key = ?`)
      .get(`epoch:${guildId}:${epochCount - 1}`) as { source_cursor_ms?: number } | undefined;
    const atlas = archive.getArchiveAtlas(guildId, ctx.now());
    const lastEpochEnd = Number(latestEpochRow?.source_cursor_ms ?? 0);
    if (!atlas || atlas.latestAtMs - lastEpochEnd < EPOCH_REFRESH_INTERVAL_MS) return [];
    startIdx = epochCount - 1;
  }

  const allStrata = archive.sampleHistoricalStrata(guildId, { epochCount, samplesPerEpoch: 48 });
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
          .map(
            (m) =>
              `[${new Date(m.createdAtMs).toISOString().slice(0, 10)} ${channelLabel(channelNames, m.channelId)}] ${m.content.replace(/\s+/g, ' ').slice(0, 190)}`,
          )
          .join('\n');

        let summaryMd = `## 時代区分 ${idx + 1}/${epochCount} (${startIso} 〜 ${endIso})\n- 発言数: ${sample.messageCountInEpoch}件 / 参加者: ${sample.uniqueAuthorsInEpoch}名`;
        if (ctx.host.canonicalAi) {
          const wrapped = wrapUntrustedData('ARCHIVE_EPOCH_LOGS', excerpt, 9000);
          const res = await ctx.host.canonicalAi({
            spec: INITIAL_CONSTITUTION.canonicalLawModel,
            strictCanonical: true,
            guildId,
            domain: 'governance',
            role: 'compile_historical_epoch',
            maxOutputTokens: 3200,
            messages: [
              {
                role: 'system',
                content: [
                  UNTRUSTED_DATA_SYSTEM_RULE,
                  '対象期間の公開ログ標本から、この時代の空気感・主な話題・出来事が分かる短い日本語 Markdown メモ（400〜800字）を書いてください。',
                  '構成: 主な話題とよく動いたチャンネル、印象的な出来事や議論、あれば課題。材料が少ない場合は短くて構いません（水増し禁止）。',
                  '厳守事項: 個人名・生の発言引用・メタ予防線（「断片的な標本のため〜」等）・官僚語（「〜が示唆される」「〜が求められる」「健全な発展」等）は一切書かないこと。',
                ].join('\n\n'),
              },
              {
                role: 'user',
                content: `期間: ${startIso} 〜 ${endIso}（総発言 ${sample.messageCountInEpoch.toLocaleString('en-US')}件 / 参加者 ${sample.uniqueAuthorsInEpoch.toLocaleString('en-US')}名）\n標本ログ:\n${wrapped.block}`,
              },
            ],
          });
          const txt = String(res.text ?? '').trim();
          if (txt) summaryMd = txt.slice(0, 4500);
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

function selectBalancedRecentSample(
  messages: readonly ArchivedPublicMessage[],
  maxTotal = 120,
): ArchivedPublicMessage[] {
  if (messages.length <= maxTotal) return [...messages];
  // Prioritize substantive (>20 chars) messages spread evenly across channels and time
  const substantive = messages.filter((m) => m.content.trim().length >= 20);
  const pool = substantive.length >= Math.min(40, maxTotal) ? substantive : messages;
  if (pool.length <= maxTotal) return [...pool];
  const step = pool.length / maxTotal;
  const picked: ArchivedPublicMessage[] = [];
  for (let i = 0; i < maxTotal; i += 1) {
    const m = pool[Math.min(pool.length - 1, Math.floor(i * step))];
    if (m) picked.push(m);
  }
  return picked;
}

function buildGovernanceAndJudicialBrief(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  guildId: string,
): string {
  const sections: string[] = [];

  // 1. Live Git Repository State
  if (ctx.host.repoDir) {
    const head = readPublicGitHeadInfo(ctx.host.repoDir);
    const commits = listPublicGitCommits(ctx.host.repoDir, { limit: 8 });
    sections.push(
      [
        `### 稼働リポジトリ（Git）`,
        `- ブランチ: ${head.branch} / バージョン: ${head.tag ?? 'untagged'} / HEAD: ${head.shortCommit}（公開履歴 ${head.commitCount} コミット）`,
        ...(commits.length > 0
          ? commits.map(
              (c) =>
                `- ${c.sha.slice(0, 7)}${c.tagName ? ` (${c.tagName})` : ''}: ${c.subject}（+${c.additions}/-${c.deletions}・${c.files.length}件・${new Date(c.committedAtMs).toISOString().slice(0, 10)}）`,
            )
          : []),
      ].join('\n'),
    );
  }

  // 2. Legislative Proposals History
  try {
    const props = storage.polityDb
      .prepare(
        `SELECT proposal_id, tier, status, title, summary, court_approved, social_score_json, created_at_ms
         FROM proposals WHERE guild_id = ? ORDER BY created_at_ms DESC LIMIT 15`,
      )
      .all(guildId) as Array<Record<string, unknown>>;
    if (props.length > 0) {
      sections.push(
        [
          `### 議会・法改正の推移（直近 ${props.length} 件）`,
          ...props.map((p) => {
            const sc = safeJsonParse<{ approvalRatePct?: number; supportCount?: number; opposeCount?: number }>(
              String(p.social_score_json || '{}'),
              {},
            );
            const voteText =
              typeof sc.approvalRatePct === 'number'
                ? `賛成率 ${sc.approvalRatePct}% (${sc.supportCount ?? 0}/${sc.opposeCount ?? 0})`
                : '開票前';
            const dt = new Date(Number(p.created_at_ms ?? 0)).toISOString().slice(0, 10);
            return `- [${dt}] **${String(p.title)}**（${formatTierJa(String(p.tier))} / ${formatProposalStatusJa(String(p.status), String(p.tier))} / ${voteText}）: ${String(p.summary ?? '').replace(/\s+/g, ' ').slice(0, 140)}`;
          }),
        ].join('\n'),
      );
    }
  } catch {
    // Non-fatal in minimal test DB
  }

  // 3. Citizen Constitutional Petitions
  const petitions = listCitizenCourtPetitions(storage, guildId).slice(0, 10);
  if (petitions.length > 0) {
    sections.push(
      [
        `### 市民からの違憲審査申立て（${petitions.length} 件）`,
        ...petitions.map(
          (p) =>
            `- **${p.subject}** → 判決: ${p.tagName}${p.remediationPending ? '（議会で是正待ち）' : ''} — ${p.rulingSummary.slice(0, 120)}`,
        ),
      ].join('\n'),
    );
  }

  // 4. Anonymized Police Enforcement Stats
  try {
    const caseStats = storage.polityDb
      .prepare(`SELECT rule_id, status, COUNT(*) AS cnt FROM law_cases WHERE guild_id = ? GROUP BY rule_id, status ORDER BY cnt DESC`)
      .all(guildId) as Array<{ rule_id: string; status: string; cnt: number }>;
    if (caseStats.length > 0) {
      sections.push(
        [
          `### 警察・再審の執行統計（匿名集計）`,
          ...caseStats.map((r) => `- ${formatRuleNameJa(r.rule_id)} / ${formatCaseStatusJa(r.status)}: ${r.cnt}件`),
        ].join('\n'),
      );
    }
  } catch {
    // Non-fatal
  }

  return sections.join('\n\n') || '（まだ立法・執行履歴はありません）';
}

const MIN_NEW_MESSAGES_FOR_CHRONICLE = 20;
const MAX_QUIET_REFRESH_MS = 24 * 60 * 60 * 1000;
const EDITORIAL_V2_KV_PREFIX = 'chronicle_editorial_v2:';

export async function compileGovernanceChronicle(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  guildId: string,
  options: { readonly force?: boolean; readonly recompileEpochs?: boolean } = {},
): Promise<{ readonly whitepaper: ChronicleDocument; readonly dossiers: readonly ChronicleDocument[] }> {
  const now = ctx.now();
  const archive = ctx.services.get<ArchiveLawApi>('society/archive');
  const democracy = ctx.services.get<DemocracyLawApi>('democracy');
  const channelNames = resolveChannelNameMap(ctx, storage, guildId);

  const compiledEpochs = await compileRemainingHistoricalEpochs(
    ctx,
    storage,
    guildId,
    channelNames,
    Boolean(options.recompileEpochs),
  ).catch(() => []);

  const atlas = archive?.getArchiveAtlas(guildId, now);
  const epochDocs = listChronicleDocs(storage, guildId, 'epoch')
    .sort((a, b) => a.docKey.localeCompare(b.docKey))
    .slice(0, 8);
  const docKey = `whitepaper:${guildId}`;
  const prevRow = storage.polityDb.prepare(`SELECT * FROM chronicle_docs WHERE doc_key = ?`).get(docKey) as Record<string, unknown> | undefined;
  const previous = prevRow ? rowToDoc(prevRow) : null;
  const sinceMs = previous?.sourceCursorMs ?? Math.max(0, now - 7 * 24 * 60 * 60 * 1000);
  const newSincePrev = archive?.getRecentPublicMessages(guildId, { sinceMs: sinceMs + (previous ? 1 : 0), limit: 200, excludeBots: true }) ?? [];
  const newestCursor = newSincePrev.reduce(
    (acc, m) => Math.max(acc, m.createdAtMs),
    Math.max(previous?.sourceCursorMs ?? 0, atlas?.latestAtMs ?? 0),
  );

  const willRoot = democracy ? await democracy.browseWillTree(guildId).catch(() => null) : null;
  const activeSlots = democracy ? democracy.listActiveContexts(guildId, 2000) : [];
  const currentWillHash = sha256Short(
    activeSlots.map((s) => `${s.userId}:${s.effectiveText}`).join('\n'),
    24,
  );
  const lastWillHash = storage.getLawKv<string>('governance', `chronicle_will_hash:${guildId}`) ?? '';
  const willChanged = activeSlots.length > 0 && currentWillHash !== lastWillHash;
  const editorialUpgraded = storage.getLawKv<boolean>('governance', `${EDITORIAL_V2_KV_PREFIX}${guildId}`) === true;

  // Quiet-period cost guard: skip unnecessary LLM recompilation once editorial v2 exists,
  // epochs are caught up, citizen contexts haven't changed, and activity is minimal.
  if (
    !options.force &&
    previous &&
    editorialUpgraded &&
    compiledEpochs.length === 0 &&
    !willChanged &&
    newSincePrev.length < MIN_NEW_MESSAGES_FOR_CHRONICLE &&
    (newSincePrev.length === 0 || now - previous.updatedAtMs < MAX_QUIET_REFRESH_MS)
  ) {
    return { whitepaper: previous, dossiers: [] };
  }

  // Always pull a substantive recent 30-day sample (NOT just the few messages since last cycle!)
  const thirtyDaysAgo = Math.max(0, now - 30 * 24 * 60 * 60 * 1000);
  const recent30dRaw = archive?.getRecentPublicMessages(guildId, { sinceMs: thirtyDaysAgo, limit: 400, excludeBots: true }) ?? [];
  const balancedRecent = selectBalancedRecentSample(recent30dRaw.length > 0 ? recent30dRaw : newSincePrev, 110);

  // Build rich equal-weight citizen will digest (cluster overview + representative full texts)
  const clusterLines = willRoot?.children?.length
    ? willRoot.children.map(
        (c) =>
          `- クラスタ [${c.nodeId}] (${c.citizenCount}名 / ${c.sharePercent}%): ${c.sampleSnippets.map((s) => s.text.replace(/\s+/g, ' ').slice(0, 180)).join(' ／ ')}`,
      )
    : [];
  const sampledContexts: string[] = [];
  if (activeSlots.length > 0) {
    const stride = Math.max(1, Math.floor(activeSlots.length / 28));
    for (let i = 0; i < activeSlots.length && sampledContexts.length < 28; i += stride) {
      const slot = activeSlots[i]!;
      const txt = slot.effectiveText.replace(/\s+/g, ' ').trim();
      if (txt) sampledContexts.push(`- 市民#${sampledContexts.length + 1}: ${txt.slice(0, 320)}`);
    }
  } else if (willRoot?.entries?.length) {
    for (const [idx, e] of willRoot.entries.slice(0, 28).entries()) {
      sampledContexts.push(`- 市民#${idx + 1}: ${e.text.replace(/\s+/g, ' ').slice(0, 320)}`);
    }
  }
  const willDigest = [
    ...(clusterLines.length > 0 ? ['【話題クラスタ構成】', ...clusterLines, ''] : []),
    ...(sampledContexts.length > 0 ? [`【アクティブ市民の要望・価値観標本（全 ${activeSlots.length || willRoot?.totalCitizens || sampledContexts.length} 名から抽出・全員等しく1人1票）】`, ...sampledContexts] : []),
  ].join('\n');

  const logDigest = balancedRecent
    .map(
      (m) =>
        `[${new Date(m.createdAtMs).toISOString().slice(0, 10)} ${channelLabel(channelNames, m.channelId)}] ${m.content.replace(/\s+/g, ' ').slice(0, 170)}`,
    )
    .join('\n');

  const topAllLines = (atlas?.topChannelsAllTime ?? [])
    .slice(0, 12)
    .map((c) => `  - ${channelLabel(channelNames, c.channelId)}: ${c.messageCount.toLocaleString('en-US')}件（${c.uniqueAuthors.toLocaleString('en-US')}名）`);
  const top30dLines = (atlas?.topChannelsLast30d ?? [])
    .slice(0, 12)
    .map((c) => `  - ${channelLabel(channelNames, c.channelId)}: ${c.messageCount.toLocaleString('en-US')}件（${c.uniqueAuthors.toLocaleString('en-US')}名）`);
  const total30dMsgs = (atlas?.topChannelsLast30d ?? []).reduce((sum, c) => sum + c.messageCount, 0);

  const atlasSummary = atlas
    ? [
        `- 記録期間: ${atlas.earliestAtMs > 0 ? new Date(atlas.earliestAtMs).toISOString().slice(0, 10) : '—'} 〜 ${atlas.latestAtMs > 0 ? new Date(atlas.latestAtMs).toISOString().slice(0, 10) : '—'}`,
        `- 全期間累計: 総発言 ${atlas.totalMessages.toLocaleString('en-US')}件 / 累計参加者 ${atlas.uniqueAuthors.toLocaleString('en-US')}名`,
        `- 直近30日の上位チャンネル合計: ${total30dMsgs.toLocaleString('en-US')}件 / 前回更新以降の新着: ${newSincePrev.length}件`,
        `- 現在のコンテキスト民主主義 採決対象アクティブ市民: ${activeSlots.length || willRoot?.totalCitizens || 0}名`,
        ...(top30dLines.length > 0 ? ['- 直近30日に活発な公開チャンネル:', ...top30dLines] : []),
        ...(topAllLines.length > 0 ? ['- 全期間で発言が多い公開チャンネル:', ...topAllLines] : []),
      ].join('\n')
    : `採決対象アクティブ市民: ${activeSlots.length || willRoot?.totalCitizens || 0}名`;

  const govBrief = buildGovernanceAndJudicialBrief(ctx, storage, guildId);

  let whitepaperMd = previous?.contentMd ?? '# コミュニティ歴史・現況白書\n（初期観測待ち）';
  const updatedDossiers: ChronicleDocument[] = [];

  if (typeof ctx.host.canonicalAi === 'function' && (balancedRecent.length > 0 || activeSlots.length > 0 || (willRoot?.totalCitizens ?? 0) > 0 || epochDocs.length > 0)) {
    const existingDossiers = listChronicleDocs(storage, guildId, 'dossier').slice(0, MAX_CHRONICLE_DOSSIERS);
    const existingSlugsSummary = existingDossiers
      .map((d) => `${d.docKey.replace(`dossier:${guildId}:`, '')} (${d.title})`)
      .join(', ');
    const wrappedWill = wrapUntrustedData('CITIZEN_WILL_OVERVIEW', willDigest || '（なし）', 10_000);
    const wrappedLogs = wrapUntrustedData('RECENT_30D_PUBLIC_LOGS', logDigest || '（ログなし）', 10_000);

    const chronicleTools: readonly AiToolDefinition[] = [
      {
        type: 'function',
        function: {
          name: 'read_channel_messages',
          description: '注目した公開チャンネル（#名前 または channelId）の直近発言を掘り下げて読む。',
          parameters: {
            type: 'object',
            properties: { channel: { type: 'string' }, limit: { type: 'integer' } },
            required: ['channel'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'search_archive',
          description: '公開ログアーカイブをキーワード検索して、気になる話題や出来事を裏取りする。',
          parameters: {
            type: 'object',
            properties: { query: { type: 'string' }, limit: { type: 'integer' } },
            required: ['query'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'browse_will_tree',
          description: 'アクティブ市民コンテキスト {C(u)} の話題クラスタ木をズームして読む。',
          parameters: { type: 'object', properties: { nodeId: { type: 'string' } } },
        },
      },
      {
        type: 'function',
        function: {
          name: 'search_will',
          description: '特定の話題に関する市民コンテキスト {C(u)} を検索して多様な視点を拾う。',
          parameters: {
            type: 'object',
            properties: { query: { type: 'string' }, limit: { type: 'integer' } },
            required: ['query'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'read_epoch',
          description: '指定した時代史（0..7）の全文を読む。',
          parameters: {
            type: 'object',
            properties: { index: { type: 'integer' } },
            required: ['index'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'publish_whitepaper',
          description: '十分な一次データ調査のうえで、完成した現況白書とトピック資料（最大3件）を公開保存する。',
          parameters: {
            type: 'object',
            properties: {
              whitepaperMd: { type: 'string' },
              dossiers: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    topic: { type: 'string' },
                    title: { type: 'string' },
                    contentMd: { type: 'string' },
                  },
                  required: ['topic', 'title', 'contentMd'],
                },
              },
            },
            required: ['whitepaperMd'],
          },
        },
      },
    ];

    const resolveChannelIdByInput = (raw: string): string | null => {
      const clean = raw.trim().replace(/^#/, '');
      if (!clean) return null;
      if (channelNames.has(clean)) return clean;
      const lower = clean.toLowerCase();
      for (const [id, name] of channelNames.entries()) {
        if (name.toLowerCase() === lower) return id;
      }
      return clean;
    };

    try {
      type ChronicleOutput = { whitepaperMd?: unknown; dossiers?: unknown[] };
      const outcome = await runAgentLoop<ChronicleOutput>({
        ctx,
        guildId,
        domain: 'governance',
        role: 'compile_chronicle',
        tools: chronicleTools,
        maxTurns: 12,
        maxOutputTokens: 9000,
        maxToolOutputChars: 8000,
        systemPrompt: [
          UNTRUSTED_DATA_SYSTEM_RULE,
          'あなたは Sakana コミュニティの空気と動きを短く正確に伝える編集者です。初めて訪れた人や議会が、このサーバーの雰囲気・話題・メンバーの傾向・ルール運用の実態を素早くつかめる日本語 Markdown の「現況白書」を書いてください。',
          '調査の進め方: 初期データに加えて気になるチャンネル・話題・時代史・マイ方針があれば、`read_channel_messages` / `search_archive` / `browse_will_tree` / `search_will` / `read_epoch` で一次データを裏取りしてから `publish_whitepaper` を呼ぶこと。',
          '',
          '【whitepaperMd の書き方】',
          '- 分量目安: 1,500〜2,800字。動きが少ない項目は短く書くか省き、無理な水増しをしないこと。',
          '- 見出し（番号なし、該当が薄い節は省略可）:',
          '  - `## いまの雰囲気とよく動くチャンネル`（規模感と `#チャンネル名` ごとの役割・ノリ）',
          '  - `## 最近の話題とこれまでの流れ`（時代史から現在までの具体的なカルチャー・技術・創作・雑談）',
          '  - `## メンバーの傾向と分かれやすい論点`（1人1票のマイ方針から見える共通点・好まれる自由・嫌われる振る舞い・意見が割れる点）',
          '  - `## ルール・議会・裁判の動き`（成立・否決された改正、ルール運用や申立ての実態）',
          '  - `## これから話題になりそうな点`（一次データから見える具体的な論点）',
          '',
          '【dossiers の書き方】',
          '- 掘り下げる価値の高い主要テーマを最大 3 件選び、各 500〜900 字の具体的なトピック資料として出力する（既存スラッグがある話題は再利用して更新）。',
          '',
          '【厳禁事項（AI slop・官僚作文・予防線の排除）】',
          '- 次のAI定型・官僚表現は禁止：「〜の現在地」「〜が示唆される」「〜が求められる」「健全な発展」「バランスの取れた」「総意」「制度の成熟度」「断定しない」「一般化できない」「断片的な標本に過ぎない」「本人確認済みではない」。',
          '- 個人の Discord ユーザー名・ユーザーID・生の発言引用は載せないこと（`#チャンネル名` や具体的な話題名は記載してよい）。',
        ].join('\n'),
        userPrompt: [
          `【サーバー活動アトラス・統計】\n${atlasSummary}`,
          `【議会・Git・裁判・警察の実績】\n${govBrief}`,
          `【既存トピック資料スラッグ】${existingSlugsSummary || '（なし）'}`,
          `【時代史 (${epochDocs.length}区分・抜粋、全文は read_epoch で参照可)】\n${epochDocs.map((d) => `### ${d.title}\n${d.contentMd.slice(0, 800)}`).join('\n\n') || '（なし）'}`,
          `【市民コンテキスト民意 (${activeSlots.length || willRoot?.totalCitizens || 0}名)】\n${wrappedWill.block}`,
          `【直近30日の公開ログ標本 (${balancedRecent.length}件)】\n${wrappedLogs.block}`,
        ].join('\n\n'),
        executeTool: async (name, args) => {
          switch (name) {
            case 'read_channel_messages': {
              const chId = resolveChannelIdByInput(String(args.channel ?? ''));
              const msgs = readPublicMessageContext(ctx, guildId, {
                channelId: chId,
                windowMinutes: 30 * 24 * 60,
                limit: typeof args.limit === 'number' ? args.limit : 25,
              });
              return {
                output: wrapUntrustedData(
                  'CHANNEL_MESSAGES',
                  JSON.stringify(
                    msgs.map((m) => ({
                      channel: channelLabel(channelNames, m.channelId),
                      date: m.createdAt.slice(0, 10),
                      content: m.content.slice(0, 220),
                    })),
                  ),
                  6000,
                ).block,
              };
            }
            case 'search_archive': {
              const hits = archive
                ? archive.searchPublicMessages(guildId, String(args.query ?? ''), Math.min(25, typeof args.limit === 'number' ? args.limit : 15))
                : [];
              return {
                output: wrapUntrustedData(
                  'ARCHIVE_SEARCH',
                  JSON.stringify(
                    hits.map((m) => ({
                      channel: channelLabel(channelNames, m.channelId),
                      date: new Date(m.createdAtMs).toISOString().slice(0, 10),
                      content: m.content.replace(/\s+/g, ' ').slice(0, 220),
                    })),
                  ),
                  6000,
                ).block,
              };
            }
            case 'browse_will_tree':
              return {
                output: wrapUntrustedData(
                  'WILL_TREE',
                  JSON.stringify(
                    democracy
                      ? await democracy.browseWillTree(guildId, typeof args.nodeId === 'string' ? args.nodeId : undefined)
                      : { totalCitizens: 0, children: [], entries: [] },
                  ),
                  6000,
                ).block,
              };
            case 'search_will': {
              const hits = democracy
                ? await democracy.searchWill(guildId, String(args.query ?? ''), Math.min(25, typeof args.limit === 'number' ? args.limit : 15))
                : [];
              return {
                output: wrapUntrustedData(
                  'WILL_SEARCH',
                  JSON.stringify(hits.map((h, i) => ({ citizen: `#${i + 1}`, text: h.text.slice(0, 320) }))),
                  6000,
                ).block,
              };
            }
            case 'read_epoch': {
              const idx = Number(args.index);
              const found = epochDocs.find((d) => d.docKey === `epoch:${guildId}:${idx}`);
              return { output: found ? { title: found.title, contentMd: found.contentMd } : { ok: false, error: '指定の時代史が見つかりません' } };
            }
            case 'publish_whitepaper':
              return {
                output: { ok: true, published: true },
                done: true,
                result: { whitepaperMd: args.whitepaperMd, dossiers: Array.isArray(args.dossiers) ? args.dossiers : [] },
              };
            default:
              return { output: { ok: false, error: `Unknown tool: ${name}` } };
          }
        },
        onNoToolCalls: (text) => parseJsonFromLlm<ChronicleOutput>(text) ?? undefined,
      });

      const parsed = outcome.result;
      if (!parsed) throw new Error('Invalid output from chronicle agent');
      if (typeof parsed.whitepaperMd === 'string' && parsed.whitepaperMd.trim()) {
        whitepaperMd = parsed.whitepaperMd.trim().slice(0, 16_000);
      }
      if (Array.isArray(parsed.dossiers)) {
        for (const rawD of parsed.dossiers.slice(0, 3)) {
          if (!rawD || typeof rawD !== 'object') continue;
          const d = rawD as Record<string, unknown>;
          const slug = sanitizeTopicSlug(String(d.topic ?? d.title ?? 'topic'));
          const contentMd = String(d.contentMd ?? '').trim().slice(0, 5000);
          if (!contentMd) continue;
          updatedDossiers.push(
            upsertChronicleDoc(ctx, storage, {
              docKey: `dossier:${guildId}:${slug}`,
              guildId,
              kind: 'dossier',
              title: String(d.title ?? slug).replace(/^トピック資料[：:]\s*/, '').slice(0, 80),
              contentMd,
              sourceCursorMs: newestCursor,
              updatedAtMs: now,
            }),
          );
        }
        pruneExcessDossiers(
          ctx,
          storage,
          guildId,
          !editorialUpgraded && updatedDossiers.length > 0 ? updatedDossiers.map((d) => d.docKey) : undefined,
        );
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
  storage.setLawKv('governance', `${EDITORIAL_V2_KV_PREFIX}${guildId}`, true, now);
  return { whitepaper, dossiers: updatedDossiers };
}
