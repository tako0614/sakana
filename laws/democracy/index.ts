import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, type ButtonInteraction } from 'discord.js';
import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';
import type { LawExecutionContext, LawModule, RuntimeEvent } from '../../constitution/types.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import { getReadyDiscordClient } from '../shared/discord.js';
import type { ArchiveLawApi } from '../society/archive/api.js';
import type { DemocracyLawApi } from './api.js';
import {
  aggregateSocialScores,
  approvalFromDecision,
  clampApprovalPct,
  runFinalProposalBallot,
  sliceWillHitsWithOracle,
} from './ballot.js';
import { isParticipating, listActiveContexts, setParticipation } from './store.js';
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
  approvalFromDecision,
  buildDeterministicTopicTree,
  clampApprovalPct,
};

export function createDemocracyLaw(): LawModule<DemocracyLawApi> {
  let ctxRef: LawExecutionContext | null = null;
  const memberCacheByGuild = new Map<string, { readonly ids: Set<string>; readonly fetchedAtMs: number }>();
  const MEMBER_CACHE_TTL_MS = 5 * 60 * 1000;
  const getStorage = (): PolityStorage => {
    const s = ctxRef?.host.storage as PolityStorage | null | undefined;
    if (!s) throw new Error('PolityStorage not bound to democracy');
    return s;
  };

  const getArchive = (): ArchiveLawApi | null => ctxRef?.services.get<ArchiveLawApi>('society/archive') ?? null;

  const getCachedMemberIds = (guildId: string): ReadonlySet<string> | null => {
    const entry = memberCacheByGuild.get(guildId);
    if (!entry) return null;
    const age = (ctxRef?.now() ?? Date.now()) - entry.fetchedAtMs;
    return age >= 0 && age < MEMBER_CACHE_TTL_MS ? entry.ids : null;
  };

  const refreshMemberIds = async (guildId: string, forceRefresh = false): Promise<ReadonlySet<string> | null> => {
    // Only the explicitly disconnected fixture host may run without a roster.
    if (ctxRef?.host.discord === null) return null;
    const cached = getCachedMemberIds(guildId);
    if (!forceRefresh && cached) return cached;
    try {
      const ctx = ctxRef;
      if (!ctx) throw new Error('Democracy law is not bound');
      const client = getReadyDiscordClient(ctx);
      if (!client) throw new Error('Discord client is not ready');
      const guild = await client.guilds.fetch(guildId);
      const members = await guild.members.fetch();
      const ids = new Set<string>();
      for (const m of members.values()) {
        if (!m.user.bot) ids.add(m.id);
      }
      memberCacheByGuild.set(guildId, { ids, fetchedAtMs: ctx.now() });
      return ids;
    } catch (cause) {
      memberCacheByGuild.delete(guildId);
      throw new Error('Discord member roster unavailable', { cause });
    }
  };

  const getActiveSlots = (guildId: string, limit = Infinity, memberIds?: ReadonlySet<string> | null) =>
    listActiveContexts(getStorage(), guildId, limit, {
      nowMs: ctxRef?.now() ?? Date.now(),
      archive: getArchive(),
      currentMemberIds: memberIds !== undefined ? memberIds :
        ctxRef?.host.discord === null ? null : getCachedMemberIds(guildId) ?? new Set<string>(),
    });

  const getEmbedFn = (): EmbedTextsFn => {
    const bridge = ctxRef?.host.embedTexts;
    return bridge
      ? (texts) => bridge(texts, INITIAL_CONSTITUTION.canonicalEmbeddingModel)
      : async (texts) => texts.map((t) => fallbackLocalVector(t));
  };

  async function findTopic(guildId: string, query: string, limit: number) {
    const memberIds = await refreshMemberIds(guildId);
    const activeSlots = getActiveSlots(guildId, Infinity, memberIds);
    const hits = await searchLayer2Will({
      storage: getStorage(), guildId, activeSlots, query, embedTexts: getEmbedFn(),
      nowMs: ctxRef?.now() ?? Date.now(), limit,
    });
    return { hits, eligibleCitizens: activeSlots.length };
  }

  const api: DemocracyLawApi = {
    listActiveContexts: (guildId, limit = Infinity) => getActiveSlots(guildId, limit),

    async syncWillTopicIndex(guildId) {
      const storage = getStorage();
      const memberIds = await refreshMemberIds(guildId);
      return await syncLayer2TopicIndex({
        storage,
        guildId,
        activeSlots: getActiveSlots(guildId, Infinity, memberIds),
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
        activeSlots: getActiveSlots(guildId, Infinity, memberIds),
        embedTexts: getEmbedFn(),
        nowMs: ctxRef?.now() ?? Date.now(),
        nodeId,
      });
    },

    async searchWill(guildId, query, limit = 30) {
      return (await findTopic(guildId, query, limit)).hits;
    },

    async sliceWill(guildId, query, categories, options = {}) {
      const hitCap = Math.max(1, Math.min(100, Math.floor(options.maxHits ?? 100)));
      return await sliceWillHitsWithOracle({
        ctx: ctxRef, guildId, query, categories, hitCap, ...await findTopic(guildId, query, hitCap),
      });
    },

    async evaluateProposal(guildId, proposal, options) {
      // A member can leave between two proposals within the display cache TTL.
      const memberIds = await refreshMemberIds(guildId, true);
      return await runFinalProposalBallot({
        ctx: ctxRef,
        storage: getStorage(),
        guildId,
        proposal,
        currentMemberIds: memberIds,
        savedProgress: options?.savedProgress,
        onCheckpoint: options?.onCheckpoint,
        onProgress: options?.onProgress,
      });
    },
  };

  return {
    manifest: {
      domain: 'democracy',
      title: '公開会話と自動投票',
      version: '5.0.0',
      summary: '公開発言の原文から各人と改正案の適合度を評価し、全員の単純平均を取ります。',
      capabilities: ['discord.read', 'db.polity.read', 'db.polity.write', 'db.archive.read', 'discord.send', 'ai.canonical', 'web.sync', 'audit.append'],
      dependsOn: ['society/archive'],
      schedules: [],
      eventTimeoutMs: 60_000,
    },
    api,
    commands: [],
    onReconcile(ctx) { ctxRef = ctx; },
    async onEvent(event: RuntimeEvent, ctx: LawExecutionContext) {
      ctxRef = ctx;
      // Honor a pending stop. Retired edits cannot reactivate participation.
      if (event.type === 'webAction') {
        const action = event.action as import('../../host/physics/types.js').SignedHumanAction;
        if (!action?.guildId || !action.actorUserId) return;
        if (action.kind === 'citizen_context_delete') {
          setParticipation(getStorage(), action.guildId, action.actorUserId, false, ctx.now());
        }
        return;
      }
      if (event.type !== 'interaction' || event.kind !== 'button') return;
      const btn = event.raw as ButtonInteraction;
      if (!btn.guildId || event.guildId !== btn.guildId || event.userId !== btn.user.id) return;
      const root = `polity:participation:${btn.guildId}`;
      const action = btn.customId;
      const owner = `${root}:${btn.user.id}`;
      if (action !== root && action !== `polity:context:btn:panel:${btn.guildId}` &&
          action !== `${owner}:stop` && action !== `${owner}:resume`) return;
      const storage = getStorage();
      const update = action === `${owner}:stop` || action === `${owner}:resume`;
      if (update) {
        if (!btn.message?.flags?.has(MessageFlags.Ephemeral)) return;
        setParticipation(storage, btn.guildId, btn.user.id, action === `${owner}:resume`, ctx.now());
      }
      const enabled = isParticipating(storage, btn.guildId, btn.user.id);
      const button = new ButtonBuilder().setCustomId(`${owner}:${enabled ? 'stop' : 'resume'}`)
        .setLabel(enabled ? '自動投票を停止' : '自動投票を再開').setStyle(ButtonStyle.Secondary);
      const payload = {
        content: [
          enabled ? '**自動投票はオンです**' : '**自動投票は停止中です**',
          '直近30日に公開発言があると、過去の公開発言も含めて改正案との適合度を評価します。根拠は議案の詳細で確認できます。',
          '停止・再開は次の採決から反映されます。公開ログは残ります。',
        ].join('\n'),
        components: [new ActionRowBuilder<ButtonBuilder>().addComponents(button)],
        allowedMentions: { parse: [] as never[] },
      };
      if (update) await btn.update(payload);
      else await btn.reply({ ...payload, flags: MessageFlags.Ephemeral });
    },
  };
}
