import { policySourceDigest } from './policy-store.js';
import { COMMUNITY_PURPOSE } from '../../constitution/charter.js';
import { isParticipating } from '../democracy/store.js';
import { societyOverview } from './society-records.js';
import { RATIONALE_FIELDS, validatePolicyRationale } from '../../constitution/policy-rationale.js';
import type { LawExecutionContext } from '../../constitution/types.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import { detectPromptInjection, wrapUntrustedData } from '../../host/physics/prompt-guard.js';
import type { ArchiveLawApi } from '../society/archive/api.js';
import type { DemocracyLawApi } from '../democracy/api.js';
import { sha256Hex, sha256Short } from '../shared/polity-utils.js';
import { listChronicleDocs } from './chronicle.js';
import { collectPolicyOutcomes } from './outcomes.js';
import type { PolicyRationale } from './api.js';

export { validatePolicyRationale };
export { readPolicyRecord } from './policy-store.js';

// The purpose comes from the executing constitution. Never accept it from a
// proposal, a generated chronicle, or an old planner's mutable notes.
export const communityVision = Object.freeze({
  article: 3, text: COMMUNITY_PURPOSE, digest: sha256Hex(COMMUNITY_PURPOSE),
});

export const sourceMessagesField = {
  type: 'array', items: { type: 'string' }, maxItems: 6,
  description: '根拠にした公開発言のメッセージID。アーカイブで再確認できるものだけを指定する。',
};

export function sourceMessageIds(raw: unknown): string[] {
  if (raw == null) return [];
  if (!Array.isArray(raw) || raw.length > 6 ||
      raw.some(id => typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id))) {
    throw new Error('根拠の公開発言は有効なメッセージIDで6件まで指定してください。');
  }
  return [...new Set<string>(raw)];
}

export const policyRationaleField = {
  type: 'object',
  properties: {
    issue: { type: 'string' }, currentState: { type: 'string' }, proposedChange: { type: 'string' },
    expectedBurden: { type: 'string' }, observableResult: { type: 'string' },
  },
  required: [...RATIONALE_FIELDS],
};
function excerpt(text: string, limit: number) {
  if (detectPromptInjection(text).flagged) return '（隔離済み）';
  return text.replace(/\s+/g, ' ').replace(/\d{15,22}/g, '…').trim().slice(0, limit);
}

// This is a projection of the existing stores, never a second copy of people's policies.
export function buildPolicyContext(ctx: LawExecutionContext, storage: PolityStorage, guildId: string) {
  const archive = ctx.services.get<ArchiveLawApi>('society/archive');
  const democracy = ctx.services.get<DemocracyLawApi>('democracy');
  const history = archive?.getPublicHistoryCoverage?.(guildId) ?? null;
  const slots = democracy?.listActiveContexts?.(guildId, Infinity);
  const docs = listChronicleDocs(storage, guildId);
  const now = ctx.now();
  const evidence = {
    guildId, asOfMs: now, baseCommit: ctx.host.activeCommit,
    history,
    speakers: slots ? slots.length : null,
    visionDigest: communityVision.digest,
    society: societyOverview(storage, guildId, now),
    documents: docs.map(d => ({ key: d.docKey, version: d.version, throughMs: d.sourceCursorMs })),
    outcomes: collectPolicyOutcomes(storage, guildId, now),
  };
  const id = sha256Short(JSON.stringify(evidence), 24);
  const summary = {
    id, ...evidence,
    history: history && { ...history, buckets: undefined, bucketCount: history.buckets.length },
    society: { ...evidence.society, recent: evidence.society.recent.slice(0, 8) },
    documents: docs.map((d, i) => ({ ...evidence.documents[i], kind: d.kind, title: excerpt(d.title, 80),
      excerpt: d.kind === 'epoch' ? undefined : excerpt(d.contentMd, d.kind === 'whitepaper' ? 480 : 120) })),
  };
  return { id, evidence, summary };
}

export type PolicyContext = ReturnType<typeof buildPolicyContext>;

export function policyContextPrompt(frame: PolicyContext): string {
  return [
    '共同体の目的（憲法第3条）　' + communityVision.text,
    '白書や時代史は標本からの要約です。議案ごとの話し合い、根拠の原文、判決、施行前後の変化は read_policy_record で確認できます。件数の増減だけで因果関係や個人の意思を断定しないでください。',
    wrapUntrustedData('POLICY_CONTEXT', JSON.stringify(frame.summary), Infinity).block,
  ].join('\n');
}

export function resolvePolicySources(ctx: LawExecutionContext, storage: PolityStorage, guildId: string, ids: readonly string[]) {
  const archive = ctx.services.get<ArchiveLawApi>('society/archive');
  return sourceMessageIds(ids).map(id => {
    const messages = archive?.getPublicMessagesAround?.(guildId, id,
      { before: 1, after: 1, includeReplyParent: true, excludeBots: true }) ?? [];
    const visible = messages.filter(m => m.guildId === guildId && m.authorId &&
      m.createdAtMs <= ctx.now() && isParticipating(storage, guildId, m.authorId));
    const anchor = visible.find(m => m.id === id);
    if (!anchor) return { id, available: false as const };
    return {
      id, available: true as const, atMs: anchor.createdAtMs, digest: policySourceDigest(anchor),
      context: visible.filter(m => m.channelId === anchor.channelId)
        .map(m => ({ anchor: m.id === id, replyParent: m.id === anchor.replyToMessageId, text: excerpt(m.content, 220) })),
    };
  });
}

export interface PolicyRecord {
  frameId: string;
  planningFrameId?: string;
  sources: { id: string; available: boolean; atMs?: number; digest?: string }[];
  discussionId?: string;
  petitionId?: string;
  diffHash: string;
  rationale?: PolicyRationale;
  review?: PolicyReviewReference;
}

export interface PolicyReviewReference {
  readonly policyDigest?: string;
  readonly revision: number;
  readonly baseCommit: string;
  readonly tree: string;
  readonly diffDigest: string;
  readonly reviewId: string;
}

export function attachPolicyReview(
  storage: PolityStorage, guildId: string, proposalId: string, reference: PolicyReviewReference,
): PolicyRecord {
  if (!Number.isSafeInteger(reference.revision) || reference.revision < 1 ||
      !reference.baseCommit || !reference.tree || !/^[a-f0-9]{32,64}$/i.test(reference.diffDigest) || !reference.reviewId) {
    throw new Error('Invalid policy review reference');
  }
  const key = `policy_record:${guildId}:${proposalId}`;
  const record = storage.getLawKv<PolicyRecord>('governance', key);
  if (!record) throw new Error('Policy record missing for review');
  if (record.review && reference.revision < record.review.revision) throw new Error('Stale policy review reference');
  if (record.review && reference.revision === record.review.revision &&
      JSON.stringify(record.review) !== JSON.stringify(reference)) throw new Error('Conflicting policy review for revision');
  if (record.review && reference.revision === record.review.revision) return record;
  const updated = { ...record, review: { ...reference } };
  storage.setLawKv('governance', key, updated, Date.now());
  return updated;
}

export function savePolicyFrame(storage: PolityStorage, frame: PolicyContext) {
  if (frame.evidence.visionDigest !== communityVision.digest ||
      frame.id !== sha256Short(JSON.stringify(frame.evidence), 24)) throw new Error('Policy frame changed');
  const { guildId, asOfMs } = frame.evidence;
  storage.setLawKv('governance', `policy_frame:${guildId}:${frame.id}`, frame.evidence, asOfMs);
}

// Retain links, versions and aggregate observations. Re-read the actual messages
// through current public-channel visibility instead of storing their contents.
export function preparePolicyReview(
  ctx: LawExecutionContext, storage: PolityStorage, frame: PolicyContext,
  input: { guildId: string; proposalId: string; planningFrameId?: string; sourceMessageIds?: readonly string[]; rationale?: PolicyRationale },
  diff: string,
  discussion?: { deliberationId: string; topicSummary: string; closingSummary?: string | null },
  ruling?: { petitionId: string; rulingSummary: string },
) {
  const { guildId, proposalId } = input;
  if (frame.evidence.guildId !== guildId) throw new Error('Policy evidence guild mismatch');
  if (frame.evidence.baseCommit !== ctx.host.activeCommit) throw new Error('Policy evidence base changed');
  const sources = resolvePolicySources(ctx, storage, guildId, input.sourceMessageIds ?? []);
  const record: PolicyRecord = {
    frameId: frame.id, planningFrameId: input.planningFrameId,
    sources: sources.map(({ id, available, atMs, digest }) => ({ id, available, atMs, digest })),
    discussionId: discussion?.deliberationId, petitionId: ruling?.petitionId, diffHash: sha256Short(diff, 32),
    rationale: validatePolicyRationale(input.rationale),
  };
  savePolicyFrame(storage, frame);
  storage.setLawKv('governance', `policy_record:${guildId}:${proposalId}`, record, ctx.now());
  return { record, sources };
}
