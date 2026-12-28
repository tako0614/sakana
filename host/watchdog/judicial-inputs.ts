import { readPolicyFrame } from '../../laws/governance/policy-store.js';
import { policyDigest } from './review-contract.js';
import { createHash } from 'node:crypto';
import { canonicalJson } from '../../constitution/audit.js';
import type { LawExecutionContext } from '../../constitution/types.js';
import type { PublicDeliberationRecord } from '../../laws/governance/api.js';
import { recentCourtRulings } from '../../laws/governance/court.js';
import { reviewRulings } from '../../laws/governance/petition-visibility.js';
import { readPublicDeliberationMessages } from '../../laws/governance/discussion-read.js';
import { communityVision, resolvePolicySources } from '../../laws/governance/policy-context.js';
import type { ArchiveLawApi, ArchivedPublicMessage } from '../../laws/society/archive/api.js';
import type { PolityStorage } from '../physics/storage.js';
import type { JudicialInputs, ReviewJob } from './review-contract.js';

const hash = (value: unknown) => createHash('sha256').update(canonicalJson(JSON.parse(JSON.stringify(value)))).digest('hex');
const original = (m: ArchivedPublicMessage) => hash([m.id, m.guildId, m.channelId, m.authorId, m.createdAtMs, m.content, m.replyToMessageId ?? null]);

/** Record the specific inputs the court saw. Never keep a second transcript.
 * References are resolved through the same current-law visibility check on restart. */
export function judicialInputs(job: ReviewJob, ctx: LawExecutionContext, storage: PolityStorage,
  read = readPublicDeliberationMessages) {
  const { guildId, proposalId } = job.binding;
  const { request } = job;
  const archive = ctx.services.get<ArchiveLawApi>('society/archive');
  const seen = new Map<string, string>();
  const observe = <T extends readonly ArchivedPublicMessage[]>(rows: T): T => {
    for (const row of rows) {
      const digest = original(row);
      if (row.guildId !== guildId || (seen.has(row.id) && seen.get(row.id) !== digest)) {
        throw new Error('Judicial evidence changed during review');
      }
      seen.set(row.id, digest);
    }
    return rows;
  };
  const recorded: ArchiveLawApi | undefined = archive && {
    ...archive,
    getPublicMessagesAround: (...args) => observe(archive.getPublicMessagesAround?.(...args) ?? []),
    searchPublicMessages: (...args) => observe(archive.searchPublicMessages(...args)),
    searchPublicEvidence: archive.searchPublicEvidence && ((...args) => {
      const page = archive.searchPublicEvidence!(...args);
      observe(page.messages);
      return page;
    }),
  };
  const courtContext: LawExecutionContext = { ...ctx, services: {
    get: <T>(domain: string) => domain === 'society/archive' ? recorded as T : ctx.services.get<T>(domain),
    listDomains: () => ctx.services.listDomains(),
  } };
  const thread = request.deliberationId ? storage.getLawKv<PublicDeliberationRecord[]>(
    'governance', `public_deliberations:${guildId}`)?.find(d => d.guildId === guildId && d.deliberationId === request.deliberationId) : undefined;
  const petition = request.petitionId ? reviewRulings(storage, guildId).find(p => p.petitionId === request.petitionId) : undefined;
  const sources = resolvePolicySources(courtContext, storage, guildId, request.sourceMessageIds ?? []);
  const discussion = thread && { id: thread.deliberationId, threadId: thread.threadId, title: thread.title,
    topic: thread.topicSummary, outcome: thread.closingSummary };
  const ruling = petition && { id: petition.petitionId, subject: petition.subject, verdict: petition.verdict,
    summary: petition.rulingSummary, paths: petition.recommendedRemediationPaths };
  const ref = request.policyReference;
  const frame = ref && readPolicyFrame(storage, guildId, ref.frameId);
  const plan = ref?.planningFrameId && readPolicyFrame(storage, guildId, ref.planningFrameId);
  const changed = Boolean(ref && (!frame || frame.baseCommit !== job.binding.baseCommit ||
    !Number.isSafeInteger(frame.asOfMs) || frame.asOfMs > job.binding.asOfMs ||
    frame.visionDigest !== communityVision.digest ||
    (ref.planningFrameId && (!plan || plan.visionDigest !== frame.visionDigest ||
      !Number.isSafeInteger(plan.asOfMs) || plan.asOfMs > frame.asOfMs)) ||
    policyDigest(communityVision.digest, {
      frameId: ref.frameId, planningFrameId: ref.planningFrameId,
      discussionId: discussion?.id, petitionId: ruling?.id, sources,
    }) !== ref.digest));
  const contextDigest = hash({ visionDigest: communityVision.digest, sources, discussion, ruling, ref });
  const discussions: JudicialInputs['discussions'] = [], pastRulings: JudicialInputs['pastRulings'] = [];
  const readDiscussion: typeof readPublicDeliberationMessages = async (context, id, limit, before) => {
    const page = await read(context, id, limit, before);
    if (page.ok) discussions.push({ before, digest: hash(page.messages) });
    return page;
  };
  return {
    courtContext, discussion, ruling, sources, readDiscussion, changed,
    missing: sources.some(source => !source.available) || Boolean(request.deliberationId && !thread || request.petitionId && !petition),
    onRulings(limit: number, data: unknown) { pastRulings.push({ limit, digest: hash(data) }); },
    snapshot(): JudicialInputs {
      return { contextDigest, messages: Array.from(seen, ([id, digest]) => ({ id, digest })), discussions, pastRulings };
    },
    async matches(prior: JudicialInputs) {
      if (prior.contextDigest !== contextDigest) return false;
      for (const { id, digest } of prior.messages) {
        const current = archive?.getPublicMessagesAround?.(guildId, id, { before: 0, after: 0, excludeBots: true })
          .find(m => m.id === id && m.guildId === guildId);
        if (!current || original(current) !== digest) return false;
      }
      for (const page of prior.discussions) {
        if (!discussion) return false;
        const current = await read(ctx, discussion.threadId, 12, page.before);
        if (!current.ok || hash(current.messages) !== page.digest) return false;
      }
      return prior.pastRulings.every(row => hash(recentCourtRulings(storage, guildId, row.limit, proposalId)) === row.digest);
    },
  };
}
