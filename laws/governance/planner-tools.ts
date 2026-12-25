import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { Guild } from 'discord.js';
import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';
import type { AiToolDefinition, LawExecutionContext } from '../../constitution/types.js';
import { detectPromptInjection, wrapUntrustedData } from '../../host/physics/prompt-guard.js';
import { listAllowedPublicLawFiles } from '../../host/physics/public-code.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import type { DemocracyLawApi } from '../democracy/api.js';
import type { PoliceLawApi } from '../police/api.js';
import { isPrivilegedRole, isPublicTextChannel } from '../shared/discord.js';
import { quarantineReadUntrustedItems } from '../shared/quarantine-reader.js';
import type { ArchiveLawApi } from '../society/archive/api.js';
import type { AmendmentPlan, GovernanceActionRecord } from './api.js';
import { observerRoleIdFor } from './brake.js';
import {
  closePublicDeliberationThread,
  listPublicDeliberations,
  openPublicDeliberationThread,
  readPublicDeliberationMessages,
} from './channels.js';
import { listChronicleDocs } from './chronicle.js';
import { listCitizenCourtPetitions, markCourtPetitionRemediated } from './court-intake.js';

/**
 * Governance Planner Tool Definitions & Execution Handlers (`laws/governance/planner-tools.ts`).
 * Keeps `planner.ts` focused purely on the Step 2 legislative survey & planning loop.
 */

export const PLANNER_TOOLS: readonly AiToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'inspect_state',
      description: 'サーバー全体の現況（公開チャンネル・一般ロール・民意地図・警察実績・進行中の議会議論・未是正の違憲判決・直近の改正案・公開コード一覧）を一括取得する。',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'browse_will_tree',
      description: '民意トピック木を俯瞰・ズームし、市民コンテキスト {C(u)} の話題分布を読む。',
      parameters: { type: 'object', properties: { nodeId: { type: 'string' } } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_will',
      description: '任意の話題で市民の生のコンテキスト C(u) 全文を検索する。',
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
      name: 'slice_will',
      description: '検索ヒットが20人超のときのみ立場別に集計する（20人以下なら生C(u)をそのまま返却、1サイクル上限あり）。',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string' }, categories: { type: 'array', items: { type: 'string' } } },
        required: ['query', 'categories'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_channel_messages',
      description: '公開チャンネルの直近メッセージを読む（非公開チャンネルは読取不可）。',
      parameters: {
        type: 'object',
        properties: { channelId: { type: 'string' }, limit: { type: 'integer' } },
        required: ['channelId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_archive',
      description: '公開ログアーカイブをキーワード検索する。',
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
      name: 'analyze_archive_pattern',
      description: '直近の公開ログにキーワードまたは正規表現を当て、実際のヒット数・人数・誤爆サンプルを実測する。',
      parameters: {
        type: 'object',
        properties: { pattern: { type: 'string' }, isRegex: { type: 'boolean' }, days: { type: 'integer' } },
        required: ['pattern'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_code',
      description: '改正可能なリポジトリコード（constitution/**, laws/**, worker/src/polity/**, tests/**）を読む（host/**・config.ts・秘密設定は不可）。',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, startLine: { type: 'integer' }, endLine: { type: 'integer' } },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_repo_files',
      description: '改正可能領域（constitution, laws, worker/src/polity, tests）のファイル一覧を取得する。',
      parameters: { type: 'object', properties: { dir: { type: 'string' } } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'open_public_deliberation',
      description: 'いきなり法改正コードを書く前に、#議会 フォーラムへ公開議論スレッド（議論中）を立てて市民の意見を募る。賛否が割れやすい大きな制度変更・新規規制・憲法改正・具体仕様の詰めに議論が有益な論点で使用する。',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          topicSummary: { type: 'string' },
          questionsForCitizens: { type: 'array', items: { type: 'string' } },
          targetPaths: { type: 'array', items: { type: 'string' } },
          durationHours: { type: 'integer' },
        },
        required: ['title', 'topicSummary', 'questionsForCitizens'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_deliberation_thread',
      description: '#議会 フォーラムの公開議論スレッドまたは進行中の改正案スレッドに投稿された市民の意見を読む。',
      parameters: {
        type: 'object',
        properties: { threadId: { type: 'string' }, limit: { type: 'integer' } },
        required: ['threadId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'close_public_deliberation',
      description: '公開議論の結果、今回の法改正を見送る場合に #議会 議論スレッドへ理由を明記して閉じる。法案化へ進む場合は閉じずに queue_amendment(deliberationId) を使う。',
      parameters: {
        type: 'object',
        properties: { deliberationId: { type: 'string' }, closingSummary: { type: 'string' } },
        required: ['deliberationId', 'closingSummary'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'queue_amendment',
      description: '今回のループで実行すべきコード改正を登録する。対象は constitution/**・laws/**・worker/src/polity/**・tests/**（最大15件）。先行する #議会 公開議論から法案化する場合は deliberationId、#裁判所 の違憲判決を是正する場合は petitionId を指定する。',
      parameters: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['build', 'coordinate', 'protect', 'repeal'] },
          title: { type: 'string' },
          problemStatement: { type: 'string' },
          evidenceSummary: { type: 'string' },
          targetPaths: { type: 'array', items: { type: 'string' } },
          deliberationId: { type: 'string' },
          petitionId: { type: 'string' },
        },
        required: ['kind', 'title', 'problemStatement', 'evidenceSummary', 'targetPaths'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'finish_cycle',
      description: '今回の審議の調査・改正登録を完了し、簡潔な要約を返す。',
      parameters: {
        type: 'object',
        properties: {
          summary: { type: 'string' },
        },
        required: ['summary'],
      },
    },
  },
];

const AMENDABLE_PREFIXES = ['constitution/', 'laws/', 'worker/src/polity/', 'tests/'] as const;
const FORBIDDEN_PLANNER_PATHS = ['config.ts', 'host/', '.git/', '.env', 'worker/wrangler.jsonc', 'worker/.dev.vars', 'credentials/'] as const;

export function isAmendableRepoPath(rel: string): boolean {
  const clean = String(rel ?? '').trim().replace(/^\/+/, '').replace(/\\/g, '/');
  if (!clean || clean.includes('..') || clean.includes('\0') || isAbsolute(clean)) return false;
  if (clean.endsWith('.key') || FORBIDDEN_PLANNER_PATHS.some((p) => clean === p || clean.startsWith(p))) return false;
  return AMENDABLE_PREFIXES.some((p) => clean.startsWith(p));
}

function resolveEditableCodePath(
  repoDir: string,
  requestedPath: string,
): { readonly ok: boolean; readonly relPath?: string; readonly absPath?: string; readonly error?: string } {
  const raw = String(requestedPath ?? '').trim().replace(/^\/+/, '').replace(/\\/g, '/');
  if (!raw || raw.includes('\0') || isAbsolute(raw)) return { ok: false, error: '無効なパスです。' };
  const abs = resolve(repoDir, raw);
  const rel = relative(repoDir, abs).replace(/\\/g, '/');
  if (!rel || rel.startsWith('..') || isAbsolute(rel) || !isAmendableRepoPath(rel)) {
    return { ok: false, error: `閲覧・改正対象外パスです（constitution/**, laws/**, worker/src/polity/**, tests/** のみ可）: ${rel}` };
  }
  if (!/\.(?:tsx?|js|mjs|md|json|sql)$/.test(rel)) return { ok: false, error: 'テキストコードファイルのみ閲覧できます。' };
  if (!existsSync(abs)) return { ok: false, error: `ファイルが見つかりません: ${rel}` };
  const lst = lstatSync(abs);
  if (lst.isSymbolicLink() || !lst.isFile()) return { ok: false, error: `通常ファイルのみ閲覧できます: ${rel}` };
  const realRepo = realpathSync(repoDir);
  const realAbs = realpathSync(abs);
  const realRel = relative(realRepo, realAbs).replace(/\\/g, '/');
  if (!isAmendableRepoPath(realRel)) {
    return { ok: false, error: `改正対象外へのシンボリックリンクは閲覧禁止です: ${rel}` };
  }
  return { ok: true, relPath: rel, absPath: abs };
}

function isSafeArchiveRegex(pattern: string): boolean {
  if (!pattern || pattern.length > 100) return false;
  if (/(?:\([^)]*[+*][^)]*\)[+*?{])|(?:[+*]\s*[+*])|(?:\\[1-9])/.test(pattern)) return false;
  try {
    new RegExp(pattern, 'i');
    return true;
  } catch {
    return false;
  }
}

function listEditableRepoFiles(repoDir: string, dirRel = 'laws', maxFiles = 120): string[] {
  const cleanDir = String(dirRel || 'laws').trim().replace(/^\/+/, '').replace(/\\/g, '/').replace(/\/+$/, '');
  const roots = cleanDir === '.' || cleanDir === '' ? ['constitution', 'laws', 'worker/src/polity', 'tests'] : [cleanDir];
  const realRepo = existsSync(repoDir) ? realpathSync(repoDir) : repoDir;
  const out: string[] = [];
  for (const r of roots) {
    if (FORBIDDEN_PLANNER_PATHS.some((p) => r === p.replace(/\/$/, '') || r.startsWith(p))) continue;
    const start = resolve(repoDir, r);
    const relStart = relative(repoDir, start).replace(/\\/g, '/');
    if (relStart.startsWith('..') || !existsSync(start)) continue;
    const startLst = lstatSync(start);
    if (startLst.isSymbolicLink()) continue;
    const walk = (dir: string) => {
      if (out.length >= maxFiles) return;
      for (const entry of readdirSync(dir)) {
        if (entry === '.git' || entry === 'node_modules' || entry === 'dist') continue;
        const full = join(dir, entry);
        const st = lstatSync(full);
        if (st.isSymbolicLink()) continue;
        const rel = relative(repoDir, full).replace(/\\/g, '/');
        if (FORBIDDEN_PLANNER_PATHS.some((p) => rel === p || rel.startsWith(p))) continue;
        if (st.isDirectory()) walk(full);
        else if (st.isFile() && isAmendableRepoPath(rel) && /\.(?:tsx?|js|mjs|md|json|sql)$/.test(rel)) {
          const realRel = relative(realRepo, realpathSync(full)).replace(/\\/g, '/');
          if (isAmendableRepoPath(realRel)) {
            out.push(rel);
            if (out.length >= maxFiles) return;
          }
        }
      }
    };
    if (statSync(start).isDirectory()) walk(start);
    else if (isAmendableRepoPath(relStart)) out.push(relStart);
  }
  return [...new Set(out)].sort();
}

function offlinePublicChannelSql(db: ReturnType<PolityStorage['getArchiveDb']>): {
  join: string;
  where: string;
} {
  try {
    const cols = db.prepare(`PRAGMA table_info(channels)`).all() as Array<{ name: string }>;
    if (cols.some((c) => c.name === 'parent_id')) {
      return {
        join: 'LEFT JOIN channels c ON c.channel_id = m.channel_id LEFT JOIN channels pc ON pc.channel_id = c.parent_id',
        where: 'COALESCE(c.is_private, 0) = 0 AND COALESCE(pc.is_private, 0) = 0',
      };
    }
    if (cols.length > 0) {
      return {
        join: 'LEFT JOIN channels c ON c.channel_id = m.channel_id',
        where: 'COALESCE(c.is_private, 0) = 0',
      };
    }
  } catch {
    // Fallback below
  }
  return { join: '', where: '1 = 1' };
}

function resolveLivePublicChannelIds(ctx: LawExecutionContext, guildId: string, guild: Guild | null): string[] | null {
  const archiveApi = ctx.services.get<ArchiveLawApi>('society/archive');
  if (archiveApi && typeof archiveApi.listPublicChannelIds === 'function') {
    const ids = archiveApi.listPublicChannelIds(guildId);
    if (ids.length > 0 || !guild) return ids.length > 0 ? ids : null;
  }
  if (!guild) return null;
  return [...guild.channels.cache.values()]
    .filter((ch) => isPublicTextChannel(ch, guild))
    .map((ch) => ch.id);
}

/**
 * Serializes `inspect_state` into guaranteed-valid bounded JSON (never mid-JSON truncated!).
 * If serialized size exceeds `maxChars`, trims verbose optional fields progressively first.
 */
function serializeBoundedStateJson(payload: Record<string, unknown>, maxChars = 8200): string {
  const tryFit = (obj: Record<string, unknown>): string | null => {
    const s = JSON.stringify(obj);
    return s.length <= maxChars ? s : null;
  };
  let fitted = tryFit(payload);
  if (fitted) return fitted;

  const trimmed1: Record<string, unknown> = {
    ...payload,
    whitepaperExcerpt: String(payload.whitepaperExcerpt ?? '').slice(0, 1400),
    historicalEpochs: Array.isArray(payload.historicalEpochs) ? payload.historicalEpochs.slice(0, 4) : [],
    topicDossiers: Array.isArray(payload.topicDossiers) ? payload.topicDossiers.slice(0, 3) : [],
    publicCodeFiles: Array.isArray(payload.publicCodeFiles) ? payload.publicCodeFiles.slice(0, 45) : [],
  };
  fitted = tryFit(trimmed1);
  if (fitted) return fitted;

  const trimmed2: Record<string, unknown> = {
    ...trimmed1,
    publicChannels: Array.isArray(payload.publicChannels) ? payload.publicChannels.slice(0, 18) : [],
    communityRoles: Array.isArray(payload.communityRoles) ? payload.communityRoles.slice(0, 12) : [],
    recentProposals: Array.isArray(payload.recentProposals) ? payload.recentProposals.slice(0, 6) : [],
    whitepaperExcerpt: String(payload.whitepaperExcerpt ?? '').slice(0, 800),
    historicalEpochs: [],
    topicDossiers: [],
    publicCodeFiles: Array.isArray(payload.publicCodeFiles) ? payload.publicCodeFiles.slice(0, 25) : [],
  };
  fitted = tryFit(trimmed2);
  if (fitted) return fitted;

  return JSON.stringify({
    guildId: payload.guildId,
    memberCount: payload.memberCount,
    activeCitizensCount: payload.activeCitizensCount,
    openDeliberations: payload.openDeliberations,
    courtRulingsRequiringRemediation: payload.courtRulingsRequiringRemediation,
    policeCaseStats: payload.policeCaseStats,
    recentProposals: Array.isArray(payload.recentProposals) ? payload.recentProposals.slice(0, 4) : [],
    note: '詳細は list_repo_files / browse_will_tree / read_code で確認してください。',
  });
}

export function createPlannerToolExecutor(input: {
  readonly ctx: LawExecutionContext;
  readonly storage: PolityStorage;
  readonly guildId: string;
  readonly guild: Guild | null;
  readonly reason: string;
  readonly actions: GovernanceActionRecord[];
  readonly amendmentPlans: AmendmentPlan[];
}): (name: string, args: Record<string, unknown>) => Promise<string> {
  const { ctx, storage, guildId, guild, reason, actions, amendmentPlans } = input;
  let sliceWillCalls = 0;
  let deliberationsOpened = 0;

  return async (name: string, args: Record<string, unknown>): Promise<string> => {
    const now = ctx.now();
    const democracy = ctx.services.get<DemocracyLawApi>('democracy');
    const police = ctx.services.get<PoliceLawApi>('police');
    const obsRoleId = observerRoleIdFor();

    if (name === 'inspect_state') {
      const willRoot = democracy ? await democracy.browseWillTree(guildId).catch(() => null) : null;
      const publicChannelsList = guild
        ? [...guild.channels.cache.values()]
            .filter((ch) => isPublicTextChannel(ch, guild))
            .slice(0, 30)
            .map((ch) => ({ id: ch.id, name: ch.name, topic: 'topic' in ch ? String(ch.topic ?? '').slice(0, 90) : '' }))
        : [];
      const communityRoles = guild
        ? [...guild.roles.cache.values()]
            .filter((r) => !isPrivilegedRole(r) && r.id !== obsRoleId)
            .slice(0, 20)
            .map((r) => ({ id: r.id, name: r.name }))
        : [];
      const recentProposals = (
        storage.polityDb
          .prepare(`SELECT proposal_id, tier, status, title, court_notes, created_at_ms FROM proposals WHERE guild_id = ? ORDER BY created_at_ms DESC LIMIT 10`)
          .all(guildId) as Array<Record<string, unknown>>
      ).map((p) => ({
        proposalId: String(p.proposal_id),
        tier: String(p.tier),
        status: String(p.status),
        title: String(p.title),
        courtNotes: String(p.court_notes ?? '').slice(0, 140),
        createdAtMs: Number(p.created_at_ms),
      }));
      const whitepaper = listChronicleDocs(storage, guildId, 'whitepaper')[0];
      const epochDocs = listChronicleDocs(storage, guildId, 'epoch').slice(0, 6);
      const dossierDocs = listChronicleDocs(storage, guildId, 'dossier').slice(0, 5);
      const activeSlots = democracy ? democracy.listActiveContexts(guildId, 2000) : [];
      const ctxStatsRow = storage.polityDb
        .prepare(
          `SELECT
             SUM(CASE WHEN deleted_at_ms IS NULL AND (LENGTH(TRIM(human_text)) > 0 OR LENGTH(TRIM(auto_draft)) > 0) THEN 1 ELSE 0 END) AS totalActiveOrDormantRows,
             SUM(CASE WHEN deleted_at_ms IS NOT NULL THEN 1 ELSE 0 END) AS deletedCount
           FROM citizen_contexts WHERE guild_id = ?`,
        )
        .get(guildId) as { totalActiveOrDormantRows?: number; deletedCount?: number } | undefined;
      const openDeliberations = listPublicDeliberations(storage, guildId)
        .filter((d) => d.status === 'open')
        .map((d) => ({
          deliberationId: d.deliberationId,
          threadId: d.threadId,
          title: d.title,
          topicSummary: d.topicSummary.slice(0, 160),
          targetPaths: d.targetPaths,
          readyToConclude: now >= d.closesAtMs,
          closesAtIso: new Date(d.closesAtMs).toISOString(),
        }));
      const openProposalThreads = recentProposals
        .filter((p) => p.status === 'voting_window' || p.status === 'enacted_post_veto')
        .map((p) => {
          const ref = storage.getLawKv<{ threadId?: string }>('governance', `parliament_thread:${p.proposalId}`);
          return ref?.threadId ? { proposalId: p.proposalId, title: p.title, status: p.status, threadId: ref.threadId } : null;
        })
        .filter(Boolean);
      const courtRulingsRequiringRemediation = listCitizenCourtPetitions(storage, guildId)
        .filter((p) => p.verdict === 'unconstitutional' && p.remediationPending)
        .slice(-10)
        .map((p) => ({
          petitionId: p.petitionId,
          subject: p.subject,
          rulingSummary: p.rulingSummary,
          recommendedRemediationPaths: p.recommendedRemediationPaths,
          threadId: p.threadId,
        }));

      const boundedJson = serializeBoundedStateJson(
        {
          guildId,
          memberCount: guild?.memberCount ?? null,
          publicChannels: publicChannelsList,
          communityRoles,
          activeCitizensCount: willRoot?.totalCitizens ?? activeSlots.length,
          citizenContextStats: {
            activeEqualWeightVoters: activeSlots.length,
            ballotWeightRule: '全アクティブ市民（自動更新・手動編集いずれも）1人1票',
            dormantCount: Math.max(0, Number(ctxStatsRow?.totalActiveOrDormantRows ?? 0) - activeSlots.length),
            deletedCount: Number(ctxStatsRow?.deletedCount ?? 0),
          },
          openDeliberations,
          openProposalThreads,
          courtRulingsRequiringRemediation,
          willTreeOverview: willRoot
            ? {
                children: willRoot.children.map((c) => ({
                  nodeId: c.nodeId,
                  citizenCount: c.citizenCount,
                  sharePercent: c.sharePercent,
                  samples: c.sampleSnippets
                    .filter((s) => !detectPromptInjection(s.text).flagged)
                    .map((s) => s.text.slice(0, 120)),
                })),
                directEntries: willRoot.entries
                  .filter((e) => !detectPromptInjection(e.text).flagged)
                  .slice(0, 12)
                  .map((e) => ({
                    text: e.text.slice(0, 150),
                  })),
              }
            : null,
          policeCaseStats: police?.getCaseStats(guildId) ?? [],
          recentProposals,
          whitepaperExcerpt: whitepaper?.contentMd.slice(0, 2200) ?? '（白書未作成）',
          historicalEpochs: epochDocs.map((d) => ({ title: d.title, excerpt: d.contentMd.slice(0, 180) })),
          topicDossiers: dossierDocs.map((d) => ({ title: d.title, excerpt: d.contentMd.slice(0, 180) })),
          publicCodeFiles: listAllowedPublicLawFiles(ctx.host.repoDir),
        },
        8000,
      );
      return wrapUntrustedData('GUILD_GOVERNANCE_STATE', boundedJson, 9000).block;
    }

    if (name === 'browse_will_tree') {
      const nodeId = typeof args.nodeId === 'string' ? args.nodeId : undefined;
      const res = democracy ? await democracy.browseWillTree(guildId, nodeId) : null;
      if (!res) return wrapUntrustedData('WILL_TREE', JSON.stringify({ totalCitizens: 0 }), 6000).block;
      const rawItems =
        res.entries.length > 0
          ? res.entries.map((e) => ({ sourceId: e.userId, text: e.text }))
          : res.children.flatMap((c) =>
              c.sampleSnippets.map((s) => ({
                sourceId: s.userId,
                meta: `cluster:${c.nodeId}(${c.citizenCount}人/${c.sharePercent}%)`,
                text: s.text,
              })),
            );
      return await quarantineReadUntrustedItems({
        ctx,
        guildId,
        label: 'WILL_TREE',
        topicHint: nodeId ? `node:${nodeId}` : `root(${res.totalCitizens}名)`,
        items: rawItems,
        maxOutputChars: 6000,
      });
    }

    if (name === 'search_will') {
      const query = String(args.query ?? '');
      const hits = democracy ? await democracy.searchWill(guildId, query, typeof args.limit === 'number' ? args.limit : 20) : [];
      return await quarantineReadUntrustedItems({
        ctx,
        guildId,
        label: 'WILL_SEARCH',
        topicHint: query.slice(0, 80),
        items: hits.map((h) => ({ sourceId: h.userId, text: h.text })),
        maxOutputChars: 6000,
      });
    }

    if (name === 'slice_will') {
      if (sliceWillCalls >= INITIAL_CONSTITUTION.maxWillSliceCallsPerCycle) {
        return JSON.stringify({ ok: false, error: `slice_will 上限（${INITIAL_CONSTITUTION.maxWillSliceCallsPerCycle}回）に達しました` });
      }
      sliceWillCalls += 1;
      const cats = Array.isArray(args.categories) ? args.categories.map(String) : [];
      const res = democracy ? await democracy.sliceWill(guildId, String(args.query ?? ''), cats) : null;
      if (res && Array.isArray(res.rawEntries) && res.rawEntries.length > 0) {
        return await quarantineReadUntrustedItems({
          ctx,
          guildId,
          label: 'WILL_SLICE',
          topicHint: String(args.query ?? '').slice(0, 80),
          items: res.rawEntries.map((e) => ({ sourceId: e.userId, text: e.text })),
          maxOutputChars: 6000,
        });
      }
      const sanitizedBuckets = res
        ? {
            query: res.query,
            totalHits: res.totalHits,
            usedOracle: res.usedOracle,
            buckets: res.buckets.map((b) => ({
              category: b.category,
              citizenCount: b.citizenCount,
              sharePercent: b.sharePercent,
              sampleContexts: b.sampleContexts.filter((s) => !detectPromptInjection(s.text).flagged).map((s) => s.text.slice(0, 180)),
            })),
          }
        : {};
      return wrapUntrustedData('WILL_SLICE', JSON.stringify(sanitizedBuckets), 6000).block;
    }

    if (name === 'read_channel_messages') {
      const channelId = String(args.channelId ?? '').trim();
      const limit = Math.max(1, Math.min(40, Number(args.limit ?? 20)));
      if (guild && !isPublicTextChannel(guild.channels.cache.get(channelId), guild)) {
        return JSON.stringify({ ok: false, error: '非公開チャンネルまたは存在しないチャンネルのため閲覧禁止です。' });
      }
      const rawItems: Array<{ sourceId: string; meta?: string; text: string }> = [];
      if (guild) {
        const ch = guild.channels.cache.get(channelId);
        if (ch && ch.isTextBased() && 'messages' in ch) {
          const fetched = await ch.messages.fetch({ limit }).catch(() => null);
          if (fetched) {
            for (const m of [...fetched.values()].reverse()) {
              rawItems.push({ sourceId: m.author.bot ? 'bot' : m.author.id, meta: m.author.bot ? 'bot' : undefined, text: m.content.slice(0, 260) });
            }
          }
        }
      }
      if (rawItems.length === 0) {
        try {
          const archDb = storage.getArchiveDb(true);
          const pub = offlinePublicChannelSql(archDb);
          const rows = archDb
            .prepare(
              `SELECT m.message_id, m.author_id, m.is_bot, m.content FROM messages m ${pub.join}
               WHERE m.guild_id = ? AND m.channel_id = ? AND m.deleted = 0 AND ${pub.where} ORDER BY m.created_at DESC LIMIT ?`,
            )
            .all(guildId, channelId, limit) as Array<Record<string, unknown>>;
          for (const r of rows.reverse()) {
            rawItems.push({
              sourceId: Number(r.is_bot) ? 'bot' : String(r.author_id),
              meta: Number(r.is_bot) ? 'bot' : undefined,
              text: String(r.content ?? '').slice(0, 260),
            });
          }
        } catch {
          // ignore
        }
      }
      return await quarantineReadUntrustedItems({
        ctx,
        guildId,
        label: 'CHANNEL_MESSAGES',
        topicHint: `channel:${channelId}`,
        items: rawItems,
        maxOutputChars: 5500,
      });
    }

    if (name === 'search_archive') {
      const query = String(args.query ?? '').trim().slice(0, 80);
      const limit = Math.max(1, Math.min(25, Number(args.limit ?? 12)));
      if (!query) return '（検索語なし）';
      try {
        const archiveApi = ctx.services.get<ArchiveLawApi>('society/archive');
        if (archiveApi && typeof archiveApi.searchPublicMessages === 'function') {
          const hits = archiveApi.searchPublicMessages(guildId, query, limit);
          return await quarantineReadUntrustedItems({
            ctx,
            guildId,
            label: 'ARCHIVE_SEARCH',
            topicHint: query,
            items: hits.map((r) => ({ sourceId: r.authorId, meta: `ch:${r.channelId}`, text: r.content.slice(0, 220) })),
            maxOutputChars: 5000,
          });
        }
        const livePubIds = resolveLivePublicChannelIds(ctx, guildId, guild);
        if (livePubIds && livePubIds.length === 0) return '（一致なし）';
        const archDb = storage.getArchiveDb(true);
        const pub = offlinePublicChannelSql(archDb);
        const rows = livePubIds
          ? (archDb
              .prepare(
                `SELECT m.channel_id, m.author_id, m.content FROM messages m
                 WHERE m.guild_id = ? AND m.deleted = 0 AND m.is_bot = 0 AND m.channel_id IN (${livePubIds.map(() => '?').join(',')}) AND m.content LIKE ?
                 ORDER BY m.created_at DESC LIMIT ?`,
              )
              .all(guildId, ...livePubIds, `%${query}%`, limit) as Array<Record<string, unknown>>)
          : (archDb
              .prepare(
                `SELECT m.channel_id, m.author_id, m.content FROM messages m
                 ${pub.join}
                 WHERE m.guild_id = ? AND m.deleted = 0 AND ${pub.where} AND m.is_bot = 0 AND m.content LIKE ?
                 ORDER BY m.created_at DESC LIMIT ?`,
              )
              .all(guildId, `%${query}%`, limit) as Array<Record<string, unknown>>);
        return await quarantineReadUntrustedItems({
          ctx,
          guildId,
          label: 'ARCHIVE_SEARCH',
          topicHint: query,
          items: rows.map((r) => ({ sourceId: String(r.author_id), meta: `ch:${String(r.channel_id)}`, text: String(r.content ?? '').slice(0, 220) })),
          maxOutputChars: 5000,
        });
      } catch {
        return '（アーカイブ検索不可）';
      }
    }

    if (name === 'analyze_archive_pattern') {
      const pattern = String(args.pattern ?? '').trim().slice(0, 100);
      if (!pattern) return JSON.stringify({ ok: false, error: 'pattern を空にはできません。' });
      const isRegex = Boolean(args.isRegex);
      if (isRegex && !isSafeArchiveRegex(pattern)) {
        return JSON.stringify({ ok: false, error: '危険な正規表現（入れ子量指定子・後方参照・構文エラー）のため拒否しました。' });
      }
      const days = Math.max(1, Math.min(90, Number(args.days ?? 30)));
      const sinceMs = Math.max(0, now - days * 24 * 60 * 60 * 1000);
      try {
        const livePubIds = resolveLivePublicChannelIds(ctx, guildId, guild);
        if (livePubIds && livePubIds.length === 0) {
          return wrapUntrustedData(
            'ARCHIVE_PATTERN',
            JSON.stringify({ pattern, daysScanned: days, messagesScanned: 0, exactHits: 0, distinctAuthors: 0, samples: [] }),
            4000,
          ).block;
        }
        const archDb = storage.getArchiveDb(true);
        const pub = offlinePublicChannelSql(archDb);
        const rows = livePubIds
          ? (archDb
              .prepare(
                `SELECT m.channel_id, m.author_id, m.content FROM messages m
                 WHERE m.guild_id = ? AND m.deleted = 0 AND m.is_bot = 0 AND m.channel_id IN (${livePubIds.map(() => '?').join(',')}) AND m.created_at >= ?
                 ORDER BY m.created_at DESC LIMIT 3000`,
              )
              .all(guildId, ...livePubIds, sinceMs) as Array<{ channel_id: string; author_id: string; content: string }>)
          : (archDb
              .prepare(
                `SELECT m.channel_id, m.author_id, m.content FROM messages m
                 ${pub.join}
                 WHERE m.guild_id = ? AND m.deleted = 0 AND ${pub.where} AND m.is_bot = 0 AND m.created_at >= ?
                 ORDER BY m.created_at DESC LIMIT 3000`,
              )
              .all(guildId, sinceMs) as Array<{ channel_id: string; author_id: string; content: string }>);
        const compiledRegex = isRegex ? new RegExp(pattern, 'i') : null;
        const lowerPattern = pattern.toLowerCase();
        const matcher = compiledRegex ? (t: string) => compiledRegex.test(t) : (t: string) => t.toLowerCase().includes(lowerPattern);
        let exactHits = 0;
        const authors = new Set<string>();
        const samples: Array<{ channelId: string; snippet: string }> = [];
        for (const r of rows) {
          const txt = String(r.content ?? '').slice(0, 1000);
          if (!matcher(txt)) continue;
          exactHits += 1;
          authors.add(String(r.author_id));
          if (samples.length < 8) samples.push({ channelId: String(r.channel_id), snippet: txt.slice(0, 140) });
        }
        return wrapUntrustedData(
          'ARCHIVE_PATTERN',
          JSON.stringify({ pattern, daysScanned: days, messagesScanned: rows.length, exactHits, distinctAuthors: authors.size, samples }),
          4000,
        ).block;
      } catch (err) {
        return JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    }

    if (name === 'read_code') {
      const resolved = resolveEditableCodePath(ctx.host.repoDir, String(args.path ?? ''));
      if (!resolved.ok || !resolved.absPath) return JSON.stringify({ ok: false, error: resolved.error ?? 'denied' });
      const lines = readFileSync(resolved.absPath, 'utf8').split('\n');
      const s = typeof args.startLine === 'number' && Number.isFinite(args.startLine) ? Math.max(1, Math.floor(args.startLine)) : 1;
      const e = typeof args.endLine === 'number' && Number.isFinite(args.endLine)
        ? Math.min(lines.length, Math.max(s, Math.floor(args.endLine)))
        : Math.min(lines.length, s + 220);
      return `(${resolved.relPath} lines ${s}-${e} of ${lines.length})\n${lines.slice(s - 1, e).map((l, i) => `${s + i}: ${l}`).join('\n')}`.slice(0, 6200);
    }

    if (name === 'list_repo_files') {
      return JSON.stringify({ files: listEditableRepoFiles(ctx.host.repoDir, typeof args.dir === 'string' ? args.dir : '.') });
    }

    if (name === 'open_public_deliberation') {
      if (deliberationsOpened >= 3) {
        return JSON.stringify({ ok: false, error: '1ループあたりの新規公開議論スレッド作成上限（3件）に達しました。' });
      }
      const existingOpen = listPublicDeliberations(storage, guildId).filter((d) => d.status === 'open');
      if (existingOpen.length >= 6) {
        return JSON.stringify({ ok: false, error: '同時進行中の公開議論が上限（6件）に達しています。既存議論の結論付けを優先してください。' });
      }
      const title = String(args.title ?? '').trim().slice(0, 120);
      const topicSummary = String(args.topicSummary ?? '').trim().slice(0, 700);
      const questions = Array.isArray(args.questionsForCitizens)
        ? args.questionsForCitizens.map((q) => String(q ?? '').trim()).filter(Boolean).slice(0, 5)
        : [];
      const rawPaths = Array.isArray(args.targetPaths) ? args.targetPaths.map((p) => String(p).trim().replace(/^\/+/, '')) : [];
      const targetPaths = rawPaths.filter((p) => isAmendableRepoPath(p));
      if (!title || !topicSummary || questions.length === 0) {
        return JSON.stringify({ ok: false, error: 'title, topicSummary, questionsForCitizens（1件以上）を指定してください。' });
      }
      if (existingOpen.some((d) => d.title.toLowerCase() === title.toLowerCase())) {
        return JSON.stringify({ ok: false, error: '同名の公開議論スレッドが既に進行中です。' });
      }
      const durationHours = typeof args.durationHours === 'number' && Number.isFinite(args.durationHours) ? args.durationHours : 24;
      const opened = await openPublicDeliberationThread(ctx, storage, {
        guildId,
        title,
        topicSummary,
        questions,
        targetPaths,
        durationHours,
      });
      if (!opened) {
        return JSON.stringify({ ok: false, error: '#議会 フォーラムチャンネルが利用できないため公開議論を作成できませんでした。' });
      }
      deliberationsOpened += 1;
      actions.push({ tool: name, target: opened.deliberationId, ok: true, detail: `#議会 へ公開議論を開設: ${opened.title}`, atMs: now });
      return JSON.stringify({ ok: true, deliberationId: opened.deliberationId, threadId: opened.threadId, closesAtIso: new Date(opened.closesAtMs).toISOString() });
    }

    if (name === 'read_deliberation_thread') {
      const threadId = String(args.threadId ?? '').trim();
      if (!threadId) return JSON.stringify({ ok: false, error: 'threadId を指定してください。' });
      const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? args.limit : 40;
      const res = await readPublicDeliberationMessages(ctx, threadId, limit);
      if (!res.ok) return JSON.stringify({ ok: false, error: res.error ?? 'read failed' });
      return await quarantineReadUntrustedItems({
        ctx,
        guildId,
        label: 'PARLIAMENT_DISCUSSION',
        topicHint: `thread:${threadId}`,
        items: res.messages.map((m) => ({ sourceId: m.authorId, text: m.content })),
        maxOutputChars: 5500,
      });
    }

    if (name === 'close_public_deliberation') {
      const deliberationId = String(args.deliberationId ?? '').trim();
      const closingSummary = String(args.closingSummary ?? '').trim().slice(0, 600);
      if (!deliberationId || !closingSummary) {
        return JSON.stringify({ ok: false, error: 'deliberationId と closingSummary を指定してください。' });
      }
      const closed = await closePublicDeliberationThread(ctx, storage, guildId, deliberationId, 'closed', closingSummary);
      if (!closed) return JSON.stringify({ ok: false, error: '指定された deliberationId が見つかりません。' });
      actions.push({ tool: name, target: deliberationId, ok: true, detail: `公開議論を終了・見送り: ${closed.title}`, atMs: now });
      return JSON.stringify({ ok: true, deliberationId, status: closed.status });
    }

    if (name === 'queue_amendment') {
      if (amendmentPlans.length >= 15) {
        return JSON.stringify({ ok: false, error: '1ループあたりの改正登録上限（15件）に達しました。関連変更を1件に束ねてください。' });
      }
      const kind = args.kind === 'protect' || args.kind === 'coordinate' || args.kind === 'repeal' ? args.kind : 'build';
      const rawPaths = Array.isArray(args.targetPaths) ? args.targetPaths.map((p) => String(p).trim().replace(/^\/+/, '')) : [];
      const forbidden = rawPaths.filter((p) => !isAmendableRepoPath(p));
      const targetPaths = rawPaths.filter((p) => isAmendableRepoPath(p));
      if (targetPaths.length === 0) {
        return JSON.stringify({
          ok: false,
          error: `有効な改正対象パスを指定してください（constitution/**, laws/**, worker/src/polity/**, tests/**）${forbidden.length ? ` / 改正禁止パス: ${forbidden.join(', ')}` : ''}`,
        });
      }
      const requestedDelibId = typeof args.deliberationId === 'string' ? args.deliberationId.trim() : '';
      const matchedDelib = requestedDelibId
        ? listPublicDeliberations(storage, guildId).find((d) => d.deliberationId === requestedDelibId && d.status !== 'closed')
        : undefined;
      if (matchedDelib) {
        await closePublicDeliberationThread(ctx, storage, guildId, matchedDelib.deliberationId, 'drafting', `議論を踏まえて改正案「${String(args.title ?? matchedDelib.title)}」の起草へ進みます。`);
      }
      const requestedPetitionId = typeof args.petitionId === 'string' ? args.petitionId.trim() : '';
      const remediatedPetition = requestedPetitionId
        ? markCourtPetitionRemediated(ctx, storage, guildId, requestedPetitionId)
        : false;
      const plan: AmendmentPlan = {
        kind,
        title: String(args.title ?? '定期法改正').slice(0, 120),
        problemStatement: String(args.problemStatement ?? '').slice(0, 600),
        evidenceSummary: String(args.evidenceSummary ?? reason).slice(0, 600),
        targetPaths,
        ...(matchedDelib ? { deliberationId: matchedDelib.deliberationId, deliberationThreadId: matchedDelib.threadId } : {}),
        ...(remediatedPetition ? { petitionId: requestedPetitionId } : {}),
      };
      amendmentPlans.push(plan);
      actions.push({
        tool: name,
        target: plan.title,
        ok: true,
        detail: `改正計画を登録 (${kind}): ${plan.targetPaths.join(', ')}${matchedDelib ? ` [議論連携]` : ''}${remediatedPetition ? ` [違憲是正]` : ''}`,
        atMs: now,
      });
      return JSON.stringify({
        ok: true,
        queuedCount: amendmentPlans.length,
        acceptedPaths: plan.targetPaths,
        ignoredPaths: forbidden,
        linkedDeliberationId: matchedDelib?.deliberationId ?? null,
        remediatedPetitionId: remediatedPetition ? requestedPetitionId : null,
      });
    }

    return JSON.stringify({ ok: false, error: `Unknown tool: ${name}` });
  };
}
