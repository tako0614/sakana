import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Client,
  type Guild,
} from 'discord.js';
import { INITIAL_CONSTITUTION } from '../../../constitution/charter.js';
import type { LawExecutionContext, LawModule, RuntimeEvent } from '../../../constitution/types.js';
import { UNTRUSTED_DATA_SYSTEM_RULE, wrapUntrustedData } from '../../../host/physics/prompt-guard.js';
import type { PolityStorage } from '../../../host/physics/storage.js';
import type { AiMessage, AiResponse, AiToolDefinition, SignedHumanAction } from '../../../host/physics/types.js';
import { listAllowedPublicLawFiles, resolveAllowedPublicLawPath } from '../../../src/agent/boundary.js';
import type { WebPortalSyncApi } from '../../society/web-portal/api.js';
import type { ChronicleLawApi } from '../chronicle/api.js';
import type { ContextDemocracyLawApi } from '../context-democracy/api.js';
import type { CourtLawApi } from '../court/api.js';
import type { ParliamentLawApi } from '../parliament/api.js';
import { DEFAULT_FULL_VERIFY_COMMAND } from '../parliament/index.js';
import type { TriggerEngineApi, TriggerFiredEvent } from '../triggers/api.js';
import type {
  ExecutiveActionRecord,
  ExecutiveLawApi,
  ExecutiveRunRecord,
  ExecutiveUndoPayload,
  ExecutiveVetoTally,
  GovernanceIssueRecord,
} from './api.js';

const EXECUTIVE_TOOLS: readonly AiToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'inspect_server_state',
      description:
        'サーバーの現行構造（公開チャンネル一覧・ロール・市民枠 C(u) 件数と内容・進行中の改正案・稼働中コードファイル一覧）を取得する。',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_channel_messages',
      description: '指定した公開チャンネルの直近メッセージを読む（非公開チャンネルは読取不可）。',
      parameters: {
        type: 'object',
        properties: {
          channelId: { type: 'string' },
          limit: { type: 'integer', description: '最大40件' },
        },
        required: ['channelId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_archive',
      description: '全期間公開ログ（archive.sqlite）をキーワード検索し、過去の経緯や同様の議論を調査する。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          limit: { type: 'integer' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'browse_will_tree',
      description: 'Layer 2 民意トピック木を俯瞰・ズームし、市民コンテキスト {C(u)} の話題分布を確認する（LLM追加コスト0）。',
      parameters: { type: 'object', properties: { nodeId: { type: 'string' } } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_will',
      description: '任意の話題キーワードで関連する市民の生のコンテキスト C(u) 全文を検索する（Layer 2 -> 1、LLM追加コスト0）。',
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
        properties: {
          query: { type: 'string' },
          categories: { type: 'array', items: { type: 'string' }, description: '分類したい観点（最大6個）' },
        },
        required: ['query', 'categories'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'inspect_governance_feedback',
      description: '単一の課題キュー、過去の却下・Observer拒否・ロールバック理由、市民マイナス異議、誤検知（弁明認容）件数、トリガー発火/空振り統計を一括取得する。起案や措置の前に必ず参照して同じ失敗を避ける。',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'analyze_archive_pattern',
      description: '直近の公開ログ（archive.sqlite）に対してキーワードまたは正規表現を当て、実際のヒット数・人数・誤爆サンプルを実測する。',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string' },
          isRegex: { type: 'boolean' },
          days: { type: 'integer', description: '調査対象日数（1〜90、既定30）' },
        },
        required: ['pattern'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_chronicle_and_gaps',
      description: '最新のコミュニティ現況白書と方向性ギャップ報告を読む。必要なら白書を更新してから返す。',
      parameters: {
        type: 'object',
        properties: {
          refresh: { type: 'boolean', description: 'true の場合、最新ログで白書・ギャップを再編纂してから読む' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_code',
      description: '稼働中の公開コード（constitution/**, laws/**, worker/src/polity/**）を読む。現行法は必ずこのコードで確認する。',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'post_governance_notice',
      description: '公開チャンネルに案内・整理・注意喚起メッセージを投稿する（全体メンション禁止、Observer拒否権で自動削除可能）。',
      parameters: {
        type: 'object',
        properties: {
          channelId: { type: 'string' },
          content: { type: 'string' },
          pin: { type: 'boolean' },
        },
        required: ['channelId', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'manage_channel',
      description: '公開チャンネルの新規作成・トピック更新・名称変更を行う（既存チャンネルの削除は禁止、変更はObserver拒否権で復元可能）。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['create', 'update_topic', 'rename'] },
          channelId: { type: 'string', description: 'update_topic / rename 時の対象チャンネルID' },
          name: { type: 'string', description: 'create / rename 時のチャンネル名' },
          topic: { type: 'string', description: 'トピック説明文' },
          parentId: { type: 'string', description: 'create 時の親カテゴリID（任意）' },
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
      description: '一般コミュニティロールの付与・解除を行う（管理者・Observerロールは操作禁止、Observer拒否権で復元可能）。',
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
      name: 'refer_violation_to_court',
      description: '検知した荒らし・スパム・重大な迷惑行為を独立司法（organs/court）へ付託する。対象者へ非公開DMで弁明機会を与え最小制約で審理される。',
      parameters: {
        type: 'object',
        properties: {
          userId: { type: 'string' },
          ruleId: { type: 'string' },
          channelId: { type: 'string' },
          messageId: { type: 'string' },
          severity: { type: 'string', enum: ['low', 'medium', 'high'] },
          evidenceSummary: { type: 'string' },
        },
        required: ['userId', 'ruleId', 'severity', 'evidenceSummary'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'initiate_legislation',
      description: '法整備・コード修正・新機能/新トリガー・Web UI 改善が必要と判断した際、即座に議会（organs/parliament）を起動してコードパッチ起草・検証・審査・提出まで実行する。',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          problemStatement: { type: 'string' },
          evidenceSummary: { type: 'string' },
          targetPaths: {
            type: 'array',
            items: { type: 'string' },
            description: '調査・変更対象の実在するリポジトリパス（例: laws/organs/triggers/index.ts, laws/society/community-life/index.ts, worker/src/polity/views.ts）',
          },
        },
        required: ['title', 'problemStatement', 'evidenceSummary', 'targetPaths'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'finish_cycle',
      description: '今回の自律統治サイクルを完了し、調査結果と実施した措置（または措置不要の理由）を簡潔にまとめる。',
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

const governCommandData = new SlashCommandBuilder()
  .setName('govern')
  .setDescription('自律統治エージェントの状態確認・即時起動（Observer向け）')
  .addSubcommand((sc) =>
    sc
      .setName('run')
      .setDescription('今すぐ自律統治・法整備調査サイクルを実行します')
      .addStringOption((o) => o.setName('focus').setDescription('重点的に調査・対応してほしいテーマ（任意）').setRequired(false)),
  )
  .addSubcommand((sc) => sc.setName('status').setDescription('稼働中のトリガーと直近の自律統治履歴を表示します'));

function observerRoleIdFor(): string | null {
  return (process.env.POLITY_OBSERVER_ROLE_ID ?? process.env.GOVERNANCE_OBSERVER_ROLE_ID ?? '').trim() || null;
}

function noticeChannelIdFor(): string | null {
  return (process.env.POLITY_NOTICE_CHANNEL_ID ?? process.env.POLITY_PARLIAMENT_CHANNEL_ID ?? process.env.GOVERNANCE_CHANNEL_ID ?? '').trim() || null;
}

function sanitizeNoticeText(text: string): string {
  return String(text ?? '')
    .replace(/@everyone/gi, '@\u200beveryone')
    .replace(/@here/gi, '@\u200bhere')
    .trim()
    .slice(0, 1800);
}

/**
 * Autonomous Executive Governor Agent with Observer Veto Brake (`organs/executive`).
 *
 * - Woken immediately by code-defined triggers (`organs/triggers`) or `/govern`.
 * - Investigates live Discord channels, full archive, `{C(u)}` slots, chronicle, and live code.
 * - Executes reversible Discord administration (notices, channel org, community roles) and escalates
 *   violations to `organs/court` and code changes to `organs/parliament`.
 * - Pure Context Democracy + Observer Veto: no polls; Observers can veto & automatically revert
 *   any executive action via simple majority (`reject > approve`, 0 votes = kept).
 */
export function createExecutiveLaw(): LawModule<ExecutiveLawApi> {
  let ctxRef: LawExecutionContext | null = null;
  let runningCycle = false;

  const getStorage = (): PolityStorage => {
    const s = ctxRef?.host.storage as PolityStorage | null | undefined;
    if (!s) throw new Error('PolityStorage not bound to organs/executive');
    return s;
  };

  const getDiscordClient = (): Client | null => {
    const c = (ctxRef?.host.discord as { client?: Client } | null)?.client;
    return c?.isReady() ? c : null;
  };

  const isPublicTextChannel = (guild: Guild, channelId: string): boolean => {
    const ch = guild.channels.cache.get(channelId);
    if (!ch || !('permissionsFor' in ch) || !ch.isTextBased()) return false;
    const perms = ch.permissionsFor(guild.roles.everyone);
    return Boolean(perms?.has(PermissionFlagsBits.ViewChannel));
  };

  const rowToRun = (r: Record<string, unknown>): ExecutiveRunRecord => ({
    runId: String(r.run_id),
    guildId: String(r.guild_id),
    triggerId: String(r.trigger_id),
    triggerReason: String(r.trigger_reason),
    status: String(r.status) as ExecutiveRunRecord['status'],
    summary: String(r.summary ?? ''),
    actions: JSON.parse(String(r.actions_json || '[]')) as ExecutiveActionRecord[],
    initiatedProposalId: r.initiated_proposal_id ? String(r.initiated_proposal_id) : null,
    discordChannelId: r.discord_channel_id ? String(r.discord_channel_id) : null,
    discordMessageId: r.discord_message_id ? String(r.discord_message_id) : null,
    vetoTally: JSON.parse(String(r.veto_tally_json || '{"approve":0,"reject":0}')) as ExecutiveVetoTally,
    startedAtMs: Number(r.started_at_ms),
    finishedAtMs: r.finished_at_ms ? Number(r.finished_at_ms) : null,
  });

  const renderRunReportContent = (run: ExecutiveRunRecord): string => {
    const statusLabel = run.status === 'vetoed_reverted' ? '拒否・取消済み' : run.status === 'failed' ? 'エラー' : '実行済み（無投票で維持）';
    const actionLines = run.actions
      .slice(0, 8)
      .map((a) => `- \`${a.tool}\` (${a.reverted ? '取消済' : a.ok ? 'OK' : 'NG'}): ${a.detail.slice(0, 110)}`);
    return [
      `**[自律統治報告]** トリガー: \`${run.triggerId}\` (\`${run.runId}\`)`,
      `状態: \`${statusLabel}\` ｜ Observer拒否権: 維持 \`${run.vetoTally.approve}\` / 拒否 \`${run.vetoTally.reject}\``,
      run.summary.slice(0, 350),
      ...actionLines,
    ].join('\n');
  };

  const buildVetoButtons = (runId: string, disabled = false): ActionRowBuilder<ButtonBuilder> =>
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`polity:exec:approve:${runId}`)
        .setLabel('維持')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(disabled),
      new ButtonBuilder()
        .setCustomId(`polity:exec:veto:${runId}`)
        .setLabel('拒否・取消')
        .setStyle(ButtonStyle.Danger)
        .setDisabled(disabled),
    );

  const persistRun = (run: ExecutiveRunRecord): void => {
    const storage = getStorage();
    storage.polityDb
      .prepare(
        `INSERT INTO executive_runs (
          run_id, guild_id, trigger_id, trigger_reason, status, summary,
          actions_json, initiated_proposal_id, discord_channel_id, discord_message_id,
          veto_tally_json, started_at_ms, finished_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(run_id) DO UPDATE SET
          status = excluded.status,
          summary = excluded.summary,
          actions_json = excluded.actions_json,
          initiated_proposal_id = excluded.initiated_proposal_id,
          discord_channel_id = COALESCE(excluded.discord_channel_id, executive_runs.discord_channel_id),
          discord_message_id = COALESCE(excluded.discord_message_id, executive_runs.discord_message_id),
          veto_tally_json = excluded.veto_tally_json,
          finished_at_ms = excluded.finished_at_ms`,
      )
      .run(
        run.runId,
        run.guildId,
        run.triggerId,
        run.triggerReason,
        run.status,
        run.summary,
        JSON.stringify(run.actions),
        run.initiatedProposalId,
        run.discordChannelId ?? null,
        run.discordMessageId ?? null,
        JSON.stringify(run.vetoTally),
        run.startedAtMs,
        run.finishedAtMs,
      );

    const portal = ctxRef?.services.get<WebPortalSyncApi>('society/web-portal');
    if (portal?.isConfigured()) {
      void portal
        .syncExecutiveRun({
          guildId: run.guildId,
          runId: run.runId,
          triggerId: run.triggerId,
          triggerReason: run.triggerReason,
          status: run.status,
          summary: run.summary,
          actions: run.actions,
          initiatedProposalId: run.initiatedProposalId,
          vetoTally: run.vetoTally,
          startedAtMs: run.startedAtMs,
          finishedAtMs: run.finishedAtMs,
        })
        .catch(() => {});
    }
  };

  const executeUndoOnDiscord = async (guild: Guild | null, undo: ExecutiveUndoPayload): Promise<boolean> => {
    if (!guild) return true; // Test/offline mode counts as cleanly reverted
    try {
      if (undo.kind === 'delete_message') {
        const ch = await guild.channels.fetch(undo.channelId).catch(() => null);
        if (ch && ch.isTextBased() && 'messages' in ch) {
          const msg = await ch.messages.fetch(undo.messageId).catch(() => null);
          if (msg) await msg.delete().catch(() => {});
        }
        return true;
      }
      if (undo.kind === 'restore_topic') {
        const ch = await guild.channels.fetch(undo.channelId).catch(() => null);
        if (ch && 'edit' in ch) {
          await ch.edit({ topic: undo.previousTopic, reason: 'Observer veto revert' } as never);
        }
        return true;
      }
      if (undo.kind === 'restore_name') {
        const ch = await guild.channels.fetch(undo.channelId).catch(() => null);
        if (ch && 'edit' in ch) {
          await ch.edit({ name: undo.previousName, reason: 'Observer veto revert' } as never);
        }
        return true;
      }
      if (undo.kind === 'revert_role') {
        const member = await guild.members.fetch(undo.userId).catch(() => null);
        if (member) {
          if (undo.undoAction === 'remove') await member.roles.remove(undo.roleId, 'Observer veto revert');
          else await member.roles.add(undo.roleId, 'Observer veto revert');
        }
        return true;
      }
    } catch {
      return false;
    }
    return false;
  };

  const rowToIssue = (r: Record<string, unknown>): GovernanceIssueRecord => ({
    issueId: String(r.issue_id),
    guildId: String(r.guild_id),
    fingerprint: String(r.fingerprint),
    source: String(r.source) as GovernanceIssueRecord['source'],
    priority: Number(r.priority ?? 50),
    status: String(r.status) as GovernanceIssueRecord['status'],
    title: String(r.title),
    summary: String(r.summary),
    evidence: JSON.parse(String(r.evidence_json || '{}')) as Record<string, unknown>,
    targetDomains: JSON.parse(String(r.target_domains_json || '[]')) as string[],
    cooldownUntilMs: Number(r.cooldown_until_ms ?? 0),
    linkedProposalId: r.linked_proposal_id ? String(r.linked_proposal_id) : null,
    createdAtMs: Number(r.created_at_ms ?? 0),
    updatedAtMs: Number(r.updated_at_ms ?? 0),
  });

  const api: ExecutiveLawApi = {
    enqueueIssue(input): GovernanceIssueRecord {
      const storage = getStorage();
      const now = ctxRef?.now() ?? Date.now();
      const existing = storage.polityDb
        .prepare(`SELECT * FROM governance_issues WHERE guild_id = ? AND fingerprint = ?`)
        .get(input.guildId, input.fingerprint) as Record<string, unknown> | undefined;

      // Respect active cooldown after rejection/veto to avoid thrashing the same rejected idea
      if (existing && String(existing.status) === 'cooldown' && Number(existing.cooldown_until_ms ?? 0) > now) {
        return rowToIssue(existing);
      }

      const issueId = existing ? String(existing.issue_id) : `iss-${now}-${randomUUID().slice(0, 6)}`;
      const priority = Math.max(1, Math.min(100, input.priority ?? 50));
      storage.polityDb
        .prepare(
          `INSERT INTO governance_issues (
            issue_id, guild_id, fingerprint, source, priority, status, title, summary,
            evidence_json, target_domains_json, cooldown_until_ms, linked_proposal_id, created_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, 0, NULL, ?, ?)
          ON CONFLICT(guild_id, fingerprint) DO UPDATE SET
            source = excluded.source,
            priority = MAX(governance_issues.priority, excluded.priority),
            status = 'open',
            title = excluded.title,
            summary = excluded.summary,
            evidence_json = excluded.evidence_json,
            target_domains_json = excluded.target_domains_json,
            updated_at_ms = excluded.updated_at_ms`,
        )
        .run(
          issueId,
          input.guildId,
          input.fingerprint.slice(0, 160),
          input.source,
          priority,
          input.title.slice(0, 160),
          input.summary.slice(0, 500),
          JSON.stringify(input.evidence ?? {}),
          JSON.stringify(input.targetDomains ?? []),
          now,
          now,
        );
      const saved = storage.polityDb
        .prepare(`SELECT * FROM governance_issues WHERE issue_id = ?`)
        .get(issueId) as Record<string, unknown>;
      return rowToIssue(saved);
    },

    listOpenIssues(guildId, limit = 20): GovernanceIssueRecord[] {
      const storage = getStorage();
      const now = ctxRef?.now() ?? Date.now();
      const rows = storage.polityDb
        .prepare(
          `SELECT * FROM governance_issues
           WHERE guild_id = ? AND (status = 'open' OR (status = 'cooldown' AND cooldown_until_ms <= ?))
           ORDER BY priority DESC, updated_at_ms DESC LIMIT ?`,
        )
        .all(guildId, now, limit) as Array<Record<string, unknown>>;
      return rows.map(rowToIssue);
    },

    resolveIssue(guildId, issueId, linkedProposalId = null): void {
      const storage = getStorage();
      const now = ctxRef?.now() ?? Date.now();
      storage.polityDb
        .prepare(
          `UPDATE governance_issues
           SET status = 'resolved', linked_proposal_id = COALESCE(?, linked_proposal_id), updated_at_ms = ?
           WHERE guild_id = ? AND issue_id = ?`,
        )
        .run(linkedProposalId, now, guildId, issueId);
    },

    listExecutiveRuns(guildId, limit = 25): ExecutiveRunRecord[] {
      const storage = getStorage();
      const rows = storage.polityDb
        .prepare(`SELECT * FROM executive_runs WHERE guild_id = ? ORDER BY started_at_ms DESC LIMIT ?`)
        .all(guildId, limit) as Array<Record<string, unknown>>;
      return rows.map(rowToRun);
    },

    async recordObserverVetoVote(input) {
      const storage = getStorage();
      const obsRole = observerRoleIdFor();
      if (obsRole && !input.actorRoleIds.includes(obsRole)) {
        return { ok: false, reverted: false, tally: { approve: 0, reject: 0 }, message: 'Observer ロール保持者のみ拒否権を行使できます。' };
      }
      const row = storage.polityDb
        .prepare(`SELECT * FROM executive_runs WHERE guild_id = ? AND run_id = ?`)
        .get(input.guildId, input.runId) as Record<string, unknown> | undefined;
      if (!row) {
        return { ok: false, reverted: false, tally: { approve: 0, reject: 0 }, message: '該当の統治記録が見つかりません。' };
      }

      const run = rowToRun(row);
      const votesKey = `exec_veto_votes:${input.runId}`;
      const existingRow = storage.polityDb
        .prepare(`SELECT value_json FROM law_kv WHERE domain = 'organs/executive' AND key = ?`)
        .get(votesKey) as { value_json?: string } | undefined;
      const votesMap: Record<string, 'approve' | 'veto'> = existingRow?.value_json
        ? (JSON.parse(existingRow.value_json) as Record<string, 'approve' | 'veto'>)
        : {};
      votesMap[input.actorUserId] = input.choice;

      const now = ctxRef?.now() ?? Date.now();
      storage.polityDb
        .prepare(
          `INSERT INTO law_kv (domain, key, value_json, updated_at_ms) VALUES ('organs/executive', ?, ?, ?)
           ON CONFLICT(domain, key) DO UPDATE SET value_json = excluded.value_json, updated_at_ms = excluded.updated_at_ms`,
        )
        .run(votesKey, JSON.stringify(votesMap), now);

      let approve = 0;
      let reject = 0;
      for (const v of Object.values(votesMap)) {
        if (v === 'approve') approve += 1;
        else reject += 1;
      }
      const tally: ExecutiveVetoTally = { approve, reject };

      let reverted = run.status === 'vetoed_reverted';
      let nextStatus = run.status;
      let nextActions = [...run.actions];

      // Simple-majority Observer veto: reject > approve triggers automatic undo of reversible Discord actions!
      if (!reverted && reject > approve) {
        const client = getDiscordClient();
        const guild = client ? await client.guilds.fetch(input.guildId).catch(() => null) : null;
        nextActions = [];
        for (const act of run.actions) {
          if (act.undo && !act.reverted) {
            const undone = await executeUndoOnDiscord(guild, act.undo);
            nextActions.push({ ...act, reverted: undone });
          } else {
            nextActions.push(act);
          }
        }
        reverted = true;
        nextStatus = 'vetoed_reverted';
        // Record cooldown feedback into single issue queue so Executive learns from Observer veto
        try {
          storage.polityDb
            .prepare(
              `INSERT INTO governance_issues (
                issue_id, guild_id, fingerprint, source, priority, status, title, summary,
                evidence_json, target_domains_json, cooldown_until_ms, linked_proposal_id, created_at_ms, updated_at_ms
              ) VALUES (?, ?, ?, 'veto_feedback', 85, 'cooldown', ?, ?, ?, '[]', ?, NULL, ?, ?)
              ON CONFLICT(guild_id, fingerprint) DO UPDATE SET
                status = 'cooldown',
                summary = excluded.summary,
                cooldown_until_ms = excluded.cooldown_until_ms,
                updated_at_ms = excluded.updated_at_ms`,
            )
            .run(
              `iss-${now}-${run.runId.slice(-6)}`,
              input.guildId,
              `exec_veto:${run.triggerId}`,
              `Observer拒否フィードバック: ${run.triggerId}`,
              `自律措置 (${run.runId}) が Observer 拒否により取消: ${run.summary.slice(0, 260)}`,
              JSON.stringify({ runId: run.runId, tally, actions: nextActions.map((a) => ({ tool: a.tool, detail: a.detail })) }),
              now + 24 * 60 * 60 * 1000,
              now,
              now,
            );
        } catch {
          // Non-fatal
        }
        ctxRef?.host.auditAppend?.({
          eventType: 'executive_run_vetoed_reverted',
          guildId: input.guildId,
          payload: { runId: run.runId, tally, revertedActions: nextActions.filter((a) => a.reverted).length },
        });
      }

      const updatedRun: ExecutiveRunRecord = {
        ...run,
        status: nextStatus,
        actions: nextActions,
        vetoTally: tally,
      };
      persistRun(updatedRun);

      // Update Discord report card live if present
      const client = getDiscordClient();
      if (client && updatedRun.discordChannelId && updatedRun.discordMessageId) {
        const ch = await client.channels.fetch(updatedRun.discordChannelId).catch(() => null);
        if (ch && ch.isTextBased() && 'messages' in ch) {
          const msg = await ch.messages.fetch(updatedRun.discordMessageId).catch(() => null);
          if (msg) {
            await msg
              .edit({
                content: renderRunReportContent(updatedRun),
                components: [buildVetoButtons(updatedRun.runId, reverted)],
              })
              .catch(() => {});
          }
        }
      }

      return {
        ok: true,
        reverted,
        tally,
        message: reverted
          ? `Observer 拒否権が成立（維持 ${approve} / 拒否 ${reject}）し、対象措置を自動取消しました。`
          : `投票を記録しました（維持 ${approve} / 拒否 ${reject}）。`,
      };
    },

    async handleTrigger(trigger: TriggerFiredEvent): Promise<ExecutiveRunRecord> {
      if (!ctxRef) throw new Error('organs/executive not initialized');
      const startedAtMs = ctxRef.now();
      const runId = `exec-${startedAtMs}-${randomUUID().slice(0, 6)}`;
      const actions: ExecutiveActionRecord[] = [];
      let initiatedProposalId: string | null = null;

      if (runningCycle) {
        return {
          runId,
          guildId: trigger.guildId,
          triggerId: trigger.triggerId,
          triggerReason: trigger.reason,
          status: 'completed',
          summary: '別の自律統治サイクルが実行中のためスキップしました。',
          actions: [],
          initiatedProposalId: null,
          vetoTally: { approve: 0, reject: 0 },
          startedAtMs,
          finishedAtMs: ctxRef.now(),
        };
      }

      runningCycle = true;
      persistRun({
        runId,
        guildId: trigger.guildId,
        triggerId: trigger.triggerId,
        triggerReason: trigger.reason,
        status: 'running',
        summary: '調査・判断を実行中…',
        actions: [],
        initiatedProposalId: null,
        vetoTally: { approve: 0, reject: 0 },
        startedAtMs,
        finishedAtMs: null,
      });

      let finalSummary = '調査を完了し、現時点で追加措置は不要と判断しました。';
      let status: ExecutiveRunRecord['status'] = 'completed';

      try {
        const storage = getStorage();
        const client = getDiscordClient();
        const guild = client ? await client.guilds.fetch(trigger.guildId).catch(() => null) : null;
        if (guild) {
          await guild.channels.fetch().catch(() => null);
          await guild.roles.fetch().catch(() => null);
        }

        let sliceWillCallsThisCycle = 0;

        const executeTool = async (name: string, args: Record<string, unknown>): Promise<string> => {
          const now = ctxRef!.now();

          if (name === 'inspect_server_state') {
            const contextDem = ctxRef!.services.get<ContextDemocracyLawApi>('organs/context-democracy');
            const willRoot = contextDem ? await contextDem.browseWillTree(trigger.guildId).catch(() => null) : null;
            const publicChannels = guild
              ? [...guild.channels.cache.values()]
                  .filter((ch) => ch.isTextBased() && isPublicTextChannel(guild, ch.id))
                  .slice(0, 40)
                  .map((ch) => ({
                    id: ch.id,
                    name: ch.name,
                    topic: 'topic' in ch ? String(ch.topic ?? '').slice(0, 120) : '',
                    parentId: ch.parentId ?? null,
                  }))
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
            const openProposals = storage.polityDb
              .prepare(`SELECT proposal_id, tier, status, title FROM proposals WHERE guild_id = ? ORDER BY created_at_ms DESC LIMIT 10`)
              .all(trigger.guildId);
            const openIssues = api.listOpenIssues(trigger.guildId, 10);
            const codeFiles = listAllowedPublicLawFiles(ctxRef!.host.repoDir);
            return JSON.stringify({
              guildId: trigger.guildId,
              memberCount: guild?.memberCount ?? null,
              noticeChannelId: noticeChannelIdFor(),
              publicChannels,
              communityRoles,
              activeCitizenSlotsCount: willRoot?.totalCitizens ?? 0,
              willTreeSummary: willRoot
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
              openIssues: openIssues.map((i) => ({ issueId: i.issueId, source: i.source, priority: i.priority, title: i.title, summary: i.summary })),
              recentProposals: openProposals,
              publicCodeFiles: codeFiles,
            });
          }

          if (name === 'browse_will_tree') {
            const contextDem = ctxRef!.services.get<ContextDemocracyLawApi>('organs/context-democracy');
            if (!contextDem) return JSON.stringify({ error: 'organs/context-democracy unavailable' });
            const res = await contextDem.browseWillTree(trigger.guildId, typeof args.nodeId === 'string' ? args.nodeId : undefined);
            return wrapUntrustedData('WILL_TREE', JSON.stringify(res), 6000).block;
          }

          if (name === 'search_will') {
            const contextDem = ctxRef!.services.get<ContextDemocracyLawApi>('organs/context-democracy');
            if (!contextDem) return JSON.stringify({ error: 'organs/context-democracy unavailable' });
            const hits = await contextDem.searchWill(
              trigger.guildId,
              String(args.query ?? ''),
              typeof args.limit === 'number' ? args.limit : 20,
            );
            return wrapUntrustedData('WILL_SEARCH', JSON.stringify(hits), 6000).block;
          }

          if (name === 'slice_will') {
            if (sliceWillCallsThisCycle >= INITIAL_CONSTITUTION.maxWillSliceCallsPerCycle) {
              return JSON.stringify({ ok: false, error: `slice_will 呼び出し上限（${INITIAL_CONSTITUTION.maxWillSliceCallsPerCycle}回/サイクル）に達しました。search_will を使用してください。` });
            }
            const contextDem = ctxRef!.services.get<ContextDemocracyLawApi>('organs/context-democracy');
            if (!contextDem) return JSON.stringify({ error: 'organs/context-democracy unavailable' });
            sliceWillCallsThisCycle += 1;
            const categories = Array.isArray(args.categories) ? args.categories.map(String) : [];
            const sliced = await contextDem.sliceWill(trigger.guildId, String(args.query ?? ''), categories);
            return wrapUntrustedData('WILL_SLICE', JSON.stringify(sliced), 6000).block;
          }

          if (name === 'inspect_governance_feedback') {
            const rejectedProposals = storage.polityDb
              .prepare(
                `SELECT proposal_id, status, title, court_notes, created_at_ms
                 FROM proposals
                 WHERE guild_id = ? AND status IN ('rejected', 'rolled_back', 'boot_rollback', 'court_rejected', 'sandbox_failed')
                 ORDER BY created_at_ms DESC LIMIT 10`,
              )
              .all(trigger.guildId);
            const vetoedRuns = storage.polityDb
              .prepare(
                `SELECT run_id, trigger_id, summary, veto_tally_json, started_at_ms
                 FROM executive_runs
                 WHERE guild_id = ? AND status = 'vetoed_reverted'
                 ORDER BY started_at_ms DESC LIMIT 10`,
              )
              .all(trigger.guildId);
            const citizenOverrides = storage.polityDb
              .prepare(
                `SELECT proposal_id, score, reason, updated_at_ms
                 FROM citizen_overrides
                 WHERE guild_id = ? AND score < 0
                 ORDER BY updated_at_ms DESC LIMIT 15`,
              )
              .all(trigger.guildId);
            const courtStats = storage.polityDb
              .prepare(
                `SELECT rule_id, status, COUNT(*) AS count
                 FROM law_cases
                 WHERE guild_id = ?
                 GROUP BY rule_id, status`,
              )
              .all(trigger.guildId);
            const triggerMetrics = storage.polityDb
              .prepare(`SELECT trigger_id, fired_count, action_taken_count, no_action_count, last_fired_ms FROM trigger_metrics WHERE guild_id = ?`)
              .all(trigger.guildId);
            const issueQueue = storage.polityDb
              .prepare(
                `SELECT issue_id, source, priority, status, title, summary, cooldown_until_ms
                 FROM governance_issues
                 WHERE guild_id = ? AND status IN ('open', 'cooldown')
                 ORDER BY priority DESC, updated_at_ms DESC LIMIT 15`,
              )
              .all(trigger.guildId);
            return wrapUntrustedData(
              'GOVERNANCE_FEEDBACK',
              JSON.stringify({
                issueQueue,
                rejectedOrRolledBackProposals: rejectedProposals,
                vetoedExecutiveRuns: vetoedRuns,
                negativeCitizenOverrides: citizenOverrides,
                courtCaseStatsByRule: courtStats,
                triggerMetrics,
              }),
              6000,
            ).block;
          }

          if (name === 'analyze_archive_pattern') {
            const pattern = String(args.pattern ?? '').trim().slice(0, 120);
            const isRegex = Boolean(args.isRegex);
            const days = Math.max(1, Math.min(90, Number(args.days ?? 30)));
            const arch = storage.getArchiveDb(true);
            if (!arch || !pattern) return JSON.stringify({ ok: false, error: 'pattern or archive unavailable' });
            const sinceMs = Math.max(0, now - days * 24 * 60 * 60 * 1000);
            try {
              const rows = arch
                .prepare(
                  `SELECT m.channel_id, m.author_id, m.content, m.created_at
                   FROM messages m JOIN channels c ON c.channel_id = m.channel_id
                   WHERE m.guild_id = ? AND c.is_private = 0 AND m.is_bot = 0 AND m.created_at >= ?
                   ORDER BY m.created_at DESC LIMIT 3000`,
                )
                .all(trigger.guildId, sinceMs) as Array<{ channel_id: string; author_id: string; content: string; created_at: number }>;

              let matcher: (text: string) => boolean;
              if (isRegex) {
                const re = new RegExp(pattern, 'i');
                matcher = (text) => re.test(text);
              } else {
                const needle = pattern.toLowerCase();
                matcher = (text) => text.toLowerCase().includes(needle);
              }

              const matched: Array<{ channelId: string; authorId: string; snippet: string }> = [];
              const authors = new Set<string>();
              const channels = new Set<string>();
              for (const r of rows) {
                const text = String(r.content ?? '');
                if (matcher(text)) {
                  authors.add(String(r.author_id));
                  channels.add(String(r.channel_id));
                  if (matched.length < 10) {
                    matched.push({ channelId: String(r.channel_id), authorId: String(r.author_id), snippet: text.slice(0, 140) });
                  }
                }
              }
              return wrapUntrustedData(
                'ARCHIVE_PATTERN_ANALYSIS',
                JSON.stringify({
                  pattern,
                  isRegex,
                  daysScanned: days,
                  messagesScanned: rows.length,
                  hitCount: matched.length === 10 ? `${authors.size}人以上 / 多数一致` : matched.length,
                  exactHits: rows.filter((r) => matcher(String(r.content ?? ''))).length,
                  distinctAuthors: authors.size,
                  distinctChannels: channels.size,
                  samples: matched,
                }),
                4500,
              ).block;
            } catch (err) {
              return JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) });
            }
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
                  lines = [...fetched.values()]
                    .reverse()
                    .map((m) => `[${m.id}] ${m.author.bot ? '[BOT]' : m.author.id}: ${m.content.slice(0, 260)}`);
                }
              }
            }
            if (lines.length === 0) {
              const arch = storage.getArchiveDb(true);
              if (arch) {
                try {
                  const rows = arch
                    .prepare(
                      `SELECT m.message_id, m.author_id, m.is_bot, m.content
                       FROM messages m JOIN channels c ON c.channel_id = m.channel_id
                       WHERE m.guild_id = ? AND m.channel_id = ? AND c.is_private = 0
                       ORDER BY m.created_at DESC LIMIT ?`,
                    )
                    .all(trigger.guildId, channelId, limit) as Array<Record<string, unknown>>;
                  lines = rows
                    .reverse()
                    .map((r) => `[${r.message_id}] ${Number(r.is_bot) ? '[BOT]' : r.author_id}: ${String(r.content ?? '').slice(0, 260)}`);
                } catch {
                  lines = [];
                }
              }
            }
            return wrapUntrustedData('CHANNEL_MESSAGES', lines.join('\n') || '（公開メッセージなし）', 5000).block;
          }

          if (name === 'search_archive') {
            const query = String(args.query ?? '').trim().slice(0, 80);
            const limit = Math.max(1, Math.min(25, Number(args.limit ?? 12)));
            const arch = storage.getArchiveDb(true);
            if (!arch || !query) return '（検索結果なし）';
            try {
              const rows = arch
                .prepare(
                  `SELECT m.channel_id, m.author_id, m.content
                   FROM messages m JOIN channels c ON c.channel_id = m.channel_id
                   WHERE m.guild_id = ? AND c.is_private = 0 AND m.is_bot = 0 AND m.content LIKE ?
                   ORDER BY m.created_at DESC LIMIT ?`,
                )
                .all(trigger.guildId, `%${query}%`, limit) as Array<Record<string, unknown>>;
              const body = rows.map((r) => `[ch:${r.channel_id} u:${r.author_id}] ${String(r.content ?? '').slice(0, 220)}`).join('\n');
              return wrapUntrustedData('ARCHIVE_SEARCH', body || '（一致なし）', 4500).block;
            } catch {
              return '（アーカイブ検索不可）';
            }
          }

          if (name === 'read_chronicle_and_gaps') {
            const chronicle = ctxRef!.services.get<ChronicleLawApi>('organs/chronicle');
            if (args.refresh && chronicle) {
              await chronicle.compileChronicleAndGaps(trigger.guildId).catch(() => null);
            }
            const docs = storage.polityDb
              .prepare(`SELECT doc_key, kind, title, content_md FROM chronicle_docs WHERE guild_id = ? ORDER BY updated_at_ms DESC LIMIT 4`)
              .all(trigger.guildId) as Array<Record<string, unknown>>;
            const text = docs
              .map((d) => `### ${String(d.title)} (${String(d.kind)})\n${String(d.content_md).slice(0, 1400)}`)
              .join('\n\n');
            return wrapUntrustedData('CHRONICLE', text || '（白書未編纂）', 5500).block;
          }

          if (name === 'read_code') {
            const reqPath = String(args.path ?? '');
            const resolved = resolveAllowedPublicLawPath(ctxRef!.host.repoDir, reqPath);
            if (!resolved.ok || !resolved.absPath) {
              return JSON.stringify({ ok: false, error: resolved.error ?? 'denied' });
            }
            return readFileSync(resolved.absPath, 'utf8').slice(0, 5000);
          }

          if (name === 'post_governance_notice') {
            const channelId = String(args.channelId ?? '').trim();
            const content = sanitizeNoticeText(String(args.content ?? ''));
            if (!channelId || !content) {
              return JSON.stringify({ ok: false, error: 'channelId と content が必要です' });
            }
            if (!guild || !isPublicTextChannel(guild, channelId)) {
              actions.push({ tool: name, target: channelId, ok: false, detail: '公開テキストチャンネルではないか未接続', atMs: now });
              return JSON.stringify({ ok: false, error: '公開テキストチャンネルへのみ投稿可能です' });
            }
            const ch = guild.channels.cache.get(channelId);
            if (ch && ch.isTextBased() && 'send' in ch) {
              const sent = await ch.send({ content });
              if (args.pin && 'pin' in sent) {
                await sent.pin().catch(() => {});
              }
              actions.push({
                tool: name,
                target: channelId,
                ok: true,
                detail: content.slice(0, 140),
                atMs: now,
                undo: { kind: 'delete_message', channelId, messageId: sent.id },
              });
              return JSON.stringify({ ok: true, messageId: sent.id });
            }
            return JSON.stringify({ ok: false, error: '送信不可チャンネル' });
          }

          if (name === 'manage_channel') {
            const action = String(args.action ?? '');
            const reason = String(args.reason ?? '自律統治エージェントによる整理').slice(0, 200);
            if (!guild) {
              actions.push({ tool: name, target: action, ok: false, detail: 'Discord未接続', atMs: now });
              return JSON.stringify({ ok: false, error: 'Discord guild unavailable' });
            }
            if (action === 'create') {
              const chName = String(args.name ?? '').trim().toLowerCase().replace(/[^a-z0-9ぁ-んァ-ヶ一-龠_-]+/g, '-').slice(0, 48);
              if (!chName) return JSON.stringify({ ok: false, error: 'invalid channel name' });
              const created = await guild.channels.create({
                name: chName,
                type: ChannelType.GuildText,
                topic: typeof args.topic === 'string' ? args.topic.slice(0, 400) : undefined,
                parent: typeof args.parentId === 'string' && args.parentId ? args.parentId : undefined,
                reason,
              });
              actions.push({ tool: name, target: created.id, ok: true, detail: `チャンネル作成 #${created.name}: ${reason}`, atMs: now });
              return JSON.stringify({ ok: true, channelId: created.id, name: created.name });
            }
            const channelId = String(args.channelId ?? '').trim();
            if (!isPublicTextChannel(guild, channelId)) {
              return JSON.stringify({ ok: false, error: '非公開チャンネルは変更できません' });
            }
            const targetCh = guild.channels.cache.get(channelId);
            if (!targetCh || !('edit' in targetCh)) return JSON.stringify({ ok: false, error: 'channel not editable' });
            if (action === 'update_topic') {
              const previousTopic = 'topic' in targetCh ? String(targetCh.topic ?? '') : '';
              const topic = String(args.topic ?? '').slice(0, 400);
              await targetCh.edit({ topic, reason } as never);
              actions.push({
                tool: name,
                target: channelId,
                ok: true,
                detail: `トピック更新: ${topic.slice(0, 100)}`,
                atMs: now,
                undo: { kind: 'restore_topic', channelId, previousTopic },
              });
              return JSON.stringify({ ok: true });
            }
            if (action === 'rename') {
              const previousName = targetCh.name;
              const newName = String(args.name ?? '').trim().slice(0, 48);
              if (!newName) return JSON.stringify({ ok: false, error: 'name required' });
              await targetCh.edit({ name: newName, reason } as never);
              actions.push({
                tool: name,
                target: channelId,
                ok: true,
                detail: `名称変更 -> #${newName}`,
                atMs: now,
                undo: { kind: 'restore_name', channelId, previousName },
              });
              return JSON.stringify({ ok: true });
            }
            return JSON.stringify({ ok: false, error: 'unsupported channel action' });
          }

          if (name === 'manage_community_role') {
            const userId = String(args.userId ?? '').trim();
            const roleId = String(args.roleId ?? '').trim();
            const action = String(args.action ?? '');
            const reason = String(args.reason ?? '').slice(0, 200);
            if (!guild) return JSON.stringify({ ok: false, error: 'Discord guild unavailable' });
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
            if (action === 'add') await member.roles.add(roleId, reason);
            else if (action === 'remove') await member.roles.remove(roleId, reason);
            else return JSON.stringify({ ok: false, error: 'invalid role action' });
            actions.push({
              tool: name,
              target: `${userId}:${role.name}`,
              ok: true,
              detail: `${action} @${role.name}: ${reason}`,
              atMs: now,
              undo: { kind: 'revert_role', userId, roleId, undoAction: action === 'add' ? 'remove' : 'add' },
            });
            return JSON.stringify({ ok: true });
          }

          if (name === 'refer_violation_to_court') {
            const court = ctxRef!.services.get<CourtLawApi>('organs/court');
            if (!court) return JSON.stringify({ ok: false, error: 'organs/court unavailable' });
            const severity = args.severity === 'high' || args.severity === 'low' ? args.severity : 'medium';
            const filed = await court.fileViolationCase({
              guildId: trigger.guildId,
              ruleId: String(args.ruleId ?? 'executive/detected-disruption'),
              targetUserId: String(args.userId ?? ''),
              channelId: typeof args.channelId === 'string' ? args.channelId : null,
              messageId: typeof args.messageId === 'string' ? args.messageId : null,
              severity,
              evidenceSummary: String(args.evidenceSummary ?? '自律統治検知による付託').slice(0, 400),
            });
            actions.push({ tool: name, target: filed.caseId, ok: true, detail: `司法へ付託 (${severity}): ${filed.ruleId}`, atMs: now });
            return JSON.stringify({ ok: true, caseId: filed.caseId, status: filed.status });
          }

          if (name === 'initiate_legislation') {
            const parliament = ctxRef!.services.get<ParliamentLawApi>('organs/parliament');
            if (!parliament) return JSON.stringify({ ok: false, error: 'organs/parliament unavailable' });
            const targetPaths = Array.isArray(args.targetPaths)
              ? args.targetPaths.map(String).filter((p) => p.startsWith('laws/') || p.startsWith('worker/src/polity/'))
              : [];
            const targetDomains = targetPaths
              .filter((p) => p.startsWith('laws/'))
              .map((p) => p.split('/').slice(1, 3).join('/'))
              .filter(Boolean);
            const comparison = await parliament.draftAndCompareCandidatesForGap(
              trigger.guildId,
              {
                gapId: `exec-gap-${now}`,
                kind: 'build',
                title: String(args.title ?? '自律法整備').slice(0, 120),
                problemStatement: String(args.problemStatement ?? '').slice(0, 500),
                evidenceSummary: String(args.evidenceSummary ?? trigger.reason).slice(0, 500),
                targetDomains: targetDomains.length > 0 ? [...new Set(targetDomains)] : ['organs/triggers'],
              },
              {
                readablePaths: targetPaths.length > 0 ? targetPaths : undefined,
                verifyCommand: DEFAULT_FULL_VERIFY_COMMAND,
              },
            );
            if (comparison.winner) {
              initiatedProposalId = comparison.winner.proposalId;
            }
            actions.push({
              tool: name,
              target: comparison.winner?.proposalId ?? 'no_winner',
              ok: Boolean(comparison.winner),
              detail: comparison.winner
                ? `改正案を提出: ${comparison.winner.title} (${comparison.winner.status})`
                : comparison.comparisonRationale,
              atMs: now,
            });
            return JSON.stringify({
              ok: Boolean(comparison.winner),
              proposalId: comparison.winner?.proposalId ?? null,
              status: comparison.winner?.status ?? 'none',
              rationale: comparison.comparisonRationale,
            });
          }

          return JSON.stringify({ error: `Unknown tool: ${name}` });
        };

        const wrappedTrigger = wrapUntrustedData(
          'TRIGGER_EVENT',
          JSON.stringify({
            triggerId: trigger.triggerId,
            priority: trigger.priority,
            reason: trigger.reason,
            evidence: trigger.evidence,
          }),
          2000,
        );

        const messages: AiMessage[] = [
          {
            role: 'system',
            content: [
              UNTRUSTED_DATA_SYSTEM_RULE,
              'あなたは Sakana Polity OS の自律行政・統治エージェント（organs/executive）です。',
              'あなたの使命は、市民コンテキスト枠 {C(u)} と公開ログ・現実のサーバー状況にもとづき、必要な調査・サーバー運営（案内・チャンネル整理・ロール整備）・違反の司法付託・法コード改正の即時起案（initiate_legislation）を迅速に完遂することです。',
              '重要原則:',
              '1. 現行法は必ず read_code で確認した constitution/** と laws/** の実コードのみを正本とする。過去ログに現れる旧体制の「法案 #XX」等のチャット発言を現行法と誤認してはいけない。',
              '2. まず inspect_server_state や inspect_governance_feedback で現実・過去の却下/拒否/誤検知・単一課題キューを確認し、browse_will_tree / search_will で市民の生のコンテキスト {C(u)} を agentic に調べる。新しいルールや閾値変更を考える際は analyze_archive_pattern で過去ログへの誤爆有無も実測する。',
              '3. メンバーの自由を制限する制裁は直接行わず、明確な荒らし・スパム・侵害のみ refer_violation_to_court で独立司法（非公開DM弁明手続）へ付託する。',
              '4. 仕組み・ルール・トリガー・Bot機能・Web UI のコード改修（不要・誤爆ルールの削減や単純化を含む）が必要だと判断したら、クールダウン中でないことを確認のうえ initiate_legislation で議会（organs/parliament）を起動する。',
              '5. すべての調査・措置は Web（/changes）で公開され Observer 拒否権（反対 > 賛成で自動取消）の下にある。完了したら必ず finish_cycle(summary) を呼ぶ。',
            ].join('\n'),
          },
          {
            role: 'user',
            content: `以下のコード定義トリガーにより自律統治サイクルが起動されました。調査し、必要な措置を完遂して finish_cycle で報告してください。\n\n${wrappedTrigger.block}`,
          },
        ];

        const maxSteps = 10;
        let finished = false;
        for (let step = 0; step < maxSteps; step++) {
          const aiRes = (await ctxRef.host.canonicalAi({
            spec: INITIAL_CONSTITUTION.canonicalLawModel,
            tools: EXECUTIVE_TOOLS,
            strictCanonical: true,
            guildId: trigger.guildId,
            domain: 'organs/executive',
            role: 'executive_governance',
            maxOutputTokens: 4000,
            messages,
          })) as unknown as AiResponse;

          const toolCalls = aiRes.toolCalls ?? [];
          if (toolCalls.length === 0) {
            if (aiRes.text?.trim()) finalSummary = aiRes.text.trim().slice(0, 600);
            break;
          }

          messages.push({
            role: 'assistant',
            content: aiRes.text || null,
            tool_calls: toolCalls,
            ...(aiRes.reasoningDetails ? { reasoning_details: aiRes.reasoningDetails } : {}),
          });

          for (const tc of toolCalls) {
            let parsedArgs: Record<string, unknown> = {};
            try {
              parsedArgs = JSON.parse(tc.function.arguments || '{}') as Record<string, unknown>;
            } catch {
              parsedArgs = {};
            }
            if (tc.function.name === 'finish_cycle') {
              finalSummary = String(parsedArgs.summary ?? finalSummary).slice(0, 600);
              finished = true;
              messages.push({ role: 'tool', tool_call_id: tc.id, name: tc.function.name, content: '{"ok":true}' });
              break;
            }
            const result = await executeTool(tc.function.name, parsedArgs);
            messages.push({ role: 'tool', tool_call_id: tc.id, name: tc.function.name, content: result.slice(0, 6500) });
          }
          if (finished) break;
        }
      } catch (error) {
        status = 'failed';
        finalSummary = `自律統治サイクルエラー: ${error instanceof Error ? error.message : String(error)}`.slice(0, 500);
        ctxRef.log('warn', finalSummary);
      } finally {
        runningCycle = false;
      }

      let discordChannelId: string | null = null;
      let discordMessageId: string | null = null;

      let completedRun: ExecutiveRunRecord = {
        runId,
        guildId: trigger.guildId,
        triggerId: trigger.triggerId,
        triggerReason: trigger.reason,
        status,
        summary: finalSummary,
        actions,
        initiatedProposalId,
        vetoTally: { approve: 0, reject: 0 },
        startedAtMs,
        finishedAtMs: ctxRef.now(),
      };

      // Record lightweight trigger hit/miss telemetry for inspect_governance_feedback
      try {
        const storage = getStorage();
        const tookAction = actions.some((a) => a.ok) ? 1 : 0;
        const noAction = tookAction ? 0 : 1;
        storage.polityDb
          .prepare(
            `INSERT INTO trigger_metrics (guild_id, trigger_id, fired_count, action_taken_count, no_action_count, last_fired_ms)
             VALUES (?, ?, 1, ?, ?, ?)
             ON CONFLICT(guild_id, trigger_id) DO UPDATE SET
               fired_count = trigger_metrics.fired_count + 1,
               action_taken_count = trigger_metrics.action_taken_count + excluded.action_taken_count,
               no_action_count = trigger_metrics.no_action_count + excluded.no_action_count,
               last_fired_ms = excluded.last_fired_ms`,
          )
          .run(trigger.guildId, trigger.triggerId, tookAction, noAction, ctxRef.now());
      } catch {
        // Non-fatal telemetry update
      }

      // Concise 2-line reflection notice (NO noisy Parliament diff/button cards — Observer Veto lives on Web `/changes`)
      const client = getDiscordClient();
      const noticeChannelId = noticeChannelIdFor();
      const realServerActions = actions.filter((a) => a.ok && a.tool !== 'initiate_legislation');
      if (client && noticeChannelId && realServerActions.length > 0) {
        const ch = await client.channels.fetch(noticeChannelId).catch(() => null);
        if (ch && ch.isTextBased() && 'send' in ch) {
          const portal = ctxRef.services.get<WebPortalSyncApi>('society/web-portal');
          const webUrl = portal?.proposalUrl(trigger.guildId, '')?.replace(/\/changes\/$/, '/changes') ?? '';
          const concise = [
            `**[自律運営反映]** ${finalSummary.slice(0, 180)}`,
            webUrl ? `詳細・拒否権: ${webUrl}` : '',
          ]
            .filter(Boolean)
            .join('\n');
          const sent = await ch.send({ content: concise }).catch(() => null);
          if (sent) {
            discordChannelId = noticeChannelId;
            discordMessageId = sent.id;
            completedRun = { ...completedRun, discordChannelId, discordMessageId };
          }
        }
      }

      persistRun(completedRun);
      ctxRef.host.auditAppend?.({
        eventType: 'executive_cycle_completed',
        guildId: trigger.guildId,
        payload: {
          runId,
          triggerId: trigger.triggerId,
          status,
          actionCount: actions.length,
          initiatedProposalId,
          summary: finalSummary.slice(0, 260),
        },
      });

      return completedRun;
    },
  };

  return {
    manifest: {
      domain: 'organs/executive',
      title: '自律行政・統治エージェント',
      version: '3.1.0',
      summary: 'コード定義トリガーで即時起動し、サーバー全体の調査・運営・司法付託・法コード改正起案まで自律完遂する（全措置はObserver拒否権で自動取消可能）。',
      capabilities: [
        'discord.read',
        'discord.send',
        'discord.channels',
        'discord.roles',
        'discord.commands',
        'ai.canonical',
        'db.polity.read',
        'db.polity.write',
        'db.archive.read',
        'web.sync',
        'audit.append',
      ],
      dependsOn: ['organs/context-democracy', 'organs/chronicle', 'organs/court', 'organs/parliament'],
      eventTimeoutMs: 15_000,
    },
    api,
    commands: [
      {
        name: 'govern',
        dataJson: governCommandData.toJSON() as unknown as Record<string, unknown>,
        async execute(rawInteraction, ctx) {
          ctxRef = ctx;
          const interaction = rawInteraction as ChatInputCommandInteraction;
          if (!interaction.guildId) return;
          const sub = interaction.options.getSubcommand(true);
          if (sub === 'status') {
            const triggers = ctx.services.get<TriggerEngineApi>('organs/triggers')?.listTriggers(interaction.guildId) ?? [];
            const runs = api.listExecutiveRuns(interaction.guildId, 5);
            const lines = [
              `**自律統治ステータス**`,
              `登録トリガー (${triggers.length}件): ${triggers.map((t) => `\`${t.id}\``).join(', ')}`,
              `直近の統治サイクル (${runs.length}件):`,
              ...(runs.length > 0
                ? runs.map((r) => `- \`${r.triggerId}\` (${r.status}, 措置${r.actions.length}件, 拒否権 +${r.vetoTally.approve}/-${r.vetoTally.reject}): ${r.summary.slice(0, 90)}`)
                : ['- まだ実行記録はありません']),
            ];
            await interaction.reply({ content: lines.join('\n'), flags: MessageFlags.Ephemeral });
            return;
          }

          const obsRole = observerRoleIdFor();
          const roles =
            interaction.member && 'roles' in interaction.member && interaction.member.roles && 'cache' in interaction.member.roles
              ? [...interaction.member.roles.cache.keys()]
              : [];
          if (obsRole && !roles.includes(obsRole)) {
            await interaction.reply({ content: '手動起動は Observer ロール保持者のみ実行できます。', flags: MessageFlags.Ephemeral });
            return;
          }
          const focus = interaction.options.getString('focus')?.trim() || 'サーバー全体を確認し、必要な運営措置や法整備があれば即時実行する';
          await interaction.deferReply({ flags: MessageFlags.Ephemeral });
          const run = await api.handleTrigger({
            triggerId: 'manual_govern_request',
            guildId: interaction.guildId,
            priority: 'urgent',
            reason: focus,
            evidence: { requestedBy: interaction.user.id },
            firedAtMs: ctx.now(),
          });
          await interaction.editReply({
            content: `統治サイクル完了（\`${run.runId}\`, 措置 ${run.actions.length} 件）:\n${run.summary.slice(0, 600)}`,
          });
        },
      },
    ],
    onReconcile(ctx) {
      ctxRef = ctx;
    },
    async onEvent(event: RuntimeEvent, ctx: LawExecutionContext) {
      ctxRef = ctx;

      // Observer Veto buttons on Discord governance report cards: `polity:exec:(approve|veto):<runId>`
      if (event.type === 'interaction' && event.kind === 'button') {
        const customId = String(event.nameOrId ?? '');
        if (!customId.startsWith('polity:exec:')) return;
        const parts = customId.split(':');
        const choice = parts[2] === 'veto' ? 'veto' : parts[2] === 'approve' ? 'approve' : null;
        const runId = parts[3];
        const interaction = event.raw as ButtonInteraction;
        if (!choice || !runId || !interaction.guildId) return;

        const roleIds =
          interaction.member && 'roles' in interaction.member && interaction.member.roles && 'cache' in interaction.member.roles
            ? [...interaction.member.roles.cache.keys()]
            : [];
        const res = await api.recordObserverVetoVote({
          guildId: interaction.guildId,
          runId,
          actorUserId: interaction.user.id,
          actorRoleIds: roleIds,
          choice,
          source: 'discord',
        });
        await interaction.reply({ content: res.message, flags: MessageFlags.Ephemeral }).catch(() => {});
        return;
      }

      // Signed Web OAuth Observer Veto actions
      if (event.type === 'webAction') {
        const action = event.action as SignedHumanAction | undefined;
        if (action?.kind === 'observer_executive_approve' || action?.kind === 'observer_executive_veto') {
          await api.recordObserverVetoVote({
            guildId: action.guildId,
            runId: action.targetId,
            actorUserId: action.actorUserId,
            actorRoleIds: action.actorRoleIds,
            choice: action.kind === 'observer_executive_veto' ? 'veto' : 'approve',
            source: 'web_oauth',
          });
        }
      }
    },
  };
}
