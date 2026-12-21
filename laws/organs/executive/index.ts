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
import type { CommunityPollRecord, ExecutiveActionRecord, ExecutiveLawApi, ExecutiveRunRecord } from './api.js';

const EXECUTIVE_TOOLS: readonly AiToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'inspect_server_state',
      description:
        'サーバーの現行構造（公開チャンネル一覧・ロール・市民枠 C(u) 件数と内容・進行中の改正案・住民投票・公開コードファイル一覧）を取得する。',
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
      description: '稼働中の公開コード（constitution/**, laws/**, worker/src/polity/**）を読む。',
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
      description: '公開チャンネルに案内・整理・注意喚起メッセージを投稿する（全体メンション禁止、必要時のみピン留め可能）。',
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
      description: '公開チャンネルの新規作成・トピック更新・名称変更を行う（既存チャンネルの削除は禁止）。',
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
      description: '一般コミュニティロールの付与・解除を行う（管理者権限ロールや Observer ロールの操作は憲法で禁止）。',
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
      name: 'create_community_poll',
      description: 'メンバーが Discord ボタンおよび Web から 1 人 1 票で投票できる住民投票・意見募集ポールを作成する。',
      parameters: {
        type: 'object',
        properties: {
          channelId: { type: 'string', description: '投稿先チャンネルID（省略時は議会/運営チャンネル）' },
          question: { type: 'string', description: '質問・議題（160字以内）' },
          options: { type: 'array', items: { type: 'string' }, description: '選択肢（2〜5個）' },
          durationHours: { type: 'number', description: '受付時間（1〜168時間、既定24時間）' },
        },
        required: ['question', 'options'],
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

const pollCommandData = new SlashCommandBuilder()
  .setName('poll')
  .setDescription('メンバー全員が参加できる住民投票・意見募集ポールを作成します')
  .addStringOption((o) => o.setName('question').setDescription('議題・質問').setRequired(true))
  .addStringOption((o) => o.setName('options').setDescription('選択肢をカンマ区切りで2〜5個（例: 賛成,反対,様子見）').setRequired(true))
  .addIntegerOption((o) => o.setName('hours').setDescription('受付時間（1〜168時間、既定24）').setMinValue(1).setMaxValue(168).setRequired(false));

const governCommandData = new SlashCommandBuilder()
  .setName('govern')
  .setDescription('自律統治エージェントの状態確認・即時起動（Observer向け）')
  .addSubcommand((sc) =>
    sc
      .setName('run')
      .setDescription('今すぐ自律統治・法整備調査サイクルを実行します')
      .addStringOption((o) => o.setName('focus').setDescription('重点的に調査・対応してほしいテーマ（任意）').setRequired(false)),
  )
  .addSubcommand((sc) => sc.setName('status').setDescription('稼働中のトリガー・直近の統治履歴・公開ポールを表示します'));

function observerRoleIdFor(): string | null {
  return (process.env.POLITY_OBSERVER_ROLE_ID ?? process.env.GOVERNANCE_OBSERVER_ROLE_ID ?? '').trim() || null;
}

function parliamentChannelIdFor(): string | null {
  return (process.env.POLITY_PARLIAMENT_CHANNEL_ID ?? process.env.GOVERNANCE_CHANNEL_ID ?? '').trim() || null;
}

function sanitizeNoticeText(text: string): string {
  return String(text ?? '')
    .replace(/@everyone/gi, '@\u200beveryone')
    .replace(/@here/gi, '@\u200bhere')
    .trim()
    .slice(0, 1800);
}

/**
 * Autonomous Executive Governor Agent & Community Polls (`organs/executive`).
 *
 * - Woken immediately by code-defined triggers (`organs/triggers`) or `/govern`.
 * - Investigates live Discord channels, full archive, `{C(u)}` slots, chronicle, and code.
 * - Executes audited, non-destructive Discord administration (notices, channel org, community roles, polls).
 * - Escalates violations to `organs/court` (private DM defense) and code changes to `organs/parliament` immediately.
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

  const buildPollRecord = (row: Record<string, unknown>): CommunityPollRecord => {
    const storage = getStorage();
    const pollId = String(row.poll_id);
    const options = JSON.parse(String(row.options_json || '[]')) as string[];
    const tally = options.map(() => 0);
    const votes = storage.polityDb
      .prepare(`SELECT option_index, COUNT(*) AS cnt FROM community_poll_votes WHERE poll_id = ? GROUP BY option_index`)
      .all(pollId) as Array<{ option_index: number; cnt: number }>;
    for (const v of votes) {
      const idx = Number(v.option_index);
      if (idx >= 0 && idx < tally.length) tally[idx] = Number(v.cnt);
    }
    const totalVotes = tally.reduce((a, b) => a + b, 0);
    return {
      pollId,
      guildId: String(row.guild_id),
      channelId: row.channel_id ? String(row.channel_id) : null,
      messageId: row.message_id ? String(row.message_id) : null,
      question: String(row.question),
      options,
      tally,
      totalVotes,
      status: String(row.status) === 'closed' ? 'closed' : 'open',
      createdBy: String(row.created_by),
      createdAtMs: Number(row.created_at_ms),
      closesAtMs: Number(row.closes_at_ms),
    };
  };

  const renderPollMessage = (poll: CommunityPollRecord): string => {
    const portal = ctxRef?.services.get<WebPortalSyncApi>('society/web-portal');
    const webUrl = portal?.proposalUrl(poll.guildId, '')?.replace(/\/changes\/$/, '/changes') ?? null;
    const lines = poll.options.map((opt, idx) => {
      const votes = poll.tally[idx] ?? 0;
      const pct = poll.totalVotes > 0 ? Math.round((votes / poll.totalVotes) * 100) : 0;
      return `${idx + 1}. **${opt}** — \`${votes}票\` (${pct}%)`;
    });
    const statusText = poll.status === 'closed' ? '終了' : `受付中（締切 <t:${Math.floor(poll.closesAtMs / 1000)}:R>）`;
    return [
      `**[住民投票] ${poll.question}** (\`${poll.pollId}\`)`,
      `状態: ${statusText} ｜ 総投票数: \`${poll.totalVotes}票\``,
      ...lines,
      webUrl ? `Web からも投票できます: ${webUrl}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  };

  const buildPollButtons = (poll: CommunityPollRecord): ActionRowBuilder<ButtonBuilder> => {
    const disabled = poll.status === 'closed';
    return new ActionRowBuilder<ButtonBuilder>().addComponents(
      ...poll.options.slice(0, 5).map((opt, idx) =>
        new ButtonBuilder()
          .setCustomId(`polity:poll:${poll.pollId}:${idx}`)
          .setLabel(`${idx + 1}. ${opt}`.slice(0, 80))
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(disabled),
      ),
    );
  };

  const syncPollToWebAndDiscord = async (poll: CommunityPollRecord): Promise<void> => {
    const portal = ctxRef?.services.get<WebPortalSyncApi>('society/web-portal');
    if (portal?.isConfigured()) {
      void portal
        .syncCommunityPoll({
          guildId: poll.guildId,
          pollId: poll.pollId,
          channelId: poll.channelId,
          messageId: poll.messageId,
          question: poll.question,
          options: poll.options,
          tally: poll.tally,
          status: poll.status,
          createdBy: poll.createdBy,
          createdAtMs: poll.createdAtMs,
          closesAtMs: poll.closesAtMs,
        })
        .catch(() => {});
    }

    const client = getDiscordClient();
    if (client && poll.channelId && poll.messageId) {
      const ch = await client.channels.fetch(poll.channelId).catch(() => null);
      if (ch && ch.isTextBased() && 'messages' in ch) {
        const msg = await ch.messages.fetch(poll.messageId).catch(() => null);
        if (msg) {
          await msg
            .edit({
              content: renderPollMessage(poll),
              components: [buildPollButtons(poll)],
            })
            .catch(() => {});
        }
      }
    }
  };

  const persistRun = (run: ExecutiveRunRecord): void => {
    const storage = getStorage();
    storage.polityDb
      .prepare(
        `INSERT INTO executive_runs (
          run_id, guild_id, trigger_id, trigger_reason, status, summary,
          actions_json, initiated_proposal_id, started_at_ms, finished_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(run_id) DO UPDATE SET
          status = excluded.status,
          summary = excluded.summary,
          actions_json = excluded.actions_json,
          initiated_proposal_id = excluded.initiated_proposal_id,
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
          startedAtMs: run.startedAtMs,
          finishedAtMs: run.finishedAtMs,
        })
        .catch(() => {});
    }
  };

  const api: ExecutiveLawApi = {
    async createCommunityPoll(input): Promise<CommunityPollRecord> {
      const storage = getStorage();
      const now = ctxRef?.now() ?? Date.now();
      const pollId = `poll-${now}-${randomUUID().slice(0, 6)}`;
      const cleanOptions = input.options
        .map((o) => String(o).trim().slice(0, 60))
        .filter(Boolean)
        .slice(0, 5);
      if (cleanOptions.length < 2) {
        throw new Error('選択肢は2〜5個必要です。');
      }
      const durationHours = Math.max(1, Math.min(168, Number(input.durationHours ?? 24)));
      const closesAtMs = now + Math.round(durationHours * 3600_000);
      const targetChannelId = input.channelId?.trim() || parliamentChannelIdFor();
      let messageId: string | null = null;

      const draftPoll: CommunityPollRecord = {
        pollId,
        guildId: input.guildId,
        channelId: targetChannelId,
        messageId: null,
        question: String(input.question).trim().slice(0, 160),
        options: cleanOptions,
        tally: cleanOptions.map(() => 0),
        totalVotes: 0,
        status: 'open',
        createdBy: input.createdBy,
        createdAtMs: now,
        closesAtMs,
      };

      const client = getDiscordClient();
      if (client && targetChannelId) {
        const ch = await client.channels.fetch(targetChannelId).catch(() => null);
        if (ch && ch.isTextBased() && 'send' in ch) {
          const sent = await ch
            .send({
              content: renderPollMessage(draftPoll),
              components: [buildPollButtons(draftPoll)],
            })
            .catch(() => null);
          messageId = sent?.id ?? null;
        }
      }

      storage.polityDb
        .prepare(
          `INSERT INTO community_polls (
            poll_id, guild_id, channel_id, message_id, question, options_json,
            status, created_by, created_at_ms, closes_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
        )
        .run(
          pollId,
          input.guildId,
          targetChannelId,
          messageId,
          draftPoll.question,
          JSON.stringify(cleanOptions),
          input.createdBy,
          now,
          closesAtMs,
        );

      const saved: CommunityPollRecord = { ...draftPoll, messageId };
      await syncPollToWebAndDiscord(saved);
      ctxRef?.host.auditAppend?.({
        eventType: 'community_poll_created',
        guildId: input.guildId,
        payload: { pollId, question: saved.question, options: saved.options, channelId: targetChannelId },
      });
      return saved;
    },

    async castPollVote(input): Promise<CommunityPollRecord | null> {
      const storage = getStorage();
      const row = storage.polityDb
        .prepare(`SELECT * FROM community_polls WHERE guild_id = ? AND poll_id = ?`)
        .get(input.guildId, input.pollId) as Record<string, unknown> | undefined;
      if (!row || String(row.status) !== 'open') return null;
      const options = JSON.parse(String(row.options_json || '[]')) as string[];
      if (input.optionIndex < 0 || input.optionIndex >= options.length) return null;

      const now = ctxRef?.now() ?? Date.now();
      storage.polityDb
        .prepare(
          `INSERT INTO community_poll_votes (poll_id, guild_id, user_id, option_index, source, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(poll_id, user_id) DO UPDATE SET
             option_index = excluded.option_index,
             source = excluded.source,
             updated_at_ms = excluded.updated_at_ms`,
        )
        .run(input.pollId, input.guildId, input.userId, input.optionIndex, input.source, now);

      const updated = buildPollRecord(row);
      await syncPollToWebAndDiscord(updated);
      return updated;
    },

    async closeExpiredPolls(guildId): Promise<CommunityPollRecord[]> {
      const storage = getStorage();
      const now = ctxRef?.now() ?? Date.now();
      const due = storage.polityDb
        .prepare(`SELECT * FROM community_polls WHERE guild_id = ? AND status = 'open' AND closes_at_ms <= ?`)
        .all(guildId, now) as Array<Record<string, unknown>>;

      const closed: CommunityPollRecord[] = [];
      for (const row of due) {
        storage.polityDb
          .prepare(`UPDATE community_polls SET status = 'closed', closed_at_ms = ? WHERE poll_id = ?`)
          .run(now, String(row.poll_id));
        const rec = buildPollRecord({ ...row, status: 'closed' });
        await syncPollToWebAndDiscord(rec);
        ctxRef?.host.auditAppend?.({
          eventType: 'community_poll_closed',
          guildId,
          payload: { pollId: rec.pollId, question: rec.question, tally: rec.tally, totalVotes: rec.totalVotes },
        });
        closed.push(rec);
      }
      return closed;
    },

    listCommunityPolls(guildId, limit = 20): CommunityPollRecord[] {
      const storage = getStorage();
      const rows = storage.polityDb
        .prepare(`SELECT * FROM community_polls WHERE guild_id = ? ORDER BY created_at_ms DESC LIMIT ?`)
        .all(guildId, limit) as Array<Record<string, unknown>>;
      return rows.map(buildPollRecord);
    },

    listExecutiveRuns(guildId, limit = 25): ExecutiveRunRecord[] {
      const storage = getStorage();
      const rows = storage.polityDb
        .prepare(`SELECT * FROM executive_runs WHERE guild_id = ? ORDER BY started_at_ms DESC LIMIT ?`)
        .all(guildId, limit) as Array<Record<string, unknown>>;
      return rows.map((r) => ({
        runId: String(r.run_id),
        guildId: String(r.guild_id),
        triggerId: String(r.trigger_id),
        triggerReason: String(r.trigger_reason),
        status: String(r.status) as ExecutiveRunRecord['status'],
        summary: String(r.summary ?? ''),
        actions: JSON.parse(String(r.actions_json || '[]')) as ExecutiveActionRecord[],
        initiatedProposalId: r.initiated_proposal_id ? String(r.initiated_proposal_id) : null,
        startedAtMs: Number(r.started_at_ms),
        finishedAtMs: r.finished_at_ms ? Number(r.finished_at_ms) : null,
      }));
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
          startedAtMs,
          finishedAtMs: ctxRef.now(),
        };
      }

      runningCycle = true;
      const initialRun: ExecutiveRunRecord = {
        runId,
        guildId: trigger.guildId,
        triggerId: trigger.triggerId,
        triggerReason: trigger.reason,
        status: 'running',
        summary: '調査・判断を実行中…',
        actions: [],
        initiatedProposalId: null,
        startedAtMs,
        finishedAtMs: null,
      };
      persistRun(initialRun);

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

        const executeTool = async (name: string, args: Record<string, unknown>): Promise<string> => {
          const now = ctxRef!.now();

          if (name === 'inspect_server_state') {
            const contextDem = ctxRef!.services.get<ContextDemocracyLawApi>('organs/context-democracy');
            const activeContexts = contextDem?.listActiveContexts(trigger.guildId, 30) ?? [];
            const wrappedContexts = wrapUntrustedData(
              'CITIZEN_SLOTS',
              activeContexts.map((c, i) => `#${i + 1}: ${c.effectiveText.slice(0, 260)}`).join('\n') || '（未登録 0枠）',
              4000,
            );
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
            const polls = api.listCommunityPolls(trigger.guildId, 6).map((p) => ({
              pollId: p.pollId,
              question: p.question,
              status: p.status,
              tally: p.tally,
              totalVotes: p.totalVotes,
            }));
            const codeFiles = listAllowedPublicLawFiles(ctxRef!.host.repoDir);
            return JSON.stringify({
              guildId: trigger.guildId,
              memberCount: guild?.memberCount ?? null,
              parliamentChannelId: parliamentChannelIdFor(),
              publicChannels,
              communityRoles,
              activeCitizenSlotsCount: activeContexts.length,
              citizenSlots: wrappedContexts.block,
              recentProposals: openProposals,
              recentPolls: polls,
              publicCodeFiles: codeFiles,
            });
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
              actions.push({ tool: name, target: channelId, ok: true, detail: content.slice(0, 140), atMs: now });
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
              const topic = String(args.topic ?? '').slice(0, 400);
              await targetCh.edit({ topic, reason } as never);
              actions.push({ tool: name, target: channelId, ok: true, detail: `トピック更新: ${topic.slice(0, 100)}`, atMs: now });
              return JSON.stringify({ ok: true });
            }
            if (action === 'rename') {
              const newName = String(args.name ?? '').trim().slice(0, 48);
              if (!newName) return JSON.stringify({ ok: false, error: 'name required' });
              await targetCh.edit({ name: newName, reason } as never);
              actions.push({ tool: name, target: channelId, ok: true, detail: `名称変更 -> #${newName}`, atMs: now });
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
            actions.push({ tool: name, target: `${userId}:${role.name}`, ok: true, detail: `${action} @${role.name}: ${reason}`, atMs: now });
            return JSON.stringify({ ok: true });
          }

          if (name === 'create_community_poll') {
            const question = String(args.question ?? '').trim();
            const options = Array.isArray(args.options) ? args.options.map(String) : [];
            const channelId = typeof args.channelId === 'string' && args.channelId.trim() ? args.channelId.trim() : parliamentChannelIdFor();
            const durationHours = typeof args.durationHours === 'number' ? args.durationHours : 24;
            const poll = await api.createCommunityPoll({
              guildId: trigger.guildId,
              channelId,
              question,
              options,
              durationHours,
              createdBy: 'organs/executive',
            });
            actions.push({ tool: name, target: poll.pollId, ok: true, detail: `住民投票作成: ${poll.question}`, atMs: now });
            return JSON.stringify({ ok: true, pollId: poll.pollId, messageId: poll.messageId });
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
              'あなたの使命は、市民コンテキスト枠 {C(u)} と公開ログ・現実のサーバー状況にもとづき、必要な調査・サーバー運営（チャンネル整理・案内・住民投票・ロール整備）・違反の司法付託・法コード改正の即時起案（initiate_legislation）を無駄なく迅速に完遂することです。',
              '原則:',
              '1. まず inspect_server_state 等で現実を正確に把握する。勝手な憶測や過剰干渉はせず、必要性が明確なものだけをてきぱきと実行する。',
              '2. メンバーの自由を制限する制裁は直接行わず、明確な荒らし・スパム・侵害が確認できた場合のみ refer_violation_to_court で独立司法（非公開DM弁明手続）へ付託する。',
              '3. ルールや仕組み・トリガー・Bot機能・Web UI のコード改修が必要だと判断したら、先送りせず直ちに initiate_legislation で議会（organs/parliament）を起動する。',
              '4. 市民の意向が分かれる・判断材料が不足している大きな方針は create_community_poll で住民投票に掛ける。',
              '5. すべての調査・措置が終わったら必ず finish_cycle(summary) を呼んで終了する。',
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

      const completedRun: ExecutiveRunRecord = {
        runId,
        guildId: trigger.guildId,
        triggerId: trigger.triggerId,
        triggerReason: trigger.reason,
        status,
        summary: finalSummary,
        actions,
        initiatedProposalId,
        startedAtMs,
        finishedAtMs: ctxRef.now(),
      };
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

      // Transparent report to Parliament/Governance channel whenever real actions were taken
      const client = getDiscordClient();
      const govChannelId = parliamentChannelIdFor();
      if (client && govChannelId && actions.length > 0) {
        const ch = await client.channels.fetch(govChannelId).catch(() => null);
        if (ch && ch.isTextBased() && 'send' in ch) {
          const actionLines = actions
            .slice(0, 8)
            .map((a) => `- \`${a.tool}\` (${a.ok ? 'OK' : 'NG'}): ${a.detail.slice(0, 110)}`);
          await ch
            .send(
              [
                `**[自律統治報告]** トリガー: \`${trigger.triggerId}\` — ${trigger.reason.slice(0, 120)}`,
                finalSummary.slice(0, 350),
                ...actionLines,
              ].join('\n'),
            )
            .catch(() => {});
        }
      }

      return completedRun;
    },
  };

  return {
    manifest: {
      domain: 'organs/executive',
      title: '自律行政・統治エージェント',
      version: '3.0.0',
      summary: 'コード定義トリガーで即時起動し、サーバー全体の調査・運営（案内/チャンネル/ロール/住民投票）・司法付託・法コード改正起案まで自律完遂する。',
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
        name: 'poll',
        dataJson: pollCommandData.toJSON() as unknown as Record<string, unknown>,
        async execute(rawInteraction, ctx) {
          ctxRef = ctx;
          const interaction = rawInteraction as ChatInputCommandInteraction;
          if (!interaction.guildId) return;
          const question = interaction.options.getString('question', true).trim();
          const rawOpts = interaction.options.getString('options', true);
          const options = rawOpts.split(/[,、\n]/).map((s) => s.trim()).filter(Boolean);
          const hours = interaction.options.getInteger('hours') ?? 24;
          if (options.length < 2 || options.length > 5) {
            await interaction.reply({ content: '選択肢はカンマ区切りで 2〜5 個指定してください。', flags: MessageFlags.Ephemeral });
            return;
          }
          await interaction.deferReply({ flags: MessageFlags.Ephemeral });
          const created = await api.createCommunityPoll({
            guildId: interaction.guildId,
            channelId: interaction.channelId,
            question,
            options,
            durationHours: hours,
            createdBy: interaction.user.id,
          });
          await interaction.editReply({ content: `住民投票を作成しました（\`${created.pollId}\`）。` });
        },
      },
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
            const polls = api.listCommunityPolls(interaction.guildId, 5);
            const lines = [
              `**自律統治ステータス**`,
              `登録トリガー (${triggers.length}件): ${triggers.map((t) => `\`${t.id}\``).join(', ')}`,
              `直近の統治サイクル (${runs.length}件):`,
              ...(runs.length > 0
                ? runs.map((r) => `- \`${r.triggerId}\` (${r.status}, 措置${r.actions.length}件): ${r.summary.slice(0, 90)}`)
                : ['- まだ実行記録はありません']),
              `公開中の住民投票: ${polls.filter((p) => p.status === 'open').length}件`,
            ];
            await interaction.reply({ content: lines.join('\n'), flags: MessageFlags.Ephemeral });
            return;
          }

          // Observer gate for manual /govern run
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

      // Discord community poll button votes: `polity:poll:<pollId>:<optionIndex>`
      if (event.type === 'interaction' && event.kind === 'button') {
        const customId = String(event.nameOrId ?? '');
        if (!customId.startsWith('polity:poll:')) return;
        const parts = customId.split(':');
        const pollId = parts[2];
        const optionIndex = Number(parts[3]);
        const interaction = event.raw as ButtonInteraction;
        if (!pollId || !Number.isInteger(optionIndex) || !interaction.guildId) return;

        const updated = await api.castPollVote({
          guildId: interaction.guildId,
          pollId,
          userId: interaction.user.id,
          optionIndex,
          source: 'discord',
        });
        if (!updated) {
          await interaction.reply({ content: 'この投票はすでに終了しているか無効です。', flags: MessageFlags.Ephemeral }).catch(() => {});
          return;
        }
        await interaction
          .reply({
            content: `「**${updated.options[optionIndex]}**」に投票しました（締切までいつでも変更できます）。`,
            flags: MessageFlags.Ephemeral,
          })
          .catch(() => {});
        return;
      }

      // Signed Web OAuth community poll votes
      if (event.type === 'webAction') {
        const action = event.action as SignedHumanAction | undefined;
        if (action?.kind === 'community_poll_vote') {
          const optionIndex = Number(action.data?.optionIndex);
          if (Number.isInteger(optionIndex)) {
            await api.castPollVote({
              guildId: action.guildId,
              pollId: action.targetId,
              userId: action.actorUserId,
              optionIndex,
              source: 'web_oauth',
            });
          }
        }
      }
    },
  };
}
