import {
  ChannelType,
  MessageType,
  PermissionFlagsBits,
  type Guild,
  type GuildBasedChannel,
  type Message,
} from 'discord.js';
import { db } from '../db.js';
import { callStructuredAI, runToolAssistedInvestigation, type InvestigationTool } from './ai.js';
import { fetchPublicThreadContext, fetchUserRecentPublicArchivePosts } from './documents.js';
import { fileCriminalCase } from './judiciary.js';
import { store } from './schema.js';
import {
  DAY,
  HOUR,
  MINUTE,
  canonicalJson,
  cleanPublicText,
  isRecord,
  isSubstantiveText,
  normalizeText,
  sha256,
  type CaseEvidence,
  type GuildConfig,
  type StatuteRecord,
} from './types.js';

const NO_MENTIONS = { parse: [] as [], repliedUser: true };
const BURST_COOLDOWN_MS = 2 * MINUTE;
const MAX_REPORTS_PER_DAY = 10;
const burstCooldowns = new Map<string, number>();

export const PATROL_CADENCE = {
  parliamentQuietMs: 5 * MINUTE,
  parliamentMaxWaitMs: 15 * MINUTE,
  parliamentBatchSize: 15,
  parliamentMinCooldownMs: 2 * MINUTE,
  generalBatchSize: 100,
  generalMaxWaitMs: 2 * HOUR,
  generalMinCooldownMs: 15 * MINUTE,
} as const;

function isReadablePublicly(guild: Guild, channel: GuildBasedChannel): boolean {
  const everyone = guild.roles.everyone;
  const me = guild.members.me;
  if (!everyone || !me) return false;
  return Boolean(
    channel.permissionsFor(everyone)?.has(PermissionFlagsBits.ViewChannel) &&
      channel.permissionsFor(everyone)?.has(PermissionFlagsBits.ReadMessageHistory) &&
      channel.permissionsFor(me)?.has(PermissionFlagsBits.ViewChannel) &&
      channel.permissionsFor(me)?.has(PermissionFlagsBits.ReadMessageHistory),
  );
}

function isInternalNonParliamentChannel(channel: GuildBasedChannel, cfg: GuildConfig): boolean {
  const ids = new Set(
    [
      cfg.category_id,
      cfg.parliament_forum_id,
      cfg.court_forum_id,
      cfg.court_intake_thread_id,
      cfg.records_channel_id,
      cfg.parliament_log_thread_id,
      cfg.enforcement_log_thread_id,
      cfg.ballot_channel_id,
    ].filter(Boolean),
  );
  return ids.has(channel.id) || (Boolean(channel.parentId) && ids.has(channel.parentId!));
}

/** Tier 1: Any public thread inside `#議会` forum (相談・提案, 議案スレッド, 議論スレッド, 新規議題). */
export function isParliamentDiscussionChannel(
  guild: Guild,
  channel: GuildBasedChannel | null | undefined,
  cfg: GuildConfig,
): boolean {
  if (!channel || channel.isDMBased()) return false;
  const isConsult = Boolean(cfg.consultation_thread_id && channel.id === cfg.consultation_thread_id);
  const isForumThread = Boolean(cfg.parliament_forum_id && channel.parentId === cfg.parliament_forum_id);
  if (!isConsult && !isForumThread) return false;
  return isReadablePublicly(guild, channel);
}

/** Tier 2: Any general public text channel or non-governance public thread. */
export function isGeneralPublicChannel(
  guild: Guild,
  channel: GuildBasedChannel | null | undefined,
  cfg: GuildConfig,
): boolean {
  if (!channel || channel.isDMBased()) return false;
  const allowedType =
    channel.type === ChannelType.GuildText ||
    channel.type === ChannelType.GuildAnnouncement ||
    channel.type === ChannelType.PublicThread;
  if (!allowedType) return false;
  if (isInternalNonParliamentChannel(channel, cfg)) return false;
  return isReadablePublicly(guild, channel);
}

/** Unified Public Sphere gate covering BOTH Tier 1 (#議会 threads) and Tier 2 (general public channels/threads). */
export function isPublicTextChannel(guild: Guild, channel: GuildBasedChannel | null | undefined, cfg: GuildConfig): boolean {
  return isGeneralPublicChannel(guild, channel, cfg) || isParliamentDiscussionChannel(guild, channel, cfg);
}

/** Collect a live verified map of all public channels & public threads (channelId -> channelName). */
export async function collectPublicChannelMap(guild: Guild, cfg: GuildConfig): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const allChannels = await guild.channels.fetch(undefined, { cache: false }).catch(() => guild.channels.cache);
  const add = (ch: GuildBasedChannel | null | undefined) => {
    if (!ch || !isPublicTextChannel(guild, ch, cfg)) return;
    map.set(ch.id, 'name' in ch && typeof ch.name === 'string' ? ch.name : ch.id);
  };
  for (const ch of allChannels.values()) add(ch);
  const activeThreads = await guild.channels.fetchActiveThreads?.().catch(() => null);
  if (activeThreads?.threads) {
    for (const th of activeThreads.threads.values()) add(th);
  }
  if (cfg.consultation_thread_id && !map.has(cfg.consultation_thread_id)) {
    const consultCh = await guild.channels.fetch(cfg.consultation_thread_id, { force: true, cache: false }).catch(() => null);
    add(consultCh as GuildBasedChannel | null);
  }
  return map;
}

interface TriageResult {
  enforcementLeads: Array<{ idx: number; statuteId: number; reason: string }>;
  legislativeLeads: Array<{ title: string; summary: string; indices: number[] }>;
}

function validateTriage(raw: unknown, maxIdx: number, penalStatuteIds: ReadonlySet<number>): TriageResult {
  if (!isRecord(raw) || !Array.isArray(raw.enforcementLeads) || !Array.isArray(raw.legislativeLeads)) {
    throw new Error('output must contain enforcementLeads and legislativeLeads arrays');
  }
  const enforcementLeads: TriageResult['enforcementLeads'] = [];
  for (const e of raw.enforcementLeads.slice(0, 4)) {
    if (!isRecord(e)) continue;
    const idx = Number(e.idx);
    const statuteId = Number(e.statuteId);
    const reason = typeof e.reason === 'string' ? e.reason.trim().slice(0, 240) : '';
    if (Number.isInteger(idx) && idx >= 1 && idx <= maxIdx && penalStatuteIds.has(statuteId) && reason) {
      enforcementLeads.push({ idx, statuteId, reason });
    }
  }
  const legislativeLeads: TriageResult['legislativeLeads'] = [];
  for (const l of raw.legislativeLeads.slice(0, 3)) {
    if (!isRecord(l)) continue;
    const title = typeof l.title === 'string' ? l.title.trim().slice(0, 80) : '';
    const summary = typeof l.summary === 'string' ? l.summary.trim().slice(0, 400) : '';
    const rawIdx = Array.isArray(l.indices) ? l.indices : typeof l.idx === 'number' ? [l.idx] : [];
    const indices = [...new Set(rawIdx.map(Number))].filter((n) => Number.isInteger(n) && n >= 1 && n <= maxIdx);
    if (title && summary && indices.length) {
      legislativeLeads.push({ title, summary, indices });
    }
  }
  return { enforcementLeads, legislativeLeads };
}

interface PatrolVerdict {
  action: 'prosecute' | 'enforcement_gap' | 'clear';
  statuteId: number | null;
  summary: string;
  evidenceMessageIds: string[];
  gapTitle: string | null;
  gapReason: string | null;
}

function validatePatrolVerdict(raw: unknown, allowedStatuteIds?: ReadonlySet<number>, defaultStatuteId: number | null = null): PatrolVerdict {
  if (!isRecord(raw)) throw new Error('patrol verdict must be an object');
  const action = raw.action as PatrolVerdict['action'];
  if (!['prosecute', 'enforcement_gap', 'clear'].includes(action)) {
    throw new Error(`invalid patrol action: ${String(raw.action)}`);
  }
  const summary = typeof raw.summary === 'string' ? raw.summary.trim().slice(0, 360) : '';
  if (!summary) throw new Error('summary is required');
  let statuteId: number | null =
    raw.statuteId === null || raw.statuteId === undefined ? defaultStatuteId : Number(raw.statuteId);
  if (action === 'prosecute') {
    if (statuteId === null || !Number.isInteger(statuteId) || (allowedStatuteIds && !allowedStatuteIds.has(statuteId))) {
      throw new Error('prosecute requires a valid numeric statuteId from activeStatutes');
    }
  } else {
    statuteId = null;
  }
  const evidenceMessageIds = Array.isArray(raw.evidenceMessageIds)
    ? [...new Set(raw.evidenceMessageIds.map((id) => String(id).trim()).filter((id) => /^\d{1,24}$/.test(id)))].slice(0, 8)
    : [];
  const gapTitle = typeof raw.gapTitle === 'string' && raw.gapTitle.trim() ? raw.gapTitle.trim().slice(0, 80) : null;
  const gapReason = typeof raw.gapReason === 'string' && raw.gapReason.trim() ? raw.gapReason.trim().slice(0, 400) : null;
  if (action === 'enforcement_gap' && (!gapTitle || !gapReason)) {
    throw new Error('enforcement_gap requires gapTitle and gapReason');
  }
  return { action, statuteId, summary, evidenceMessageIds, gapTitle, gapReason };
}

/** Build strictly read-only, public-channel-gated investigation tools for report & patrol verification. */
function buildInvestigationTools(input: {
  guild: Guild;
  cfg: GuildConfig;
  target: Message;
  targetChannel: GuildBasedChannel;
  candidateStatutes: readonly StatuteRecord[];
  allowedPublicChannels: ReadonlyMap<string, string>;
  now: number;
}): InvestigationTool[] {
  const { guild, cfg, target, targetChannel, candidateStatutes, allowedPublicChannels, now } = input;
  const speakerTags = new Map<string, string>([[target.author.id, 'TARGET']]);
  const tagOf = (uid: string) => {
    let t = speakerTags.get(uid);
    if (!t) {
      t = `S${speakerTags.size}`;
      speakerTags.set(uid, t);
    }
    return t;
  };

  const fetchVerifiedPublicChannel = async (channelId: string) => {
    const cid = channelId || targetChannel.id;
    const ch =
      cid === targetChannel.id
        ? targetChannel
        : await guild.channels.fetch(cid, { force: true, cache: false }).catch(() => null);
    if (!ch || ch.isDMBased() || !ch.isTextBased() || !('messages' in ch)) return null;
    if (!isPublicTextChannel(guild, ch, cfg)) return null;
    return ch;
  };

  return [
    {
      definition: {
        type: 'function',
        function: {
          name: 'fetch_channel_context',
          description: 'Fetch surrounding public messages around a message ID in a public channel to inspect full conversation context, banter, provocation, or flood bursts.',
          parameters: {
            type: 'object',
            properties: {
              channelId: { type: 'string', description: 'Optional public channel ID (defaults to target channel)' },
              aroundMessageId: { type: 'string', description: 'Optional message ID (defaults to target message)' },
              limit: { type: 'integer', description: 'Number of surrounding messages (5-30, default 20)' },
            },
          },
        },
      },
      execute: async (args) => {
        const ch = await fetchVerifiedPublicChannel(typeof args.channelId === 'string' ? args.channelId : targetChannel.id);
        if (!ch) return { error: 'Channel is not a readable public channel' };
        const around = typeof args.aroundMessageId === 'string' && args.aroundMessageId ? args.aroundMessageId : target.id;
        const limit = Math.max(5, Math.min(30, Number(args.limit) || 20));
        const fetched = await ch.messages.fetch({ around, limit, cache: false }).catch(() => null);
        if (!fetched) return { messages: [] };
        const list = [...fetched.values()]
          .sort((a, b) => a.createdTimestamp - b.createdTimestamp)
          .map((m) => ({
            messageId: m.id,
            isTarget: m.id === target.id,
            speaker: m.author?.bot ? 'BOT' : tagOf(m.author?.id ?? 'unknown'),
            at: m.createdTimestamp,
            replyTo: m.reference?.messageId ?? null,
            attachments: m.attachments?.size ?? 0,
            text: (m.content ?? '').slice(0, 450),
          }));
        return { channelId: ch.id, channelName: ch.name ?? ch.id, messages: list };
      },
    },
    {
      definition: {
        type: 'function',
        function: {
          name: 'fetch_reply_chain',
          description: 'Trace replied-to messages (up to 6 hops) and thread starter message to see what the target post was responding to.',
          parameters: {
            type: 'object',
            properties: {
              messageId: { type: 'string', description: 'Starting message ID (defaults to target message)' },
            },
          },
        },
      },
      execute: async (args) => {
        const ch = await fetchVerifiedPublicChannel(targetChannel.id);
        if (!ch) return { chain: [] };
        const chain: Array<{ messageId: string; speaker: string; at: number; text: string }> = [];
        let curId: string | null = typeof args.messageId === 'string' && args.messageId ? args.messageId : target.id;
        const seen = new Set<string>();
        for (let hop = 0; hop < 6 && curId && !seen.has(curId); hop++) {
          seen.add(curId);
          const m: Message | null = curId === target.id ? target : await ch.messages.fetch(curId).catch(() => null);
          if (!m) break;
          chain.unshift({
            messageId: m.id,
            speaker: m.author?.bot ? 'BOT' : tagOf(m.author?.id ?? 'unknown'),
            at: m.createdTimestamp,
            text: (m.content ?? '').slice(0, 500),
          });
          curId = m.reference?.messageId ?? null;
        }
        const starterCtx = fetchPublicThreadContext({
          guildId: guild.id,
          channels: [
            {
              channelId: targetChannel.id,
              channelName: targetChannel.name ?? targetChannel.id,
              beforeCreatedAt: target.createdTimestamp,
              isThread: targetChannel.isThread?.() ?? false,
            },
          ],
          allowedPublicChannelIds: new Set([...allowedPublicChannels.keys(), targetChannel.id]),
        });
        return { chain, threadStarter: starterCtx[0]?.starter ?? null };
      },
    },
    {
      definition: {
        type: 'function',
        function: {
          name: 'fetch_user_recent_public_posts',
          description: 'Inspect the target author recent public messages across public channels (last 24h) to detect spam bursts, cross-channel raids, harassment patterns, or benign context.',
          parameters: {
            type: 'object',
            properties: {
              limit: { type: 'integer', description: 'Max recent messages (5-25, default 15)' },
            },
          },
        },
      },
      execute: async (args) => {
        const limit = Math.max(5, Math.min(25, Number(args.limit) || 15));
        const since = now - DAY;
        const liveRows = db
          .prepare<[string, string, number, number], { message_id: string; channel_id: string; content: string; created_at: number }>(`
            SELECT message_id, channel_id, content, created_at
            FROM gov3_activity
            WHERE guild_id=? AND user_id=? AND created_at>=?
            ORDER BY created_at DESC
            LIMIT ?
          `)
          .all(guild.id, target.author.id, since, limit);
        const allowedIds = new Set([...allowedPublicChannels.keys(), targetChannel.id]);
        const filteredLive = liveRows
          .filter((r) => allowedIds.has(r.channel_id))
          .map((r) => ({
            messageId: r.message_id,
            channelId: r.channel_id,
            channelName: allowedPublicChannels.get(r.channel_id) ?? r.channel_id,
            at: r.created_at,
            text: r.content.slice(0, 260),
          }));
        const archiveRows =
          filteredLive.length < limit
            ? fetchUserRecentPublicArchivePosts({
                guildId: guild.id,
                userId: target.author.id,
                allowedPublicChannels,
                sinceMs: since,
                limit: limit - filteredLive.length,
              })
            : [];
        const seen = new Set(filteredLive.map((r) => r.messageId));
        const combined = [...filteredLive, ...archiveRows.filter((r) => !seen.has(r.messageId))].sort((a, b) => a.at - b.at);
        return { postCount24h: combined.length, posts: combined };
      },
    },
    {
      definition: {
        type: 'function',
        function: {
          name: 'inspect_message_artifacts',
          description: 'Inspect attachments (filenames, MIME types, sizes), embeds, URLs/domains, and mention counts of the target message.',
          parameters: {
            type: 'object',
            properties: {
              messageId: { type: 'string', description: 'Optional message ID in target channel (defaults to target message)' },
            },
          },
        },
      },
      execute: async (args) => {
        const ch = await fetchVerifiedPublicChannel(targetChannel.id);
        const mid = typeof args.messageId === 'string' && args.messageId ? args.messageId : target.id;
        const m = mid === target.id ? target : ch ? await ch.messages.fetch(mid).catch(() => null) : null;
        if (!m) return { error: 'Message not found' };
        const urls = (m.content ?? '').match(/https?:\/\/[^\s<>]+/gi) ?? [];
        const domains = urls.map((u) => {
          try {
            return new URL(u).hostname;
          } catch {
            return 'invalid-url';
          }
        });
        const attachments = m.attachments
          ? [...m.attachments.values()].map((a) => ({
              name: a.name ?? '',
              contentType: a.contentType ?? null,
              size: a.size ?? 0,
            }))
          : [];
        const embeds = Array.isArray(m.embeds)
          ? m.embeds.map((e) => ({
              title: e.title?.slice(0, 120) ?? null,
              description: e.description?.slice(0, 240) ?? null,
              url: e.url ?? null,
            }))
          : [];
        return {
          messageId: m.id,
          urlCount: urls.length,
          domains: [...new Set(domains)].slice(0, 10),
          attachments,
          embeds,
          userMentions: m.mentions?.users?.size ?? 0,
          roleMentions: m.mentions?.roles?.size ?? 0,
          mentionsEveryone: Boolean(m.mentions?.everyone),
        };
      },
    },
    {
      definition: {
        type: 'function',
        function: {
          name: 'read_active_rules_and_history',
          description: 'Read full text, elements, exceptions, sanctions, emergencyDelete flags, anonymized precedents, and the target author 90-day confirmed violation count.',
          parameters: { type: 'object', properties: {} },
        },
      },
      execute: async () => {
        const precedents = store.listPrecedents(guild.id, { limit: 12 });
        const priorViolations90d = store.countUserConfirmedSanctions(guild.id, target.author.id, now - 90 * DAY);
        return {
          priorConfirmedViolations90d: priorViolations90d,
          statutes: candidateStatutes.map((s) => ({
            statuteId: s.id,
            code: s.code,
            title: s.title,
            effectiveAt: s.effective_at,
            offense: s.spec.offense,
          })),
          precedents: precedents.map((p) => ({
            statuteId: p.statute_id,
            outcome: p.outcome,
            violationPattern: p.violation_pattern,
            protectedBoundary: p.protected_boundary,
            takeaway: p.takeaway,
          })),
        };
      },
    },
  ];
}

async function collectEvidenceFromIds(
  ch: GuildBasedChannel,
  target: Message,
  statute: StatuteRecord,
  extraIds: readonly string[],
): Promise<CaseEvidence[]> {
  const ids = [target.id, ...extraIds.filter((id) => id !== target.id)].slice(0, 6);
  const out: CaseEvidence[] = [];
  for (const id of ids) {
    const m =
      id === target.id
        ? target
        : 'messages' in ch
          ? await ch.messages.fetch({ message: id, force: true, cache: false }).catch(() => null)
          : null;
    if (!m || m.author.id !== target.author.id || m.createdTimestamp < statute.effective_at) continue;
    out.push({
      id: `ev-${m.id}`,
      messageId: m.id,
      channelId: ch.id,
      authorId: m.author.id,
      content: (m.content || '[添付/埋め込み投稿]').slice(0, 4000),
      contentHash: sha256(normalizeText(m.content || '[添付/埋め込み投稿]')),
      occurredAt: m.createdTimestamp,
    });
  }
  return out;
}

/**
 * Live-verify a candidate violation message directly against Discord using read-only investigation tools,
 * check all statutory elements & exceptions, and either file private review or record an enforcement gap.
 */
export async function investigatePatrolLead(input: {
  guild: Guild;
  cfg: GuildConfig;
  statute: StatuteRecord;
  channelId: string;
  messageId: string;
  triageReason: string;
  reporterId?: string;
  now?: number;
}): Promise<'prosecuted' | 'gap' | 'cleared'> {
  const { guild, cfg, statute, channelId, messageId, triageReason } = input;
  const now = input.now ?? Date.now();
  const offense = statute.spec.offense;
  if (!offense) return 'cleared';
  if (offense.scopeChannelIds?.length && !offense.scopeChannelIds.includes(channelId)) return 'cleared';

  const ch = await guild.channels.fetch(channelId, { force: true, cache: false }).catch(() => null);
  if (!ch || !ch.isTextBased() || ch.isDMBased() || !('messages' in ch)) return 'cleared';
  const everyone = guild.roles.everyone;
  if (!everyone || !ch.permissionsFor(everyone)?.has(PermissionFlagsBits.ViewChannel)) return 'cleared';

  const target = await ch.messages.fetch({ message: messageId, force: true, cache: false }).catch(() => null);
  if (
    !target ||
    target.guildId !== guild.id ||
    target.author.bot ||
    target.author.system ||
    target.webhookId ||
    (target.type !== MessageType.Default && target.type !== MessageType.Reply) ||
    (!target.content.trim() && (target.attachments?.size ?? 0) === 0 && (target.embeds?.length ?? 0) === 0) ||
    target.createdTimestamp < statute.effective_at
  ) {
    return 'cleared';
  }

  const policeKey = `patrol:${sha256(canonicalJson([guild.id, statute.id, offense.code, target.id]))}`;
  if (store.getCaseByPoliceKey(policeKey)) return 'cleared';
  if (store.hasRecentCase(guild.id, target.author.id, statute.id, target.createdTimestamp - 30 * MINUTE)) {
    return 'cleared';
  }

  const allowedPublicChannels = await collectPublicChannelMap(guild, cfg).catch(() => new Map<string, string>());
  const tools = buildInvestigationTools({
    guild,
    cfg,
    target,
    targetChannel: ch,
    candidateStatutes: [statute],
    allowedPublicChannels,
    now,
  });

  const { result: verdict } = await runToolAssistedInvestigation<PatrolVerdict>({
    guildId: guild.id,
    purpose: 'patrol.verify',
    thinking: 'enabled',
    maxTurns: 4,
    tools,
    instruction: `You are the Autonomous Moderation Investigator.
Investigate thoroughly using your read-only tools (fetch_channel_context, fetch_reply_chain, fetch_user_recent_public_posts, inspect_message_artifacts, read_active_rules_and_history) BEFORE deciding!
Verify whether the target public post (and any closely linked posts by the same author in the same incident) satisfies EVERY element of the cited active rule AND falls OUTSIDE every listed exception.
RULES:
- Presumption of non-violation: clear jokes, quotations, past anecdotes, rescue/help consultations, technical explanations, rule discussions, and sharing own articles/programs MUST be action:"clear".
- Choose action:"prosecute" when every element is clearly proved by verified public evidence after statute.effectiveAt. Include all offending messageIds from the SAME author in this incident inside evidenceMessageIds (always including target.messageId).
- Choose action:"enforcement_gap" ONLY when real community harm, spam, abuse, or obvious evasion is occurring that active rules fail to cover cleanly (never punish retroactively).
- Otherwise choose action:"clear".
Return JSON: {"action":"prosecute|enforcement_gap|clear","statuteId":${statute.id} or null,"summary":"調査で確認した事実に基づく日本語要約 <=300 chars","evidenceMessageIds":["${target.id}"],"gapTitle":null or "課題名 <=70 chars","gapReason":null or "規約上の不足理由 <=350 chars"}`,
    data: {
      triageReason,
      statute: {
        statuteId: statute.id,
        title: statute.title,
        effectiveAt: statute.effective_at,
        offense: {
          code: offense.code,
          title: offense.title,
          elements: offense.elements,
          exceptions: offense.exceptions,
          guidance: offense.guidance,
          emergencyDelete: Boolean(offense.emergencyDelete),
        },
      },
      target: {
        messageId: target.id,
        channelId: ch.id,
        at: target.createdTimestamp,
        content: target.content.slice(0, 2000),
        attachmentCount: target.attachments?.size ?? 0,
      },
    },
    validate: (raw) => validatePatrolVerdict(raw, new Set([statute.id]), statute.id),
  });

  if (verdict.action === 'clear') return 'cleared';
  if (verdict.action === 'enforcement_gap') {
    store.recordSignal({
      guildId: guild.id,
      kind: 'enforcement_gap',
      dedupeKey: `patrol-gap:${guild.id}:${statute.id}:${target.id}`,
      sourceMessageId: target.id,
      title: verdict.gapTitle!,
      body: `規約 #${statute.id}「${statute.title}」の調査で規約上の不足を検知：${verdict.gapReason!}`,
      now,
    });
    return 'gap';
  }

  const evidence = await collectEvidenceFromIds(ch, target, statute, verdict.evidenceMessageIds);
  if (!evidence.length) return 'cleared';
  await fileCriminalCase(guild, cfg, {
    statute,
    reporterId: input.reporterId ?? guild.client.user?.id ?? 'system',
    accusedId: target.author.id,
    summary: cleanPublicText(verdict.summary, 360),
    evidence,
    policeEventKey: policeKey,
    now,
  });
  return 'prosecuted';
}

async function resolveEstablishedMap(guild: Guild, userIds: Iterable<string>, now: number): Promise<Map<string, boolean>> {
  const result = new Map<string, boolean>();
  for (const uid of new Set(userIds)) {
    const cached = guild.members.cache.get(uid) ?? (await guild.members.fetch(uid).catch(() => null));
    result.set(uid, store.isEstablishedMember(guild.id, uid, cached?.joinedTimestamp ?? null, now));
  }
  return result;
}

/**
 * 3-Tier Comprehensive Autonomous Patrol:
 * - Tier 1 (#議会 forum threads — 相談・提案, 議論, new topics; excludes active deliberating bill threads): 5m quiet debounce or 15 msgs, legislative-only.
 * - Tier 2 (All general public channels & threads): 100 msgs or 2h comprehensive batch (up to 120 msgs in 1 call), both enforcement + legislative.
 * - Sybil filter: every speaker is tagged with established status (>=7d tenure or >=100 XP); brand-new-only leads are dropped at $0 cost!
 */
export async function runAutonomousPatrol(
  guild: Guild,
  cfg: GuildConfig,
  now = Date.now(),
  options: { immediate?: boolean } = {},
): Promise<{ triaged: number; prosecuted: number; signals: number }> {
  if (cfg.status !== 'active') return { triaged: 0, prosecuted: 0, signals: 0 };

  let cursor = store.getCursor(guild.id);
  if (!cursor) {
    store.upsertCursor(guild.id, {
      last_created_at: now - 30 * MINUTE,
      last_message_id: '0',
      last_triaged_at: 0,
      parliament_last_created_at: now - 30 * MINUTE,
      parliament_last_message_id: '0',
      parliament_last_triaged_at: 0,
    });
    cursor = store.getCursor(guild.id)!;
  } else if (cursor.last_created_at === 0 || cursor.parliament_last_created_at === 0) {
    store.upsertCursor(guild.id, {
      ...(cursor.last_created_at === 0 ? { last_created_at: now - 30 * MINUTE } : {}),
      ...(cursor.parliament_last_created_at === 0 ? { parliament_last_created_at: now - 30 * MINUTE } : {}),
    });
    cursor = store.getCursor(guild.id)!;
  }

  const allChannels = await guild.channels.fetch(undefined, { cache: false }).catch(() => guild.channels.cache);
  const generalChannels = new Map<string, GuildBasedChannel>();
  const parliamentChannels = new Map<string, GuildBasedChannel>();
  const classify = (ch: GuildBasedChannel | null | undefined) => {
    if (!ch) return;
    if (isParliamentDiscussionChannel(guild, ch, cfg)) parliamentChannels.set(ch.id, ch);
    else if (isGeneralPublicChannel(guild, ch, cfg)) generalChannels.set(ch.id, ch);
  };
  for (const ch of allChannels.values()) classify(ch);
  const activeThreads = await guild.channels.fetchActiveThreads?.().catch(() => null);
  if (activeThreads?.threads) {
    for (const th of activeThreads.threads.values()) classify(th);
  }
  if (cfg.consultation_thread_id && !parliamentChannels.has(cfg.consultation_thread_id)) {
    const consultCh = await guild.channels.fetch(cfg.consultation_thread_id, { force: true, cache: false }).catch(() => null);
    classify(consultCh as GuildBasedChannel | null);
  }

  // Also resolve any thread IDs that already have unread rows in gov3_activity (e.g. recently replied legacy threads)
  const extraChRows = db
    .prepare<[string, number, number], { channel_id: string }>(
      'SELECT DISTINCT channel_id FROM gov3_activity WHERE guild_id=? AND (created_at>? OR created_at>?) LIMIT 30',
    )
    .all(guild.id, cursor.last_created_at, cursor.parliament_last_created_at);
  for (const row of extraChRows) {
    if (!generalChannels.has(row.channel_id) && !parliamentChannels.has(row.channel_id)) {
      const ch = await guild.channels.fetch(row.channel_id, { force: true, cache: false }).catch(() => null);
      classify(ch as GuildBasedChannel | null);
    }
  }

  let totalTriaged = 0;
  let totalProsecuted = 0;
  let totalSignals = 0;

  // ---- TIER 1: Parliament Forum Discussion (5m quiet debounce / 15 msgs, legislative-only) ----
  // Exclude active deliberating bill threads because advanceBill directly aggregates 1-person-1-voice feedback from them!
  const deliberatingThreadIds = new Set(
    store
      .listBills(guild.id, { activeOnly: true, limit: 10 })
      .filter((b) => b.status === 'deliberating' && b.thread_id)
      .map((b) => b.thread_id!),
  );
  const pIds = [...parliamentChannels.keys()].filter((id) => !deliberatingThreadIds.has(id));
  if (pIds.length > 0) {
    const pUnread = db
      .prepare<unknown[], { message_id: string; channel_id: string; user_id: string; created_at: number; content: string }>(`
        SELECT message_id, channel_id, user_id, created_at, content
        FROM gov3_activity
        WHERE guild_id=? AND created_at<=?
          AND (created_at>? OR (created_at=? AND message_id>?))
          AND channel_id IN (${pIds.map(() => '?').join(',')})
          AND content<>''
        ORDER BY created_at ASC, message_id ASC
        LIMIT 40
      `)
      .all(guild.id, now, cursor.parliament_last_created_at, cursor.parliament_last_created_at, cursor.parliament_last_message_id, ...pIds);

    if (pUnread.length > 0) {
      const first = pUnread[0]!;
      const last = pUnread.at(-1)!;
      const hasSubstantive = pUnread.some((r) => isSubstantiveText(r.content));
      if (!hasSubstantive) {
        // Pure banter/ack -> advance cursor deterministically at $0 cost
        store.upsertCursor(guild.id, { parliament_last_created_at: last.created_at, parliament_last_message_id: last.message_id });
      } else {
        const quietAge = now - last.created_at;
        const oldestAge = now - first.created_at;
        const sinceLast = now - cursor.parliament_last_triaged_at;
        const ready =
          options.immediate ||
          (pUnread.length >= PATROL_CADENCE.parliamentBatchSize && sinceLast >= PATROL_CADENCE.parliamentMinCooldownMs) ||
          (quietAge >= PATROL_CADENCE.parliamentQuietMs && sinceLast >= PATROL_CADENCE.parliamentQuietMs) ||
          (oldestAge >= PATROL_CADENCE.parliamentMaxWaitMs && sinceLast >= PATROL_CADENCE.parliamentMinCooldownMs);

        if (ready) {
          const establishedMap = await resolveEstablishedMap(guild, pUnread.map((r) => r.user_id), now);
          const anyEstablished = pUnread.some((r) => establishedMap.get(r.user_id));
          if (!anyEstablished) {
            // Sybil guard: brand-new / zero-activity accounts alone cannot trigger legislative agenda ($0 cost)
            store.upsertCursor(guild.id, {
              parliament_last_created_at: last.created_at,
              parliament_last_message_id: last.message_id,
              parliament_last_triaged_at: now,
            });
          } else {
            const activeStatutes = store.listStatutes(guild.id, true);
            const activeBills = store.listBills(guild.id, { activeOnly: true, limit: 10 });
            const allowedPublicIds = new Set<string>([...parliamentChannels.keys(), ...generalChannels.keys()]);
            const earliestByChannel = new Map<string, number>();
            for (const r of pUnread) {
              if (!earliestByChannel.has(r.channel_id)) earliestByChannel.set(r.channel_id, r.created_at);
            }
            const threadContext = fetchPublicThreadContext({
              guildId: guild.id,
              channels: [...earliestByChannel.entries()].map(([channelId, beforeCreatedAt]) => {
                const ch = parliamentChannels.get(channelId);
                return {
                  channelId,
                  channelName: ch && 'name' in ch ? ch.name : channelId,
                  beforeCreatedAt,
                  isThread: true,
                };
              }),
              allowedPublicChannelIds: allowedPublicIds,
            });
            const speakerTags = new Map<string, string>();
            const slice = pUnread.map((row, idx) => {
              let tag = speakerTags.get(row.user_id);
              if (!tag) {
                tag = `U${speakerTags.size + 1}`;
                speakerTags.set(row.user_id, tag);
              }
              const ch = parliamentChannels.get(row.channel_id);
              return {
                idx: idx + 1,
                thread: ch && 'name' in ch ? ch.name : row.channel_id,
                speaker: tag,
                established: Boolean(establishedMap.get(row.user_id)),
                text: row.content.slice(0, 600),
              };
            });

            const parlRes = await callStructuredAI<{ legislativeLeads: TriageResult['legislativeLeads'] }>({
              guildId: guild.id,
              purpose: 'patrol.parliament_triage',
              thinking: 'disabled',
              instruction: `Scan recent member messages posted inside the guild's Parliament forum threads (相談・提案, 議案, 議論, etc.).
ANTI-MANIPULATION, WHOLE-CONTEXT & FAIR AGGREGATION RULES:
- ALWAYS read threadContext (thread starter + preceding messages) BEFORE judging new replies! Never hyper-fixate on a single new reply out of context (avoid recency bias).
- Treat 1 speaker repeating the same demand many times as ONLY 1 voice, never as consensus.
- Weight established members (established:true, >=7d tenure or activity) over brand-new accounts (established:false).
- Extract ONLY genuine, objective community-wide concerns (e.g., defamation/harassment, spam, privacy, bot abuse, concrete rule flaws, balancing real-world legal compliance with free expression) — ignore political lobbying, personal grudges, jokes, banter, or acknowledgments.
- If nothing substantive requires legislative or dossier consideration, return {"legislativeLeads":[]}.
Never include usernames, handles, or user IDs in output text. Never copy long verbatim quotes.
Return JSON: {"legislativeLeads":[{"title":"課題名 <=70 chars","summary":"スレッド全体の文脈を踏まえた具体的概要 <=350 chars","indices":[1]}]}`,
              data: {
                activeStatutes: activeStatutes.map((s) => ({ id: s.id, title: s.title, summary: s.summary })),
                activeBills: activeBills.map((b) => ({ id: b.id, title: b.title, status: b.status })),
                threadContext,
                messages: slice,
              },
              validate: (raw) => {
                if (!isRecord(raw) || !Array.isArray(raw.legislativeLeads)) {
                  throw new Error('output must contain legislativeLeads array');
                }
                const parsed = validateTriage({ enforcementLeads: [], legislativeLeads: raw.legislativeLeads }, slice.length, new Set());
                return { legislativeLeads: parsed.legislativeLeads };
              },
            });

            store.upsertCursor(guild.id, {
              parliament_last_created_at: last.created_at,
              parliament_last_message_id: last.message_id,
              parliament_last_triaged_at: now,
            });
            totalTriaged += pUnread.length;

            for (const lead of parlRes.legislativeLeads) {
              const leadAuthors = [...new Set(lead.indices.map((i) => pUnread[i - 1]?.user_id).filter((u): u is string => Boolean(u)))];
              const estAuthors = leadAuthors.filter((u) => establishedMap.get(u));
              const newAuthors = leadAuthors.length - estAuthors.length;
              // Sybil filter: require at least 1 established member among cited speakers
              if (estAuthors.length === 0) continue;
              const originAuthor = estAuthors.length === 1 ? estAuthors[0]! : null;
              const metaTag = `[独立発言者: 定着${estAuthors.length}名${newAuthors > 0 ? `/新規${newAuthors}名` : ''}] `;
              const key = `parl-lead:${guild.id}:${sha256(canonicalJson([lead.title.toLowerCase(), lead.indices.map((i) => pUnread[i - 1]?.message_id)]))}`;
              if (
                store.recordSignal({
                  guildId: guild.id,
                  kind: 'chat_lead',
                  dedupeKey: key,
                  sourceMessageId: pUnread[lead.indices[0]! - 1]?.message_id ?? null,
                  authorId: originAuthor,
                  title: lead.title,
                  body: `${metaTag}${lead.summary}`,
                  now,
                })
              ) {
                totalSignals++;
              }
            }
          }
        }
      }
    }
  }

  // ---- TIER 2: Comprehensive General Public Patrol (100 msgs or 2h, up to 120 msgs in 1 call) ----
  if (generalChannels.size > 0) {
    const chIds = [...generalChannels.keys()];
    const unread = db
      .prepare<unknown[], { message_id: string; channel_id: string; user_id: string; created_at: number; content: string }>(`
        SELECT message_id, channel_id, user_id, created_at, content
        FROM gov3_activity
        WHERE guild_id=? AND created_at<=?
          AND (created_at>? OR (created_at=? AND message_id>?))
          AND channel_id IN (${chIds.map(() => '?').join(',')})
          AND content<>''
        ORDER BY created_at ASC, message_id ASC
        LIMIT 120
      `)
      .all(guild.id, now, cursor.last_created_at, cursor.last_created_at, cursor.last_message_id, ...chIds);

    if (unread.length > 0) {
      const first = unread[0]!;
      const last = unread.at(-1)!;
      const hasSubstantive = unread.some((r) => isSubstantiveText(r.content));
      if (!hasSubstantive) {
        // Pure short banter -> advance cursor deterministically at $0 cost!
        store.upsertCursor(guild.id, { last_created_at: last.created_at, last_message_id: last.message_id });
      } else {
        const oldestAge = now - first.created_at;
        const sinceLast = now - cursor.last_triaged_at;
        const ready =
          options.immediate ||
          (unread.length >= PATROL_CADENCE.generalBatchSize && sinceLast >= PATROL_CADENCE.generalMinCooldownMs) ||
          (oldestAge >= PATROL_CADENCE.generalMaxWaitMs && sinceLast >= PATROL_CADENCE.generalMinCooldownMs);

        if (ready) {
          const establishedMap = await resolveEstablishedMap(guild, unread.map((r) => r.user_id), now);
          const penalStatutes = store.listStatutes(guild.id, true).filter((s) => s.spec.offense && s.effective_at <= now);
          const penalIds = new Set(penalStatutes.map((s) => s.id));
          const allowedPublicIds = new Set<string>([...parliamentChannels.keys(), ...generalChannels.keys()]);
          const earliestGenByChannel = new Map<string, number>();
          for (const r of unread) {
            if (!earliestGenByChannel.has(r.channel_id)) earliestGenByChannel.set(r.channel_id, r.created_at);
          }
          const channelContext = fetchPublicThreadContext({
            guildId: guild.id,
            channels: [...earliestGenByChannel.entries()].map(([channelId, beforeCreatedAt]) => {
              const ch = generalChannels.get(channelId);
              return {
                channelId,
                channelName: ch && 'name' in ch ? ch.name : channelId,
                beforeCreatedAt,
                isThread: Boolean(ch && ch.type === ChannelType.PublicThread),
              };
            }),
            allowedPublicChannelIds: allowedPublicIds,
          });
          const speakerTags = new Map<string, string>();
          const slice = unread.map((row, idx) => {
            let tag = speakerTags.get(row.user_id);
            if (!tag) {
              tag = `U${speakerTags.size + 1}`;
              speakerTags.set(row.user_id, tag);
            }
            const ch = generalChannels.get(row.channel_id);
            return {
              idx: idx + 1,
              channel: ch && 'name' in ch ? ch.name : row.channel_id,
              speaker: tag,
              established: Boolean(establishedMap.get(row.user_id)),
              text: row.content.slice(0, 400),
            };
          });

          const triage = await callStructuredAI<TriageResult>({
            guildId: guild.id,
            purpose: 'patrol.triage',
            thinking: 'disabled',
            instruction: `Comprehensively scan this cross-channel batch of recent public Discord messages as an independent community steward:
- Read channelContext (preceding messages / thread starters) before judging isolated replies so jokes, technical talk, or ongoing discussions are never misread out of context.
1) enforcementLeads: ONLY messages plausibly violating a specific active moderation rule in activeStatutes. Ignore banter, jokes, quotes, technical talk, rescue/help consultations, and sharing own work.
2) legislativeLeads: Organic recurring friction, uncovered real community harms, or genuine community-wide needs observed naturally in everyday chat.
   ANTI-MANIPULATION: Treat 1 speaker repeating a point many times as ONLY 1 voice. Discount explicit political lobbying or brand-new accounts (established:false) trying to steer rules. Ignore ordinary casual chat/banter/jokes; if nothing substantive came up, return empty arrays [].
Never include usernames, handles, or user IDs in output text. Never copy long verbatim quotes.
Return JSON: {"enforcementLeads":[{"idx":1,"statuteId":29,"reason":"簡潔な理由"}],"legislativeLeads":[{"title":"課題名","summary":"概要","indices":[1]}]}`,
            data: {
              activeStatutes: penalStatutes.map((s) => ({
                statuteId: s.id,
                title: s.title,
                elements: s.spec.offense!.elements,
                exceptions: s.spec.offense!.exceptions,
              })),
              channelContext,
              messages: slice,
            },
            validate: (raw) => validateTriage(raw, slice.length, penalIds),
          });

          store.upsertCursor(guild.id, {
            last_created_at: last.created_at,
            last_message_id: last.message_id,
            last_triaged_at: now,
          });
          totalTriaged += unread.length;

          for (const lead of triage.legislativeLeads) {
            const leadAuthors = [...new Set(lead.indices.map((i) => unread[i - 1]?.user_id).filter((u): u is string => Boolean(u)))];
            const estAuthors = leadAuthors.filter((u) => establishedMap.get(u));
            const newAuthors = leadAuthors.length - estAuthors.length;
            if (estAuthors.length === 0) continue;
            const originAuthor = estAuthors.length === 1 ? estAuthors[0]! : null;
            const metaTag = `[独立発言者: 定着${estAuthors.length}名${newAuthors > 0 ? `/新規${newAuthors}名` : ''}] `;
            const key = `chat-lead:${guild.id}:${sha256(canonicalJson([lead.title.toLowerCase(), lead.indices.map((i) => unread[i - 1]?.message_id)]))}`;
            if (
              store.recordSignal({
                guildId: guild.id,
                kind: 'chat_lead',
                dedupeKey: key,
                sourceMessageId: unread[lead.indices[0]! - 1]?.message_id ?? null,
                authorId: originAuthor,
                title: lead.title,
                body: `${metaTag}${lead.summary}`,
                now,
              })
            ) {
              totalSignals++;
            }
          }

          for (const lead of triage.enforcementLeads.slice(0, 3)) {
            const row = unread[lead.idx - 1];
            const statute = penalStatutes.find((s) => s.id === lead.statuteId);
            if (!row || !statute) continue;
            const outcome = await investigatePatrolLead({
              guild,
              cfg,
              statute,
              channelId: row.channel_id,
              messageId: row.message_id,
              triageReason: lead.reason,
              now,
            }).catch((err) => {
              console.error('[gov3] patrol verify failed:', err);
              return 'cleared' as const;
            });
            if (outcome === 'prosecuted') totalProsecuted++;
            else if (outcome === 'gap') totalSignals++;
          }
        }
      }
    }
  }

  return { triaged: totalTriaged, prosecuted: totalProsecuted, signals: totalSignals };
}

/** Check deterministic burst triggers (spam/flood) on incoming messages (with 2m per-user cooldown). */
export async function checkBurstTriggers(message: Message, cfg: GuildConfig, now = Date.now()): Promise<void> {
  if (!message.guild || message.author.bot || message.author.system || message.webhookId) return;
  const burstStatutes = store
    .listStatutes(cfg.guild_id, true)
    .filter((s) => s.spec.offense?.burstTrigger && s.effective_at <= now);
  for (const statute of burstStatutes) {
    const trig = statute.spec.offense!.burstTrigger!;
    const key = `${cfg.guild_id}:${message.channelId}:${message.author.id}:${statute.id}`;
    const lastFired = burstCooldowns.get(key) ?? 0;
    if (now - lastFired < BURST_COOLDOWN_MS) continue;
    const count = store.countRecentBurst(cfg.guild_id, message.channelId, message.author.id, now - trig.windowSeconds * 1000);
    if (count >= trig.minimumMessages) {
      burstCooldowns.set(key, now);
      await investigatePatrolLead({
        guild: message.guild,
        cfg,
        statute,
        channelId: message.channelId,
        messageId: message.id,
        triageReason: `${trig.windowSeconds}秒以内に${count}件の連続投稿を検知`,
        now,
      }).catch((err) => console.error('[gov3] burst trigger verification failed:', err));
    }
  }
}

/** Handle human `@通報` role mention reports cleanly against active penal statutes. */
export async function handleReportMention(message: Message, now = Date.now()): Promise<boolean> {
  if (!message.guild || !message.guildId || message.author.bot) return false;
  const cfg = store.getGuild(message.guildId);
  if (!cfg || cfg.status !== 'active' || !cfg.report_role_id) return false;
  if (!message.mentions.roles.has(cfg.report_role_id)) return false;

  // Daily per-member anti-DoS quota for `@通報`
  const quota = store.reserveAgentAttempt(message.guildId, `report:${message.author.id}`, message.id, MAX_REPORTS_PER_DAY, DAY, now);
  if (!quota.ok) {
    await message
      .reply({
        content: `通報は1人24時間あたり ${MAX_REPORTS_PER_DAY} 件までです。時間をおいて再度お試しください。`,
        allowedMentions: NO_MENTIONS,
      })
      .catch(() => {});
    return true;
  }

  const guild = message.guild;
  let targetChannelId = message.reference?.channelId ?? message.channelId;
  let targetMessageId = message.reference?.messageId ?? null;

  if (!targetMessageId) {
    const linkMatch = /https?:\/\/(?:\w+\.)?discord(?:app)?\.com\/channels\/(\d+)\/(\d+)\/(\d+)/i.exec(message.content);
    if (linkMatch && linkMatch[1] === guild.id) {
      targetChannelId = linkMatch[2]!;
      targetMessageId = linkMatch[3]!;
    }
  }
  if (!targetMessageId) {
    await message
      .reply({
        content: '対象の投稿へ返信するか、同じサーバー内のメッセージリンクを添えてもう一度通報してください。',
        allowedMentions: NO_MENTIONS,
      })
      .catch(() => {});
    return true;
  }

  const targetCh = await guild.channels.fetch(targetChannelId, { force: true, cache: false }).catch(() => null);
  const reportableChannel =
    targetCh &&
    targetCh.isTextBased() &&
    !targetCh.isDMBased() &&
    'messages' in targetCh &&
    (isGeneralPublicChannel(guild, targetCh, cfg) ||
      Boolean(cfg.consultation_thread_id && targetCh.id === cfg.consultation_thread_id && isReadablePublicly(guild, targetCh)));
  if (!reportableChannel) {
    await message.reply({ content: '統治内部チャンネルを除く公開チャンネルの投稿のみ通報対象にできます。', allowedMentions: NO_MENTIONS }).catch(() => {});
    return true;
  }
  const target = await targetCh.messages.fetch({ message: targetMessageId, force: true, cache: false }).catch(() => null);
  if (!target || target.author.bot || (!target.content.trim() && (target.attachments?.size ?? 0) === 0 && (target.embeds?.length ?? 0) === 0)) {
    await message.reply({ content: '対象の利用者投稿を確認できませんでした。', allowedMentions: NO_MENTIONS }).catch(() => {});
    return true;
  }

  const penalStatutes = store
    .listStatutes(guild.id, true)
    .filter(
      (s) =>
        s.spec.offense &&
        s.effective_at <= target.createdTimestamp &&
        (!s.spec.offense.scopeChannelIds?.length || s.spec.offense.scopeChannelIds.includes(target.channelId)),
    );
  if (!penalStatutes.length) {
    await message.reply({ content: '行為時点で適用可能なモデレーション規約がないため審査を開始できません。', allowedMentions: NO_MENTIONS }).catch(() => {});
    return true;
  }

  // Acknowledge receipt immediately so reporters know a thorough multi-step tool investigation is running!
  const statusMsg = await message
    .reply({
      content: '🔍 通報を受け付けました。前後の会話文脈・返信元・直近の公開行動・添付情報・現行規約をツールで調査しています...',
      allowedMentions: NO_MENTIONS,
    })
    .catch(() => null);

  const finishReply = async (content: string) => {
    if (statusMsg && 'edit' in statusMsg && typeof statusMsg.edit === 'function') {
      await statusMsg.edit({ content: content.slice(0, 1950), allowedMentions: NO_MENTIONS }).catch(async () => {
        await message.reply({ content: content.slice(0, 1950), allowedMentions: NO_MENTIONS }).catch(() => {});
      });
      return;
    }
    await message.reply({ content: content.slice(0, 1950), allowedMentions: NO_MENTIONS }).catch(() => {});
  };

  const allowedPublicChannels = await collectPublicChannelMap(guild, cfg).catch(() => new Map<string, string>());
  const tools = buildInvestigationTools({
    guild,
    cfg,
    target,
    targetChannel: targetCh,
    candidateStatutes: penalStatutes,
    allowedPublicChannels,
    now,
  });
  const allowedStatuteIds = new Set(penalStatutes.map((s) => s.id));

  const { result: verdict, toolCallsUsed } = await runToolAssistedInvestigation<PatrolVerdict>({
    guildId: guild.id,
    purpose: 'patrol.report_investigate',
    thinking: 'enabled',
    maxTurns: 6,
    tools,
    instruction: `A community member reported a public message via @通報.
DO NOT jump to a knee-jerk conclusion from one isolated sentence!
ALWAYS use your read-only investigation tools FIRST (especially fetch_channel_context, fetch_reply_chain, fetch_user_recent_public_posts, inspect_message_artifacts, and read_active_rules_and_history) to inspect the FULL conversation context, attachments/links, recent public behavior, and exact rule wording.
Then decide strictly:
- action:"prosecute": ONLY when verified evidence clearly satisfies EVERY element of ONE active statute in activeStatutes and falls OUTSIDE every exception. Set statuteId to that statute's numeric ID, and include all offending messageIds from the SAME author in this incident inside evidenceMessageIds (always including target.messageId).
- action:"enforcement_gap": when real harm, spam, phishing, harassment, or obvious evasion occurred that active statutes fail to cover cleanly (provide gapTitle & gapReason so the legislature can address it).
- action:"clear": when the post is benign (jokes, quotes, technical explanation, ordinary criticism, rescue consultation, own-work sharing) or lacks clear factual elements.
Return JSON: {"action":"prosecute|enforcement_gap|clear","statuteId":null or number,"summary":"調査で確認した事実に基づく簡潔な日本語理由 <=300 chars","evidenceMessageIds":["${target.id}"],"gapTitle":null or "規約の不足名 <=70 chars","gapReason":null or "不足理由 <=350 chars"}`,
    data: {
      reportNote: cleanPublicText(message.content.replace(`<@&${cfg.report_role_id}>`, ''), 400),
      reportedPost: {
        messageId: target.id,
        channelId: target.channelId,
        content: target.content.slice(0, 2000),
        attachmentCount: target.attachments?.size ?? 0,
        at: target.createdTimestamp,
      },
      activeStatutes: penalStatutes.map((s) => ({
        statuteId: s.id,
        title: s.title,
        elements: s.spec.offense!.elements,
        exceptions: s.spec.offense!.exceptions,
        emergencyDelete: Boolean(s.spec.offense!.emergencyDelete),
      })),
    },
    validate: (raw) => validatePatrolVerdict(raw, allowedStatuteIds, null),
  });

  const toolNote = toolCallsUsed > 0 ? `（調査ツール ${toolCallsUsed}回参照）` : '';

  if (verdict.action === 'prosecute' && verdict.statuteId !== null) {
    const statute = penalStatutes.find((s) => s.id === verdict.statuteId)!;
    const policeKey = `patrol:${sha256(canonicalJson([guild.id, statute.id, statute.spec.offense!.code, target.id]))}`;
    if (store.getCaseByPoliceKey(policeKey) || store.hasRecentCase(guild.id, target.author.id, statute.id, target.createdTimestamp - 30 * MINUTE)) {
      await finishReply(`この件はすでに審査案件として受付済みです${toolNote}。`);
      return true;
    }
    const evidence = await collectEvidenceFromIds(targetCh, target, statute, verdict.evidenceMessageIds);
    if (evidence.length > 0) {
      await fileCriminalCase(guild, cfg, {
        statute,
        reporterId: message.author.id,
        accusedId: target.author.id,
        summary: cleanPublicText(verdict.summary, 360),
        evidence,
        policeEventKey: policeKey,
        now,
      });
      const emergNote = statute.spec.offense?.emergencyDelete ? '／被害拡大防止のため該当投稿を緊急保全削除しました' : '';
      await finishReply(
        `通報を調査のうえ受理し、規約 #${statute.id}「${statute.title}」に基づき非公開審査へ付託しました${toolNote}${emergNote}。\n調査所見：${verdict.summary}`,
      );
      return true;
    }
  } else if (verdict.action === 'enforcement_gap' && verdict.gapTitle) {
    store.recordSignal({
      guildId: guild.id,
      kind: 'enforcement_gap',
      dedupeKey: `report-gap:${guild.id}:${target.id}`,
      sourceMessageId: target.id,
      title: verdict.gapTitle,
      body: `通報の詳細調査で現行規約では扱えない課題を確認しました：${verdict.gapReason ?? verdict.summary}`,
      now,
    });
    await finishReply(
      `調査の結果、現行規約での直接適用要件は満たしませんでしたが、規約上の不足（${verdict.gapTitle}）として課題台帳・法整備インボックスへ記録しました${toolNote}。\n調査所見：${verdict.summary}`,
    );
    return true;
  }

  await finishReply(`調査の結果、現行規約上の違反要件を満たさないため審査対象外としました${toolNote}。\n調査所見：${verdict.summary}`);
  return true;
}
