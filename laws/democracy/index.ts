import {
  ActionRowBuilder,
  MessageFlags,
  ModalBuilder,
  SlashCommandBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ChatInputCommandInteraction,
  type Client,
  type ModalSubmitInteraction,
} from 'discord.js';
import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';
import type { LawExecutionContext, LawModule, RuntimeEvent } from '../../constitution/types.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import type { SignedHumanAction } from '../../host/physics/types.js';
import type { ArchiveLawApi } from '../society/archive/api.js';
import type { WebPortalSyncApi } from '../society/web-portal/api.js';
import type { CandidateComparisonInput, DemocracyLawApi } from './api.js';
import {
  aggregateSocialScores,
  EVAL_BATCH_SIZE,
  expectedScoreFromJevChoice,
  rankEvaluatedCandidates,
  recalculateProposalBallotFromOverrides,
  runFinalProposalBallot,
  sliceWillHitsWithOracle,
} from './ballot.js';
import {
  deleteHumanContext,
  enableAutoContextAndRefresh,
  getCitizenContext,
  listActiveContexts,
  runOptionalAutoDraftBatch,
  setHumanContext,
  setHumanProposalOverride,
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

export { aggregateSocialScores, buildDeterministicTopicTree, EVAL_BATCH_SIZE, expectedScoreFromJevChoice, rankEvaluatedCandidates };

const contextCommandBuilder = new SlashCommandBuilder()
  .setName('mycontext')
  .setDescription('【民意枠】あなたの1人1枠コンテキスト C(u) を確認・自動更新・編集・削除します。')
  .addSubcommand((sc) => sc.setName('view').setDescription('現在の自分のコンテキスト枠を確認します'))
  .addSubcommand((sc) => sc.setName('auto').setDescription('自動更新を優先にし、公開発言から自分の枠を今すぐ最新化します'))
  .addSubcommand((sc) => sc.setName('edit').setDescription('自分のコンテキスト枠を手動で編集します'))
  .addSubcommand((sc) => sc.setName('delete').setDescription('自分のコンテキスト枠を空（棄権・自動更新停止）にします'));

/**
 * Context Democracy Module (`laws/democracy`).
 * Zero background AI timers — auto-drafts & indexing run strictly inside the periodic governance batch.
 */
export function createDemocracyLaw(): LawModule<DemocracyLawApi> {
  let ctxRef: LawExecutionContext | null = null;
  const memberCacheByGuild = new Map<string, { readonly ids: Set<string>; readonly fetchedAtMs: number }>();
  const lastManualAutoRefreshByUser = new Map<string, number>();
  const MEMBER_CACHE_TTL_MS = 5 * 60 * 1000;
  const MANUAL_AUTO_REFRESH_COOLDOWN_MS = 5 * 60 * 1000;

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
    const client = (ctxRef?.host.discord as { client?: Client } | null)?.client;
    if (!client?.isReady()) return getCachedMemberIds(guildId);
    try {
      const guild = await client.guilds.fetch(guildId).catch(() => null);
      if (!guild) return getCachedMemberIds(guildId);
      // NEVER fall back to partial `guild.members.cache` on fetch failure — doing so would
      // treat uncached active citizens as departed and disenfranchise them!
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
      // Preserve last known full member roster (or null if none yet) on transient gateway errors.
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
    setHumanContext: (guildId, userId, text) => setHumanContext(ctxRef, getStorage(), guildId, userId, text),
    async enableAutoContextAndRefresh(guildId, userId) {
      const slot = await enableAutoContextAndRefresh(ctxRef, getStorage(), guildId, userId);
      await api.syncWillTopicIndex(guildId).catch(() => {});
      return slot;
    },
    deleteHumanContext: (guildId, userId) => deleteHumanContext(ctxRef, getStorage(), guildId, userId),
    updateAutoDraftHelper: (guildId, userId, draft) => updateAutoDraftHelper(ctxRef, getStorage(), guildId, userId, draft),
    listActiveContexts: (guildId, limit = 2000) => getActiveSlots(guildId, limit),
    setHumanProposalOverride: (guildId, proposalId, userId, score, reason = '') => {
      setHumanProposalOverride(ctxRef, getStorage(), guildId, proposalId, userId, score, reason);
      const updated = recalculateProposalBallotFromOverrides(
        ctxRef,
        getStorage(),
        guildId,
        proposalId,
        getCachedMemberIds(guildId),
      );
      // If an override broke the mathematical early-stop lock on an open proposal, complete full recount asynchronously!
      if (
        updated &&
        updated.earlyStopped &&
        updated.evaluatedCitizens < updated.totalActiveCitizens &&
        updated.netScore > 0 &&
        !updated.recommended
      ) {
        const row = getStorage()
          .polityDb.prepare(`SELECT title, summary, diff_text FROM proposals WHERE guild_id = ? AND proposal_id = ?`)
          .get(guildId, proposalId) as { title?: string; summary?: string; diff_text?: string } | undefined;
        if (row?.title) {
          void api
            .evaluateProposal(guildId, {
              proposalId,
              title: String(row.title),
              summary: String(row.summary ?? ''),
              diffText: String(row.diff_text ?? ''),
            })
            .then((fullScore) => {
              getStorage()
                .polityDb.prepare(`UPDATE proposals SET social_score_json = ? WHERE guild_id = ? AND proposal_id = ?`)
                .run(JSON.stringify(fullScore), guildId, proposalId);
            })
            .catch(() => {});
        }
      }
    },

    recalculateProposalFromOverrides: (guildId, proposalId) =>
      recalculateProposalBallotFromOverrides(ctxRef, getStorage(), guildId, proposalId, getCachedMemberIds(guildId)),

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

    async compareCandidates(guildId, candidates: readonly CandidateComparisonInput[]) {
      const evaluated = [];
      for (const cand of candidates) {
        const score = await api.evaluateProposal(guildId, {
          proposalId: cand.candidateId,
          title: cand.title,
          summary: cand.summary,
          diffText: cand.diffText,
        });
        const diffLines = cand.diffText
          .split('\n')
          .filter((l) => (l.startsWith('+') && !l.startsWith('+++')) || (l.startsWith('-') && !l.startsWith('---'))).length;
        evaluated.push({ candidateId: cand.candidateId, title: cand.title, diffLines, score });
      }
      return rankEvaluatedCandidates(evaluated);
    },
  };

  return {
    manifest: {
      domain: 'democracy',
      title: 'コンテキスト民主主義（3層民意・最終開票）',
      version: '4.0.0',
      summary: 'アクティブ市民限定の1人1枠C(u)（Layer 1）・話題インデックス（Layer 2）・最終賛否開票（Layer 3）を提供。',
      capabilities: ['discord.read', 'db.polity.read', 'db.polity.write', 'db.archive.read', 'discord.commands', 'discord.send', 'ai.canonical', 'web.sync', 'audit.append'],
      dependsOn: ['society/archive'],
      schedules: [],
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

          if (sub === 'view') {
            const slot = api.getCitizenContext(interaction.guildId, interaction.user.id);
            const sourceLabel =
              slot.source === 'human'
                ? '本人編集済み（自動更新なし）'
                : slot.source === 'auto_draft'
                  ? '公開発言から自動生成・稼働中（`/mycontext edit` でいつでも編集・本人確定、`/mycontext delete` で棄権＆自動生成オフ）'
                  : '未登録（未知・棄権）';
            const body = slot.effectiveText
              ? `あなたのコンテキスト枠（${sourceLabel} / ${slot.effectiveText.length}/${slot.maxChars}文字）：\n\`\`\`\n${slot.effectiveText.slice(0, 1700)}\n\`\`\``
              : `あなたのコンテキスト枠は現在 ${sourceLabel}（上限 ${slot.maxChars} 文字）です。\`/mycontext edit\` でいつでも自分で登録できます。`;
            await interaction.reply({ content: webUrl ? `${body}\nWeb編集: ${webUrl}` : body, flags: MessageFlags.Ephemeral });
            return;
          }

          if (sub === 'auto') {
            const nowMs = ctx.now();
            const cdKey = `${interaction.guildId}:${interaction.user.id}`;
            const lastAt = lastManualAutoRefreshByUser.get(cdKey) ?? 0;
            if (nowMs - lastAt < MANUAL_AUTO_REFRESH_COOLDOWN_MS) {
              const remainSec = Math.ceil((MANUAL_AUTO_REFRESH_COOLDOWN_MS - (nowMs - lastAt)) / 1000);
              await interaction.reply({
                content: `自動更新の連続実行は 5 分間隔です（あと約 ${remainSec} 秒お待ちください）。`,
                flags: MessageFlags.Ephemeral,
              });
              return;
            }
            lastManualAutoRefreshByUser.set(cdKey, nowMs);
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });
            const slot = await api.enableAutoContextAndRefresh(interaction.guildId, interaction.user.id);
            const body = slot.effectiveText
              ? `自動更新モードを有効にし、公開発言から枠を最新化しました（${slot.effectiveText.length}/${slot.maxChars}文字）：\n\`\`\`\n${slot.effectiveText.slice(0, 1700)}\n\`\`\``
              : '自動更新モードを有効にしました（まだ十分な公開発言がないため現在は未生成・棄権です。発言が溜まると自動で生成されます）。';
            await interaction.editReply({ content: webUrl ? `${body}\nWeb確認・編集: ${webUrl}` : body });
            return;
          }

          if (sub === 'delete') {
            api.deleteHumanContext(interaction.guildId, interaction.user.id);
            await interaction.reply({ content: 'あなたのコンテキスト枠を削除（未知状態）にしました。自動抽出も無効化されます。', flags: MessageFlags.Ephemeral });
            return;
          }

          if (sub === 'edit') {
            const current = api.getCitizenContext(interaction.guildId, interaction.user.id);
            const modal = new ModalBuilder()
              .setCustomId(`polity:context:modal:${interaction.guildId}`)
              .setTitle('自分のコンテキスト枠 C(u) を編集');
            const input = new TextInputBuilder()
              .setCustomId('context_text')
              .setLabel(`望む社会の方向性・価値観・条件（上限 ${current.maxChars} 文字）`)
              .setStyle(TextInputStyle.Paragraph)
              .setMaxLength(Math.min(4000, current.maxChars))
              .setRequired(false)
              .setValue((current.humanText || current.autoDraft).slice(0, current.maxChars));
            modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
            await interaction.showModal(modal);
          }
        },
      },
    ],
    onReconcile(ctx) {
      ctxRef = ctx;
    },
    async onEvent(event: RuntimeEvent, ctx: LawExecutionContext) {
      ctxRef = ctx;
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
        const slot = text.trim()
          ? api.setHumanContext(modal.guildId, modal.user.id, text)
          : api.deleteHumanContext(modal.guildId, modal.user.id);
        await modal.reply({
          content: slot.effectiveText ? `コンテキスト枠を更新しました（${slot.effectiveText.length}/${slot.maxChars}文字）。` : 'コンテキスト枠を空（未知）にしました。',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      if (event.type === 'webAction') {
        const action = event.action as SignedHumanAction | undefined;
        if (!action) return;
        if (action.kind === 'citizen_context_edit') {
          api.setHumanContext(action.guildId, action.actorUserId, String(action.data.text ?? ''));
        } else if (action.kind === 'citizen_context_auto') {
          const nowMs = ctx.now();
          const cdKey = `${action.guildId}:${action.actorUserId}`;
          const lastAt = lastManualAutoRefreshByUser.get(cdKey) ?? 0;
          if (nowMs - lastAt >= MANUAL_AUTO_REFRESH_COOLDOWN_MS) {
            lastManualAutoRefreshByUser.set(cdKey, nowMs);
            await api.enableAutoContextAndRefresh(action.guildId, action.actorUserId);
          }
        } else if (action.kind === 'citizen_context_delete') {
          api.deleteHumanContext(action.guildId, action.actorUserId);
        } else if (action.kind === 'citizen_proposal_override') {
          const score = Math.max(-2, Math.min(2, Math.round(Number(action.data.score ?? 0)))) as -2 | -1 | 0 | 1 | 2;
          api.setHumanProposalOverride(action.guildId, action.targetId, action.actorUserId, score, String(action.data.reason ?? ''));
        }
      }
    },
  };
}
