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
  type StringSelectMenuInteraction,
} from 'discord.js';
import {
  resolvePrimaryGuildId,
} from '../../config.js';
import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';
import { OPEN_PROPOSAL_STATUSES_LIST } from '../../constitution/proposal-state.js';
import type { LawExecutionContext, LawModule, RuntimeEvent } from '../../constitution/types.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import type { SignedHumanAction } from '../../host/physics/types.js';
import { getReadyDiscordClient } from '../shared/discord.js';
import { formatCaseStatusJa, formatJstShort, formatProposalStatusJa, formatRuleNameJa, formatTriggerLabelJa } from '../shared/polity-utils.js';
import { handleProposalPanel, proposalListButton } from './proposal-panel.js';
import type { GovernanceCycleRecord, GovernanceLawApi } from './api.js';
import { advanceAllOpenProposals, advanceSingleProposal, observerRoleIdFor, reconcileStartupRollback, slotIsChanging } from './brake.js';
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
  nextDraftIndex,
  readCycleContinuation,
  readPendingAmendmentPlans,
  rowToCycleRun,
  runPeriodicGovernanceCycle,
} from './cycle.js';
import { buildRuleGuidePayload, ruleDetailsPanel, syncRulesChannelGuide } from './rule-guide.js';

const rulesCommand = new SlashCommandBuilder()
  .setName('rules')
  .setDescription('サーバールールを表示します')
  .addBooleanOption((o) =>
    o.setName('public').setDescription('true でチャンネル全体に表示（既定は自分のみ）').setRequired(false),
  );

const governCommand = new SlashCommandBuilder()
  .setName('govern')
  .setDescription('（管理者用）ルールの見直し状況の確認・手動実行・処分ロールの解除')
  .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
  .addSubcommand((sc) =>
    sc
      .setName('run')
      .setDescription('ルールと機能を今すぐ見直します')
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
  return resolvePrimaryGuildId() || fallbackGuildId?.trim() || null;
}

function formatRunStatusJa(status: GovernanceCycleRecord['status']): string {
  if (status === 'running') return '実行中';
  if (status === 'failed') return 'エラー終了';
  return '完了';
}

function describeDecisions(storage: PolityStorage, run: GovernanceCycleRecord) {
  const ids = run.initiatedProposalIds;
  if (!ids.length) return '議案なし';
  const rows = storage.polityDb.prepare(
    'SELECT status, COUNT(*) AS n FROM proposals WHERE guild_id=? AND proposal_id IN (SELECT value FROM json_each(?)) ' +
    'GROUP BY status ORDER BY n DESC, status',
  ).all(run.guildId, JSON.stringify(ids)) as { status: string; n: number }[];
  const counts = rows.map(r => formatProposalStatusJa(r.status) + ' ' + r.n + '件');
  return counts.length ? counts.join('、') : '議案 ' + ids.length + '件';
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
      const wasBusy = isGovernanceLoopBusy() || slotIsChanging(ctxRef);
      const rec = await runPeriodicGovernanceCycle(ctxRef, getStorage(), guildId, options);
      if (!wasBusy) {
        if (rec.status === 'failed') {
          const retryBackdate = now - Math.max(0, INITIAL_CONSTITUTION.governanceCycleIntervalMs - 15 * 60_000);
          writeLastCycleMs(guildId, retryBackdate);
        } else {
          writeLastCycleMs(guildId, rec.startedAtMs);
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

  const continuing = (guildId: string) =>
    !!ctxRef && !!readCycleContinuation(getStorage(), guildId, ctxRef.host.activeCommit);
  const continueWork = async (guildId: string) => {
    if (!ctxRef || isGovernanceLoopBusy() || slotIsChanging(ctxRef)) return true;
    if (continuing(guildId)) {
      await api.runGovernanceCycle(guildId);
      return true;
    }
    if (nextDraftIndex(getStorage(), guildId, ctxRef.host.activeCommit, ctxRef.now()) >= 0) {
      await api.drainPendingAmendments(guildId);
      return true;
    }
    return false;
  };

  return {
    manifest: {
      domain: 'governance',
      title: '話し合い・ルール改正',
      version: '4.1.0',
      summary: '定期審議による調査・公開議論・法改正の起草・事前評価・採決と、#ルール / #話し合い / #投票 / #記録 / #裁判所 の運用を担います。',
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
        { id: 'proposal-windows', intervalMs: 60_000, timeoutMs: 5 * 60_000 },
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
          const guide = buildRuleGuidePayload(interaction.guildId);
          const embed = new EmbedBuilder()
            .setColor('#111827')
            .setTitle('サーバールール')
            .setDescription(guide.description || '以下の各項目をご確認ください。');
          await interaction.reply({
            embeds: [embed, ...guide.embeds],
            components: [...guide.components],
            allowedMentions: { parse: [] },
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
            const pending = readPendingAmendmentPlans(getStorage(), interaction.guildId);
            const pendingCount = pending.length;
            const prepared = pending.filter(p => p.prepared?.baseCommit === ctx.host.activeCommit).length;
            const state = isGovernanceLoopBusy() ? '実行中' : continuing(interaction.guildId) ? '審議を再開します' : '待機中';
            const statusEmbed = new EmbedBuilder()
              .setColor(isGovernanceLoopBusy() ? '#3b82f6' : '#111827')
              .setTitle('ルールと機能の見直し状況')
              .addFields(
                { name: '状態', value: state, inline: true },
                { name: '審議中の議案 / 起草予定', value: `${openCount}件 / ${pendingCount}件（検証済み ${prepared}件）`, inline: true },
                { name: '周期', value: `${intervalHours}時間ごと`, inline: true },
                { name: '前回 / 次回', value: `${lastMs > 0 ? formatJstShort(lastMs) : '未実行'} / ${nextText}` },
                {
                  name: `直近の履歴 (${runs.length}件)`,
                  value:
                    runs.length > 0
                      ? runs
                          .map(
                            (r) =>
                              `- ${formatJstShort(r.startedAtMs)}（${formatTriggerLabelJa(r.triggerId)}・${formatRunStatusJa(r.status)}・${describeDecisions(getStorage(), r)}）　${r.summary.slice(0, 90)}`,
                          )
                          .join('\n')
                          .slice(0, 1024)
                      : 'まだ実行履歴はありません',
                },
              );

            const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
              proposalListButton(),
              new ButtonBuilder().setCustomId(`polity:court:mycases:${interaction.guildId}`).setLabel('自分の案件').setStyle(ButtonStyle.Secondary),
            );
            await interaction.reply({ embeds: [statusEmbed], components: [row], flags: MessageFlags.Ephemeral });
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
          if (isGovernanceLoopBusy() || slotIsChanging(ctx) || continuing(interaction.guildId)) {
            await interaction.reply({
              content: 'すでに審議が実行中です。完了後に `/govern status` で確認してください。',
              flags: MessageFlags.Ephemeral,
            });
            return;
          }
          const focus = interaction.options.getString('focus')?.trim() || '手動実行：ルール・機能の見直し';
          const startComponents = [new ActionRowBuilder<ButtonBuilder>().addComponents(proposalListButton())];
          await interaction.reply({
            content: '審議を開始しました。進捗と結果は `/govern status` で確認できます。',
            components: startComponents,
            flags: MessageFlags.Ephemeral,
          });
          const targetGuildId = interaction.guildId;
          void api
            .runGovernanceCycle(targetGuildId, {
              triggerId: 'manual_command',
              reason: focus,
            })
            .then(async (run) => {
              if (run.status === 'running') return;
              const remainingPending = api.listPendingAmendments(targetGuildId).length;
              const pendingNote = remainingPending > 0 ? `（継続予定 ${remainingPending}件）` : '';
              await interaction
                .followUp({
                  content: `審議が${formatRunStatusJa(run.status)}しました（${describeDecisions(getStorage(), run)}${pendingNote}）。\n${run.summary.slice(0, 600)}`,
                  components: startComponents,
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
        if (isGovernanceLoopBusy()) return;
        const storage = getStorage();
        const now = ctx.now();
        const interrupted = storage.polityDb.prepare(
          "SELECT guild_id, run_id FROM executive_runs WHERE status='running' AND started_at_ms<=?",
        ).all(now - 15 * 60_000) as { guild_id: string; run_id: string }[];
        for (const row of interrupted) {
          if (readCycleContinuation(storage, row.guild_id, ctx.host.activeCommit)?.run.runId === row.run_id) continue;
          storage.polityDb.prepare(
            "UPDATE executive_runs SET status='failed', summary=summary || '（中断）', finished_at_ms=? WHERE run_id=? AND status='running'",
          ).run(now, row.run_id);
        }
      } catch {
        // Non-fatal on uninitialized test DB
      }
    },
    async onEvent(event: RuntimeEvent, ctx: LawExecutionContext) {
      ctxRef = ctx;
      if (event.type === 'ready') {
        await reconcileStartupRollback(ctx, getStorage());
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
          if (!continuing(guildId)) void api.advanceOpenProposals(guildId).catch((err) => {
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
        if (guildId && (continuing(guildId) || api.listPendingAmendments(guildId).length > 0) && !isGovernanceLoopBusy()) {
          const t = setTimeout(() => {
            if (!isGovernanceLoopBusy()) {
              void continueWork(guildId).catch((err) => {
                ctx.log('warn', 'Post-boot governance continuation failed', { error: String(err) });
              });
            }
          }, 2_000);
          t.unref?.();
        }
        return;
      }
      if (event.type === 'interaction' && event.kind === 'select') {
        const menu = event.raw as StringSelectMenuInteraction;
        if (menu && await handleProposalPanel(ctx, getStorage(), menu)) return;
        if (menu?.guildId && menu.customId === `polity:rules:select:${menu.guildId}` && menu.isStringSelectMenu()) {
          await menu.update(ruleDetailsPanel(menu.guildId, menu.values[0], false, getStorage()));
        }
        return;
      }
      if (event.type === 'interaction' && event.kind === 'button') {
        const btn = event.raw as ButtonInteraction | undefined;
        if (btn && typeof btn.isButton === 'function' && btn.isButton()) {
          if (await handleProposalPanel(ctx, getStorage(), btn)) return;
          if (btn.guildId && btn.customId === `polity:rules:details:${btn.guildId}`) {
            await btn.reply({ ...ruleDetailsPanel(btn.guildId, undefined, false, getStorage()), flags: MessageFlags.Ephemeral });
            return;
          }
          const rulePage = btn.customId.match(/^polity:rules:(scope|procedure):([^:]+):([^:]+)$/);
          if (rulePage && btn.guildId && rulePage[2] === btn.guildId) {
            await btn.update(ruleDetailsPanel(btn.guildId, rulePage[3], rulePage[1] === 'procedure', getStorage()));
            return;
          }
          if (btn.guildId && btn.customId === `polity:rules:guide:${btn.guildId}`) {
            const guideEmbed = new EmbedBuilder()
              .setColor('#111827')
              .setTitle('このサーバーの使いかた')
              .addFields(
                {
                  name: 'AI と話す・遊ぶ',
                  value: [
                    '- Bot にメンションまたは返信すると質問や雑談に答えます',
                    '- `/as` で口調を指定できます',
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
                    '- 自動投票は各自が公開した元の発言から適合度を推定します。50%は中立です',
                    '- `@通報` と送ると直近の会話を確認します。非公開で通報するには投稿の「アプリ」→「このメッセージを通報」を選びます。',
                    '- 弁明と異議は「自分の案件」、違憲審査は `#裁判所` から提出できます',
                  ].join('\n'),
                },
              );
            const rowButtons = [
              new ButtonBuilder().setCustomId(`polity:rules:details:${btn.guildId}`).setLabel('判断基準を確認').setStyle(ButtonStyle.Secondary),
              new ButtonBuilder().setCustomId(`polity:court:mycases:${btn.guildId}`).setLabel('自分の案件').setStyle(ButtonStyle.Secondary),
              proposalListButton(),
            ];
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
        const outcomes = await api.advanceOpenProposals(guildId);
        if (outcomes.length && !slotIsChanging(ctx) && !isGovernanceLoopBusy() &&
            nextDraftIndex(getStorage(), guildId, ctx.host.activeCommit, ctx.now()) >= 0) {
          void api.drainPendingAmendments(guildId).catch(() => ctx.log('warn', 'Saved draft deferred after review'));
        }
        return;
      }

      if (scheduleId === 'periodic-cycle') {
        if (await continueWork(guildId)) return;
        const now = ctx.now();
        const lastMs = readLastCycleMs(guildId);
        if (lastMs === 0) {
          writeLastCycleMs(guildId, now);
          return;
        }
        if (now - lastMs >= INITIAL_CONSTITUTION.governanceCycleIntervalMs) {
          await api.runGovernanceCycle(guildId, {
            triggerId: 'periodic_governance_cycle',
            reason: '共同体全体のルールと機能の見直し',
          });
        }
      }
    },
  };
}
