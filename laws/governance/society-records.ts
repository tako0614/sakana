import type { LawExecutionContext } from '../../constitution/types.js';
import { ChannelType, PermissionFlagsBits } from 'discord.js';
import { resolveCourtChannelId, resolveParliamentChannelId } from '../../config.js';
import { INITIAL_SERVER_STATUTES } from '../conduct/index.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import type { ArchiveLawApi } from '../society/archive/api.js';
import { isParticipating } from '../democracy/store.js';
import { getReadyDiscordClient } from '../shared/discord.js';
import { listPublicDeliberations } from './channels.js';
import { publicPetitions as listPublicPetitions } from './petition-visibility.js';
import { collectPolicyOutcomes } from './outcomes.js';
import { policySourceDigest, readPolicyRecord } from './policy-store.js';

const MAX_RECENT = 24;
const MAX_EVIDENCE_SOURCES = 6;
const DISCORD_ORIGIN = 'https://discord.com/channels/';

export type SocietyReferenceKind = 'proposal' | 'deliberation' | 'petition' | 'judgment' | 'outcome';

export interface SocietyReference {
  readonly kind: SocietyReferenceKind;
  readonly id: string;
  readonly atMs: number;
  readonly status: string;
  readonly linkedProposalId?: string;
  readonly linkedDeliberationId?: string;
  readonly linkedPetitionId?: string;
}

export interface SocietyOverview {
  readonly guildId: string;
  readonly asOfMs: number;
  readonly counts: {
    readonly proposals: number;
    readonly deliberations: number;
    readonly publicPetitions: number;
    readonly pendingJudgments: number;
    readonly currentArticles: number;
    readonly incidents: Readonly<Record<string, number>>;
    readonly enactedChanges: number;
  };
  readonly currentArticles: readonly { readonly id: string; readonly articleNo: number; readonly title: string }[];
  readonly recent: readonly SocietyReference[];
}

/** Cheap, bounded projection over existing stores. It never reads message bodies or citizen ballot data. */
export function societyOverview(storage: PolityStorage, guildId: string, asOfMs: number): SocietyOverview {
  const proposalCounts = storage.polityDb.prepare(
    `SELECT COUNT(*) AS total,
       SUM(CASE WHEN status IN ('finalized','enacted_post_veto') AND enacted_at_ms IS NOT NULL AND enacted_at_ms <= ? THEN 1 ELSE 0 END) AS enacted
     FROM proposals WHERE guild_id = ? AND created_at_ms <= ?`,
  ).get(asOfMs, guildId, asOfMs) as { total?: number; enacted?: number } | undefined;
  const incidents = Object.fromEntries((storage.polityDb.prepare(
    'SELECT status, COUNT(*) AS count FROM law_cases WHERE guild_id = ? AND created_at_ms <= ? GROUP BY status ORDER BY status LIMIT 20',
  ).all(guildId, asOfMs) as Array<{ status: string; count: number }>).map(row => [String(row.status).slice(0, 40), Number(row.count)]));
  const proposals = storage.polityDb.prepare(
    `SELECT proposal_id, status, created_at_ms, enacted_at_ms, resolved_at_ms
     FROM proposals WHERE guild_id = ? AND created_at_ms <= ? ORDER BY created_at_ms DESC, proposal_id DESC LIMIT 12`,
  ).all(guildId, asOfMs) as Array<Record<string, unknown>>;
  const allDeliberations = listPublicDeliberations(storage, guildId).filter(d => d.guildId === guildId && d.openedAtMs <= asOfMs);
  const deliberations = allDeliberations.slice(-12);
  const allPublicPetitions = listPublicPetitions(storage, guildId).filter(p => p.createdAtMs <= asOfMs);
  const publicPetitions = allPublicPetitions.slice(-12);
  const linkedRecords = new Map<string, { deliberationId?: string; petitionId?: string }>();
  const policyPrefix = `policy_record:${guildId}:`;
  const policyRows = storage.polityDb.prepare(
    `SELECT key, value_json FROM law_kv WHERE domain = 'governance' AND key >= ? AND key < ? AND updated_at_ms <= ?
     ORDER BY updated_at_ms DESC, key LIMIT 40`,
  ).all(policyPrefix, `${policyPrefix}\uffff`, asOfMs) as Array<{ key: string; value_json: string }>;
  for (const item of policyRows) {
    try {
      const value = JSON.parse(item.value_json) as { discussionId?: unknown; petitionId?: unknown };
      const proposalId = item.key.slice(policyPrefix.length);
      if (!proposalId) continue;
      linkedRecords.set(proposalId, {
        ...(typeof value.discussionId === 'string' ? { deliberationId: value.discussionId } : {}),
        ...(typeof value.petitionId === 'string' ? { petitionId: value.petitionId } : {}),
      });
    } catch { /* Malformed legacy records are unavailable evidence. */ }
  }
  const discussionIds = new Set(allDeliberations.map(d => d.deliberationId));
  const publicPetitionIds = new Set(allPublicPetitions.map(p => p.petitionId));
  const recent: SocietyReference[] = [];
  for (const p of proposals) {
    const id = String(p.proposal_id ?? '');
    const status = String(p.status ?? '');
    const createdAt = Number(p.created_at_ms ?? 0);
    const links = linkedRecords.get(id);
    if (id && Number.isFinite(createdAt)) recent.push({ kind: 'proposal', id, atMs: createdAt, status,
      ...(links?.deliberationId && discussionIds.has(links.deliberationId) ? { linkedDeliberationId: links.deliberationId } : {}),
      ...(links?.petitionId && publicPetitionIds.has(links.petitionId) ? { linkedPetitionId: links.petitionId } : {}) });
    const eventAt = status === 'rolled_back' || status === 'boot_rollback' ? Number(p.resolved_at_ms) : Number(p.enacted_at_ms);
    if (id && Number.isFinite(eventAt) && eventAt > 0 && eventAt <= asOfMs && ['finalized', 'enacted_post_veto', 'rolled_back', 'boot_rollback'].includes(status)) {
      recent.push({ kind: 'outcome', id, atMs: eventAt, status, linkedProposalId: id });
    }
  }
  for (const d of deliberations) {
    const linkedProposalId = d.linkedProposalId ?? [...linkedRecords.entries()].find(([, links]) => links.deliberationId === d.deliberationId)?.[0];
    recent.push({ kind: 'deliberation', id: d.deliberationId, atMs: d.openedAtMs, status: d.status,
      ...(linkedProposalId ? { linkedProposalId } : {}) });
  }
  for (const p of publicPetitions) {
    const linkedProposalId = [...linkedRecords.entries()].find(([, links]) => links.petitionId === p.petitionId)?.[0];
    recent.push({ kind: 'petition', id: p.petitionId, atMs: p.createdAtMs, status: 'submitted', ...(linkedProposalId ? { linkedProposalId } : {}) });
    recent.push({ kind: 'judgment', id: p.petitionId, atMs: p.createdAtMs, status: p.verdict, ...(linkedProposalId ? { linkedProposalId } : {}) });
  }
  recent.sort((a, b) => b.atMs - a.atMs || a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
  const currentArticles = INITIAL_SERVER_STATUTES.map(s => ({ id: s.id, articleNo: s.articleNo, title: s.title }));
  return {
    guildId, asOfMs,
    counts: {
      proposals: Number(proposalCounts?.total ?? 0),
      deliberations: allDeliberations.length,
      publicPetitions: allPublicPetitions.length,
      pendingJudgments: allPublicPetitions.filter(p => p.remediationPending).length,
      currentArticles: currentArticles.length,
      incidents,
      enactedChanges: Number(proposalCounts?.enacted ?? 0),
    },
    currentArticles,
    recent: recent.slice(0, MAX_RECENT),
  };
}

/** Resolve one proposal's society evidence from its current guild-local records. */
export function readSocietyRecord(
  ctx: LawExecutionContext, storage: PolityStorage, guildId: string, proposalId: string,
) {
  const row = storage.polityDb.prepare(
    `SELECT proposal_id, guild_id, title, status, summary, base_commit, candidate_commit,
            court_approved, court_notes, created_at_ms, enacted_at_ms, resolved_at_ms
     FROM proposals WHERE guild_id = ? AND proposal_id = ? LIMIT 1`,
  ).get(guildId, proposalId) as Record<string, unknown> | undefined;
  if (!row || row.guild_id !== guildId) return null;
  const policy = readPolicyRecord(storage, guildId, proposalId);
  const archive = ctx.services.get<ArchiveLawApi>('society/archive');
  const sources = (policy?.record.sources ?? []).slice(0, MAX_EVIDENCE_SOURCES).map(source => {
    if (!source.available || !archive?.getPublicMessagesAround) return { available: false, reason: 'source_unavailable' };
    try {
      const messages = archive.getPublicMessagesAround(guildId, source.id, { before: 0, after: 0, excludeBots: true });
      const anchor = messages.find(m => m.id === source.id && m.guildId === guildId);
      if (!anchor || !anchor.authorId || anchor.createdAtMs > ctx.now() ||
          (source.atMs !== undefined && anchor.createdAtMs !== source.atMs) ||
          (source.digest && policySourceDigest(anchor) !== source.digest)) {
        return { available: false, reason: 'source_unavailable' };
      }
      if (!isParticipating(storage, guildId, anchor.authorId)) return { available: false, reason: 'source_not_currently_permitted' };
      const url = validDiscordMessageUrl(guildId, anchor.channelId, anchor.id);
      return {
        id: anchor.id, available: true, atMs: anchor.createdAtMs,
        ...(url ? { url } : {}),
        text: anchor.content,
      };
    } catch {
      return { available: false, reason: 'source_unavailable' };
    }
  });
  const deliberation = policy?.record.discussionId
    ? listPublicDeliberations(storage, guildId).find(d => d.guildId === guildId && d.deliberationId === policy.record.discussionId &&
      (!d.linkedProposalId || d.linkedProposalId === proposalId))
    : undefined;
  const discussionUrl = deliberation && currentPublicThreadUrl(ctx, guildId, deliberation.threadId, resolveParliamentChannelId());
  const publicDeliberation = deliberation && discussionUrl ? {
    id: deliberation.deliberationId, title: deliberation.title, topicSummary: deliberation.topicSummary,
    status: deliberation.status, openedAtMs: deliberation.openedAtMs, closesAtMs: deliberation.closesAtMs,
    linkedProposalId: deliberation.linkedProposalId ?? proposalId,
    threadId: deliberation.threadId, url: discussionUrl,
  } : policy?.record.discussionId ? { availability: 'unavailable', reason: 'public_deliberation_record_missing' } : null;
  const petition = policy?.record.petitionId
    ? listPublicPetitions(storage, guildId).find(p => p.petitionId === policy.record.petitionId)
    : undefined;
  const rulingUrl = petition && currentPublicThreadUrl(ctx, guildId, petition.threadId, resolveCourtChannelId());
  const publicPetition = petition && rulingUrl ? {
    id: petition.petitionId, subject: petition.subject, verdict: petition.verdict, tagName: petition.tagName,
    rulingSummary: petition.rulingSummary, remediationPending: petition.remediationPending, createdAtMs: petition.createdAtMs,
    threadId: petition.threadId, url: rulingUrl,
  } : policy?.record.petitionId ? { availability: 'unavailable', reason: 'public_petition_record_missing' } : null;
  const outcomes = collectPolicyOutcomes(storage, guildId, ctx.now(), proposalId);
  const visionDigest = policy?.frame.visionDigest;
  return {
    proposal: {
      id: String(row.proposal_id), title: String(row.title), status: String(row.status), summary: String(row.summary),
      baseCommit: String(row.base_commit), candidateCommit: row.candidate_commit ?? null,
      courtReview: { approved: Boolean(row.court_approved), notes: String(row.court_notes ?? '') },
      createdAtMs: Number(row.created_at_ms), enactedAtMs: row.enacted_at_ms == null ? null : Number(row.enacted_at_ms),
      resolvedAtMs: row.resolved_at_ms == null ? null : Number(row.resolved_at_ms),
    },
    policy: policy ? {
      frameId: policy.record.frameId, planningFrameId: policy.record.planningFrameId ?? null,
      ...(typeof visionDigest === 'string' ? { visionDigest } : {}),
      rationale: policy.record.rationale ?? null, diffHash: policy.record.diffHash, sources,
    } : { availability: 'unavailable', reason: 'policy_record_missing' },
    deliberation: publicDeliberation,
    petition: publicPetition,
    outcomes,
  };
}

/** Source-free projection for UI use. */
export function societyOverviewForDisplay(overview: SocietyOverview) {
  return {
    asOfMs: overview.asOfMs,
    counts: overview.counts,
    currentArticles: overview.currentArticles,
    recent: overview.recent.map(({ kind, atMs, status, linkedProposalId, linkedDeliberationId, linkedPetitionId }) => ({
      kind, atMs, status,
      ...(linkedProposalId ? { linkedProposal: true } : {}),
      ...(linkedDeliberationId ? { linkedDeliberation: true } : {}),
      ...(linkedPetitionId ? { linkedPetition: true } : {}),
    })),
  };
}

export function currentPublicThreadUrl(ctx: LawExecutionContext, guildId: string, threadId: string, expectedParentId: string | null): string | undefined {
  if (!expectedParentId || !/^\d{5,30}$/.test(guildId) || !/^\d{5,30}$/.test(threadId)) return undefined;
  const client = getReadyDiscordClient(ctx);
  const guild = client?.guilds?.cache?.get(guildId);
  const thread = guild?.channels?.cache?.get(threadId);
  if (!guild || !thread || !thread.isThread() || thread.type !== ChannelType.PublicThread || thread.parentId !== expectedParentId ||
      !thread.permissionsFor(guild.roles.everyone)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory])) return undefined;
  return `${DISCORD_ORIGIN}${encodeURIComponent(guildId)}/${encodeURIComponent(threadId)}`;
}

function validDiscordMessageUrl(guildId: string, channelId: string, messageId: string): string | undefined {
  if (!/^\d{5,30}$/.test(guildId) || !/^\d{5,30}$/.test(channelId) || !/^\d{5,30}$/.test(messageId)) return undefined;
  return `${DISCORD_ORIGIN}${encodeURIComponent(guildId)}/${encodeURIComponent(channelId)}/${encodeURIComponent(messageId)}`;
}
