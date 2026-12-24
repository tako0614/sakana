import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { ChannelType, PermissionFlagsBits, type Client, type Guild } from 'discord.js';
import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';
import type { LawExecutionContext } from '../../constitution/types.js';
import { UNTRUSTED_DATA_SYSTEM_RULE, wrapUntrustedData } from '../../host/physics/prompt-guard.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import type { AiMessage, AiResponse, AiToolDefinition } from '../../host/physics/types.js';
import { listAllowedPublicLawFiles } from '../../src/agent/boundary.js';
import type { DemocracyLawApi } from '../democracy/api.js';
import type { PoliceLawApi } from '../police/api.js';
import type { AmendmentPlan, GovernanceActionRecord } from './api.js';
import { observerRoleIdFor } from './brake.js';
import { listChronicleDocs } from './chronicle.js';

const PLANNER_TOOLS: readonly AiToolDefinition[] = [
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
      description: '改正可能なリポジトリコード（constitution/**, laws/**, worker/src/polity/**, src/**, tests/**）を読む（host/**・秘密設定は不可）。現行憲法・法・警察条件・Vex実装は必ずここで確認する。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          startLine: { type: 'integer' },
          endLine: { type: 'integer' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_repo_files',
      description: '改正可能領域（constitution, laws, worker/src/polity, src, tests）のファイル一覧を取得する（host/** は不可）。',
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
      description: '今回の定期サイクルで実行すべきコード改正計画を登録する。対象は constitution/**（Tier 3 憲法改正）・laws/**（通常/Tier 2 警察）・worker/src/polity/**（Tier 2 Web UI）・src/**（Bot実装）・tests/**（host/**・秘密設定は禁止）。複数件まとめて登録可能。',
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
      description: '今回の定期統治の調査・運営・改正計画の洗い出しを完了し、要約を返す。',
      parameters: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] },
    },
  },
];

const AMENDABLE_PREFIXES = ['constitution/', 'laws/', 'worker/src/polity/', 'src/', 'tests/'] as const;
const FORBIDDEN_PLANNER_PATHS = ['host/', '.git/', '.env', 'worker/wrangler.jsonc', 'worker/.dev.vars', 'credentials/'] as const;

function isAmendableRepoPath(rel: string): boolean {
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
  if (!raw || raw.includes('\0') || isAbsolute(raw)) {
    return { ok: false, error: '無効なパスです。' };
  }
  const abs = resolve(repoDir, raw);
  const rel = relative(repoDir, abs).replace(/\\/g, '/');
  if (!rel || rel.startsWith('..') || isAbsolute(rel) || !isAmendableRepoPath(rel)) {
    return { ok: false, error: `閲覧・改正対象外パスです（constitution/**, laws/**, worker/src/polity/**, src/**, tests/** のみ可）: ${rel}` };
  }
  if (!/\.(ts|js|mjs|md|json|sql)$/.test(rel)) {
    return { ok: false, error: 'テキストコードファイルのみ閲覧できます。' };
  }
  if (!existsSync(abs) || !statSync(abs).isFile()) {
    return { ok: false, error: `ファイルが見つかりません: ${rel}` };
  }
  return { ok: true, relPath: rel, absPath: abs };
}

function listEditableRepoFiles(repoDir: string, dirRel = 'laws', maxFiles = 120): string[] {
  const cleanDir = String(dirRel || 'laws').trim().replace(/^\/+/, '').replace(/\\/g, '/').replace(/\/+$/, '');
  const roots =
    cleanDir === '.' || cleanDir === ''
      ? ['constitution', 'laws', 'worker/src/polity', 'src', 'tests']
      : [cleanDir];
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
        else if (isAmendableRepoPath(rel) && /\.(ts|js|mjs|md|json)$/.test(rel)) {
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

function isPublicTextChannel(guild: Guild, channelId: string): boolean {
  const ch = guild.channels.cache.get(channelId);
  if (!ch || !('permissionsFor' in ch) || !ch.isTextBased()) return false;
  return Boolean(ch.permissionsFor(guild.roles.everyone)?.has(PermissionFlagsBits.ViewChannel));
}

export interface PlannerOutput {
  readonly summary: string;
  readonly actions: GovernanceActionRecord[];
  readonly amendmentPlans: AmendmentPlan[];
}

/**
 * Step 2: Comprehensive Periodic Governance Planner & Admin Executor (`laws/governance/planner.ts`).
 * Investigates the entire guild state in one batch, executes all needed reversible server admin
 * operations, and emits the complete list of code amendments to process in Step 3.
 */
export async function runGovernancePlanner(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  guildId: string,
  reason: string,
): Promise<PlannerOutput> {
  const actions: GovernanceActionRecord[] = [];
  const amendmentPlans: AmendmentPlan[] = [];
  let summary = '定期統治調査を完了し、現時点で追加措置は不要と判断しました。';
  let sliceWillCalls = 0;

  const client = (ctx.host.discord as { client?: Client } | null)?.client;
  const guild = client?.isReady() ? await client.guilds.fetch(guildId).catch(() => null) : null;
  if (guild) {
    await guild.channels.fetch().catch(() => null);
    await guild.roles.fetch().catch(() => null);
  }

  const executeTool = async (name: string, args: Record<string, unknown>): Promise<string> => {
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
            .filter(
              (r) =>
                !r.managed &&
                r.id !== guild.id &&
                r.id !== observerRoleIdFor() &&
                !r.permissions.has(PermissionFlagsBits.Administrator) &&
                !r.permissions.has(PermissionFlagsBits.ManageGuild) &&
                !r.permissions.has(PermissionFlagsBits.ManageRoles),
            )
            .slice(0, 30)
            .map((r) => ({ id: r.id, name: r.name }))
        : [];
      const recentProposals = storage.polityDb
        .prepare(`SELECT proposal_id, tier, status, title, court_notes, created_at_ms FROM proposals WHERE guild_id = ? ORDER BY created_at_ms DESC LIMIT 12`)
        .all(guildId);
      const vetoedRuns = storage.polityDb
        .prepare(`SELECT run_id, trigger_id, summary, started_at_ms FROM executive_runs WHERE guild_id = ? AND status = 'vetoed_reverted' ORDER BY started_at_ms DESC LIMIT 8`)
        .all(guildId);
      const negativeOverrides = storage.polityDb
        .prepare(`SELECT proposal_id, score, reason FROM citizen_overrides WHERE guild_id = ? AND score < 0 ORDER BY updated_at_ms DESC LIMIT 10`)
        .all(guildId);
      const whitepaper = listChronicleDocs(storage, guildId, 'whitepaper')[0];
      return wrapUntrustedData(
        'GUILD_GOVERNANCE_STATE',
        JSON.stringify({
          guildId,
          memberCount: guild?.memberCount ?? null,
          publicChannels,
          communityRoles,
          activeCitizensCount: willRoot?.totalCitizens ?? 0,
          willTreeOverview: willRoot
            ? {
                children: willRoot.children.map((c) => ({
                  nodeId: c.nodeId,
                  citizenCount: c.citizenCount,
                  sharePercent: c.sharePercent,
                  samples: c.sampleSnippets.map((s) => s.text.slice(0, 100)),
                })),
                directEntriesCount: willRoot.entries.length,
              }
            : null,
          policeCaseStats: police?.getCaseStats(guildId) ?? [],
          recentProposals,
          vetoedGovernanceRuns: vetoedRuns,
          negativeCitizenOverrides: negativeOverrides,
          whitepaperExcerpt: whitepaper?.contentMd.slice(0, 1200) ?? '（白書未作成）',
          publicCodeFiles: listAllowedPublicLawFiles(ctx.host.repoDir),
        }),
        6500,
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
      let lines: string[] = [];
      if (guild && isPublicTextChannel(guild, channelId)) {
        const ch = guild.channels.cache.get(channelId);
        if (ch && ch.isTextBased() && 'messages' in ch) {
          const fetched = await ch.messages.fetch({ limit }).catch(() => null);
          if (fetched) {
            lines = [...fetched.values()].reverse().map((m) => `[${m.id}] ${m.author.bot ? '[BOT]' : m.author.id}: ${m.content.slice(0, 240)}`);
          }
        }
      }
      if (lines.length === 0) {
        try {
          const rows = storage
            .getArchiveDb(true)
            .prepare(
              `SELECT m.message_id, m.author_id, m.is_bot, m.content FROM messages m JOIN channels c ON c.channel_id = m.channel_id
               WHERE m.guild_id = ? AND m.channel_id = ? AND c.is_private = 0 ORDER BY m.created_at DESC LIMIT ?`,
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
        const rows = storage
          .getArchiveDb(true)
          .prepare(
            `SELECT m.channel_id, m.author_id, m.content FROM messages m JOIN channels c ON c.channel_id = m.channel_id
             WHERE m.guild_id = ? AND c.is_private = 0 AND m.is_bot = 0 AND m.content LIKE ? ORDER BY m.created_at DESC LIMIT ?`,
          )
          .all(guildId, `%${query}%`, limit) as Array<Record<string, unknown>>;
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
      const pattern = String(args.pattern ?? '').trim().slice(0, 120);
      const isRegex = Boolean(args.isRegex);
      const days = Math.max(1, Math.min(90, Number(args.days ?? 30)));
      const sinceMs = Math.max(0, now - days * 24 * 60 * 60 * 1000);
      try {
        const rows = storage
          .getArchiveDb(true)
          .prepare(
            `SELECT m.channel_id, m.author_id, m.content FROM messages m JOIN channels c ON c.channel_id = m.channel_id
             WHERE m.guild_id = ? AND c.is_private = 0 AND m.is_bot = 0 AND m.created_at >= ? ORDER BY m.created_at DESC LIMIT 3000`,
          )
          .all(guildId, sinceMs) as Array<{ channel_id: string; author_id: string; content: string }>;
        const matcher = isRegex ? (t: string) => new RegExp(pattern, 'i').test(t) : (t: string) => t.toLowerCase().includes(pattern.toLowerCase());
        let exactHits = 0;
        const authors = new Set<string>();
        const samples: Array<{ channelId: string; snippet: string }> = [];
        for (const r of rows) {
          const txt = String(r.content ?? '');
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
      return `(${resolved.relPath} lines ${s}-${e} of ${lines.length})\n${lines
        .slice(s - 1, e)
        .map((l, i) => `${s + i}: ${l}`)
        .join('\n')}`.slice(0, 6200);
    }

    if (name === 'list_repo_files') {
      return JSON.stringify({ files: listEditableRepoFiles(ctx.host.repoDir, typeof args.dir === 'string' ? args.dir : '.') });
    }

    if (name === 'post_notice') {
      const channelId = String(args.channelId ?? '').trim();
      const content = sanitizeNoticeText(String(args.content ?? ''));
      if (!channelId || !content || !guild || !isPublicTextChannel(guild, channelId)) {
        actions.push({ tool: name, target: channelId, ok: false, detail: '公開チャンネルでないか未接続', atMs: now });
        return JSON.stringify({ ok: false, error: '公開テキストチャンネルのみ投稿可能' });
      }
      const ch = guild.channels.cache.get(channelId);
      if (ch && ch.isTextBased() && 'send' in ch) {
        const sent = await ch.send({ content });
        if (args.pin && 'pin' in sent) await sent.pin().catch(() => {});
        actions.push({ tool: name, target: channelId, ok: true, detail: content.slice(0, 140), atMs: now, undo: { kind: 'delete_message', channelId, messageId: sent.id } });
        return JSON.stringify({ ok: true, messageId: sent.id });
      }
      return JSON.stringify({ ok: false, error: 'send unavailable' });
    }

    if (name === 'manage_channel') {
      const action = String(args.action ?? '');
      const reasonText = String(args.reason ?? '定期統治による整理').slice(0, 200);
      if (!guild) return JSON.stringify({ ok: false, error: 'Discord unavailable' });
      if (action === 'create') {
        const chName = String(args.name ?? '').trim().toLowerCase().replace(/[^a-z0-9ぁ-んァ-ヶ一-龠_-]+/g, '-').slice(0, 48);
        if (!chName) return JSON.stringify({ ok: false, error: 'invalid channel name' });
        const created = await guild.channels.create({
          name: chName,
          type: ChannelType.GuildText,
          topic: typeof args.topic === 'string' ? args.topic.slice(0, 400) : undefined,
          parent: typeof args.parentId === 'string' && args.parentId ? args.parentId : undefined,
          reason: reasonText,
        });
        actions.push({
          tool: name,
          target: created.id,
          ok: true,
          detail: `チャンネル作成 #${created.name}`,
          atMs: now,
          undo: { kind: 'delete_channel', channelId: created.id },
        });
        return JSON.stringify({ ok: true, channelId: created.id, name: created.name });
      }
      const channelId = String(args.channelId ?? '').trim();
      if (!isPublicTextChannel(guild, channelId)) return JSON.stringify({ ok: false, error: '非公開チャンネルは変更禁止' });
      const targetCh = guild.channels.cache.get(channelId);
      if (!targetCh || !('edit' in targetCh)) return JSON.stringify({ ok: false, error: 'channel not editable' });
      if (action === 'update_topic') {
        const previousTopic = 'topic' in targetCh ? String(targetCh.topic ?? '') : '';
        const topic = String(args.topic ?? '').slice(0, 400);
        await targetCh.edit({ topic, reason: reasonText } as never);
        actions.push({ tool: name, target: channelId, ok: true, detail: `トピック更新: ${topic.slice(0, 100)}`, atMs: now, undo: { kind: 'restore_topic', channelId, previousTopic } });
        return JSON.stringify({ ok: true });
      }
      if (action === 'rename') {
        const previousName = targetCh.name;
        const newName = String(args.name ?? '').trim().slice(0, 48);
        if (!newName) return JSON.stringify({ ok: false, error: 'name required' });
        await targetCh.edit({ name: newName, reason: reasonText } as never);
        actions.push({ tool: name, target: channelId, ok: true, detail: `名称変更 -> #${newName}`, atMs: now, undo: { kind: 'restore_name', channelId, previousName } });
        return JSON.stringify({ ok: true });
      }
      return JSON.stringify({ ok: false, error: 'unsupported channel action' });
    }

    if (name === 'manage_community_role') {
      const userId = String(args.userId ?? '').trim();
      const roleId = String(args.roleId ?? '').trim();
      const action = String(args.action ?? '');
      const reasonText = String(args.reason ?? '').slice(0, 200);
      if (!guild) return JSON.stringify({ ok: false, error: 'Discord unavailable' });
      const role = guild.roles.cache.get(roleId);
      if (
        !role ||
        role.managed ||
        role.id === guild.id ||
        role.id === observerRoleIdFor() ||
        role.permissions.has(PermissionFlagsBits.Administrator) ||
        role.permissions.has(PermissionFlagsBits.ManageGuild) ||
        role.permissions.has(PermissionFlagsBits.ManageRoles)
      ) {
        actions.push({ tool: name, target: roleId, ok: false, detail: '特権/Observerロール操作を憲法防御で拒否', atMs: now });
        return JSON.stringify({ ok: false, error: '管理者・Observerロールは操作禁止です' });
      }
      const member = await guild.members.fetch(userId).catch(() => null);
      if (!member) return JSON.stringify({ ok: false, error: 'member not found' });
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
      const kind = args.kind === 'protect' || args.kind === 'coordinate' || args.kind === 'repeal' ? args.kind : 'build';
      const rawPaths = Array.isArray(args.targetPaths) ? args.targetPaths.map((p) => String(p).trim().replace(/^\/+/, '')) : [];
      const forbidden = rawPaths.filter((p) => !isAmendableRepoPath(p));
      const targetPaths = rawPaths.filter((p) => isAmendableRepoPath(p));
      if (rawPaths.length > 0 && targetPaths.length === 0) {
        return JSON.stringify({
          ok: false,
          error: `改正禁止パスのみが指定されました（host/**・秘密設定は物理的に変更不可）: ${forbidden.join(', ')}`,
        });
      }
      const plan: AmendmentPlan = {
        kind,
        title: String(args.title ?? '定期法改正').slice(0, 120),
        problemStatement: String(args.problemStatement ?? '').slice(0, 500),
        evidenceSummary: String(args.evidenceSummary ?? reason).slice(0, 500),
        targetPaths: targetPaths.length > 0 ? targetPaths : ['laws/police/rules.ts'],
      };
      amendmentPlans.push(plan);
      actions.push({ tool: name, target: plan.title, ok: true, detail: `改正計画を登録 (${kind}): ${plan.targetPaths.join(', ')}`, atMs: now });
      return JSON.stringify({ ok: true, queuedCount: amendmentPlans.length, acceptedPaths: plan.targetPaths, ignoredPaths: forbidden });
    }

    return JSON.stringify({ error: `Unknown tool: ${name}` });
  };

  const messages: AiMessage[] = [
    {
      role: 'system',
      content: [
        UNTRUSTED_DATA_SYSTEM_RULE,
        'あなたは Sakana Polity OS の定期統治エージェント（laws/governance/planner）です。',
        '定期的に起動され、サーバー全体の現実と市民コンテキスト {C(u)} を俯瞰調査し、「今やるべきこと」をこの1サイクルで一気にすべて実行・計画します。',
        '原則:',
        '1. 現行憲法・法・警察条件・Web UI・Bot実装は必ず read_code / list_repo_files で実コード（constitution/**, laws/**, worker/src/polity/**, src/**）を確認する。',
        '2. まず inspect_state と browse_will_tree / search_will で民意・警察の誤検知実績・過去の却下/Observer拒否履歴を確認し、同じ失敗を避ける。',
        '3. 改正区分を理解して queue_amendment を使う: Tier 1（一般 laws/**・src/**）、Tier 2（24h事前拒否窓: laws/police/**・worker/src/polity/**・*/api.ts・境界/権限ファイル）、Tier 3（憲法改正: constitution/** は閉包検査＋違憲審査＋市民開票 Score>0＋24h投票窓＋Observer明示的過半数が必要。本当に憲法パラメータや権限表を変えるべき明確な民意があるときのみ発議する）。ルールを追加・変更する前は analyze_archive_pattern で過去ログへの誤爆有無を確かめる。',
        '4. 必要なチャンネル整理・案内・一般ロール調整があればその場で実行する（過剰干渉や不要な告知は避ける。特に市民コンテキスト登録者 activeCitizensCount が 0 人の段階では、手動指示がない限り新規チャンネル作成や規制ルール追加を控えて調査・整備に留める）。',
        '5. すべて終えたら必ず finish_cycle(summary) を呼ぶ。',
      ].join('\n'),
    },
    {
      role: 'user',
      content: `定期統治サイクルを実行します。起動理由: ${reason}\nサーバー全体を調査し、やるべき運営措置の実行と必要な法改正（queue_amendment）をすべて完了して finish_cycle を呼んでください。`,
    },
  ];

  for (let step = 0; step < 10; step++) {
    const aiRes = (await ctx.host.canonicalAi({
      spec: INITIAL_CONSTITUTION.canonicalLawModel,
      tools: PLANNER_TOOLS,
      strictCanonical: true,
      guildId,
      domain: 'governance',
      role: 'periodic_governance_planner',
      maxOutputTokens: 4000,
      messages,
    })) as unknown as AiResponse;

    const toolCalls = aiRes.toolCalls ?? [];
    if (toolCalls.length === 0) {
      if (aiRes.text?.trim()) summary = aiRes.text.trim().slice(0, 600);
      break;
    }

    messages.push({
      role: 'assistant',
      content: aiRes.text || null,
      tool_calls: toolCalls,
      ...(aiRes.reasoningDetails ? { reasoning_details: aiRes.reasoningDetails } : {}),
    });

    let finished = false;
    for (const tc of toolCalls) {
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(tc.function.arguments || '{}') as Record<string, unknown>;
      } catch {
        args = {};
      }
      if (tc.function.name === 'finish_cycle') {
        summary = String(args.summary ?? summary).slice(0, 600);
        finished = true;
        messages.push({ role: 'tool', tool_call_id: tc.id, name: tc.function.name, content: '{"ok":true}' });
        break;
      }
      const out = await executeTool(tc.function.name, args);
      messages.push({ role: 'tool', tool_call_id: tc.id, name: tc.function.name, content: out.slice(0, 6500) });
    }
    if (finished) break;
  }

  return { summary, actions, amendmentPlans };
}
