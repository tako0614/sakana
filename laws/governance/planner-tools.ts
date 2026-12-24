import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { ChannelType, PermissionFlagsBits, type Guild } from 'discord.js';
import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';
import type { AiToolDefinition, LawExecutionContext } from '../../constitution/types.js';
import { wrapUntrustedData } from '../../host/physics/prompt-guard.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import { listAllowedPublicLawFiles } from '../../host/physics/public-code.js';
import type { DemocracyLawApi } from '../democracy/api.js';
import type { PoliceLawApi } from '../police/api.js';
import type { ArchiveLawApi } from '../society/archive/api.js';
import { publicChannels } from '../society/archive/lib/visibility.js';
import type { AmendmentPlan, GovernanceActionRecord } from './api.js';
import { observerRoleIdFor } from './brake.js';
import { listChronicleDocs } from './chronicle.js';

/**
 * Governance Planner Tool Definitions & Execution Handlers (`laws/governance/planner-tools.ts`).
 * Keeps `planner.ts` focused purely on the Step 2 agent loop.
 */

export const PLANNER_TOOLS: readonly AiToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'inspect_state',
      description: 'サーバー全体の現況（公開チャンネル・一般ロール・民意地図の概要・警察の事件/無罪実績・過去の却下/Observer拒否履歴・直近の改正案・公開コード一覧）を一括取得する。',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'browse_will_tree',
      description: 'Layer 2 民意トピック木を俯瞰・ズームし、市民コンテキスト {C(u)} の話題分布を読む（追加コスト0）。',
      parameters: { type: 'object', properties: { nodeId: { type: 'string' } } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_will',
      description: '任意の話題で市民の生のコンテキスト C(u) 全文を検索する（Layer 2 -> 1、追加コスト0）。',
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
      description: '検索ヒットが20人超のときのみ開票モデルで立場別に集計する（20人以下なら生C(u)を0円で返却、1サイクル上限あり）。',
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
      description: '200万件の公開ログ（archive.sqlite）をキーワード検索する。',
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
      description: '改正可能なリポジトリコード（constitution/**, laws/**, worker/src/polity/**, tests/**）を読む（host/**・秘密設定は不可）。現行憲法・法・警察条件・社会実装は必ずここで確認する。',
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
      description: '改正可能領域（constitution, laws, worker/src/polity, tests）のファイル一覧を取得する（host/** は不可）。',
      parameters: { type: 'object', properties: { dir: { type: 'string' } } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'post_notice',
      description: '公開チャンネルへ案内・整理メッセージを投稿する（全体メンション禁止、Observer拒否権で自動削除可能）。',
      parameters: {
        type: 'object',
        properties: { channelId: { type: 'string' }, content: { type: 'string' }, pin: { type: 'boolean' } },
        required: ['channelId', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'manage_channel',
      description: '公開チャンネルの作成・トピック更新・名称変更を行う（削除禁止、Observer拒否権で自動復元可能）。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['create', 'update_topic', 'rename'] },
          channelId: { type: 'string' },
          name: { type: 'string' },
          topic: { type: 'string' },
          parentId: { type: 'string' },
          reason: { type: 'string' },
        },
        required: ['action', 'reason'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'manage_community_role',
      description: '一般コミュニティロールの付与・解除を行う（管理者・Observerロールは禁止、Observer拒否権で復元可能）。',
      parameters: {
        type: 'object',
        properties: {
          userId: { type: 'string' },
          roleId: { type: 'string' },
          action: { type: 'string', enum: ['add', 'remove'] },
          reason: { type: 'string' },
        },
        required: ['userId', 'roleId', 'action', 'reason'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'queue_amendment',
      description: '今回のループで実行すべきコード改正を登録する。対象は constitution/**（Tier 3 憲法）・laws/**（通常/Tier 2 警察・社会実装）・worker/src/polity/**（Tier 2 Web UI）・tests/**（host/**・秘密設定は禁止）。密接に連動する同一Tierの変更は1件にまとめ、異なるTierや独立した論点は別々に登録する（最大15件）。',
      parameters: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['build', 'coordinate', 'protect', 'repeal'] },
          title: { type: 'string' },
          problemStatement: { type: 'string' },
          evidenceSummary: { type: 'string' },
          targetPaths: { type: 'array', items: { type: 'string' } },
        },
        required: ['kind', 'title', 'problemStatement', 'evidenceSummary', 'targetPaths'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'finish_cycle',
      description: '今回のループの調査・運営実行・改正登録を完了し、要約を返す。',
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
  if (!existsSync(abs) || !statSync(abs).isFile()) return { ok: false, error: `ファイルが見つかりません: ${rel}` };
  return { ok: true, relPath: rel, absPath: abs };
}

const PRIVILEGED_ROLE_PERMS = [
  PermissionFlagsBits.Administrator,
  PermissionFlagsBits.ManageGuild,
  PermissionFlagsBits.ManageRoles,
  PermissionFlagsBits.BanMembers,
  PermissionFlagsBits.KickMembers,
  PermissionFlagsBits.ModerateMembers,
  PermissionFlagsBits.ManageChannels,
  PermissionFlagsBits.ManageMessages,
  PermissionFlagsBits.ManageWebhooks,
  PermissionFlagsBits.MentionEveryone,
] as const;

function isPrivilegedRole(role: { readonly managed: boolean; readonly id: string; readonly permissions: { has(p: bigint): boolean } }, guildId: string): boolean {
  if (role.managed || role.id === guildId || role.id === observerRoleIdFor()) return true;
  return PRIVILEGED_ROLE_PERMS.some((perm) => role.permissions.has(perm));
}

function isSafeArchiveRegex(pattern: string): boolean {
  if (!pattern || pattern.length > 100) return false;
  // Reject classic catastrophic backtracking constructs (nested quantifiers / backreferences)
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
  const out: string[] = [];
  for (const r of roots) {
    if (FORBIDDEN_PLANNER_PATHS.some((p) => r === p.replace(/\/$/, '') || r.startsWith(p))) continue;
    const start = resolve(repoDir, r);
    const relStart = relative(repoDir, start).replace(/\\/g, '/');
    if (relStart.startsWith('..') || !existsSync(start)) continue;
    const walk = (dir: string) => {
      if (out.length >= maxFiles) return;
      for (const entry of readdirSync(dir)) {
        if (entry === '.git' || entry === 'node_modules' || entry === 'dist') continue;
        const full = join(dir, entry);
        const rel = relative(repoDir, full).replace(/\\/g, '/');
        if (FORBIDDEN_PLANNER_PATHS.some((p) => rel === p || rel.startsWith(p))) continue;
        const st = statSync(full);
        if (st.isDirectory()) walk(full);
        else if (isAmendableRepoPath(rel) && /\.(?:tsx?|js|mjs|md|json|sql)$/.test(rel)) {
          out.push(rel);
          if (out.length >= maxFiles) return;
        }
      }
    };
    if (statSync(start).isDirectory()) walk(start);
    else if (isAmendableRepoPath(relStart)) out.push(relStart);
  }
  return [...new Set(out)].sort();
}

function sanitizeNoticeText(text: string): string {
  return String(text ?? '')
    .replace(/@everyone/gi, '@\u200beveryone')
    .replace(/@here/gi, '@\u200bhere')
    .trim()
    .slice(0, 1800);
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

function isPublicTextChannel(guild: Guild, channelId: string): boolean {
  const ch = guild.channels.cache.get(channelId);
  if (!ch || !('permissionsFor' in ch) || !ch.isTextBased()) return false;
  return Boolean(ch.permissionsFor(guild.roles.everyone)?.has(PermissionFlagsBits.ViewChannel));
}

export const MAX_DIRECT_NOTICES_PER_CYCLE = 2;
export const MAX_CHANNEL_MUTATIONS_PER_CYCLE = 3;
export const MAX_ROLE_MUTATIONS_PER_CYCLE = 5;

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
  let noticeCalls = 0;
  let channelMutationCalls = 0;
  let roleMutationCalls = 0;

  return async (name: string, args: Record<string, unknown>): Promise<string> => {
    const now = ctx.now();
    const democracy = ctx.services.get<DemocracyLawApi>('democracy');
    const police = ctx.services.get<PoliceLawApi>('police');

    if (name === 'inspect_state') {
      const willRoot = democracy ? await democracy.browseWillTree(guildId).catch(() => null) : null;
      const publicChannels = guild
        ? [...guild.channels.cache.values()]
            .filter((ch) => ch.isTextBased() && isPublicTextChannel(guild, ch.id))
            .slice(0, 40)
            .map((ch) => ({ id: ch.id, name: ch.name, topic: 'topic' in ch ? String(ch.topic ?? '').slice(0, 120) : '' }))
        : [];
      const communityRoles = guild
        ? [...guild.roles.cache.values()]
            .filter((r) => !isPrivilegedRole(r, guild.id))
            .slice(0, 30)
            .map((r) => ({ id: r.id, name: r.name }))
        : [];
      const recentProposals = storage.polityDb
        .prepare(`SELECT proposal_id, tier, status, title, court_notes, created_at_ms FROM proposals WHERE guild_id = ? ORDER BY created_at_ms DESC LIMIT 12`)
        .all(guildId);
      const vetoedRuns = storage.polityDb
        .prepare(`SELECT run_id, trigger_id, summary, started_at_ms FROM executive_runs WHERE guild_id = ? AND status = 'vetoed_reverted' ORDER BY started_at_ms DESC LIMIT 8`)
        .all(guildId);
      const whitepaper = listChronicleDocs(storage, guildId, 'whitepaper')[0];
      const epochDocs = listChronicleDocs(storage, guildId, 'epoch').slice(0, 8);
      const dossierDocs = listChronicleDocs(storage, guildId, 'dossier').slice(0, 6);
      const activeSlots = democracy ? democracy.listActiveContexts(guildId, 2000) : [];
      const activeHumanCount = activeSlots.filter((s) => s.source === 'human').length;
      const activeAutoCount = activeSlots.filter((s) => s.source === 'auto_draft').length;
      const ctxStatsRow = storage.polityDb
        .prepare(
          `SELECT
             SUM(CASE WHEN LENGTH(TRIM(human_text)) > 0 THEN 1 ELSE 0 END) AS totalHumanRows,
             SUM(CASE WHEN LENGTH(TRIM(human_text)) = 0 AND deleted_at_ms IS NULL AND LENGTH(TRIM(auto_draft)) > 0 THEN 1 ELSE 0 END) AS totalAutoRows,
             SUM(CASE WHEN deleted_at_ms IS NOT NULL THEN 1 ELSE 0 END) AS deletedCount
           FROM citizen_contexts WHERE guild_id = ?`,
        )
        .get(guildId) as { totalHumanRows?: number; totalAutoRows?: number; deletedCount?: number } | undefined;
      return wrapUntrustedData(
        'GUILD_GOVERNANCE_STATE',
        JSON.stringify({
          guildId,
          memberCount: guild?.memberCount ?? null,
          publicChannels,
          communityRoles,
          activeCitizensCount: willRoot?.totalCitizens ?? activeSlots.length,
          citizenContextStats: {
            activeHumanCount,
            activeAutoDraftCount: activeAutoCount,
            dormantCount: Math.max(0, Number(ctxStatsRow?.totalHumanRows ?? 0) + Number(ctxStatsRow?.totalAutoRows ?? 0) - activeSlots.length),
            deletedCount: Number(ctxStatsRow?.deletedCount ?? 0),
          },
          willTreeOverview: willRoot
            ? {
                children: willRoot.children.map((c) => ({
                  nodeId: c.nodeId,
                  citizenCount: c.citizenCount,
                  sharePercent: c.sharePercent,
                  samples: c.sampleSnippets.map((s) => s.text.slice(0, 100)),
                })),
                directEntries: willRoot.entries.slice(0, 15).map((e) => ({
                  source: e.source,
                  text: e.text.slice(0, 140),
                })),
              }
            : null,
          policeCaseStats: police?.getCaseStats(guildId) ?? [],
          recentProposals,
          vetoedGovernanceRuns: vetoedRuns,
          whitepaperExcerpt: whitepaper?.contentMd.slice(0, 2200) ?? '（白書未作成）',
          historicalEpochs: epochDocs.map((d) => ({ title: d.title, excerpt: d.contentMd.slice(0, 240) })),
          topicDossiers: dossierDocs.map((d) => ({ title: d.title, excerpt: d.contentMd.slice(0, 220) })),
          publicCodeFiles: listAllowedPublicLawFiles(ctx.host.repoDir),
        }),
        8500,
      ).block;
    }

    if (name === 'browse_will_tree') {
      const res = democracy ? await democracy.browseWillTree(guildId, typeof args.nodeId === 'string' ? args.nodeId : undefined) : null;
      return wrapUntrustedData('WILL_TREE', JSON.stringify(res ?? { totalCitizens: 0 }), 6000).block;
    }

    if (name === 'search_will') {
      const hits = democracy ? await democracy.searchWill(guildId, String(args.query ?? ''), typeof args.limit === 'number' ? args.limit : 20) : [];
      return wrapUntrustedData('WILL_SEARCH', JSON.stringify(hits), 6000).block;
    }

    if (name === 'slice_will') {
      if (sliceWillCalls >= INITIAL_CONSTITUTION.maxWillSliceCallsPerCycle) {
        return JSON.stringify({ ok: false, error: `slice_will 上限（${INITIAL_CONSTITUTION.maxWillSliceCallsPerCycle}回）に達しました` });
      }
      sliceWillCalls += 1;
      const cats = Array.isArray(args.categories) ? args.categories.map(String) : [];
      const res = democracy ? await democracy.sliceWill(guildId, String(args.query ?? ''), cats) : null;
      return wrapUntrustedData('WILL_SLICE', JSON.stringify(res ?? {}), 6000).block;
    }

    if (name === 'read_channel_messages') {
      const channelId = String(args.channelId ?? '').trim();
      const limit = Math.max(1, Math.min(40, Number(args.limit ?? 20)));
      // Strictly fail-closed if live Discord confirms this channel is private (never fall back to stale archive.sqlite!).
      if (guild && !isPublicTextChannel(guild, channelId)) {
        return JSON.stringify({ ok: false, error: '非公開チャンネルまたは存在しないチャンネルのため閲覧禁止です。' });
      }
      let lines: string[] = [];
      if (guild) {
        const ch = guild.channels.cache.get(channelId);
        if (ch && ch.isTextBased() && 'messages' in ch) {
          const fetched = await ch.messages.fetch({ limit }).catch(() => null);
          if (fetched) lines = [...fetched.values()].reverse().map((m) => `[${m.id}] ${m.author.bot ? '[BOT]' : m.author.id}: ${m.content.slice(0, 240)}`);
        }
      }
      if (lines.length === 0) {
        try {
          const archDb = storage.getArchiveDb(true);
          const pub = offlinePublicChannelSql(archDb);
          const rows = archDb
            .prepare(
              `SELECT m.message_id, m.author_id, m.is_bot, m.content FROM messages m ${pub.join}
               WHERE m.guild_id = ? AND m.channel_id = ? AND m.deleted = 0 AND ${pub.where} ORDER BY m.created_at DESC LIMIT ?`,
            )
            .all(guildId, channelId, limit) as Array<Record<string, unknown>>;
          lines = rows.reverse().map((r) => `[${r.message_id}] ${Number(r.is_bot) ? '[BOT]' : r.author_id}: ${String(r.content ?? '').slice(0, 240)}`);
        } catch {
          lines = [];
        }
      }
      return wrapUntrustedData('CHANNEL_MESSAGES', lines.join('\n') || '（公開メッセージなし）', 5000).block;
    }

    if (name === 'search_archive') {
      const query = String(args.query ?? '').trim().slice(0, 80);
      const limit = Math.max(1, Math.min(25, Number(args.limit ?? 12)));
      if (!query) return '（検索語なし）';
      try {
        // Always route through ArchiveLawApi / live public-channel allowlist so private role-only channels NEVER leak!
        const archiveApi = ctx.services.get<ArchiveLawApi>('society/archive');
        if (archiveApi && typeof archiveApi.searchPublicMessages === 'function') {
          const hits = archiveApi.searchPublicMessages(guildId, query, limit);
          return wrapUntrustedData(
            'ARCHIVE_SEARCH',
            hits.map((r) => `[ch:${r.channelId} u:${r.authorId}] ${r.content.slice(0, 200)}`).join('\n') || '（一致なし）',
            4500,
          ).block;
        }
        const livePubIds = guild ? publicChannels(guildId, guild) : null;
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
        return wrapUntrustedData(
          'ARCHIVE_SEARCH',
          rows.map((r) => `[ch:${r.channel_id} u:${r.author_id}] ${String(r.content ?? '').slice(0, 200)}`).join('\n') || '（一致なし）',
          4500,
        ).block;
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
        const livePubIds = guild ? publicChannels(guildId, guild) : null;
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

    if (name === 'post_notice') {
      if (noticeCalls >= MAX_DIRECT_NOTICES_PER_CYCLE) {
        actions.push({ tool: name, target: String(args.channelId ?? ''), ok: false, detail: `1サイクルの投稿上限（${MAX_DIRECT_NOTICES_PER_CYCLE}件）超過`, atMs: now });
        return JSON.stringify({ ok: false, error: `1サイクルあたりの公開投稿は最大 ${MAX_DIRECT_NOTICES_PER_CYCLE} 件までです。` });
      }
      const channelId = String(args.channelId ?? '').trim();
      const content = sanitizeNoticeText(String(args.content ?? ''));
      if (!channelId || !content || !guild || !isPublicTextChannel(guild, channelId)) {
        actions.push({ tool: name, target: channelId, ok: false, detail: '公開チャンネルでないか未接続', atMs: now });
        return JSON.stringify({ ok: false, error: '公開テキストチャンネルのみ投稿可能' });
      }
      const ch = guild.channels.cache.get(channelId);
      if (ch && ch.isTextBased() && 'send' in ch) {
        noticeCalls += 1;
        const sent = await ch.send({ content });
        if (args.pin && 'pin' in sent) await sent.pin().catch(() => {});
        actions.push({ tool: name, target: channelId, ok: true, detail: content.slice(0, 140), atMs: now, undo: { kind: 'delete_message', channelId, messageId: sent.id } });
        return JSON.stringify({ ok: true, messageId: sent.id });
      }
      return JSON.stringify({ ok: false, error: 'send unavailable' });
    }

    if (name === 'manage_channel') {
      if (channelMutationCalls >= MAX_CHANNEL_MUTATIONS_PER_CYCLE) {
        actions.push({ tool: name, target: String(args.channelId ?? args.name ?? ''), ok: false, detail: `1サイクルのチャンネル操作上限（${MAX_CHANNEL_MUTATIONS_PER_CYCLE}件）超過`, atMs: now });
        return JSON.stringify({ ok: false, error: `1サイクルあたりのチャンネル作成・変更は最大 ${MAX_CHANNEL_MUTATIONS_PER_CYCLE} 件までです。` });
      }
      const action = String(args.action ?? '');
      const reasonText = String(args.reason ?? '定期統治による整理').slice(0, 200);
      if (!guild) return JSON.stringify({ ok: false, error: 'Discord unavailable' });
      if (action === 'create') {
        const chName = String(args.name ?? '').trim().toLowerCase().replace(/[^a-z0-9ぁ-んァ-ヶ一-龠_-]+/g, '-').slice(0, 48);
        if (!chName) return JSON.stringify({ ok: false, error: 'invalid channel name' });
        let safeParentId: string | undefined;
        if (typeof args.parentId === 'string' && args.parentId.trim()) {
          const parentCh = guild.channels.cache.get(args.parentId.trim());
          const parentIsPublic = Boolean(
            parentCh &&
              parentCh.type === ChannelType.GuildCategory &&
              'permissionsFor' in parentCh &&
              parentCh.permissionsFor(guild.roles.everyone)?.has(PermissionFlagsBits.ViewChannel),
          );
          if (!parentIsPublic) {
            return JSON.stringify({ ok: false, error: '非公開または無効なカテゴリ配下へのチャンネル作成は禁止です' });
          }
          safeParentId = parentCh!.id;
        }
        channelMutationCalls += 1;
        const created = await guild.channels.create({
          name: chName,
          type: ChannelType.GuildText,
          topic: typeof args.topic === 'string' ? args.topic.slice(0, 400) : undefined,
          parent: safeParentId,
          reason: reasonText,
        });
        actions.push({ tool: name, target: created.id, ok: true, detail: `チャンネル作成 #${created.name}`, atMs: now, undo: { kind: 'delete_channel', channelId: created.id } });
        return JSON.stringify({ ok: true, channelId: created.id, name: created.name });
      }
      const channelId = String(args.channelId ?? '').trim();
      if (!isPublicTextChannel(guild, channelId)) return JSON.stringify({ ok: false, error: '非公開チャンネルは変更禁止' });
      const targetCh = guild.channels.cache.get(channelId);
      if (!targetCh || !('edit' in targetCh)) return JSON.stringify({ ok: false, error: 'channel not editable' });
      if (action === 'update_topic') {
        channelMutationCalls += 1;
        const previousTopic = 'topic' in targetCh ? String(targetCh.topic ?? '') : '';
        const topic = String(args.topic ?? '').slice(0, 400);
        await targetCh.edit({ topic, reason: reasonText } as never);
        actions.push({ tool: name, target: channelId, ok: true, detail: `トピック更新: ${topic.slice(0, 100)}`, atMs: now, undo: { kind: 'restore_topic', channelId, previousTopic } });
        return JSON.stringify({ ok: true });
      }
      if (action === 'rename') {
        channelMutationCalls += 1;
        const previousName = targetCh.name;
        const newName = String(args.name ?? '').trim().toLowerCase().replace(/[^a-z0-9ぁ-んァ-ヶ一-龠_-]+/g, '-').slice(0, 48);
        if (!newName) return JSON.stringify({ ok: false, error: 'name required' });
        await targetCh.edit({ name: newName, reason: reasonText } as never);
        actions.push({ tool: name, target: channelId, ok: true, detail: `名称変更 -> #${newName}`, atMs: now, undo: { kind: 'restore_name', channelId, previousName } });
        return JSON.stringify({ ok: true });
      }
      return JSON.stringify({ ok: false, error: 'unsupported channel action' });
    }

    if (name === 'manage_community_role') {
      if (roleMutationCalls >= MAX_ROLE_MUTATIONS_PER_CYCLE) {
        actions.push({ tool: name, target: String(args.roleId ?? ''), ok: false, detail: `1サイクルのロール操作上限（${MAX_ROLE_MUTATIONS_PER_CYCLE}件）超過`, atMs: now });
        return JSON.stringify({ ok: false, error: `1サイクルあたりのコミュニティロール調整は最大 ${MAX_ROLE_MUTATIONS_PER_CYCLE} 件までです。` });
      }
      const userId = String(args.userId ?? '').trim();
      const roleId = String(args.roleId ?? '').trim();
      const action = String(args.action ?? '');
      const reasonText = String(args.reason ?? '定期統治による調整').slice(0, 200);
      if (!guild) return JSON.stringify({ ok: false, error: 'Discord unavailable' });
      const role = guild.roles.cache.get(roleId);
      if (!role || isPrivilegedRole(role, guild.id)) {
        actions.push({ tool: name, target: roleId, ok: false, detail: '特権/モデレーター/Observerロール操作を憲法防御で拒否', atMs: now });
        return JSON.stringify({ ok: false, error: '管理者・モデレーター・Observerロールは操作禁止です' });
      }
      const member = await guild.members.fetch(userId).catch(() => null);
      if (!member) return JSON.stringify({ ok: false, error: 'member not found' });
      roleMutationCalls += 1;
      if (action === 'add') await member.roles.add(roleId, reasonText);
      else if (action === 'remove') await member.roles.remove(roleId, reasonText);
      else return JSON.stringify({ ok: false, error: 'invalid role action' });
      actions.push({
        tool: name,
        target: `${userId}:${role.name}`,
        ok: true,
        detail: `${action} @${role.name}: ${reasonText}`,
        atMs: now,
        undo: { kind: 'revert_role', userId, roleId, undoAction: action === 'add' ? 'remove' : 'add' },
      });
      return JSON.stringify({ ok: true });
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
      const plan: AmendmentPlan = {
        kind,
        title: String(args.title ?? '定期法改正').slice(0, 120),
        problemStatement: String(args.problemStatement ?? '').slice(0, 600),
        evidenceSummary: String(args.evidenceSummary ?? reason).slice(0, 600),
        targetPaths,
      };
      amendmentPlans.push(plan);
      actions.push({ tool: name, target: plan.title, ok: true, detail: `改正計画を登録 (${kind}): ${plan.targetPaths.join(', ')}`, atMs: now });
      return JSON.stringify({ ok: true, queuedCount: amendmentPlans.length, acceptedPaths: plan.targetPaths, ignoredPaths: forbidden });
    }

    return JSON.stringify({ error: `Unknown tool: ${name}` });
  };
}
