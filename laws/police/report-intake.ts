import { timingForCase } from '../conduct/effect.js';
import { MessageType, type Message } from 'discord.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import { bindCaseComplaint, caseCharge, reportStanding, type ComplaintCaseRow, type PersonalReport } from '../conduct/complaints.js';
import { safeJsonParse } from '../shared/polity-utils.js';

// Discord's parsed mentions, not a name or a quoted ID in a report, establish
// who was addressed. A reply may have notifications disabled.
async function recipientsOf(post: Message): Promise<Set<string> | null> {
  const recipients = new Set<string>();
  for (const match of (post.content ?? '').matchAll(/<@!?(\d{16,21})>/gu)) {
    const id = match[1]!;
    if (post.mentions?.users?.has(id)) recipients.add(id);
  }
  if (post.type !== MessageType.Reply) return recipients;
  const ref = post.reference;
  if (!ref?.messageId || (ref.guildId && ref.guildId !== post.guildId) ||
      (ref.channelId && ref.channelId !== post.channelId)) return null;
  const replied = post.mentions?.repliedUser;
  if (replied) recipients.add(replied.id);
  else {
    const parent = await post.channel.messages.fetch(ref.messageId).catch(() => null);
    if (!parent || parent.id !== ref.messageId || parent.channelId !== post.channelId ||
        parent.guildId !== post.guildId || !parent.author?.id) return null;
    recipients.add(parent.author.id);
  }
  return recipients;
}

export async function readReportStanding(report: {
  guildId: string; channelId: string; reporterId: string; targetUserId: string; targetMsgId: string | null;
  reportedRawMsg: Message | null; selectedPost: boolean; requestId?: string;
}) {
  const { reportedRawMsg: post, guildId, channelId, reporterId, targetUserId, targetMsgId } = report;
  const selected = report.selectedPost && post && post.id === targetMsgId && post.author.id === targetUserId &&
    !post.author.bot && !post.system && post.guildId === guildId && post.channelId === channelId;
  const recipients = selected ? await recipientsOf(post) : null;
  return reportStanding({ guildId, channelId, targetUserId, messageId: targetMsgId ?? '', revision: post?.editedTimestamp ?? 0 },
    reporterId, recipients, report.requestId);
}

// Upgrade only an unresolved case for the same source. The original evidence,
// route and defense deadline stay in place. A concurrent trial wins the race.
export function attachPendingReport(storage: PolityStorage, caseId: string, claim: PersonalReport | undefined,
  now: number, revision: number) {
  const row = storage.polityDb.prepare(
    "SELECT case_id, guild_id, rule_id, channel_id, message_id, target_user_id, created_at_ms, verdict_json FROM law_cases " +
    "WHERE case_id=? AND status='awaiting_defense' AND COALESCE(TRIM(defense_text),'')=''",
  ).get(caseId) as (ComplaintCaseRow & { created_at_ms: number; verdict_json: string | null }) | undefined;
  if (!row?.verdict_json) return false;
  const prior = safeJsonParse<Record<string, unknown>>(row.verdict_json, {});
  if (!prior || prior.trialCompleted || prior.trialPending || Number(prior.defenseDeadlineMs) <= now) return false;
  const charge = caseCharge(row, prior);
  if (!charge.needsComplaint) return false;
  if (!timingForCase(storage, row, prior, charge.ruleId)) return 'notInForce';
  if (revision > row.created_at_ms) return 'revised';
  if (!claim) return 'needsComplaint';
  const complaint = bindCaseComplaint(row, claim);
  if (!complaint) return false;
  const updated = { ...prior, offense: charge.offense, statuteId: charge.statuteId, complaint };
  return storage.polityDb.prepare(
    "UPDATE law_cases SET verdict_json=?, updated_at_ms=? WHERE case_id=? AND status='awaiting_defense' AND verdict_json IS ?",
  ).run(JSON.stringify(updated), now, caseId, row.verdict_json).changes === 1;
}
