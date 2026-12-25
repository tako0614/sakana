import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  ModalBuilder,
  SlashCommandBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ButtonInteraction,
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
  .setDescription('マイ方針を見る・編集する');

function formatQuotePreview(text: string, maxChars = 1150): string {
  const clean = text.trim();
  const sliced = clean.length <= maxChars ? clean : `${clean.slice(0, maxChars - 1)}…`;
  const quoted = sliced
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
  if (clean.length <= maxChars) return quoted;
  return `${quoted}\n-# 続きは「Webで開く」で確認・編集できます。`;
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

  const buildMyContextPanel = (guildId: string, userId: string, banner?: string) => {
    const slot = api.getCitizenContext(guildId, userId);
    const activeSlots = getActiveSlots(guildId, 2000);
    const isActiveVoter =
      slot.effectiveText.trim().length > 0 && (activeSlots.length === 0 || activeSlots.some((s) => s.userId === userId));
    const statusOneLiner = !slot.effectiveText
      ? '未設定・投票なし'
      : !isActiveVoter
        ? `休眠中・発言か保存で参加 / ${slot.effectiveText.length}字`
        : `投票参加中・自動更新${slot.autoUpdateEnabled ? 'ON' : 'OFF'} / ${slot.effectiveText.length}字`;

    const lines = [
      ...(banner ? [banner] : []),
      `**マイ方針**（${statusOneLiner}）`,
      slot.effectiveText
        ? formatQuotePreview(slot.effectiveText)
        : '> まだ書かれていません。書くとルール改正の市民投票に反映されます。',
    ];

    const portal = ctxRef?.services.get<WebPortalSyncApi>('society/web-portal');
    const webUrl = portal?.contextUrl(guildId);
    const row1 = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`polity:context:btn:edit:${guildId}`)
        .setLabel('編集')
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId(`polity:context:btn:toggle:${guildId}`)
        .setLabel(slot.autoUpdateEnabled ? '自動更新をOFF' : '自動更新をON')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(!slot.effectiveText && !slot.autoUpdateEnabled),
      new ButtonBuilder()
        .setCustomId(`polity:context:btn:refresh:${guildId}`)
        .setLabel('発言から作成')
        .setStyle(ButtonStyle.Secondary),
    );
    const row2Buttons: ButtonBuilder[] = [
      new ButtonBuilder()
        .setCustomId(`polity:context:btn:evals:${guildId}`)
        .setLabel('最近の判定')
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(`polity:context:btn:delete:${guildId}`)
        .setLabel('消して棄権')
        .setStyle(ButtonStyle.Danger)
        .setDisabled(!slot.effectiveText),
    ];
    if (webUrl) {
      row2Buttons.push(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Webで開く').setURL(webUrl));
    }
    const row2 = new ActionRowBuilder<ButtonBuilder>().addComponents(...row2Buttons);
    return { content: lines.join('\n').slice(0, 1980), components: [row1, row2] };
  };

  return {
    manifest: {
      domain: 'democracy',
      title: 'マイ方針・市民投票',
      version: '4.1.0',
      summary: 'メンバーの「マイ方針」（手動編集・発言からの自動作成・棄権）と、1人1票の市民開票を提供します。',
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
          const panel = buildMyContextPanel(interaction.guildId, interaction.user.id);
          await interaction.reply({ content: panel.content, components: panel.components, flags: MessageFlags.Ephemeral });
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
          const unbiasedDone = Boolean(storage.getLawKv<boolean>('democracy', `unbiased_factual_v4:${guildId}`));
          if (!unbiasedDone) {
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
                  ctx.log('info', 'Upgraded legacy auto citizen contexts to unbiased factual v4', {
                    guildId,
                    legacyAutoCount,
                    upgraded,
                  });
                })().catch((err) => {
                  ctx.log('warn', 'Post-boot unbiased factual v4 context upgrade failed', { error: String(err) });
                });
              }, 10_000);
              upgradeTimer.unref?.();
            } else {
              storage.setLawKv('democracy', `unbiased_factual_v4:${guildId}`, true, ctx.now());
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
      if (event.type === 'interaction' && event.kind === 'button') {
        const btn = event.raw as ButtonInteraction | undefined;
        if (!btn || !btn.guildId || !btn.customId.startsWith('polity:context:btn:')) return;
        const parts = btn.customId.split(':');
        const btnAction = parts[3] ?? '';
        const targetGuildId = parts[4] ?? '';
        if (targetGuildId !== btn.guildId) {
          await btn.reply({ content: '対象サーバーが一致しないため操作を拒否しました。', flags: MessageFlags.Ephemeral }).catch(() => {});
          return;
        }
        if (btnAction === 'edit') {
          const current = api.getCitizenContext(btn.guildId, btn.user.id);
          const modal = new ModalBuilder()
            .setCustomId(`polity:context:modal:${btn.guildId}`)
            .setTitle('マイ方針を編集');
          const input = new TextInputBuilder()
            .setCustomId('context_text')
            .setLabel('サーバーに望むこと・考え方（空にすると棄権）')
            .setStyle(TextInputStyle.Paragraph)
            .setMaxLength(Math.min(4000, current.maxChars))
            .setRequired(false)
            .setValue(current.effectiveText.slice(0, current.maxChars));
          modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
          await btn.showModal(modal).catch(() => {});
          return;
        }
        if (btnAction === 'toggle') {
          const current = api.getCitizenContext(btn.guildId, btn.user.id);
          const nextEnabled = !current.autoUpdateEnabled;
          api.setAutoUpdateEnabled!(btn.guildId, btn.user.id, nextEnabled);
          const panel = buildMyContextPanel(
            btn.guildId,
            btn.user.id,
            nextEnabled ? '自動更新を ON にしました。' : '自動更新を OFF にしました。',
          );
          await btn.update({ content: panel.content, components: panel.components }).catch(() => {});
          return;
        }
        if (btnAction === 'refresh') {
          const nowMs = ctx.now();
          const cdKey = `${btn.guildId}:${btn.user.id}`;
          const lastAt = lastManualAutoRefreshByUser.get(cdKey) ?? 0;
          if (nowMs - lastAt < MANUAL_AUTO_REFRESH_COOLDOWN_MS) {
            const remainSec = Math.ceil((MANUAL_AUTO_REFRESH_COOLDOWN_MS - (nowMs - lastAt)) / 1000);
            await btn
              .reply({ content: `少し待ってから試してください（あと約 ${remainSec} 秒）。`, flags: MessageFlags.Ephemeral })
              .catch(() => {});
            return;
          }
          lastManualAutoRefreshByUser.set(cdKey, nowMs);
          await btn.update({ content: '最近の発言からマイ方針を作成しています…', components: [] }).catch(async () => {
            await btn.deferUpdate().catch(() => {});
          });
          const slot = await api.enableAutoContextAndRefresh(btn.guildId, btn.user.id);
          const panel = buildMyContextPanel(
            btn.guildId,
            btn.user.id,
            slot.effectiveText ? '最近の発言から作り直しました。' : '自動更新を ON にしました（発言が溜まると作成されます）。',
          );
          await btn.editReply({ content: panel.content, components: panel.components }).catch(() => {});
          return;
        }
        if (btnAction === 'evals') {
          const rows = getStorage()
            .polityDb.prepare(
              `SELECT p.title, c.score, c.reason
               FROM citizen_eval_cache c
               LEFT JOIN proposals p ON p.guild_id = c.guild_id AND p.proposal_id = SUBSTR(c.proposal_key, 1, INSTR(c.proposal_key || ':', ':') - 1)
               WHERE c.guild_id = ? AND c.user_id = ?
               ORDER BY c.evaluated_at_ms DESC LIMIT 5`,
            )
            .all(btn.guildId, btn.user.id) as Array<{ title?: string | null; score: number; reason: string }>;
          const evalLines =
            rows.length > 0
              ? [
                  '**最近の議案に対するあなたの判定**',
                  ...rows.map((r) => {
                    const label =
                      r.score < 0 ? '棄権' : r.score > 50 ? `賛成 ${Math.round(r.score)}%` : r.score < 50 ? `反対寄り ${Math.round(r.score)}%` : '中立 50%';
                    return `- **${r.title || '議案'}**（${label}）: ${String(r.reason ?? '').slice(0, 90)}`;
                  }),
                ]
              : ['まだ議案の判定履歴はありません。'];
          await btn.reply({ content: evalLines.join('\n').slice(0, 1950), flags: MessageFlags.Ephemeral }).catch(() => {});
          return;
        }
        if (btnAction === 'delete') {
          const confirmRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder()
              .setCustomId(`polity:context:btn:deleteconfirm:${btn.guildId}`)
              .setLabel('本当に消して棄権する')
              .setStyle(ButtonStyle.Danger),
            new ButtonBuilder()
              .setCustomId(`polity:context:btn:deletecancel:${btn.guildId}`)
              .setLabel('やめる')
              .setStyle(ButtonStyle.Secondary),
          );
          await btn
            .update({
              content: '**マイ方針を消して棄権しますか？**\n現在の文章は空になり、自動更新も止まります。',
              components: [confirmRow],
            })
            .catch(() => {});
          return;
        }
        if (btnAction === 'deleteconfirm') {
          api.deleteHumanContext(btn.guildId, btn.user.id);
          const panel = buildMyContextPanel(btn.guildId, btn.user.id, '消して棄権にしました。');
          await btn.update({ content: panel.content, components: panel.components }).catch(() => {});
          return;
        }
        if (btnAction === 'deletecancel') {
          const panel = buildMyContextPanel(btn.guildId, btn.user.id, '取り消しました。');
          await btn.update({ content: panel.content, components: panel.components }).catch(() => {});
          return;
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
        const panel = buildMyContextPanel(
          modal.guildId,
          modal.user.id,
          slot.effectiveText ? '保存しました。' : '消して棄権にしました。',
        );
        const isEphemeralPanel =
          typeof modal.isFromMessage === 'function' &&
          modal.isFromMessage() &&
          Boolean(modal.message?.flags?.has?.(MessageFlags.Ephemeral));
        if (isEphemeralPanel && typeof modal.update === 'function') {
          await modal.update({ content: panel.content, components: panel.components }).catch(async () => {
            await modal.reply({ content: panel.content, components: panel.components, flags: MessageFlags.Ephemeral }).catch(() => {});
          });
        } else {
          await modal.reply({ content: panel.content, components: panel.components, flags: MessageFlags.Ephemeral });
        }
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
