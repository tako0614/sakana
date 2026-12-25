import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  ModalBuilder,
  SlashCommandBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ChatInputCommandInteraction,
  type ModalSubmitInteraction,
} from 'discord.js';
import { resolvePrimaryGuildId } from '../../config.js';
import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';
import type { LawExecutionContext, LawModule, RuntimeEvent } from '../../constitution/types.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import type { SignedHumanAction } from '../../host/physics/types.js';
import { getReadyDiscordClient } from '../shared/discord.js';
import type { ArchiveLawApi } from '../society/archive/api.js';
import type { WebPortalSyncApi } from '../society/web-portal/api.js';
import type { DemocracyLawApi } from './api.js';
import {
  aggregateSocialScores,
  approvalFromJevChoice,
  clampApprovalPct,
  EVAL_BATCH_SIZE,
  runFinalProposalBallot,
  sliceWillHitsWithOracle,
  weightForSlotSource,
} from './ballot.js';
import {
  deleteHumanContext,
  enableAutoContextAndRefresh,
  getCitizenContext,
  listActiveContexts,
  runOptionalAutoDraftBatch,
  setAutoUpdateEnabled,
  setHumanContext,
  updateAutoDraftHelper,
} from './store.js';
import {
  browseLayer2WillTree,
  buildDeterministicTopicTree,
  fallbackLocalVector,
  searchLayer2Will,
  syncLayer2TopicIndex,
  type EmbedTextsFn,
} from './topic-index.js';

export {
  aggregateSocialScores,
  approvalFromJevChoice,
  buildDeterministicTopicTree,
  clampApprovalPct,
  EVAL_BATCH_SIZE,
  weightForSlotSource,
};

const contextCommandBuilder = new SlashCommandBuilder()
  .setName('mycontext')
  .setDescription('あなたのコンテキスト（意見・方針）を確認・編集・自動更新・手動固定・停止します')
  .addSubcommand((sc) => sc.setName('view').setDescription('現在のコンテキストと自動更新設定を確認します'))
  .addSubcommand((sc) => sc.setName('edit').setDescription('コンテキストを手動で編集します'))
  .addSubcommand((sc) => sc.setName('auto').setDescription('現在の内容を土台に、最近の公開発言を反映して自動更新を ON にします'))
  .addSubcommand((sc) => sc.setName('lock').setDescription('自動更新を OFF にして現在の内容を手動固定します'))
  .addSubcommand((sc) => sc.setName('delete').setDescription('コンテキストを空（棄権扱い・自動更新停止）にします'));

function formatSafeCodePreview(text: string, maxChars = 1600): string {
  const safe = text.replace(/```/g, "'''");
  if (safe.length <= maxChars) return `\`\`\`\n${safe}\n\`\`\``;
  return `\`\`\`\n${safe.slice(0, maxChars)}\n\`\`\`\n-# 長文のため一部のみ表示しています（全文は下のボタンから Web で確認・編集できます）。`;
}

/**
 * Context Democracy Module (`laws/democracy`).
 * Runs auto-context sweeps on its own low-frequency weekly schedule (`autoContextSweepIntervalMs`),
 * completely decoupled from Parliament (`laws/governance`) cycles.
 */
export function createDemocracyLaw(): LawModule<DemocracyLawApi> {
  let ctxRef: LawExecutionContext | null = null;
  let readyGuildId: string | null = null;
  const memberCacheByGuild = new Map<string, { readonly ids: Set<string>; readonly fetchedAtMs: number }>();
  const lastManualAutoRefreshByUser = new Map<string, number>();
  const MEMBER_CACHE_TTL_MS = 5 * 60 * 1000;
  const MANUAL_AUTO_REFRESH_COOLDOWN_MS = 5 * 60 * 1000;

  const primaryGuildId = (): string | null => {
    const explicit = process.env.POLITY_PRIMARY_GUILD_ID?.trim();
    if (explicit) return explicit;
    if (readyGuildId) return readyGuildId;
    const client = ctxRef ? getReadyDiscordClient(ctxRef) : null;
    return client?.guilds.cache.first()?.id ?? resolvePrimaryGuildId() ?? null;
  };

  const getStorage = (): PolityStorage => {
    const s = ctxRef?.host.storage as PolityStorage | null | undefined;
    if (!s) throw new Error('PolityStorage not bound to democracy');
    return s;
  };

  const getArchive = (): ArchiveLawApi | null => ctxRef?.services.get<ArchiveLawApi>('society/archive') ?? null;

  const getCachedMemberIds = (guildId: string): ReadonlySet<string> | null => {
    const entry = memberCacheByGuild.get(guildId);
    return entry && entry.ids.size > 0 ? entry.ids : null;
  };

  const refreshMemberIds = async (guildId: string): Promise<ReadonlySet<string> | null> => {
    const now = ctxRef?.now() ?? Date.now();
    const cached = memberCacheByGuild.get(guildId);
    if (cached && now - cached.fetchedAtMs < MEMBER_CACHE_TTL_MS && cached.ids.size > 0) {
      return cached.ids;
    }
    const client = ctxRef ? getReadyDiscordClient(ctxRef) : null;
    if (!client) return getCachedMemberIds(guildId);
    try {
      const guild = await client.guilds.fetch(guildId).catch(() => null);
      if (!guild) return getCachedMemberIds(guildId);
      const members = await guild.members.fetch();
      const ids = new Set<string>();
      for (const m of members.values()) {
        if (!m.user.bot) ids.add(m.id);
      }
      if (ids.size > 0) {
        memberCacheByGuild.set(guildId, { ids, fetchedAtMs: now });
        return ids;
      }
    } catch {
      // Preserve last known full member roster on transient gateway errors.
    }
    return getCachedMemberIds(guildId);
  };

  const getActiveSlots = (guildId: string, limit = 2000, memberIds?: ReadonlySet<string> | null) =>
    listActiveContexts(getStorage(), guildId, limit, {
      nowMs: ctxRef?.now() ?? Date.now(),
      archive: getArchive(),
      currentMemberIds: memberIds !== undefined ? memberIds : getCachedMemberIds(guildId),
    });

  const getEmbedFn = (): EmbedTextsFn => {
    const bridge = ctxRef?.host.embedTexts;
    return bridge
      ? (texts) => bridge(texts, INITIAL_CONSTITUTION.canonicalEmbeddingModel)
      : async (texts) => texts.map((t) => fallbackLocalVector(t));
  };

  const api: DemocracyLawApi = {
    getCitizenContext: (guildId, userId) => getCitizenContext(getStorage(), guildId, userId),
    setHumanContext: (guildId, userId, text, options) => setHumanContext(ctxRef, getStorage(), guildId, userId, text, options),
    setAutoUpdateEnabled: (guildId, userId, enabled) => setAutoUpdateEnabled(ctxRef, getStorage(), guildId, userId, enabled),
    async enableAutoContextAndRefresh(guildId, userId, options) {
      const slot = await enableAutoContextAndRefresh(ctxRef, getStorage(), guildId, userId, options);
      await api.syncWillTopicIndex(guildId).catch(() => {});
      return slot;
    },
    deleteHumanContext: (guildId, userId) => deleteHumanContext(ctxRef, getStorage(), guildId, userId),
    updateAutoDraftHelper: (guildId, userId, draft) => updateAutoDraftHelper(ctxRef, getStorage(), guildId, userId, draft),
    listActiveContexts: (guildId, limit = 2000) => getActiveSlots(guildId, limit),

    async runAutoDraftBatch(guildId, maxUsers = 120) {
      if (!ctxRef) return 0;
      const memberIds = await refreshMemberIds(guildId);
      const updated = await runOptionalAutoDraftBatch(ctxRef, getStorage(), guildId, maxUsers, memberIds);
      if (updated > 0) await api.syncWillTopicIndex(guildId).catch(() => {});
      return updated;
    },

    async syncWillTopicIndex(guildId) {
      const storage = getStorage();
      const memberIds = await refreshMemberIds(guildId);
      return await syncLayer2TopicIndex({
        storage,
        guildId,
        activeSlots: getActiveSlots(guildId, 2000, memberIds),
        embedTexts: getEmbedFn(),
        nowMs: ctxRef?.now() ?? Date.now(),
      });
    },

    async browseWillTree(guildId, nodeId) {
      const storage = getStorage();
      const memberIds = await refreshMemberIds(guildId);
      return await browseLayer2WillTree({
        storage,
        guildId,
        activeSlots: getActiveSlots(guildId, 2000, memberIds),
        embedTexts: getEmbedFn(),
        nowMs: ctxRef?.now() ?? Date.now(),
        nodeId,
      });
    },

    async searchWill(guildId, query, limit = 30) {
      const storage = getStorage();
      const memberIds = await refreshMemberIds(guildId);
      return await searchLayer2Will({
        storage,
        guildId,
        activeSlots: getActiveSlots(guildId, 2000, memberIds),
        query,
        embedTexts: getEmbedFn(),
        nowMs: ctxRef?.now() ?? Date.now(),
        limit,
      });
    },

    async sliceWill(guildId, query, categories, options = {}) {
      const hits = await api.searchWill(guildId, query, Math.max(1, Math.min(100, options.maxHits ?? 100)));
      return await sliceWillHitsWithOracle({ ctx: ctxRef, guildId, query, hits, categories });
    },

    async evaluateProposal(guildId, proposal) {
      const memberIds = await refreshMemberIds(guildId);
      return await runFinalProposalBallot({
        ctx: ctxRef,
        storage: getStorage(),
        guildId,
        proposal,
        currentMemberIds: memberIds,
      });
    },
  };

  return {
    manifest: {
      domain: 'democracy',
      title: 'コンテキスト民主主義（3層民意・最終開票）',
      version: '4.1.0',
      summary: 'アクティブ市民限定の1人1枠C(u)（Layer 1）・話題インデックス（Layer 2）・最終賛否開票（Layer 3）を提供。',
      capabilities: ['discord.read', 'db.polity.read', 'db.polity.write', 'db.archive.read', 'discord.commands', 'discord.send', 'ai.canonical', 'web.sync', 'audit.append'],
      dependsOn: ['society/archive'],
      schedules: [{ id: 'auto-context-sweep', intervalMs: 5 * 60_000, timeoutMs: 1_800_000 }],
      eventTimeoutMs: 60_000,
    },
    api,
    commands: [
      {
        name: 'mycontext',
        dataJson: contextCommandBuilder.toJSON() as unknown as Record<string, unknown>,
        async execute(rawInteraction, ctx) {
          ctxRef = ctx;
          const interaction = rawInteraction as ChatInputCommandInteraction;
          if (!interaction.guildId) {
            await interaction.reply({ content: 'サーバー内で実行してください。', flags: MessageFlags.Ephemeral });
            return;
          }
          const sub = interaction.options.getSubcommand();
          const portal = ctx.services.get<WebPortalSyncApi>('society/web-portal');
          const webUrl = portal?.contextUrl(interaction.guildId);
          const webComponents = webUrl
            ? [
                new ActionRowBuilder<ButtonBuilder>().addComponents(
                  new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Web で確認・編集').setURL(webUrl),
                ),
              ]
            : undefined;

          if (sub === 'view') {
            const slot = api.getCitizenContext(interaction.guildId, interaction.user.id);
            const hasHuman = slot.humanText.trim().length > 0;
            const sourceLabel = !slot.effectiveText
              ? '未登録（棄権扱い）'
              : !slot.autoUpdateEnabled
                ? '手動固定・自動更新 OFF（1人1票）'
                : hasHuman
                  ? '本人編集＋自動更新 ON（1人1票）'
                  : '公開発言から自動更新 ON（1人1票）';
            const body = slot.effectiveText
              ? `あなたのコンテキスト（${sourceLabel} / ${slot.effectiveText.length}/${slot.maxChars}文字）\n${formatSafeCodePreview(slot.effectiveText)}`
              : `あなたのコンテキストは現在 **${sourceLabel}** です（上限 ${slot.maxChars} 文字）。\`/mycontext edit\` または下のボタンから登録できます。`;
            await interaction.reply({ content: body, ...(webComponents ? { components: webComponents } : {}), flags: MessageFlags.Ephemeral });
            return;
          }

          if (sub === 'lock') {
            const slot = api.setAutoUpdateEnabled!(interaction.guildId, interaction.user.id, false);
            const msg = slot.effectiveText
              ? `自動更新を OFF（手動固定）にしました。現在の内容（${slot.effectiveText.length}/${slot.maxChars}文字）がそのまま維持されます。再開するには \`/mycontext auto\` を実行してください。`
              : '自動更新を OFF にしました（現在は未登録・棄権扱いです）。内容を登録するには `/mycontext edit` を使ってください。';
            await interaction.reply({ content: msg, ...(webComponents ? { components: webComponents } : {}), flags: MessageFlags.Ephemeral });
            return;
          }

          if (sub === 'auto') {
            const nowMs = ctx.now();
            const cdKey = `${interaction.guildId}:${interaction.user.id}`;
            const lastAt = lastManualAutoRefreshByUser.get(cdKey) ?? 0;
            if (nowMs - lastAt < MANUAL_AUTO_REFRESH_COOLDOWN_MS) {
              const remainSec = Math.ceil((MANUAL_AUTO_REFRESH_COOLDOWN_MS - (nowMs - lastAt)) / 1000);
              await interaction.reply({
                content: `公開発言の反映は 5 分間隔です（あと約 ${remainSec} 秒お待ちください）。`,
                flags: MessageFlags.Ephemeral,
              });
              return;
            }
            lastManualAutoRefreshByUser.set(cdKey, nowMs);
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });
            const slot = await api.enableAutoContextAndRefresh(interaction.guildId, interaction.user.id);
            const body = slot.effectiveText
              ? `自動更新を ON にし、最近の公開発言を反映しました（${slot.effectiveText.length}/${slot.maxChars}文字）\n${formatSafeCodePreview(slot.effectiveText)}`
              : '自動更新を ON にしました（まだ十分な公開発言がないため現在は未登録・棄権扱いです。発言が溜まると自動で生成されます）。';
            await interaction.editReply({ content: body, ...(webComponents ? { components: webComponents } : {}) });
            return;
          }

          if (sub === 'delete') {
            api.deleteHumanContext(interaction.guildId, interaction.user.id);
            await interaction.reply({ content: 'あなたのコンテキストを空（棄権扱い・自動更新停止）にしました。', flags: MessageFlags.Ephemeral });
            return;
          }

          if (sub === 'edit') {
            const current = api.getCitizenContext(interaction.guildId, interaction.user.id);
            const modal = new ModalBuilder()
              .setCustomId(`polity:context:modal:${interaction.guildId}`)
              .setTitle('方向性・ビジョンを編集');
            const input = new TextInputBuilder()
              .setCustomId('context_text')
              .setLabel(`このサーバーの方向性・ビジョン・原則（上限 ${current.maxChars} 文字）`)
              .setPlaceholder('例: 技術や雑談を自由に楽しめる開かれた場にしたい。個人晒しや過剰な通知は避けつつ、実害のある荒らしには対処してほしい。')
              .setStyle(TextInputStyle.Paragraph)
              .setMaxLength(Math.min(4000, current.maxChars))
              .setRequired(false)
              .setValue(current.effectiveText.slice(0, current.maxChars));
            modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
            await interaction.showModal(modal);
          }
        },
      },
    ],
    onReconcile(ctx) {
      ctxRef = ctx;
    },
    async onSchedule(scheduleId, ctx) {
      ctxRef = ctx;
      if (scheduleId !== 'auto-context-sweep') return;
      const guildId = primaryGuildId();
      if (!guildId) return;
      const storage = getStorage();
      const now = ctx.now();
      const sweepKey = `last_auto_context_sweep_ms:${guildId}`;
      const lastSweepMs = Number(storage.getLawKv<number>('democracy', sweepKey) ?? 0);
      const deepUpgradeDone = Boolean(storage.getLawKv<boolean>('democracy', `deep_auto_context_v2:${guildId}`));
      const legacyShallowCount = !deepUpgradeDone
        ? Number(
            (
              storage.polityDb
                .prepare(
                  `SELECT COUNT(*) AS c FROM citizen_contexts
                   WHERE guild_id = ? AND deleted_at_ms IS NULL AND auto_update_enabled != 0
                     AND LENGTH(TRIM(human_text)) = 0 AND LENGTH(TRIM(auto_draft)) > 0 AND LENGTH(TRIM(auto_draft)) < 260`,
                )
                .get(guildId) as { c?: number } | undefined
            )?.c ?? 0,
          )
        : 0;

      if (legacyShallowCount > 0) {
        storage.setLawKv('democracy', sweepKey, now, now);
        const upgraded = await api.runAutoDraftBatch(guildId, 120);
        ctx.log('info', 'Completed one-time deep auto-context upgrade sweep', { guildId, upgraded });
        return;
      }

      if (lastSweepMs === 0) {
        const totalExisting = Number(
          (
            storage.polityDb
              .prepare(`SELECT COUNT(*) AS c FROM citizen_contexts WHERE guild_id = ?`)
              .get(guildId) as { c?: number } | undefined
          )?.c ?? 0,
        );
        const archiveTotal = getArchive()?.getArchiveAtlas(guildId, now).totalMessages ?? 0;
        storage.setLawKv('democracy', sweepKey, now, now);
        if (totalExisting === 0 && archiveTotal > 0) {
          const generated = await api.runAutoDraftBatch(guildId, 120);
          ctx.log('info', 'Completed initial auto-context sweep', { guildId, generated });
        }
        return;
      }

      if (now - lastSweepMs >= INITIAL_CONSTITUTION.autoContextSweepIntervalMs) {
        storage.setLawKv('democracy', sweepKey, now, now);
        const updated = await api.runAutoDraftBatch(guildId, 120);
        ctx.log('info', 'Completed low-frequency auto-context sweep', { guildId, updated });
      }
    },
    async onEvent(event: RuntimeEvent, ctx: LawExecutionContext) {
      ctxRef = ctx;
      if (event.type === 'ready') {
        const readyIds = Array.isArray(event.guildIds) ? event.guildIds.map(String).filter(Boolean) : [];
        if (readyIds[0]) readyGuildId = readyIds[0];
        const guildId = primaryGuildId();
        if (guildId && getReadyDiscordClient(ctx) && typeof ctx.host.canonicalAi === 'function') {
          const storage = getStorage();
          const visionDone = Boolean(storage.getLawKv<boolean>('democracy', `vision_context_v3:${guildId}`));
          if (!visionDone) {
            const legacyAutoCount = Number(
              (
                storage.polityDb
                  .prepare(
                    `SELECT COUNT(*) AS c FROM citizen_contexts
                     WHERE guild_id = ? AND deleted_at_ms IS NULL AND auto_update_enabled != 0
                       AND LENGTH(TRIM(human_text)) = 0 AND LENGTH(TRIM(auto_draft)) > 0`,
                  )
                  .get(guildId) as { c?: number } | undefined
              )?.c ?? 0,
            );
            if (legacyAutoCount > 0) {
              const upgradeTimer = setTimeout(() => {
                void (async () => {
                  const memberIds = await refreshMemberIds(guildId);
                  const upgraded = await runOptionalAutoDraftBatch(ctx, storage, guildId, 120, memberIds, {
                    forceVisionUpgrade: true,
                  });
                  ctx.log('info', 'Upgraded legacy auto citizen contexts to vision v3', {
                    guildId,
                    legacyAutoCount,
                    upgraded,
                  });
                })().catch((err) => {
                  ctx.log('warn', 'Post-boot vision v3 context upgrade failed', { error: String(err) });
                });
              }, 10_000);
              upgradeTimer.unref?.();
            } else {
              storage.setLawKv('democracy', `vision_context_v3:${guildId}`, true, ctx.now());
            }
          }
        }
        return;
      }
      if (event.type === 'guildMemberRemove') {
        const g = String(event.guildId ?? '');
        const u = String(event.userId ?? '');
        if (g && u) {
          memberCacheByGuild.get(g)?.ids.delete(u);
        }
        return;
      }
      if (event.type === 'guildMemberAdd' && !event.isBot) {
        const g = String(event.guildId ?? '');
        const u = String(event.userId ?? '');
        if (g && u) {
          memberCacheByGuild.get(g)?.ids.add(u);
        }
        return;
      }
      if (event.type === 'interaction' && event.kind === 'modal') {
        const modal = event.raw as ModalSubmitInteraction | undefined;
        if (!modal || !modal.guildId || !modal.customId.startsWith('polity:context:modal:')) return;
        const targetGuildFromId = modal.customId.slice('polity:context:modal:'.length);
        if (targetGuildFromId !== modal.guildId) {
          await modal.reply({ content: '対象サーバーが一致しないため操作を拒否しました。', flags: MessageFlags.Ephemeral }).catch(() => {});
          return;
        }
        const text = modal.fields.getTextInputValue('context_text');
        const current = api.getCitizenContext(modal.guildId, modal.user.id);
        const keepAutoUpdate = current.effectiveText ? current.autoUpdateEnabled : true;
        const slot = text.trim()
          ? api.setHumanContext(modal.guildId, modal.user.id, text, { autoUpdateEnabled: keepAutoUpdate })
          : api.deleteHumanContext(modal.guildId, modal.user.id);
        await modal.reply({
          content: slot.effectiveText
            ? `コンテキストを保存しました（${slot.effectiveText.length}/${slot.maxChars}文字 / 自動更新: ${slot.autoUpdateEnabled ? 'ON' : 'OFF'}）。`
            : 'コンテキストを空（棄権扱い・自動更新停止）にしました。',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      if (event.type === 'webAction') {
        const action = event.action as SignedHumanAction | undefined;
        if (!action) return;
        if (
          action.kind === 'citizen_context_edit' ||
          action.kind === 'citizen_context_auto' ||
          action.kind === 'citizen_context_delete'
        ) {
          const memberIds = await refreshMemberIds(action.guildId);
          if (memberIds && !memberIds.has(action.actorUserId)) {
            ctx.host.auditAppend?.({
              eventType: 'departed_member_web_action_ignored',
              guildId: action.guildId,
              payload: { actionId: action.actionId, kind: action.kind },
            });
            return;
          }
        }
        if (action.kind === 'citizen_context_edit') {
          const autoUpdateEnabled = action.data.autoUpdateEnabled !== false;
          api.setHumanContext(action.guildId, action.actorUserId, String(action.data.text ?? ''), { autoUpdateEnabled });
        } else if (action.kind === 'citizen_context_auto') {
          const nowMs = ctx.now();
          const cdKey = `${action.guildId}:${action.actorUserId}`;
          const lastAt = lastManualAutoRefreshByUser.get(cdKey) ?? 0;
          const baseTextOverride = typeof action.data.text === 'string' ? action.data.text : undefined;
          if (nowMs - lastAt >= MANUAL_AUTO_REFRESH_COOLDOWN_MS) {
            lastManualAutoRefreshByUser.set(cdKey, nowMs);
            await api.enableAutoContextAndRefresh(action.guildId, action.actorUserId, { baseTextOverride });
          }
        } else if (action.kind === 'citizen_context_delete') {
          api.deleteHumanContext(action.guildId, action.actorUserId);
        }
      }
    },
  };
}
