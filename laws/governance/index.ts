import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type AutocompleteInteraction,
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
import type { PolityStorage } from '../../host/physics/storage.js';
import type { SignedHumanAction } from '../../host/physics/types.js';
import type { DemocracyLawApi } from '../democracy/api.js';
import { getReadyDiscordClient } from '../shared/discord.js';
import { formatCaseStatusJa, formatJstShort, formatProposalStatusJa, formatRuleNameJa, formatTriggerLabelJa } from '../shared/polity-utils.js';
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
  .setDescription('サーバールールを表示します')
  .addBooleanOption((o) =>
    o.setName('public').setDescription('true でチャンネル全体に表示（既定は自分のみ）').setRequired(false),
  );

const governCommand = new SlashCommandBuilder()
  .setName('govern')
  .setDescription('（管理者用）議会の確認・手動実行・処分ロールの解除')
  .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
  .addSubcommand((sc) =>
    sc
      .setName('run')
      .setDescription('議会の審議を今すぐ1回実行します')
      .addStringOption((o) => o.setName('focus').setDescription('重点テーマ（任意）').setRequired(false)),
  )
  .addSubcommand((sc) => sc.setName('status').setDescription('次回の予定と直近の実行履歴を表示します'))
  .addSubcommand((sc) =>
    sc
      .setName('pardon')
      .setDescription('案件の逮捕・刑務所・終身刑ロールを解除します')
      .addStringOption((o) => o.setName('case_id').setDescription('案件ID（候補から選択可）').setRequired(true).setAutocomplete(true))
      .addStringOption((o) => o.setName('reason').setDescription('解除理由（任意）').setMaxLength(300).setRequired(false)),
  );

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
      title: '議会・ルール改正',
      version: '4.1.0',
      summary: '定期審議による調査・公開議論・法改正の起草・事前評価・採決と、#ルール / #議会 / #投票 / #記録 / #裁判所 の運用を担います。',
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
          const supportLines = [
            '- 通報: チャンネルで `@通報`（返信なしでも直近の会話を確認します）',
            `- 裁判・異議申し立て: ${courtMention}、Bot への DM、または Web 裁判所からいつでも提出できます`,
          ];
          const proposalLines =
            openProps.length > 0
              ? openProps.map((p) => `- **${p.title}**（${formatProposalStatusJa(p.status, p.tier)}）`)
              : ['- 審議中の議案はありません'];
          const contextGuideLines = [
            `ルールへの要望は \`/mycontext\`（現在 ${activeCitizenCount} 人が設定中）と ${parlMention} に反映されます。`,
          ];

          const embed = new EmbedBuilder()
            .setColor('#111827')
            .setTitle('サーバールール')
            .setDescription(guideLines.join('\n'))
            .addFields(
              { name: '通報と裁判', value: supportLines.join('\n') },
              { name: `審議中の議案 (${openProps.length}件)`, value: proposalLines.join('\n') },
              { name: 'マイ方針の編集', value: contextGuideLines.join('\n') },
            );

          const parlUrl = portal?.parliamentUrl(interaction.guildId);
          const courtUrl = portal?.courtUrl(interaction.guildId);
          const buttons: ButtonBuilder[] = [
            new ButtonBuilder()
              .setCustomId(`polity:context:btn:edit:${interaction.guildId}`)
              .setLabel('マイ方針を編集')
              .setStyle(ButtonStyle.Primary),
            new ButtonBuilder()
              .setCustomId(`polity:rules:guide:${interaction.guildId}`)
              .setLabel('使いかた')
              .setStyle(ButtonStyle.Secondary),
          ];
          if (parlUrl) buttons.push(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('議会').setURL(parlUrl));
          if (courtUrl) buttons.push(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('裁判所').setURL(courtUrl));
          const components = [new ActionRowBuilder<ButtonBuilder>().addComponents(...buttons)];

          await interaction.reply({
            embeds: [embed],
            components,
            ...(isPublic ? {} : { flags: MessageFlags.Ephemeral }),
          });
        },
      },
      {
        name: 'govern',
        dataJson: governCommand.toJSON() as unknown as Record<string, unknown>,
        async autocomplete(rawInteraction, ctx) {
          ctxRef = ctx;
          const interaction = rawInteraction as AutocompleteInteraction;
          if (!interaction.guildId) return;
          const focused = (interaction.options.getFocused() ?? '').trim().toLowerCase();
          const rows = getStorage()
            .polityDb.prepare(
              `SELECT case_id, rule_id, status, created_at_ms FROM law_cases
               WHERE guild_id = ?
               ORDER BY CASE WHEN status IN ('sanctioned', 'awaiting_defense', 'adjudicating') THEN 0 ELSE 1 END, created_at_ms DESC
               LIMIT 30`,
            )
            .all(interaction.guildId) as Array<{ case_id: string; rule_id: string; status: string; created_at_ms: number }>;
          const matches = rows
            .filter(
              (r) =>
                !focused ||
                r.case_id.toLowerCase().includes(focused) ||
                formatRuleNameJa(r.rule_id).toLowerCase().includes(focused),
            )
            .slice(0, 25)
            .map((r) => ({
              name: `${formatRuleNameJa(r.rule_id)}（${formatCaseStatusJa(r.status)}）— ${r.case_id}`.slice(0, 100),
              value: r.case_id,
            }));
          await interaction.respond(matches).catch(() => {});
        },
        async execute(rawInteraction, ctx) {
          ctxRef = ctx;
          const interaction = rawInteraction as ChatInputCommandInteraction;
          if (!interaction.guildId) return;
          const sub = interaction.options.getSubcommand(true);

          if (sub === 'pardon') {
            const obsRole = observerRoleIdFor();
            const roles =
              interaction.member && 'roles' in interaction.member && interaction.member.roles && 'cache' in interaction.member.roles
                ? [...interaction.member.roles.cache.keys()]
                : [];
            if (obsRole && !roles.includes(obsRole)) {
              await interaction.reply({ content: 'Observer のみ実行できます。', flags: MessageFlags.Ephemeral });
              return;
            }
            const caseId = interaction.options.getString('case_id', true).trim().toLowerCase();
            const liftReason = interaction.options.getString('reason')?.trim();
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });
            const police = ctx.services.get<{
              liftCaseSanctions?: (input: {
                guildId: string;
                caseId: string;
                actorUserId: string;
                reason?: string;
              }) => Promise<{ lifted: boolean; revokedCount: number }>;
            }>('police');
            if (!police?.liftCaseSanctions) {
              await interaction.editReply({ content: '現在この操作は利用できません。' });
              return;
            }
            const res = await police.liftCaseSanctions({
              guildId: interaction.guildId,
              caseId,
              actorUserId: interaction.user.id,
              reason: liftReason,
            });
            await interaction.editReply({
              content: res.lifted
                ? `案件 \`${caseId}\` の処分ロールを解除し、元のロールを復元しました（${res.revokedCount}件）。`
                : `案件 \`${caseId}\` が見つかりませんでした。`,
            });
            return;
          }

          if (sub === 'status') {
            const lastMs = readLastCycleMs(interaction.guildId);
            const intervalMs = INITIAL_CONSTITUTION.governanceCycleIntervalMs;
            const intervalHours = Number((intervalMs / 3_600_000).toFixed(1));
            const nextMs = lastMs > 0 ? lastMs + intervalMs : 0;
            const nextText = nextMs > 0 ? `<t:${Math.floor(nextMs / 1000)}:R>（${formatJstShort(nextMs)}）` : '未定';
            const runs = api.listCycleRuns(interaction.guildId, 5);
            const openPlaceholders = OPEN_PROPOSAL_STATUSES_LIST.map(() => '?').join(',');
            const openCount = Number(
              (
                getStorage()
                  .polityDb.prepare(
                    `SELECT COUNT(*) AS c FROM proposals WHERE guild_id = ? AND LOWER(status) IN (${openPlaceholders})`,
                  )
                  .get(interaction.guildId, ...OPEN_PROPOSAL_STATUSES_LIST) as { c?: number } | undefined
              )?.c ?? 0,
            );
            const pendingCount = api.listPendingAmendments(interaction.guildId).length;
            const portal = ctx.services.get<WebPortalSyncApi>('society/web-portal');
            const parlUrl = portal?.parliamentUrl(interaction.guildId);
            const courtUrl = portal?.courtUrl(interaction.guildId);

            const statusEmbed = new EmbedBuilder()
              .setColor(isGovernanceLoopBusy() ? '#3b82f6' : '#111827')
              .setTitle('議会の審議状況')
              .addFields(
                { name: '状態', value: isGovernanceLoopBusy() ? '実行中' : '待機中', inline: true },
                { name: '審議中の議案 / キュー', value: `${openCount}件 / ${pendingCount}件`, inline: true },
                { name: '周期', value: `${intervalHours}時間ごと`, inline: true },
                { name: '前回 / 次回', value: `${lastMs > 0 ? formatJstShort(lastMs) : '未実行'} / ${nextText}` },
                {
                  name: `直近の履歴 (${runs.length}件)`,
                  value:
                    runs.length > 0
                      ? runs
                          .map(
                            (r) =>
                              `- ${formatJstShort(r.startedAtMs)}（${formatTriggerLabelJa(r.triggerId)}・${formatRunStatusJa(r.status)}・${r.initiatedProposalIds.length}件）: ${r.summary.slice(0, 90)}`,
                          )
                          .join('\n')
                          .slice(0, 1024)
                      : 'まだ実行履歴はありません',
                },
              );

            const components =
              parlUrl && courtUrl
                ? [
                    new ActionRowBuilder<ButtonBuilder>().addComponents(
                      new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('議会').setURL(parlUrl),
                      new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('裁判所').setURL(courtUrl),
                    ),
                  ]
                : undefined;
            await interaction.reply({ embeds: [statusEmbed], ...(components ? { components } : {}), flags: MessageFlags.Ephemeral });
            return;
          }

          const obsRole = observerRoleIdFor();
          const roles =
            interaction.member && 'roles' in interaction.member && interaction.member.roles && 'cache' in interaction.member.roles
              ? [...interaction.member.roles.cache.keys()]
              : [];
          if (obsRole && !roles.includes(obsRole)) {
            await interaction.reply({ content: 'Observer のみ実行できます。', flags: MessageFlags.Ephemeral });
            return;
          }
          if (isGovernanceLoopBusy()) {
            await interaction.reply({
              content: 'すでに審議が実行中です。完了後に `/govern status` で確認してください。',
              flags: MessageFlags.Ephemeral,
            });
            return;
          }
          const focus = interaction.options.getString('focus')?.trim() || '手動実行：ルール・機能の見直し';
          const portal = ctx.services.get<WebPortalSyncApi>('society/web-portal');
          const parliamentUrl = portal?.parliamentUrl?.(interaction.guildId) ?? (portal?.rulesUrl(interaction.guildId) ? `${portal.rulesUrl(interaction.guildId)}/parliament` : null);
          const startComponents = parliamentUrl
            ? [
                new ActionRowBuilder<ButtonBuilder>().addComponents(
                  new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('議会を開く').setURL(parliamentUrl),
                ),
              ]
            : undefined;
          await interaction.reply({
            content: '審議を開始しました。完了後にここへ通知します（進捗は `/govern status` でも確認できます）。',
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
              const pendingNote = remainingPending > 0 ? `（継続予定 ${remainingPending}件）` : '';
              await interaction
                .followUp({
                  content: `審議が${formatRunStatusJa(run.status)}しました（議案 ${run.initiatedProposalIds.length}件${pendingNote}）。\n${run.summary.slice(0, 600)}`,
                  ...(startComponents ? { components: startComponents } : {}),
                  flags: MessageFlags.Ephemeral,
                })
                .catch(() => {});
            })
            .catch(async (err) => {
              ctx.log('warn', 'Background /govern run failed', { guildId: targetGuildId, error: String(err) });
              await interaction
                .followUp({
                  content: `審議でエラーが発生しました: ${String(err).slice(0, 300)}`,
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
          if (btn.guildId && btn.customId === `polity:rules:guide:${btn.guildId}`) {
            const portal = ctx.services.get<WebPortalSyncApi>('society/web-portal');
            const rulesUrl = portal?.rulesUrl(btn.guildId);
            const ctxUrl = portal?.contextUrl(btn.guildId);
            const guideEmbed = new EmbedBuilder()
              .setColor('#111827')
              .setTitle('このサーバーの使いかた')
              .addFields(
                {
                  name: 'AI と話す・遊ぶ',
                  value: [
                    '- Bot にメンションまたは返信すると質問や雑談に答えます',
                    '- `/model` で応答モデルを切替、`/as` で口調指定、`/mimic` で1発言生成',
                    '- 自分の口調を真似されたくないときは `/mimic-optout` で外せます',
                  ].join('\n'),
                },
                {
                  name: 'ログ検索・ランキング',
                  value: [
                    '- `/search` で過去ログ検索（`/around` で前後の会話、`/searchstats` で集計）',
                    '- `/top` でテキスト・通話のスコアランキング',
                  ].join('\n'),
                },
                {
                  name: 'ルール改正・通報・裁判',
                  value: [
                    '- `/mycontext` でマイ方針を書くとルール改正の採決に1人1票で反映されます',
                    '- 明らかな違反はチャンネルで `@通報`、弁明や異議・違憲審査は `#裁判所` か Bot DM・`/appeal` から送れます',
                  ].join('\n'),
                },
              );
            const rowButtons: ButtonBuilder[] = [
              new ButtonBuilder()
                .setCustomId(`polity:context:btn:edit:${btn.guildId}`)
                .setLabel('マイ方針を編集')
                .setStyle(ButtonStyle.Primary),
            ];
            if (rulesUrl) rowButtons.push(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Web ルール').setURL(rulesUrl));
            if (ctxUrl) rowButtons.push(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Web マイ方針').setURL(ctxUrl));
            await btn
              .reply({
                embeds: [guideEmbed],
                components: [new ActionRowBuilder<ButtonBuilder>().addComponents(...rowButtons)],
                flags: MessageFlags.Ephemeral,
              })
              .catch(() => {});
            return;
          }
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
