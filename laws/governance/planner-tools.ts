import { POLICY_RECORD_TOOL, readPolicyRecordTool } from './policy-record-tool.js';
import { policyRationaleField, sourceMessageIds, sourceMessagesField, validatePolicyRationale, type PolicyContext } from './policy-context.js';
import { readPublicMessageContext } from '../shared/investigate-tools.js';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Guild } from 'discord.js';
import { OPEN_PROPOSAL_STATUSES_LIST } from '../../constitution/proposal-state.js';
import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';
import { isProposalDirectory, isProposalPath, PROPOSAL_FILES, PROPOSAL_ROOTS } from '../../constitution/source-scope.js';
import type { AiToolDefinition, LawExecutionContext } from '../../constitution/types.js';
import { detectPromptInjection, wrapUntrustedData } from '../../host/physics/prompt-guard.js';
import { listAllowedPublicLawFiles } from '../../host/physics/public-code.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import type { DemocracyLawApi } from '../democracy/api.js';
import type { PoliceLawApi } from '../police/api.js';
import { BANNED_WORDS, FLOOD_EXEMPT_CHANNEL_IDS, POLICE_THRESHOLDS, PROMO_CHANNEL_IDS } from '../conduct/rules.js';
import { INITIAL_SERVER_STATUTES } from '../conduct/index.js';
import { isPrivilegedRole, isPublicTextChannel } from '../shared/discord.js';
import { executeJapanLawTool, isJapanLawToolName, JAPAN_LAW_TOOLS } from '../shared/japan-law-tools.js';
import { formatRuleNameJa, safeJsonParse } from '../shared/polity-utils.js';
import { quarantineReadUntrustedItems, readQuarantinedPage } from '../shared/quarantine-reader.js';
import type { ArchiveLawApi, PublicSearch } from '../society/archive/api.js';
import type { AmendmentPlan, GovernanceActionRecord } from './api.js';
import { reviewsOnBase } from './review-scope.js';
import { observerRoleIdFor } from './brake.js';
import {
  closePublicDeliberationThread,
  listPublicDeliberations,
  openPublicDeliberationThread,
  readPublicDeliberationMessages,
} from './channels.js';
import { listChronicleDocs } from './chronicle.js';
import { reviewRulings } from './petition-visibility.js';
import { SERVER_RULE_GUIDE_ITEMS } from './rule-guide.js';
import { currentApprovalRate } from './approval-display.js';

/**
 * Governance Planner Tool Definitions & Execution Handlers (`laws/governance/planner-tools.ts`).
 * Keeps `planner.ts` focused purely on the Step 2 legislative survey & planning loop.
 */

export const PLANNER_TOOLS: readonly AiToolDefinition[] = [
  POLICY_RECORD_TOOL,
  {
    type: 'function',
    function: {
      name: 'inspect_state',
      description: 'サーバー全体の要約（公開チャンネル・市民数・現行ルール見出し・進行中の議論/改正案・未是正の違憲判決・警察実績・白書/時代史一覧）を取得する。',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'inspect_legal_landscape',
      description: '現行の条文概要、警察設定、匿名化した案件、稼働中の機能、採決結果を取得する。',
      parameters: { type: 'object', properties: {} },
    },
  },
  ...JAPAN_LAW_TOOLS,
  {
    type: 'function',
    function: {
      name: 'read_chronicle',
      description: 'コミュニティ白書全文（docKey省略時）または指定した時代史・トピック資料の全文を読む。',
      parameters: { type: 'object', properties: { docKey: { type: 'string' } } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_citizen_contexts',
      description: '全アクティブ市民のコンテキストをページで読む。nextOffset があれば offset に渡して続行する。textRemaining がある場合は先に同じ offset と limit=returned、textOffset=nextTextOffset で全項目の本文を読み切ってから次の offset へ進む。',
      parameters: {
        type: 'object',
        properties: {
          offset: { type: 'integer' },
          limit: { type: 'integer' },
          textOffset: { type: 'integer' },
          textLimit: { type: 'integer' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_will',
      description: '特定トピックで市民コンテキスト C(u) を検索する。',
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
      description: '検索ヒットが20人超のとき立場別に集計する。',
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
      name: 'search_archive',
      description: '公開発言を検索する。次の発言は nextOffset、長い原文は itemIndex を offset にして nextTextOffset を textOffset に渡す。読み終えたページの nextBefore は before に渡す。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', maxLength: 300 }, limit: { type: 'integer', minimum: 1, maximum: 20 },
          before: { type: 'object', properties: { createdAtMs: { type: 'integer' }, messageId: { type: 'string' } },
            required: ['createdAtMs', 'messageId'] },
          offset: { type: 'integer', minimum: 0 }, textOffset: { type: 'integer', minimum: 0 },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'analyze_archive_pattern',
      description: '公開ログに文字列・正規表現を当て、ヒット数・人数・誤爆サンプルを実測する。',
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
      name: 'read_message_context',
      description: '検索結果の投稿IDから同じ公開チャンネルの前後と返信先を読む。続きは nextOffset または nextTextOffset を使う。',
      parameters: { type: 'object', properties: { messageId: { type: 'string' }, offset: { type: 'integer' }, textOffset: { type: 'integer' } }, required: ['messageId'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_channel_messages',
      description: '指定した公開チャンネルの直近メッセージを読む。',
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
      name: 'open_public_deliberation',
      description: '賛否が割れやすい大きな制度変更の前に #話し合い へスレッドを立てて市民意見を募る。',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '一般メンバーが一目で分かる平易な題名（30文字以内。「〜の整備・策定について」等の官僚表現・コード名は禁止）' },
          topicSummary: { type: 'string', description: '一般メンバー向けに論点を平易な日本語2〜3文（220文字以内）で書く' },
          questionsForCitizens: { type: 'array', items: { type: 'string' }, description: '答えやすい自然な質問（各1文・最大3問）' },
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
      description: '#話し合い の公開議論を読む。結果に nextOffset があれば同じ before と offset で続け、textRemaining は同じ offset と nextTextOffset で読む。fetchedCount を読み切ってから nextBefore を before に渡す。',
      parameters: {
        type: 'object',
        properties: { threadId: { type: 'string' }, limit: { type: 'integer' }, before: { type: 'string' }, offset: { type: 'integer' }, textOffset: { type: 'integer' } },
        required: ['threadId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'close_public_deliberation',
      description: '公開議論を見送りで閉じる（法案化するときは閉じずに submit_proposal に deliberationId を渡す）。',
      parameters: {
        type: 'object',
        properties: {
          deliberationId: { type: 'string' },
          closingSummary: { type: 'string', description: '見送り理由を平易な日本語2〜3文（200文字以内）で書く' },
        },
        required: ['deliberationId', 'closingSummary'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'queue_amendment',
      description: '今の作業と独立した改正を保存する。別の案を進めている間も使え、発効後は最新の法から起草する。',
      parameters: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['build', 'coordinate', 'protect', 'repeal'] },
          title: { type: 'string' },
          problemStatement: { type: 'string' },
          evidenceSummary: { type: 'string' },
          rationale: policyRationaleField,
          sourceMessageIds: sourceMessagesField,
          targetPaths: { type: 'array', items: { type: 'string' } },
          deliberationId: { type: 'string' },
          petitionId: { type: 'string' },
        },
        required: ['kind', 'title', 'problemStatement', 'evidenceSummary', 'rationale', 'targetPaths'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'finish_cycle',
      description: '今回進められることが済んだら、結果と残った課題を簡潔に伝えて終了する。改正が不要な場合も使える。',
      parameters: {
        type: 'object',
        properties: {
          summary: {
            type: 'string',
            description: '見直しの履歴に公開される簡潔な要約（平易な日本語1〜2文・120文字以内）。ツール名・ファイル名・C(u)・Tierなどの内部用語は禁止。',
          },
        },
        required: ['summary'],
      },
    },
  },
];

export const isAmendableRepoPath = isProposalPath;

// Check every existing component, including dangling links. Queued drafts may
// create files and parent directories which do not exist yet.
function safeEntry(repoDir: string, rel: string): 'file' | 'directory' | 'missing' | 'denied' {
  if (!isProposalPath(rel) && !isProposalDirectory(rel)) return 'denied';
  let current = repoDir;
  const parts = rel.split('/');
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    const entry = lstatSync(current, { throwIfNoEntry: false });
    if (!entry) return 'missing';
    if (index < parts.length - 1 && !entry.isDirectory()) return 'denied';
    if (index === parts.length - 1) {
      if (entry.isFile() && isProposalPath(rel)) return 'file';
      if (entry.isDirectory() && isProposalDirectory(rel)) return 'directory';
    }
  }
  return 'denied';
}

function resolveEditableCodePath(repoDir: string, rel: string) {
  if (safeEntry(repoDir, rel) !== 'file') {
    return { ok: false, error: `閲覧できる改正対象ファイルがありません: ${rel}` } as const;
  }
  return { ok: true, relPath: rel, absPath: join(repoDir, rel) } as const;
}

function partitionTargets(repoDir: string, paths: unknown) {
  const targetPaths: string[] = [];
  const forbidden: string[] = [];
  for (const path of Array.isArray(paths) ? paths : []) {
    const entry = typeof path === 'string' && isProposalPath(path) ? safeEntry(repoDir, path) : 'denied';
    if (entry === 'file' || entry === 'missing') targetPaths.push(path);
    else forbidden.push(String(path));
  }
  return { targetPaths, forbidden };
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

function listEditableRepoFiles(repoDir: string, dirRel = '.', maxFiles = 120): string[] {
  const roots = dirRel === '.' || dirRel === ''
    ? [...PROPOSAL_FILES, ...PROPOSAL_ROOTS.map(root => root.slice(0, -1))]
    : [dirRel.replace(/\/$/, '')];
  const out: string[] = [];
  const walk = (rel: string, limit: number) => {
    if (out.length >= limit || (!isProposalDirectory(rel) && !isProposalPath(rel))) return;
    const abs = join(repoDir, rel);
    const entry = lstatSync(abs, { throwIfNoEntry: false });
    if (entry?.isDirectory() && isProposalDirectory(rel)) {
      for (const child of readdirSync(abs)) {
        if (out.length >= limit) break;
        walk(`${rel}/${child}`, limit);
      }
    } else if (entry?.isFile() && isProposalPath(rel)) out.push(rel);
  };
  // Keep each source tree visible even when the first one fills a whole page.
  for (const [index, root] of roots.entries()) {
    const entry = safeEntry(repoDir, root);
    const limit = out.length + Math.ceil((maxFiles - out.length) / (roots.length - index));
    if (entry === 'directory' || entry === 'file') walk(root, limit);
  }
  return out.sort();
}

// Present the whole institution even when detailed records need paging.
// This is a view of existing law and work, not an AI-maintained task list.
export function currentWork(
  ctx: LawExecutionContext, storage: PolityStorage, guildId: string, pending: readonly AmendmentPlan[],
  previous: readonly GovernanceActionRecord[],
) {
  const laws = listEditableRepoFiles(ctx.host.repoDir, 'laws', 2000)
    .filter(path => path.endsWith('/LAW.md'))
    .map(path => {
      const file = resolveEditableCodePath(ctx.host.repoDir, path);
      if (!file.ok) return { path };
      const purpose = readFileSync(file.absPath, 'utf8').split(/\r?\n/)
        .map(line => line.trim()).find(line => line && !line.startsWith('#'));
      return { path, purpose: purpose?.slice(0, 140) };
    });
  const active = storage.polityDb.prepare(
    "SELECT proposal_id AS id, title, status, CASE WHEN status='enacted_post_veto' THEN post_veto_ends_at_ms " +
    "ELSE window_ends_at_ms END AS windowEndsAtMs FROM proposals " +
    'WHERE guild_id = ? AND status IN (' + OPEN_PROPOSAL_STATUSES_LIST.map(() => '?').join(',') +
    ') ORDER BY created_at_ms DESC, proposal_id DESC',
  ).all(guildId, ...OPEN_PROPOSAL_STATUSES_LIST) as { id: string; title: string; status: string }[];
  const interrupted = storage.polityDb.prepare(
    "SELECT proposal_id AS id, title FROM proposals WHERE guild_id=? AND status='stale_conflict' AND base_commit<>? " +
    "ORDER BY resolved_at_ms DESC, proposal_id DESC LIMIT 6",
  ).all(guildId, ctx.host.activeCommit);
  const discussions = listPublicDeliberations(storage, guildId)
    .filter(d => d.guildId === guildId && d.status !== 'closed' && (!d.linkedProposalId || active.some(p => p.id === d.linkedProposalId)))
    .map(d => ({ id: d.deliberationId, title: d.title, threadId: d.threadId, status: d.status,
      linkedProposalId: d.linkedProposalId, closesAtMs: d.closesAtMs, readyToConclude: d.status === 'open' && ctx.now() >= d.closesAtMs }));
  const rulings = reviewRulings(storage, guildId)
    .filter(r => r.verdict === 'unconstitutional' && r.remediationPending)
    .map(r => ({ id: r.petitionId, subject: String(r.subject ?? '').slice(0, 100) }));
  const links = active.map(proposal => {
    const ref = storage.getLawKv<{ petitionId?: string; discussionId?: string }>(
      'governance', 'policy_record:' + guildId + ':' + proposal.id,
    );
    const petitionId = ref?.petitionId ?? storage.getLawKv<string>('governance', 'proposal_petition:' + guildId + ':' + proposal.id);
    return { ...proposal,
      petitionId: rulings.some(r => r.id === petitionId) ? petitionId : undefined,
      deliberationId: discussions.some(d => d.id === ref?.discussionId) ? ref?.discussionId : undefined };
  });
  const queued = pending.map(plan => ({ title: plan.title, issue: plan.problemStatement.slice(0, 160),
    deliberationId: plan.deliberationId, petitionId: plan.petitionId }));
  return wrapUntrustedData('CURRENT_WORK', JSON.stringify({
    laws, discussions, rulings, queued, active: links, interrupted,
    reviewsUsingCurrentBase: reviewsOnBase(storage, guildId, ctx.host.activeCommit),
    thisCycle: previous.map(a => ({ tool: a.tool, target: a.target, ok: a.ok, detail: a.detail.slice(0, 160) })),
  }), Infinity).block;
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
    publicCodeFiles: Array.isArray(payload.publicCodeFiles) ? payload.publicCodeFiles.slice(0, 45) : [],
  };
  fitted = tryFit(trimmed1);
  if (fitted) return fitted;

  const trimmed2: Record<string, unknown> = {
    ...trimmed1,
    publicChannels: Array.isArray(payload.publicChannels) ? payload.publicChannels.slice(0, 18) : [],
    communityRoles: Array.isArray(payload.communityRoles) ? payload.communityRoles.slice(0, 12) : [],
    recentProposals: Array.isArray(payload.recentProposals) ? payload.recentProposals.slice(0, 6) : [],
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
    chronicleIndex: payload.chronicleIndex,
    recentProposals: Array.isArray(payload.recentProposals) ? payload.recentProposals.slice(0, 4) : [],
    note: '詳細は read_chronicle / read_citizen_contexts / list_files / read_file で確認してください。',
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
  readonly previousActions?: readonly GovernanceActionRecord[];
  readonly frame?: PolicyContext;
  readonly enqueue?: (plan: AmendmentPlan) => void;
}): (name: string, args: Record<string, unknown>, draftChange?: string) => Promise<string> {
  const { ctx, storage, guildId, guild, reason, actions, amendmentPlans } = input;
  const countPrevious = (tool: string) => input.previousActions?.filter(a => a.tool === tool).length ?? 0;
  let sliceWillCalls = countPrevious('slice_will');
  let deliberationsOpened = countPrevious('open_public_deliberation');

  return async (name: string, args: Record<string, unknown>, draftChange?: string): Promise<string> => {
    const now = ctx.now();
    const democracy = ctx.services.get<DemocracyLawApi>('democracy');
    const police = ctx.services.get<PoliceLawApi>('police');
    const obsRoleId = observerRoleIdFor();

    if (name === 'read_policy_record') {
      return readPolicyRecordTool(ctx, storage, guildId, args, input.frame);
    }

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
      const epochDocs = listChronicleDocs(storage, guildId, 'epoch');
      const dossierDocs = listChronicleDocs(storage, guildId, 'dossier');
      const activeSlots = democracy ? democracy.listActiveContexts(guildId, Infinity) : [];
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
      const courtRulingsRequiringRemediation = reviewRulings(storage, guildId)
        .filter((p) => p.verdict === 'unconstitutional' && p.remediationPending)
        .slice(-10)
        .map((p) => ({
          petitionId: p.petitionId,
          subject: p.subject,
          rulingSummary: p.rulingSummary,
          recommendedRemediationPaths: p.recommendedRemediationPaths,
          threadId: p.threadId,
        }));

      const chronicleIndex = [
        ...(whitepaper ? [{ docKey: whitepaper.docKey, kind: 'whitepaper', title: whitepaper.title, chars: whitepaper.contentMd.length }] : []),
        ...dossierDocs.map((d) => ({ docKey: d.docKey, kind: 'dossier', title: d.title, chars: d.contentMd.length })),
        ...epochDocs.map((d) => ({ docKey: d.docKey, kind: 'epoch', title: d.title, chars: d.contentMd.length })),
      ];

      const boundedJson = serializeBoundedStateJson(
        {
          guildId,
          memberCount: guild?.memberCount ?? null,
          publicChannels: publicChannelsList,
          communityRoles,
          activeCitizensCount: willRoot?.totalCitizens ?? activeSlots.length,
          citizenContextStats: {
            activeEqualWeightVoters: activeSlots.length,
            ballotWeightRule: '全アクティブ市民（1人1票）',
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
                })),
                directEntries: willRoot.entries
                  .filter((e) => !detectPromptInjection(e.text).flagged)
                  .slice(0, 8)
                  .map((e) => ({
                    text: e.text.slice(0, 150),
                  })),
              }
            : null,
          policeCaseStats: police?.getCaseStats(guildId) ?? [],
          activeRuleCount: SERVER_RULE_GUIDE_ITEMS.length,
          activeRuleTitles: SERVER_RULE_GUIDE_ITEMS.map((r) => r.title),
          recentProposals: recentProposals.slice(0, 8),
          chronicleIndex,
          publicCodeFiles: listAllowedPublicLawFiles(ctx.host.repoDir),
        },
        8000,
      );
      return wrapUntrustedData('GUILD_GOVERNANCE_STATE', boundedJson, Infinity).block;
    }

    if (name === 'inspect_legal_landscape') {
      const since30d = now - 30 * 24 * 60 * 60 * 1000;
      const caseCounts30d = storage.polityDb
        .prepare(
          `SELECT status, COUNT(*) AS cnt FROM law_cases
           WHERE guild_id = ? AND created_at_ms >= ? GROUP BY status`,
        )
        .all(guildId, since30d) as Array<{ status: string; cnt: number }>;

      const recentCaseRows = storage.polityDb
        .prepare(
          `SELECT rule_id, status, severity, created_at_ms
           FROM law_cases
           WHERE guild_id = ?
           ORDER BY created_at_ms DESC LIMIT 18`,
        )
        .all(guildId) as Array<Record<string, unknown>>;

      const recentCasesAnonymized = recentCaseRows.map((r) => {
        return {
          ruleId: String(r.rule_id),
          ruleName: formatRuleNameJa(String(r.rule_id)),
          status: String(r.status),
          severity: String(r.severity),
          date: new Date(Number(r.created_at_ms ?? 0)).toISOString().slice(0, 10),
        };
      });

      // Inventory of live `laws/society/*` modules + LAW.md first lines so Parliament knows existing community features
      const societyFiles = listEditableRepoFiles(ctx.host.repoDir, 'laws/society', 80);
      const societyDomainMap = new Map<string, string[]>();
      for (const rel of societyFiles) {
        const parts = rel.split('/');
        const dom = parts.length >= 3 ? `laws/society/${parts[2]}` : 'laws/society';
        const list = societyDomainMap.get(dom) ?? [];
        list.push(rel);
        societyDomainMap.set(dom, list);
      }
      const societyModules = [...societyDomainMap.entries()].map(([domainDir, files]) => {
        const lawMd = resolveEditableCodePath(ctx.host.repoDir, `${domainDir}/LAW.md`);
        let lawMdSummary = '';
        if (lawMd.ok) {
          try {
            lawMdSummary = readFileSync(lawMd.absPath, 'utf8')
              .split('\n')
              .map((l) => l.trim())
              .filter((l) => l && !l.startsWith('#'))
              .slice(0, 2)
              .join(' ')
              .slice(0, 180);
          } catch {
            // ignore
          }
        }
        return {
          domain: domainDir,
          fileCount: files.length,
          files: files.slice(0, 10),
          ...(lawMdSummary ? { summary: lawMdSummary } : {}),
        };
      });

      const recentProposalRows = storage.polityDb
        .prepare(
          `SELECT proposal_id, tier, status, title, court_approved, court_notes, social_score_json, created_at_ms
           FROM proposals WHERE guild_id = ? ORDER BY created_at_ms DESC LIMIT 12`,
        )
        .all(guildId) as Array<Record<string, unknown>>;
      const recentProposalsDetailed = recentProposalRows.map((p) => {
        const score = safeJsonParse<Record<string, unknown>>(
          String(p.social_score_json ?? ''),
          {},
        );
        return {
          proposalId: String(p.proposal_id),
          tier: String(p.tier),
          status: String(p.status),
          title: String(p.title),
          courtApproved: Boolean(p.court_approved),
          approvalRatePct: currentApprovalRate(score),
          courtNotes: String(p.court_notes ?? '').slice(0, 140),
        };
      });

      const payload = {
        currentServerRules: INITIAL_SERVER_STATUTES.map((statute) => ({
          id: statute.id,
          articleNo: statute.articleNo,
          title: statute.title,
          lines: statute.publicLines,
          rationale: statute.rationale,
          enforcementPosture: statute.enforcementPosture,
          elementsCount: statute.elements.length,
          exemptionsCount: statute.explicitExemptions.length,
          sanctionGuideline: statute.sanctionGuideline,
          arrestCriteria: statute.arrestCriteria,
          detectorRuleIds: statute.detectorRuleIds,
        })),
        policeCodeConfig: {
          bannedWordsCount: BANNED_WORDS.length,
          bannedWords: BANNED_WORDS.slice(0, 40),
          thresholds: POLICE_THRESHOLDS,
          promoChannelIds: PROMO_CHANNEL_IDS,
          floodExemptChannelCount: FLOOD_EXEMPT_CHANNEL_IDS.length,
        },
        policeCaseCountsLast30d: Object.fromEntries(caseCounts30d.map((r) => [r.status, Number(r.cnt)])),
        recentPoliceCasesAnonymized: recentCasesAnonymized,
        societyModules,
        recentProposalsDetailed,
        openDeliberations: listPublicDeliberations(storage, guildId)
          .filter((d) => d.status === 'open')
          .map((d) => ({
            deliberationId: d.deliberationId,
            threadId: d.threadId,
            title: d.title,
            readyToConclude: now >= d.closesAtMs,
          })),
        unremediatedCourtPetitions: reviewRulings(storage, guildId)
          .filter((p) => p.verdict === 'unconstitutional' && p.remediationPending)
          .map((p) => ({
            petitionId: p.petitionId,
            subject: p.subject,
            rulingSummary: p.rulingSummary,
            recommendedRemediationPaths: p.recommendedRemediationPaths,
          })),
      };

      // The initial view always includes each statute. Full details are
      // available with inspect_legal_landscape via the loop's result paging.
      if (args.overview === true) {
        return wrapUntrustedData('LEGAL_LANDSCAPE', JSON.stringify({
          currentServerRules: payload.currentServerRules.map(({ id, articleNo, title, lines }) => ({ id, articleNo, title, lines })),
          policeCaseCountsLast30d: payload.policeCaseCountsLast30d,
          recentPoliceCasesAnonymized: recentCasesAnonymized.slice(0, 5),
          societyModules: societyModules.map(({ domain }) => domain),
        }), Infinity).block;
      }

      return wrapUntrustedData('LEGAL_LANDSCAPE', JSON.stringify(payload), Infinity).block;
    }

    if (isJapanLawToolName(name)) {
      return JSON.stringify(await executeJapanLawTool(ctx, name, args));
    }

    if (name === 'read_chronicle') {
      const requestedKey = typeof args.docKey === 'string' ? args.docKey.trim() : '';
      const allDocs = listChronicleDocs(storage, guildId);
      if (allDocs.length === 0) {
        return wrapUntrustedData('CHRONICLE_DOC', JSON.stringify({ note: '白書・時代史はまだ作成されていません。' }), 2000).block;
      }
      const target = requestedKey
        ? allDocs.find((d) => d.docKey === requestedKey || d.title === requestedKey)
        : allDocs.find((d) => d.kind === 'whitepaper') ?? allDocs[0];
      if (!target) {
        return JSON.stringify({
          ok: false,
          error: `docKey が見つかりません: ${requestedKey}`,
          available: allDocs.map((d) => ({ docKey: d.docKey, kind: d.kind, title: d.title })),
        });
      }
      const payload = {
        docKey: target.docKey,
        kind: target.kind,
        title: target.title,
        version: target.version,
        contentMd: target.contentMd,
        otherDocs: allDocs
          .filter((d) => d.docKey !== target.docKey)
          .map((d) => ({ docKey: d.docKey, kind: d.kind, title: d.title, chars: d.contentMd.length })),
      };
      return wrapUntrustedData('CHRONICLE_DOC', JSON.stringify(payload), Infinity).block;
    }

    if (name === 'read_citizen_contexts') {
      const allActive = democracy ? democracy.listActiveContexts(guildId, Infinity) : [];
      const offset = Math.max(0, Math.floor(Number(args.offset ?? 0) || 0));
      const limit = Math.max(1, Math.min(40, Math.floor(Number(args.limit ?? 20) || 20)));
      const filtered = await readQuarantinedPage({
        ctx,
        guildId,
        label: 'CITIZEN_CONTEXTS',
        items: allActive.map((s) => ({ sourceId: s.userId, text: s.effectiveText })),
        offset,
        limit,
        textOffset: Math.max(0, Math.floor(Number(args.textOffset ?? 0) || 0)),
        textLimit: typeof args.textLimit === 'number' ? args.textLimit : 900,
        maxOutputChars: 10_000,
      });
      return `totalActive=${allActive.length} offset=${offset} returned=${filtered.returned} hasMore=${filtered.hasMore} nextOffset=${filtered.nextOffset}\n${filtered.block}`;
    }

    if (name === 'search_will') {
      const query = String(args.query ?? '');
      if (!democracy) return JSON.stringify({ ok: false, error: '話題検索を利用できません。' });
      const limit = typeof args.limit === 'number' ? Math.min(200, Math.max(1, Math.floor(args.limit))) : 20;
      const hits = await democracy.searchWill(guildId, query, limit);
      const evidence = await quarantineReadUntrustedItems({
        ctx,
        guildId,
        label: 'WILL_SEARCH',
        topicHint: query.slice(0, 80),
        items: hits.map((h) => ({ sourceId: h.userId, text: h.text })),
        maxOutputChars: 6000,
      });
      return 'WILL_SEARCH_SCOPE ' + JSON.stringify({ scope: 'topic_search_hits', returned: hits.length,
        hitCap: limit, mayBeTruncated: hits.length >= limit }) + '\n' + evidence;
    }

    if (name === 'slice_will') {
      if (sliceWillCalls >= INITIAL_CONSTITUTION.maxWillSliceCallsPerCycle) {
        return JSON.stringify({ ok: false, error: `slice_will 上限（${INITIAL_CONSTITUTION.maxWillSliceCallsPerCycle}回）に達しました` });
      }
      sliceWillCalls += 1;
      const cats = Array.isArray(args.categories) ? args.categories.map(String) : [];
      const res = democracy ? await democracy.sliceWill(guildId, String(args.query ?? ''), cats) : null;
      actions.push({ tool: name, ok: !!res, detail: '民意の分布を調査', atMs: now });
      if (res && Array.isArray(res.rawEntries) && res.rawEntries.length > 0) {
        const evidence = await quarantineReadUntrustedItems({
          ctx,
          guildId,
          label: 'WILL_SLICE',
          topicHint: String(args.query ?? '').slice(0, 80),
          items: res.rawEntries.map((e) => ({ sourceId: e.userId, text: e.text })),
          maxOutputChars: 6000,
        });
        return `WILL_SLICE_SCOPE ${JSON.stringify({
          scope: res.scope, eligibleCitizens: res.eligibleCitizens, totalHits: res.totalHits,
          hitCap: res.hitCap, mayBeTruncated: res.mayBeTruncated,
          classifiedHits: res.classifiedHits, unclassifiedHits: res.unclassifiedHits,
          classificationComplete: res.classificationComplete,
        })}\n${evidence}`;
      }
      const sanitizedBuckets = res
        ? {
            query: res.query,
            scope: res.scope,
            eligibleCitizens: res.eligibleCitizens,
            totalHits: res.totalHits,
            hitCap: res.hitCap,
            mayBeTruncated: res.mayBeTruncated,
            classifiedHits: res.classifiedHits,
            unclassifiedHits: res.unclassifiedHits,
            classificationComplete: res.classificationComplete,
            usedOracle: res.usedOracle,
            buckets: res.buckets.map((b) => ({
              category: b.category,
              citizenCount: b.citizenCount,
              shareOfHitsPercent: b.shareOfHitsPercent,
              shareOfClassifiedPercent: b.shareOfClassifiedPercent,
              sampleContexts: b.sampleContexts.filter((s) => !detectPromptInjection(s.text).flagged).map((s) => s.text.slice(0, 180)),
            })),
          }
        : {};
      return wrapUntrustedData('WILL_SLICE', JSON.stringify(sanitizedBuckets), 6000).block;
    }

    if (name === 'read_message_context') {
      const messageId = String(args.messageId ?? '').trim();
      if (!messageId) return JSON.stringify({ ok: false, error: '投稿IDが必要です。' });
      const rows = readPublicMessageContext(ctx, guildId, { messageId, limit: 16, fullText: true });
      if (!rows.some(m => m.id === messageId)) return JSON.stringify({ ok: false, error: '公開ログで対象を確認できません。' });
      return quarantineReadUntrustedItems({
        ctx, guildId, label: 'DISCUSSION_CONTEXT', maxOutputChars: 8900,
        items: rows.map(m => ({ sourceId: m.authorId, meta: `id=${m.id} ${m.createdAt} reply=${m.replyToMessageId ?? '-'}`, text: m.content })),
        offset: Number(args.offset) || 0, textOffset: Number(args.textOffset) || 0,
      });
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
              rawItems.push({ sourceId: m.author.bot ? 'bot' : m.author.id, meta: `id=${m.id}${m.author.bot ? ' bot' : ''}`, text: m.content.slice(0, 260) });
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
              meta: `id=${r.message_id}${Number(r.is_bot) ? ' bot' : ''}`,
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
      const query = String(args.query ?? '').trim();
      const limit = Math.max(1, Math.min(20, Math.floor(Number(args.limit ?? 12))));
      if (!query || query.length > 300) return JSON.stringify({ ok: false, error: '検索語を1〜300文字で指定してください。' });
      const archive = ctx.services.get<ArchiveLawApi>('society/archive');
      if (!archive?.searchPublicEvidence) return JSON.stringify({ ok: false, error: '公開ログを検索できません。' });
      try {
        const page = archive.searchPublicEvidence(guildId, {
          query, limit, before: args.before as PublicSearch['before'],
        });
        const filtered = await readQuarantinedPage({
          ctx, guildId, label: 'ARCHIVE_SEARCH', topicHint: query.slice(0, 80),
          items: page.messages.map(m => ({
            sourceId: m.authorId, meta: new Date(m.createdAtMs).toISOString() + ' ch=' + m.channelId + ' id=' + m.id, text: m.content,
          })),
          offset: Math.max(0, Math.floor(Number(args.offset) || 0)),
          textOffset: Math.max(0, Math.floor(Number(args.textOffset) || 0)),
          maxOutputChars: 5000,
        });
        return JSON.stringify({ nextBefore: filtered.hasMore ? null : page.nextBefore }) + '\n' + filtered.block;
      } catch {
        return JSON.stringify({ ok: false, error: '公開ログの検索を完了できません。検索条件とページ指定を確認してください。' });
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
                `SELECT m.message_id, m.channel_id, m.author_id, m.content FROM messages m
                 WHERE m.guild_id = ? AND m.deleted = 0 AND m.is_bot = 0 AND m.channel_id IN (${livePubIds.map(() => '?').join(',')}) AND m.created_at >= ?
                 ORDER BY m.created_at DESC LIMIT 3000`,
              )
              .all(guildId, ...livePubIds, sinceMs) as Array<{ channel_id: string; author_id: string; content: string }>)
          : (archDb
              .prepare(
                `SELECT m.message_id, m.channel_id, m.author_id, m.content FROM messages m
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
      const { targetPaths } = partitionTargets(ctx.host.repoDir, args.targetPaths);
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
        return JSON.stringify({ ok: false, error: '#話し合い フォーラムチャンネルが利用できないため公開議論を作成できませんでした。' });
      }
      deliberationsOpened += 1;
      actions.push({ tool: name, target: opened.deliberationId, ok: true, detail: `#話し合い へ公開議論を開設: ${opened.title}`, atMs: now });
      return JSON.stringify({ ok: true, deliberationId: opened.deliberationId, threadId: opened.threadId, closesAtIso: new Date(opened.closesAtMs).toISOString() });
    }

    if (name === 'read_deliberation_thread') {
      const threadId = String(args.threadId ?? '').trim();
      if (!threadId) return JSON.stringify({ ok: false, error: 'threadId を指定してください。' });
      const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? args.limit : 40;
      const before = typeof args.before === 'string' ? args.before : undefined;
      const offset = Math.max(0, Math.floor(Number(args.offset ?? 0) || 0));
      const res = await readPublicDeliberationMessages(ctx, threadId, limit, before);
      if (!res.ok) return JSON.stringify({ ok: false, error: res.error ?? 'read failed' });
      const filtered = await readQuarantinedPage({
        ctx,
        guildId,
        label: 'PARLIAMENT_DISCUSSION',
        topicHint: `thread:${threadId}`,
        items: res.messages.map((m) => ({ sourceId: m.authorId, meta: `${new Date(m.createdAtMs).toISOString()} id=${m.id}`, text: m.content })),
        offset,
        limit: Math.min(60, Math.max(1, Math.floor(limit))),
        textOffset: Math.max(0, Math.floor(Number(args.textOffset ?? 0) || 0)),
        maxOutputChars: 5500,
      });
      return `fetchedCount=${res.messages.length} before=${before ?? 'latest'} nextBefore=${filtered.hasMore ? 'null' : res.nextBefore ?? 'null'} offset=${offset}\n${filtered.block}`;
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
      if (countPrevious('queue_amendment') + amendmentPlans.length >= 15) {
        return JSON.stringify({ ok: false, error: '1ループあたりの改正登録上限（15件）に達しました。関連変更を1件に束ねてください。' });
      }
      const kind = args.kind === 'protect' || args.kind === 'coordinate' || args.kind === 'repeal' ? args.kind : 'build';
      const rationale = validatePolicyRationale(args.rationale);
      if (!rationale) return JSON.stringify({ ok: false, error: 'rationale に issue/currentState/proposedChange/expectedBurden/observableResult を各500字以内で指定してください。' });
      const { targetPaths, forbidden } = partitionTargets(ctx.host.repoDir, args.targetPaths);
      if (targetPaths.length === 0) {
        return JSON.stringify({
          ok: false,
          error: `有効な改正対象パスを指定してください（list_files で対象を確認）${forbidden.length ? ` / 改正禁止パス: ${forbidden.join(', ')}` : ''}`,
        });
      }
      const requestedDelibId = typeof args.deliberationId === 'string' ? args.deliberationId.trim() : '';
      const matchedDelib = requestedDelibId
        ? listPublicDeliberations(storage, guildId).find((d) => d.deliberationId === requestedDelibId && d.status !== 'closed')
        : undefined;
      const requestedPetitionId = typeof args.petitionId === 'string' ? args.petitionId.trim() : '';
      const linkedPetition = requestedPetitionId
        ? reviewRulings(storage, guildId).find(
            (petition) => petition.petitionId === requestedPetitionId && petition.verdict === 'unconstitutional' && petition.remediationPending,
          )
        : undefined;
      if ((requestedDelibId && !matchedDelib) || (requestedPetitionId && !linkedPetition)) {
        return JSON.stringify({ ok: false, error: '参照した話し合いまたは是正待ちの判決を確認してください。' });
      }
      const plan: AmendmentPlan = {
        kind,
        title: String(args.title ?? '定期法改正').slice(0, 120),
        problemStatement: String(args.problemStatement ?? '').slice(0, 600),
        evidenceSummary: String(args.evidenceSummary ?? reason).slice(0, 600),
        rationale,
        targetPaths,
        ...(draftChange ? { draftChange } : {}),
        sourceMessageIds: sourceMessageIds(args.sourceMessageIds),
        ...(matchedDelib ? { deliberationId: matchedDelib.deliberationId, deliberationThreadId: matchedDelib.threadId } : {}),
        ...(linkedPetition ? { petitionId: requestedPetitionId } : {}),
      };
      input.enqueue?.(plan);
      amendmentPlans.push(plan);
      if (matchedDelib) {
        await closePublicDeliberationThread(ctx, storage, guildId, matchedDelib.deliberationId, 'drafting', `議論を踏まえて改正案「${String(args.title ?? matchedDelib.title)}」の起草へ進みます。`).catch(err => ctx.log('warn', String(err)));
      }
      actions.push({
        tool: name,
        target: plan.title,
        ok: true,
        detail: `改正計画を登録 (${kind}): ${plan.targetPaths.join(', ')}${matchedDelib ? ` [議論連携]` : ''}${linkedPetition ? ` [違憲是正候補]` : ''}`,
        atMs: now,
      });
      return JSON.stringify({
        ok: true,
        queuedCount: amendmentPlans.length,
        acceptedPaths: plan.targetPaths,
        ignoredPaths: forbidden,
        linkedDeliberationId: matchedDelib?.deliberationId ?? null,
        linkedPetitionId: linkedPetition?.petitionId ?? null,
        petitionStillPending: Boolean(linkedPetition),
      });
    }

    return JSON.stringify({ ok: false, error: `Unknown tool: ${name}` });
  };
}
