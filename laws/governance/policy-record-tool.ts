import type { AiToolDefinition, LawExecutionContext } from '../../constitution/types.js';
import { wrapUntrustedData } from '../../host/physics/prompt-guard.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import { communityVision, type PolicyContext } from './policy-context.js';
import { readPolicyFrame, readPolicyRecord } from './policy-store.js';
import { readSocietyRecord } from './society-records.js';

export const POLICY_RECORD_TOOL: AiToolDefinition = {
  type: 'function',
  function: {
    name: 'read_policy_record',
    description: '議案IDで話し合い、審査、施行前後の記録をたどる。sourceIndex で根拠の公開原文を一件ずつ確認する。ID省略時は現時点の資料。offset は公開履歴の集計期間の続き。',
    parameters: { type: 'object', properties: {
      proposalId: { type: 'string' }, stage: { type: 'string', enum: ['planning', 'review'] },
      offset: { type: 'integer', minimum: 0 }, sourceIndex: { type: 'integer', minimum: 0, maximum: 5 },
    }, additionalProperties: false },
  },
};

export function readPolicyRecordTool(
  ctx: LawExecutionContext, storage: PolityStorage, guildId: string, args: Record<string, unknown>, current?: PolicyContext,
): string {
  const id = String(args.proposalId ?? '').trim();
  const saved = id ? readPolicyRecord(storage, guildId, id) : null;
  const links = id ? readSocietyRecord(ctx, storage, guildId, id) : null;
  const missing = JSON.stringify({ ok: false, error: 'この資料はありません。' });
  const wrap = (value: unknown) => wrapUntrustedData('POLICY_RECORD', JSON.stringify(value), Infinity).block;
  // Historical frames never store a second copy of a conversation. Re-read
  // availability and authorship before returning even a single source link.
  const policy = links && 'sources' in links.policy ? links.policy : null;
  const sources = policy?.sources ?? [];
  if (args.sourceIndex !== undefined) {
    if (!Number.isSafeInteger(args.sourceIndex)) return missing;
    const source = sources[Number(args.sourceIndex)];
    return source?.available ? wrap(source) : missing;
  }
  const related = links && {
    proposal: links.proposal, deliberation: links.deliberation, petition: links.petition,
    currentOutcomes: links.outcomes, rationale: policy?.rationale,
    sources: sources.map((source, sourceIndex) => ({
      sourceIndex, available: source.available, atMs: 'atMs' in source ? source.atMs : undefined,
    })),
  };
  const planning = args.stage === 'planning' && id;
  const frame = planning
    ? saved?.record.planningFrameId && readPolicyFrame(storage, guildId, saved.record.planningFrameId)
    : id ? saved?.frame : current?.evidence;
  if (!frame || frame.guildId !== guildId) {
    // Older proposals may have public outcomes but no saved planning evidence.
    return related && !planning ? wrap({ frame: 'unavailable', ...related }) : missing;
  }
  const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
  const buckets = frame.history?.buckets ?? [];
  const history = frame.history && { ...frame.history, buckets: buckets.slice(offset, offset + 20),
    nextOffset: offset + 20 < buckets.length ? offset + 20 : null };
  return wrap({
    asOfMs: frame.asOfMs, baseCommit: frame.baseCommit, speakers: frame.speakers, history,
    vision: frame.visionDigest === communityVision.digest ? communityVision : undefined,
    visionDigest: frame.visionDigest, counts: frame.society?.counts,
    ...(id ? related : { recent: frame.society?.recent, outcomes: frame.outcomes, documents: frame.documents }),
  });
}
