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
import {
  resolveCourtChannelId,
  resolveParliamentChannelId,
  resolvePrimaryGuildId,
} from '../../config.js';
import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';
import { OPEN_PROPOSAL_STATUSES_LIST } from '../../constitution/proposal-state.js';
import type { LawExecutionContext, LawModule, RuntimeEvent } from '../../constitution/types.js';
import { readPublicGitHeadInfo } from '../../host/physics/public-code.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import type { SignedHumanAction } from '../../host/physics/types.js';
import type { DemocracyLawApi } from '../democracy/api.js';
import { getReadyDiscordClient } from '../shared/discord.js';
import { formatJstShort, formatProposalStatusJa, formatTriggerLabelJa } from '../shared/polity-utils.js';
import type { WebPortalSyncApi } from '../society/web-portal/api.js';
import type { GovernanceCycleRecord, GovernanceLawApi } from './api.js';
import { advanceAllOpenProposals, advanceSingleProposal, observerRoleIdFor } from './brake.js';
import { compileGovernanceChronicle, listChronicleDocs, upgradeLegacyChronicleArtifacts } from './chronicle.js';
import {
  handleCourtButtonInteraction,
  handleCourtModalInteraction,
  handleDirectCourtForumPost,
  submitAndAdjudicateCitizenPetition,
  syncCourtIntakeThread,
} from './court-intake.js';
import {
  drainPendingAmendmentPlans,
  executeAmendmentPlan,
  isGovernanceLoopBusy,
  readPendingAmendmentPlans,
  rowToCycleRun,
  runPeriodicGovernanceCycle,
} from './cycle.js';
import { SERVER_RULE_GUIDE_ITEMS, syncRulesChannelGuide } from './rule-guide.js';

const rulesCommand = new SlashCommandBuilder()
  .setName('rules')
  .setDescription('現在有効なサーバールール（禁止事項・通報・異議申し立て・進行中の改正）を表示します')
  .addBooleanOption((o) =>
    o.setName('public').setDescription('true にするとチャンネル全体に表示します（既定は自分だけに表示）').setRequired(false),
  );

const governCommand = new SlashCommandBuilder()
  .setName('govern')
  .setDescription('議会の定期審議の状態確認・手動即時実行（Observer 向け）')
  .addSubcommand((sc) =>
    sc
      .setName('run')
      .setDescription('今すぐ議会の定期審議を1周実行します')
      .addStringOption((o) => o.setName('focus').setDescription('重点テーマ（任意）').setRequired(false)),
  )
  .addSubcommand((sc) => sc.setName('status').setDescription('次回定期審議の予定と直近の実行履歴を表示します'));

function configuredPrimaryGuildId(fallbackGuildId?: string | null): string | null {
  const fromAllowed =
    process.env.ALLOWED_GUILD_IDS?.split(',')[0]?.trim() ||
    process.env.ALLOWED_GUILDS?.split(',')[0]?.trim();
  const explicit =
    process.env.POLITY_PRIMARY_GUILD_ID?.trim() ||
    fromAllowed ||
    process.env.DISCORD_GUILD_ID?.trim() ||
    fallbackGuildId?.trim();
  return explicit || resolvePrimaryGuildId() || null;
}

function formatRunStatusJa(status: GovernanceCycleRecord['status']): string {
  if (status === 'running') return '実行中';
  if (status === 'failed') return 'エラー終了';
  return '完了';
}

/**
 * Unified Periodic Governance Module (`laws/governance`).
 *
 * - Runs ONLY on its persisted periodic schedule (`governanceCycleIntervalMs`) or explicit Observer `/govern run`.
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
          const retryBackdate = now - Math.max(0, INITIAL_CONSTITUTION.governanceCycleIntervalMs - 15 * 60_000);
          writeLastCycleMs(guildId, retryBackdate);
        } else {
          writeLastCycleMs(guildId, now);
        }
      }
      void syncRulesChannelGuide(ctxRef, getStorage(), guildId).catch(() => {});
      return rec;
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
      title: '議会・定期審議機関（調査・立法・違憲審査・施行）',
      version: '4.1.0',
      summary: '永続周期による1本の直線パイプライン（準備→調査・公開議論・起案計画→隔離起草/違憲審査/最終開票/憲法門番施行→公開チャンネル＆Web同期）で法整備を行う。',
      capabilities: [
        'discord.read',
        'discord.send',
        'discord.channels',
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
        'japan_law.read',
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
              `SELECT proposal_id, tier, title, status FROM proposals WHERE guild_id = ? AND LOWER(status) IN (${openPlaceholders}) ORDER BY created_at_ms DESC LIMIT 5`,
            )
            .all(interaction.guildId, ...OPEN_PROPOSAL_STATUSES_LIST) as Array<{
              proposal_id: string;
              tier: string;
              title: string;
              status: string;
            }>;
          const activeCitizenCount = democracy ? democracy.listActiveContexts(interaction.guildId, 2000).length : 0;
          const courtCh = resolveCourtChannelId();
          const parlCh = resolveParliamentChannelId();
          const courtMention = courtCh ? `<#${courtCh}>` : '`#裁判所`';
          const parlMention = parlCh ? `<#${parlCh}>` : '`#議会`';

          const guideLines = SERVER_RULE_GUIDE_ITEMS.map((item) => `- **${item.title}**: ${item.lines.join(' ')}`);
          const guideFields: Array<{ name: string; value: string }> = [];
          let chunk = '';
          for (const line of guideLines) {
            if (chunk && chunk.length + line.length + 1 > 1000) {
              guideFields.push({ name: guideFields.length === 0 ? 'かんたんルール' : 'かんたんルール（続き）', value: chunk });
              chunk = line;
            } else {
              chunk = chunk ? `${chunk}\n${line}` : line;
            }
          }
          if (chunk) {
            guideFields.push({ name: guideFields.length === 0 ? 'かんたんルール' : 'かんたんルール（続き）', value: chunk.slice(0, 1024) });
          }
          const supportLines = [
            '- 違反を通報する: チャンネルで `@通報`（返信・メンション無しでも直近の会話全体を確認して審査します）',
            `- 処分への異議申し立て: 制限・隔離ロール適用中でも Bot への DM 返信や Web 裁判所からいつでも申し立てできます。通常時は ${courtMention} や \`/appeal submit\` からも行えます（内容と判決は ${courtMention} に公開され、誤検知なら即時解除されます）。`,
          ];
          const proposalLines =
            openProps.length > 0
              ? openProps.map((p) => `- **${p.title}**（${formatProposalStatusJa(p.status, p.tier)}）`)
              : ['- 現在進行中の改正案はありません'];
          const contextGuideLines = [
            `ルールへの要望やサーバーに望む雰囲気は **コンテキスト民主主義（現在 ${activeCitizenCount} 名が対象・賛成率 50%超で可決）** と ${parlMention} の公開議論に統一されています。`,
            '`/mycontext` または下のボタンからいつでも確認・編集・自動更新・手動固定ができます。',
          ];

          const head = readPublicGitHeadInfo(ctx.host.repoDir);
          const headRef = head.tag ? `${head.tag} (${head.shortCommit})` : head.shortCommit;
          const embed = new EmbedBuilder()
            .setColor('#111827')
            .setTitle('サーバールール')
            .setDescription(`現在このサーバーで有効なルールです（稼働 Git: \`${headRef}\`）。改正されると自動で更新されます。`)
            .addFields(
              ...guideFields,
              { name: '通報と異議申し立て', value: supportLines.join('\n') },
              { name: `進行中の改正案 (${openProps.length}件)`, value: proposalLines.join('\n') },
              { name: 'コンテキストの編集・公開議論', value: contextGuideLines.join('\n') },
            );

          const parlUrl = portal?.parliamentUrl(interaction.guildId);
          const courtUrl = portal?.courtUrl(interaction.guildId);
          const ctxUrl = portal?.contextUrl(interaction.guildId);
          const codeUrl = portal?.codeUrl(interaction.guildId);
          const components =
            parlUrl && courtUrl && ctxUrl && codeUrl
              ? [
                  new ActionRowBuilder<ButtonBuilder>().addComponents(
                    new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('コンテキストを編集').setURL(ctxUrl),
                    new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('議会').setURL(parlUrl),
                    new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('裁判所').setURL(courtUrl),
                    new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('稼働コード').setURL(codeUrl),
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
            const intervalMs = INITIAL_CONSTITUTION.governanceCycleIntervalMs;
            const intervalHours = Number((intervalMs / 3_600_000).toFixed(1));
            const nextMs = lastMs > 0 ? lastMs + intervalMs : 0;
            const nextText = nextMs > 0 ? `<t:${Math.floor(nextMs / 1000)}:R>（${formatJstShort(nextMs)}）` : '次回起動サイクルで設定';
            const runs = api.listCycleRuns(interaction.guildId, 5);
            const portal = ctx.services.get<WebPortalSyncApi>('society/web-portal');
            const rulesUrl = portal?.rulesUrl(interaction.guildId);
            const lines = [
              '**議会・定期審議ステータス**',
              `周期: ${intervalHours}時間ごと ｜ 実行中: ${isGovernanceLoopBusy() ? 'はい' : 'いいえ'}`,
              `前回: ${lastMs > 0 ? formatJstShort(lastMs) : '未実行'} ｜ 次回予定: ${nextText}`,
              '',
              `直近の審議 (${runs.length}件):`,
              ...(runs.length > 0
                ? runs.map(
                    (r) =>
                      `- ${formatJstShort(r.startedAtMs)}（${formatTriggerLabelJa(r.triggerId)}・${formatRunStatusJa(r.status)}・提出議案 ${r.initiatedProposalIds.length}件）: ${r.summary.slice(0, 95)}`,
                  )
                : ['- まだ実行記録はありません']),
            ];
            const components = rulesUrl
              ? [
                  new ActionRowBuilder<ButtonBuilder>().addComponents(
                    new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Web 議会（議案・投票）').setURL(`${rulesUrl}/parliament`),
                    new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Web 裁判所（違憲審査・統計）').setURL(`${rulesUrl}/court`),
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
              content: '現在すでに定期審議が実行中です。完了後に `/govern status` または Web 議会で確認してください。',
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
                  new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Web 議会を開く').setURL(parliamentUrl),
                ),
              ]
            : undefined;
          await interaction.reply({
            content: '定期審議をバックグラウンドで開始しました（調査・自動検証に数分かかります）。15分以内に終わればここへ通知します。それ以上かかる場合は `/govern status` または Web 議会で確認してください。',
            ...(startComponents ? { components: startComponents } : {}),
            flags: MessageFlags.Ephemeral,
          });
          const targetGuildId = interaction.guildId;
          void api
            .runGovernanceCycle(targetGuildId, {
              triggerId: 'manual_command',
              reason: focus,
            })
            .then(async (run) => {
              const remainingPending = api.listPendingAmendments(targetGuildId).length;
              const pendingNote = remainingPending > 0 ? `（切替後に継続予定 ${remainingPending} 件）` : '';
              await interaction
                .followUp({
                  content: `定期審議が${formatRunStatusJa(run.status)}しました（提出議案 ${run.initiatedProposalIds.length} 件${pendingNote}）。\n${run.summary.slice(0, 600)}`,
                  ...(startComponents ? { components: startComponents } : {}),
                  flags: MessageFlags.Ephemeral,
                })
                .catch(() => {});
            })
            .catch(async (err) => {
              ctx.log('warn', 'Background /govern run failed', { guildId: targetGuildId, error: String(err) });
              await interaction
                .followUp({
                  content: `定期審議でエラーが発生しました: ${String(err).slice(0, 300)}`,
                  flags: MessageFlags.Ephemeral,
                })
                .catch(() => {});
            });
        },
      },
    ],
    onReconcile(ctx) {
      ctxRef = ctx;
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
          // One-time upgrade of legacy degraded whitepaper / dossiers / epochs to rich editorial v2 on live boot
          const storage = getStorage();
          const hasLegacyWhitepaper = Boolean(
            storage.polityDb.prepare(`SELECT 1 FROM chronicle_docs WHERE doc_key = ?`).get(`whitepaper:${guildId}`),
          );
          const alreadyEditorialV2 = storage.getLawKv<boolean>('governance', `chronicle_editorial_v2:${guildId}`) === true;
          const alreadyCleanedV2 = storage.getLawKv<boolean>('governance', `chronicle_v2_cleanup:${guildId}`) === true;
          if (hasLegacyWhitepaper && (!alreadyEditorialV2 || !alreadyCleanedV2) && getReadyDiscordClient(ctx) && typeof ctx.host.canonicalAi === 'function') {
            const upgradeTimer = setTimeout(() => {
              if (isGovernanceLoopBusy()) return;
              void (async () => {
                if (!alreadyEditorialV2) {
                  const res = await compileGovernanceChronicle(ctx, storage, guildId, { force: true, recompileEpochs: true });
                  storage.setLawKv('governance', `chronicle_v2_cleanup:${guildId}`, true, ctx.now());
                  ctx.log('info', 'Upgraded legacy whitepaper to editorial v2', {
                    guildId,
                    version: res.whitepaper.version,
                    chars: res.whitepaper.contentMd.length,
                    dossiers: res.dossiers.length,
                  });
                } else if (!alreadyCleanedV2) {
                  const cleaned = await upgradeLegacyChronicleArtifacts(ctx, storage, guildId);
                  ctx.log('info', 'Cleaned legacy dossiers and upgraded historical epochs to v2', {
                    guildId,
                    ...cleaned,
                  });
                }
              })().catch((err) => {
                ctx.log('warn', 'Post-boot editorial v2 whitepaper upgrade failed', { error: String(err) });
              });
            }, 5_000);
            upgradeTimer.unref?.();
          }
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
      if (event.type === 'webAction') {
        const action = event.action as SignedHumanAction | undefined;
        if (!action) return;
        if (
          action.targetId &&
          (action.kind === 'observer_vote_approve' || action.kind === 'observer_vote_reject' || action.kind === 'observer_rollback')
        ) {
          await api.publishAndAdvanceProposal(action.targetId);
          return;
        }
        if (action.kind === 'citizen_court_petition' && action.guildId && action.actorUserId) {
          const subject = typeof action.data?.subject === 'string' ? action.data.subject.trim() : '';
          const reason = typeof action.data?.reason === 'string' ? action.data.reason.trim() : '';
          if (!subject || !reason) return;
          // Verify actor is still a guild member when Discord is live (same departed-member guard as democracy)
          const client = getReadyDiscordClient(ctx);
          if (client) {
            const guild = await client.guilds?.fetch?.(action.guildId).catch(() => null);
            if (guild) {
              const member = await guild.members?.fetch?.(action.actorUserId).catch(() => null);
              if (!member) {
                ctx.host.auditAppend?.({
                  eventType: 'departed_member_web_action_ignored',
                  guildId: action.guildId,
                  payload: { kind: action.kind, actorUserId: action.actorUserId },
                });
                return;
              }
            }
          }
          await submitAndAdjudicateCitizenPetition(ctx, getStorage(), {
            guildId: action.guildId,
            petitionerUserId: action.actorUserId,
            subject,
            reason,
            petitionId: action.targetId || undefined,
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
        await api.advanceOpenProposals(guildId);
        return;
      }

      if (scheduleId === 'periodic-cycle') {
        if (api.listPendingAmendments(guildId).length > 0) {
          await api.drainPendingAmendments(guildId);
          return;
        }
        const now = ctx.now();
        const lastMs = readLastCycleMs(guildId);
        if (lastMs === 0) {
          writeLastCycleMs(guildId, now);
          return;
        }
        if (now - lastMs >= INITIAL_CONSTITUTION.governanceCycleIntervalMs) {
          await api.runGovernanceCycle(guildId, {
            triggerId: 'periodic_governance_cycle',
            reason: '定期審議周期到達：前回以降のログ・民意・未是正の違憲判決・警察実績を確認して必要な法改正を検討',
          });
        }
      }
    },
  };
}
