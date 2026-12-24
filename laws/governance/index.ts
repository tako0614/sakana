import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  SlashCommandBuilder,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type ModalSubmitInteraction,
} from 'discord.js';
import { POLITY_CONFIG } from '../../config.js';
import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';
import { OPEN_PROPOSAL_STATUSES_LIST } from '../../constitution/proposal-state.js';
import type { LawExecutionContext, LawModule, RuntimeEvent } from '../../constitution/types.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import type { SignedHumanAction } from '../../host/physics/types.js';
import type { DemocracyLawApi } from '../democracy/api.js';
import type { WebPortalSyncApi } from '../society/web-portal/api.js';
import type { GovernanceCycleRecord, GovernanceLawApi } from './api.js';
import { advanceAllOpenProposals, advanceSingleProposal, observerRoleIdFor } from './brake.js';
import { compileGovernanceChronicle, listChronicleDocs } from './chronicle.js';
import {
  drainPendingAmendmentPlans,
  executeAmendmentPlan,
  isGovernanceLoopBusy,
  proposeEditsDirectly,
  readPendingAmendmentPlans,
  runPeriodicGovernanceCycle,
} from './cycle.js';
import {
  handleCourtButtonInteraction,
  handleCourtModalInteraction,
  handleDirectCourtForumPost,
  syncCourtIntakeThread,
} from './court-intake.js';
import { SERVER_RULE_GUIDE_ITEMS, syncRulesChannelGuide } from './rule-guide.js';
import { recordCycleObserverVetoVote, rowToCycleRun } from './veto.js';

const rulesCommand = new SlashCommandBuilder()
  .setName('rules')
  .setDescription('現在有効なサーバールール（禁止事項・通報と弁明・進行中の改正）をわかりやすく表示します')
  .addBooleanOption((o) =>
    o.setName('public').setDescription('true にするとチャンネル全体に表示します（既定はあなただけに表示）').setRequired(false),
  );

const governCommand = new SlashCommandBuilder()
  .setName('govern')
  .setDescription('定期統治サイクルの状態確認・手動即時実行（Observer向け）')
  .addSubcommand((sc) =>
    sc
      .setName('run')
      .setDescription('今すぐ定期統治サイクルを1周実行します')
      .addStringOption((o) => o.setName('focus').setDescription('重点テーマ（任意）').setRequired(false)),
  )
  .addSubcommand((sc) => sc.setName('status').setDescription('次回定期統治までの状態と直近の実行履歴を表示します'));

function configuredPrimaryGuildId(fallbackGuildId?: string | null): string | null {
  const g =
    process.env.POLITY_PRIMARY_GUILD_ID ??
    process.env.ALLOWED_GUILD_IDS?.split(',')[0]?.trim() ??
    process.env.ALLOWED_GUILDS?.split(',')[0]?.trim() ??
    process.env.DISCORD_GUILD_ID ??
    fallbackGuildId ??
    POLITY_CONFIG.discord.primaryGuildId;
  return g.trim() || null;
}

/**
 * Unified Periodic Governance Module (`laws/governance`).
 *
 * - ZERO chat-event governance triggers! Governance runs ONLY on its persisted periodic
 *   schedule (`governanceCycleIntervalMs`) or explicit Observer `/govern run`.
 * - Single 60s lightweight housekeeping tick checks open proposal windows & persisted cycle clock.
 */
export function createGovernanceLaw(): LawModule<GovernanceLawApi> {
  let ctxRef: LawExecutionContext | null = null;
  let readyGuildId: string | null = null;
  const primaryGuildId = (): string | null => configuredPrimaryGuildId(readyGuildId);

  const getStorage = (): PolityStorage => {
    const s = ctxRef?.host.storage as PolityStorage | null | undefined;
    if (!s) throw new Error('PolityStorage not bound to governance');
    return s;
  };

  const readLastCycleMs = (guildId: string): number => {
    const val = getStorage().getLawKv<number>('governance', `last_cycle_ms:${guildId}`);
    return typeof val === 'number' && Number.isFinite(val) ? val : 0;
  };

  const writeLastCycleMs = (guildId: string, tsMs: number): void => {
    getStorage().setLawKv('governance', `last_cycle_ms:${guildId}`, tsMs, ctxRef?.now() ?? Date.now());
  };

  const api: GovernanceLawApi = {
    async runGovernanceCycle(guildId, options = {}) {
      if (!ctxRef) throw new Error('Governance not initialized');
      const now = ctxRef.now();
      const wasBusy = isGovernanceLoopBusy();
      const rec = await runPeriodicGovernanceCycle(ctxRef, getStorage(), guildId, options);
      if (!wasBusy) {
        if (rec.status === 'failed') {
          // Retry failed cycles after 15 minutes instead of burning the full 6-hour interval!
          const retryBackdate = now - Math.max(0, INITIAL_CONSTITUTION.governanceCycleIntervalMs - 15 * 60_000);
          writeLastCycleMs(guildId, retryBackdate);
        } else {
          writeLastCycleMs(guildId, now);
        }
      }
      void syncRulesChannelGuide(ctxRef, getStorage(), guildId).catch(() => {});
      return rec;
    },

    async proposePatchFromEdits(input) {
      if (!ctxRef) throw new Error('Governance not initialized');
      return await proposeEditsDirectly(ctxRef, getStorage(), input);
    },

    async legislateAmendmentPlan(guildId, plan, options = {}) {
      if (!ctxRef) throw new Error('Governance not initialized');
      return await executeAmendmentPlan(ctxRef, getStorage(), guildId, plan, options);
    },

    listPendingAmendments: (guildId) => readPendingAmendmentPlans(getStorage(), guildId),

    async drainPendingAmendments(guildId, options = {}) {
      if (!ctxRef) throw new Error('Governance not initialized');
      return await drainPendingAmendmentPlans(ctxRef, getStorage(), guildId, options);
    },

    async advanceOpenProposals(guildId) {
      if (!ctxRef) throw new Error('Governance not initialized');
      return await advanceAllOpenProposals(ctxRef, getStorage(), guildId);
    },

    async publishAndAdvanceProposal(proposalId) {
      if (!ctxRef) throw new Error('Governance not initialized');
      return await advanceSingleProposal(ctxRef, getStorage(), proposalId);
    },

    async recordCycleObserverVeto(input) {
      if (!ctxRef) throw new Error('Governance not initialized');
      return await recordCycleObserverVetoVote(ctxRef, getStorage(), input);
    },

    async compileChronicle(guildId) {
      if (!ctxRef) throw new Error('Governance not initialized');
      return await compileGovernanceChronicle(ctxRef, getStorage(), guildId);
    },

    listChronicleDocuments: (guildId, kind) => listChronicleDocs(getStorage(), guildId, kind),

    listCycleRuns(guildId, limit = 20): GovernanceCycleRecord[] {
      const rows = getStorage()
        .polityDb.prepare(`SELECT * FROM executive_runs WHERE guild_id = ? ORDER BY started_at_ms DESC LIMIT ?`)
        .all(guildId, limit) as Array<Record<string, unknown>>;
      return rows.map(rowToCycleRun);
    },

    getLastCycleTimestamp: (guildId) => readLastCycleMs(guildId),
    setLastCycleTimestamp: (guildId, tsMs) => writeLastCycleMs(guildId, tsMs),
  };

  return {
    manifest: {
      domain: 'governance',
      title: '定期統治バッチ機関（調査・立法・違憲審査・施行）',
      version: '4.0.0',
      summary: 'イベント統治を廃し、永続周期による1本の直線バッチ（準備→調査＆全実行→起草/違憲審査/最終開票/憲法門番施行→Web＆簡易通知）で統治する。',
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
        'git.sandbox',
        'watchdog.propose',
        'watchdog.rollback',
        'web.sync',
        'audit.append',
      ],
      dependsOn: ['democracy', 'police', 'society/archive'],
      schedules: [
        { id: 'proposal-windows', intervalMs: 60_000, timeoutMs: 60_000 },
        { id: 'periodic-cycle', intervalMs: 60_000, timeoutMs: 7_200_000 },
      ],
      eventTimeoutMs: 90_000,
    },
    api,
    commands: [
      {
        name: 'rules',
        dataJson: rulesCommand.toJSON() as unknown as Record<string, unknown>,
        async execute(rawInteraction, ctx) {
          ctxRef = ctx;
          const interaction = rawInteraction as ChatInputCommandInteraction;
          if (!interaction.guildId) {
            await interaction.reply({ content: 'サーバー内で実行してください。', flags: MessageFlags.Ephemeral });
            return;
          }
          const isPublic = interaction.options.getBoolean('public') === true;
          const storage = getStorage();
          const portal = ctx.services.get<WebPortalSyncApi>('society/web-portal');
          const democracy = ctx.services.get<DemocracyLawApi>('democracy');
          const openPlaceholders = OPEN_PROPOSAL_STATUSES_LIST.map(() => '?').join(',');
          const openProps = storage.polityDb
            .prepare(
              `SELECT proposal_id, title, status FROM proposals WHERE guild_id = ? AND LOWER(status) IN (${openPlaceholders}) ORDER BY created_at_ms DESC LIMIT 5`,
            )
            .all(interaction.guildId, ...OPEN_PROPOSAL_STATUSES_LIST) as Array<{ proposal_id: string; title: string; status: string }>;
          const activeCitizenCount = democracy ? democracy.listActiveContexts(interaction.guildId, 2000).length : 0;

          const guideLines = SERVER_RULE_GUIDE_ITEMS.map((item) => `- **${item.title}**: ${item.lines.join(' ')}`);
          const supportLines = [
            `- 迷惑行為の通報: 対象メッセージに返信して \`@通報\``,
            `- 誤検知・異議申し立て: 非公開 DM に返信 または \`/appeal submit\`（問題なければ即時解除）`,
          ];
          const proposalLines =
            openProps.length > 0
              ? openProps.map((p) => `- **${p.title}** (\`${p.status}\`)`)
              : ['- 現在進行中の改正案はありません'];
          const contextGuideLines = [
            `ルールへの要望やサーバーに望む雰囲気は、あなたのコンテキストから次のルール見直し・採決（現在 ${activeCitizenCount} 名が対象・賛成率 50%超で可決）に反映されます。`,
            `\`/mycontext\` または下のボタンからいつでも確認・編集・自動更新・停止ができます。`,
          ];

          const embed = new EmbedBuilder()
            .setColor('#111827')
            .setTitle('📜 サーバールール')
            .setDescription('現在このサーバーで有効なルールです。改正されると自動で更新されます。')
            .addFields(
              ...(guideLines.length > 0 ? [{ name: '📌 かんたんルール', value: guideLines.join('\n').slice(0, 1024) }] : []),
              { name: '📣 通報と異議申し立て', value: supportLines.join('\n') },
              { name: `⚖️ 進行中の改正案 (${openProps.length}件)`, value: proposalLines.join('\n') },
              { name: '✏️ ルールへの要望・コンテキスト編集', value: contextGuideLines.join('\n') },
            );

          const rulesUrl = portal?.rulesUrl(interaction.guildId);
          const components = rulesUrl
            ? [
                new ActionRowBuilder<ButtonBuilder>().addComponents(
                  new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('コンテキストを編集').setURL(`${rulesUrl}/context`),
                  new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('国会').setURL(`${rulesUrl}/parliament`),
                  new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('裁判所').setURL(`${rulesUrl}/court`),
                  new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('稼働コード').setURL(rulesUrl),
                ),
              ]
            : undefined;

          await interaction.reply({
            embeds: [embed],
            ...(components ? { components } : {}),
            ...(isPublic ? {} : { flags: MessageFlags.Ephemeral }),
          });
        },
      },
      {
        name: 'govern',
        dataJson: governCommand.toJSON() as unknown as Record<string, unknown>,
        async execute(rawInteraction, ctx) {
          ctxRef = ctx;
          const interaction = rawInteraction as ChatInputCommandInteraction;
          if (!interaction.guildId) return;
          const sub = interaction.options.getSubcommand(true);

          if (sub === 'status') {
            const lastMs = readLastCycleMs(interaction.guildId);
            const intervalHours = Number((INITIAL_CONSTITUTION.governanceCycleIntervalMs / 3_600_000).toFixed(1));
            const runs = api.listCycleRuns(interaction.guildId, 5);
            const portal = ctx.services.get<WebPortalSyncApi>('society/web-portal');
            const rulesUrl = portal?.rulesUrl(interaction.guildId);
            const lines = [
              `**定期審議ステータス**（周期: ${intervalHours}時間ごと / 前回: ${lastMs > 0 ? new Date(lastMs).toISOString() : '未実行'} / 実行中: ${isGovernanceLoopBusy() ? 'はい' : 'いいえ'}）`,
              `直近のサイクル (${runs.length}件):`,
              ...(runs.length > 0
                ? runs.map((r) => `- \`${r.runId}\` (${r.status}, 提出議案 ${r.initiatedProposalIds.length}件): ${r.summary.slice(0, 100)}`)
                : ['- まだ実行記録はありません']),
            ];
            const components = rulesUrl
              ? [
                  new ActionRowBuilder<ButtonBuilder>().addComponents(
                    new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('国会（議案・投票）').setURL(`${rulesUrl}/parliament`),
                    new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('裁判所（違憲審査・統計）').setURL(`${rulesUrl}/court`),
                  ),
                ]
              : undefined;
            await interaction.reply({ content: lines.join('\n'), ...(components ? { components } : {}), flags: MessageFlags.Ephemeral });
            return;
          }

          const obsRole = observerRoleIdFor();
          const roles =
            interaction.member && 'roles' in interaction.member && interaction.member.roles && 'cache' in interaction.member.roles
              ? [...interaction.member.roles.cache.keys()]
              : [];
          if (obsRole && !roles.includes(obsRole)) {
            await interaction.reply({ content: '手動実行は Observer ロール保持者のみ実行できます。', flags: MessageFlags.Ephemeral });
            return;
          }
          if (isGovernanceLoopBusy()) {
            await interaction.reply({
              content: '現在すでに定期審議サイクルが実行中です。完了後に `/govern status` または Web 国会で確認してください。',
              flags: MessageFlags.Ephemeral,
            });
            return;
          }
          const focus = interaction.options.getString('focus')?.trim() || '手動実行：サーバー全体・民意・現行コードを確認し、必要な法改正を審議・起案する';
          const portal = ctx.services.get<WebPortalSyncApi>('society/web-portal');
          const parliamentUrl = portal?.parliamentUrl?.(interaction.guildId) ?? (portal?.rulesUrl(interaction.guildId) ? `${portal.rulesUrl(interaction.guildId)}/parliament` : null);
          const startComponents = parliamentUrl
            ? [
                new ActionRowBuilder<ButtonBuilder>().addComponents(
                  new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Web 国会を開く').setURL(parliamentUrl),
                ),
              ]
            : undefined;
          // Acknowledge immediately (< 1s) so multi-minute sandbox/ballot cycles NEVER hit the 60s command timeout!
          await interaction.reply({
            content: '定期審議サイクルをバックグラウンドで開始しました（調査・テスト検証のため数分かかります）。完了時に通知します。',
            ...(startComponents ? { components: startComponents } : {}),
            flags: MessageFlags.Ephemeral,
          });
          const targetGuildId = interaction.guildId;
          void api
            .runGovernanceCycle(targetGuildId, {
              triggerId: 'manual_govern_request',
              reason: focus,
            })
            .then(async (run) => {
              const remainingPending = api.listPendingAmendments(targetGuildId).length;
              const pendingNote = remainingPending > 0 ? ` / スロット切替後に継続予定 ${remainingPending} 件` : '';
              await interaction
                .followUp({
                  content: `定期審議サイクル完了（\`${run.runId}\`, 状態: ${run.status}, 提出議案 ${run.initiatedProposalIds.length} 件${pendingNote}）:\n${run.summary.slice(0, 600)}`,
                  ...(startComponents ? { components: startComponents } : {}),
                  flags: MessageFlags.Ephemeral,
                })
                .catch(() => {});
            })
            .catch(async (err) => {
              ctx.log('warn', 'Background /govern run failed', { guildId: targetGuildId, error: String(err) });
              await interaction
                .followUp({
                  content: `定期審議サイクルでエラーが発生しました: ${String(err).slice(0, 300)}`,
                  flags: MessageFlags.Ephemeral,
                })
                .catch(() => {});
            });
        },
      },
    ],
    onReconcile(ctx) {
      ctxRef = ctx;
      // Cleanly recover any governance cycle left stuck in `running` after an unclean crash / SIGKILL
      try {
        const now = ctx.now();
        getStorage()
          .polityDb.prepare(
            `UPDATE executive_runs
             SET status = 'failed',
                 summary = CASE WHEN TRIM(summary) = '' THEN 'プロセス再起動により中断されました。' ELSE summary || '（中断）' END,
                 finished_at_ms = ?
             WHERE status = 'running' AND started_at_ms <= ?`,
          )
          .run(now, now - 15 * 60_000);
      } catch {
        // Non-fatal on uninitialized test DB
      }
    },
    async onEvent(event: RuntimeEvent, ctx: LawExecutionContext) {
      ctxRef = ctx;
      // Seamless 1-loop continuation: right after a Watchdog slot switch finishes booting,
      // immediately resume draining any remaining persisted amendment packages from the same loop
      // (instead of waiting 60s for the next periodic-cycle tick).
      if (event.type === 'ready') {
        const readyIds = Array.isArray(event.guildIds) ? event.guildIds.map(String).filter(Boolean) : [];
        if (readyIds[0]) readyGuildId = readyIds[0];
        const guildId = primaryGuildId();
        if (guildId) {
          void syncRulesChannelGuide(ctx, getStorage(), guildId)
            .then((res) => {
              if (res.status === 'created' || res.status === 'edited') {
                ctx.log('info', `Synced #ルール guide (${res.status})`, { guildId, messageId: res.messageId });
              }
            })
            .catch((err) => {
              ctx.log('warn', 'Post-boot rules channel guide sync failed', { error: String(err) });
            });
          void syncCourtIntakeThread(ctx, getStorage(), guildId)
            .then((res) => {
              if (res.status === 'created' || res.status === 'edited') {
                ctx.log('info', `Synced #裁判所 申立て intake (${res.status})`, { guildId, threadId: res.threadId });
              }
            })
            .catch((err) => {
              ctx.log('warn', 'Post-boot #裁判所 申立て sync failed', { error: String(err) });
            });
          void api.advanceOpenProposals(guildId).catch((err) => {
            ctx.log('warn', 'Post-boot open proposal notice sync failed', { error: String(err) });
          });
        }
        if (guildId && api.listPendingAmendments(guildId).length > 0 && !isGovernanceLoopBusy()) {
          const t = setTimeout(() => {
            if (!isGovernanceLoopBusy()) {
              void api.drainPendingAmendments(guildId).catch((err) => {
                ctx.log('warn', 'Post-boot pending amendment drain failed', { error: String(err) });
              });
            }
          }, 2_000);
          t.unref?.();
        }
        return;
      }
      // Handle `#裁判所` 申立て interactive buttons & modals + direct citizen `#裁判所` forum petitions
      if (event.type === 'interaction' && event.kind === 'button') {
        const btn = event.raw as ButtonInteraction | undefined;
        if (btn && typeof btn.isButton === 'function' && btn.isButton()) {
          await handleCourtButtonInteraction(ctx, getStorage(), btn);
        }
        return;
      }
      if (event.type === 'interaction' && event.kind === 'modal') {
        const modal = event.raw as ModalSubmitInteraction | undefined;
        if (modal && typeof modal.isModalSubmit === 'function' && modal.isModalSubmit()) {
          await handleCourtModalInteraction(ctx, getStorage(), modal);
        }
        return;
      }
      if (event.type === 'messageCreate') {
        const snap = event.message as {
          id?: string;
          guildId?: string;
          channelId?: string;
          authorId?: string;
          authorIsBot?: boolean;
          content?: string;
          isThreadStarter?: boolean;
        } | undefined;
        if (snap) {
          await handleDirectCourtForumPost(ctx, getStorage(), snap);
        }
        return;
      }
      // Handle signed Web OAuth / Discord Watchdog Observer Veto actions ONLY (zero Discord chat-event governance!)
      if (event.type === 'webAction') {
        const action = event.action as SignedHumanAction | undefined;
        if (!action) return;
        if (
          action.targetId &&
          (action.kind === 'observer_vote_approve' || action.kind === 'observer_vote_reject' || action.kind === 'observer_rollback')
        ) {
          await api.publishAndAdvanceProposal(action.targetId);
        } else if (action.kind === 'observer_executive_approve' || action.kind === 'observer_executive_veto') {
          await api.recordCycleObserverVeto({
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
    async onSchedule(scheduleId, ctx) {
      ctxRef = ctx;
      const guildId = primaryGuildId();
      if (!guildId) return;

      if (scheduleId === 'proposal-windows') {
        // Fast $0 housekeeping only: check due proposal pre/post-veto windows (60s timeout).
        await api.advanceOpenProposals(guildId);
        return;
      }

      if (scheduleId === 'periodic-cycle') {
        // 1. If persisted pending amendment plans remain after a Watchdog slot switch,
        //    resume draining them cleanly inside the 15-minute `periodic-cycle` budget (never the 60s window tick!).
        if (api.listPendingAmendments(guildId).length > 0) {
          await api.drainPendingAmendments(guildId);
          return;
        }
        // 2. Run the single periodic governance batch ONLY when the persisted interval has elapsed.
        //    On a brand-new install (`lastMs === 0`), seed the persisted clock first so the bot doesn't
        //    fire an unannounced governance cycle 60 seconds after first boot (Observers can run `/govern run` anytime).
        const now = ctx.now();
        const lastMs = readLastCycleMs(guildId);
        if (lastMs === 0) {
          writeLastCycleMs(guildId, now);
          return;
        }
        if (now - lastMs >= INITIAL_CONSTITUTION.governanceCycleIntervalMs) {
          await api.runGovernanceCycle(guildId, {
            triggerId: 'periodic_governance_cycle',
            reason: '定期統治周期到達：前回以降のログ・民意・警察実績を確認し必要事項を一括実行',
          });
        }
      }
    },
  };
}
