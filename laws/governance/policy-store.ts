import { policyDigest } from '../../host/watchdog/review-contract.js';
import type { ArchivedPublicMessage } from '../society/archive/api.js';
import { sha256Hex, sha256Short } from '../shared/polity-utils.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import type { PolicyContext, PolicyRecord } from './policy-context.js';

export const policySourceDigest = (m: ArchivedPublicMessage) =>
  sha256Hex(JSON.stringify([m.guildId, m.channelId, m.id, m.authorId, m.createdAtMs, m.content, m.replyToMessageId ?? null]));

export function readPolicyFrame(storage: PolityStorage, guildId: string, frameId: string) {
  const frame = storage.getLawKv<PolicyContext['evidence']>('governance', 'policy_frame:' + guildId + ':' + frameId);
  if (!frame || frame.guildId !== guildId) return null;
  if (/^[a-f0-9]{24}$/.test(frameId) && sha256Short(JSON.stringify(frame), 24) !== frameId) return null;
  return frame;
}

export function readPolicyRecord(storage: PolityStorage, guildId: string, proposalId: string) {
  const record = storage.getLawKv<PolicyRecord>('governance', `policy_record:${guildId}:${proposalId}`);
  if (!record || !record.frameId || !Array.isArray(record.sources)) return null;
  const frame = readPolicyFrame(storage, guildId, record.frameId);
  if (!frame || (record.review?.policyDigest && (
      record.review.baseCommit !== frame.baseCommit ||
      policyDigest(frame.visionDigest, record) !== record.review.policyDigest))) return null;
  return { record, frame };
}
