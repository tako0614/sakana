import { collectCivicSignals } from './civic-signals.js';
import { isAutonomousLoop } from './civic-policy.js';
import {
  ChannelType,
  type Guild,
  type GuildBasedChannel,
  type Message,
  type PartialMessage,
  PermissionFlagsBits,
  MessageType,
} from 'discord.js';
import { db } from '../db.js';
import { patrolSignals } from './civic-patrol.js';
import { getGovernanceGuild, getProposalByForumThread } from './db.js';
import { getCivicIssue, interruptCivicDiscussion } from './civic-store.js';
import { readGovernanceHistory } from './history.js';
import { sha256 } from './policy.js';
import { governanceActionAllowed } from './restrictions.js';
import type { CivicSource } from './civic-review.js';
import type { CivicPolicy, Constitution, GovernanceGuild } from './types.js';

const DAY = 86_400_000;
function spreadAcrossDays<T>(values: readonly T[], limit: number, now: number): T[] {
  if (values.length <= limit) return [...values];
  const width = values.length / limit;
  const phases = Math.ceil(width);
  const phase = (Math.floor(now / DAY) % phases) / phases;
  return Array.from({ length: limit }, (_, index) => values[Math.floor((index + phase) * width)]!);
}
const key = (kind: CivicSource['kind'], origin: string, contentHash: string) =>
  `c${sha256(`civic:v1:${kind}:${origin}:${contentHash}`).slice(0, 24)}`;
function clean(text: string, max = 1000): string {
  const normalized = text
    .replace(/<@!?\d+>/g, '[参加者]')
    .replace(/<@&\d+>/g, '[役割]')
    .replace(/<#\d+>/g, '[チャンネル]')
    .replace(/@(?:everyone|here)/g, '[全員への通知]')
    .replace(/https?:\/\/(?:discord(?:app)?\.com)\/channels\/[^\s)]+/gi, '[Discord参照]')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[連絡先]')
    .replace(/@[\p{L}\p{N}_-]+/gu, '[参加者]')
    .replace(/\s+/g, ' ')
    .trim();
  return normalized.length > max ? `${normalized.slice(0, max - 8)}[一部省略]` : normalized;
}
function item(kind: CivicSource['kind'], origin: string, rawText: string, observedAt: number): CivicSource {
  const text = clean(rawText, kind === 'current_law' ? 8000 : 4000);
  const contentHash = sha256(text);
  const id = key(kind, origin, contentHash);
  db.prepare(`INSERT INTO governance_civic_source_origins
    (source_id,guild_id,kind,origin_key,content_hash,observed_at,last_seen_at)
    VALUES(?,?,?,?,?,?,?) ON CONFLICT(source_id) DO UPDATE SET last_seen_at=excluded.last_seen_at`)
    .run(id, origin.split(':', 1)[0], kind, origin, contentHash, observedAt, Date.now());
  return { id, kind, text, observedAt };
}

db.exec(`
 CREATE TABLE IF NOT EXISTS civic_consultation_messages (
   message_id TEXT PRIMARY KEY REFERENCES governance_civic_forum_intakes(thread_id) ON DELETE CASCADE
 );
 CREATE TABLE IF NOT EXISTS civic_consultation_desks (
   guild_id TEXT PRIMARY KEY, forum_id TEXT NOT NULL, thread_id TEXT NOT NULL UNIQUE
 );
 CREATE TABLE IF NOT EXISTS civic_consultation_feedback (
   session_id INTEGER PRIMARY KEY, guild_id TEXT NOT NULL, summary_json TEXT NOT NULL,
   message_id TEXT, created_at INTEGER NOT NULL, posted_at INTEGER
 );
 CREATE INDEX IF NOT EXISTS civic_consultation_feedback_pending
   ON civic_consultation_feedback(guild_id, message_id, created_at);
 CREATE TABLE IF NOT EXISTS governance_civic_forum_intakes (
   thread_id TEXT PRIMARY KEY, guild_id TEXT NOT NULL, author_id TEXT NOT NULL,
   created_at INTEGER NOT NULL, recorded_at INTEGER NOT NULL,
   accepted INTEGER NOT NULL CHECK(accepted IN (0,1)), next_at INTEGER, reviewed_at INTEGER
 );
 CREATE INDEX IF NOT EXISTS civic_forum_intakes_window ON governance_civic_forum_intakes(guild_id,author_id,accepted,created_at);
 CREATE TABLE IF NOT EXISTS governance_civic_reply_versions (
   id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL, thread_id TEXT NOT NULL,
   message_id TEXT NOT NULL, author_id TEXT, created_at INTEGER, event_at INTEGER NOT NULL, observed_at INTEGER NOT NULL,
   kind TEXT NOT NULL CHECK(kind IN ('upsert','delete')), content TEXT,
   UNIQUE(message_id,event_at,kind,content)
 );
 CREATE INDEX IF NOT EXISTS civic_reply_versions_thread ON governance_civic_reply_versions(guild_id,thread_id,message_id,event_at,id);
 CREATE TABLE IF NOT EXISTS governance_civic_source_origins (
   source_id TEXT PRIMARY KEY, guild_id TEXT NOT NULL, kind TEXT NOT NULL,
   origin_key TEXT NOT NULL, content_hash TEXT NOT NULL,
   observed_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL
 );
 CREATE INDEX IF NOT EXISTS civic_source_origins_age ON governance_civic_source_origins(last_seen_at);
 CREATE TABLE IF NOT EXISTS governance_civic_restarts (
   guild_id TEXT PRIMARY KEY, restarted_at INTEGER NOT NULL
 );
`);

/** Record the legal cutover time. Call inside the same transaction as law adoption. */
export function setCivicRestartAt(guildId: string, now: number): number {
  if (!guildId || !Number.isSafeInteger(now) || now < 0) throw new Error('再出発時刻が不正です。');
  db.prepare(`INSERT INTO governance_civic_restarts(guild_id,restarted_at) VALUES(?,?)
    ON CONFLICT(guild_id) DO UPDATE SET restarted_at=excluded.restarted_at`).run(guildId, now);
  return now;
}

/** The previous legal period remains stored, but its conversation is not new input. */
export function getCivicRestartAt(guildId: string): number | null {
  if (!guildId) return null;
  return db.prepare<[string], { restarted_at: number }>(
    'SELECT restarted_at FROM governance_civic_restarts WHERE guild_id=?',
  ).get(guildId)?.restarted_at ?? null;
}

export interface CivicSourceOrigin {
  kind: CivicSource['kind'];
  originKey: string;
  contentHash: string;
  observedAt: number;
}
/** Internal lookup only. The caller must recheck current publication/Discord visibility before displaying an origin. */
export function getCivicSourceOrigin(guildId: string, sourceId: string): CivicSourceOrigin | null {
  const row = db.prepare<
    [string, string],
    { kind: CivicSource['kind']; origin_key: string; content_hash: string; observed_at: number }
  >(`
    SELECT kind,origin_key,content_hash,observed_at FROM governance_civic_source_origins
    WHERE guild_id=? AND source_id=?`).get(guildId, sourceId);
  return row
    ? { kind: row.kind, originKey: row.origin_key, contentHash: row.content_hash, observedAt: row.observed_at }
    : null;
}

export function consultationDesk(guildId: string, forumId: string): string | undefined {
  return db.prepare<[string,string],{thread_id:string}>(
    'SELECT thread_id FROM civic_consultation_desks WHERE guild_id=? AND forum_id=?'
  ).get(guildId,forumId)?.thread_id;
}
export function saveConsultationDesk(guildId: string, forumId: string, threadId: string): void {
  db.prepare('INSERT OR REPLACE INTO civic_consultation_desks(guild_id,forum_id,thread_id) VALUES(?,?,?)')
    .run(guildId,forumId,threadId);
}

export function isConsultationMessage(messageId: string): boolean {
  return Boolean(
    db.prepare<[string], { message_id: string }>(
      'SELECT message_id FROM civic_consultation_messages WHERE message_id=?',
    ).get(messageId),
  );
}

export interface ConsultationFeedbackItem {
  title: string;
  outcome: 'enact' | 'amend' | 'guidance' | 'maintain' | 'observe' | 'retry' | 'duplicate';
  reason: string;
  issueId?: number | null;
  problemId?: number | null;
}

export function queueConsultationFeedback(
  guildId: string,
  sessionId: number,
  items: readonly ConsultationFeedbackItem[],
  now: number,
): void {
  if (!items.length) return;
  db.prepare(`INSERT OR IGNORE INTO civic_consultation_feedback
    (session_id,guild_id,summary_json,created_at) VALUES(?,?,?,?)`)
    .run(sessionId, guildId, JSON.stringify(items), now);
}

export function pendingConsultationFeedback(guildId: string) {
  return db.prepare<[string], { session_id: number; summary_json: string }>(`
    SELECT session_id,summary_json FROM civic_consultation_feedback
    WHERE guild_id=? AND message_id IS NULL ORDER BY created_at LIMIT 5
  `).all(guildId);
}

export function markConsultationFeedbackPosted(sessionId: number, messageId: string, postedAt: number): void {
  db.prepare(`UPDATE civic_consultation_feedback SET message_id=?,posted_at=?
    WHERE session_id=? AND message_id IS NULL`).run(messageId, postedAt, sessionId);
}

export function isSubstantiveConsultationText(text: string): boolean {
  const stripped = text
    .replace(/<@!?\d+>|<@&\d+>|<#\d+>|@(?:everyone|here)/giu, '')
    .replace(/\s+/gu, '');
  return Array.from(stripped).length >= 5;
}

// Discord snowflakes are globally unique. A desk message occupies the same quota
// as a legacy forum starter; edits and deletions never refund an accepted slot.
export function recordConsultation(
  message: Message,
  limit: number,
  now: number,
  options: { allowReply?: boolean } = {},
): CivicForumIntake | null {
  const { guild, member, channel, author } = message;
  const allowReply = options.allowReply === true;
  if (!guild || !member || member.pending || member.id !== author.id || author.bot || author.system ||
    message.webhookId || (!allowReply && message.reference) || !message.content.trim() ||
    (allowReply && !isSubstantiveConsultationText(message.content)) || !channel.isThread() ||
    !channel.parentId || consultationDesk(guild.id,channel.parentId) !== channel.id ||
    message.channelId !== channel.id || !guild.members.me || !visible(guild,channel,guild.members.me) ||
    !channel.permissionsFor(member)?.has(PermissionFlagsBits.ViewChannel) ||
    !channel.permissionsFor(member)?.has(PermissionFlagsBits.ReadMessageHistory) ||
    !governanceActionAllowed(guild.id,author.id,'petition',now)) return null;
  const effectiveLimit = allowReply ? Math.max(limit, 30) : limit;
  return recordCivicForumThread({desk:true,guildId:guild.id,threadId:message.id,authorId:author.id,
    createdAt:message.createdTimestamp,now,limit:effectiveLimit});
}

export interface CivicForumIntake {
  accepted: boolean;
  nextAt: number | null;
}
function recordedIntake(
  guildId: string,
  threadId: string,
): { author_id: string; accepted: number; next_at: number | null } | null {
  return db.prepare<[string, string], { author_id: string; accepted: number; next_at: number | null }>(`
    SELECT author_id,accepted,next_at FROM governance_civic_forum_intakes
    WHERE guild_id=? AND thread_id=?`).get(guildId, threadId) ?? null;
}

function linkedOfficialThread(guildId: string, threadId: string): boolean {
  const proposal = db.prepare<[string, string], { id: number }>(`
    SELECT id FROM governance_proposals WHERE guild_id=? AND forum_thread_id=? LIMIT 1`).get(guildId, threadId);
  const court = db.prepare<[string, string], { id: number }>(`
    SELECT id FROM governance_cases WHERE guild_id=? AND public_thread_id=? LIMIT 1`).get(guildId, threadId);
  return Boolean(proposal || court);
}
export function markCivicForumThreadReviewed(guildId: string, threadId: string, reviewedAt: number): boolean {
  if (!Number.isSafeInteger(reviewedAt) || reviewedAt < 0) throw new Error('議会審査時刻が不正です。');
  return db.prepare(`UPDATE governance_civic_forum_intakes SET reviewed_at=?
    WHERE guild_id=? AND thread_id=? AND accepted=1 AND (reviewed_at IS NULL OR reviewed_at<?)`)
    .run(reviewedAt, guildId, threadId, reviewedAt).changes > 0;
}
export function recordCivicForumThread(input: {
  desk?: boolean;
  allowPreRestart?: boolean;
  guildId: string;
  threadId: string;
  authorId: string;
  createdAt: number;
  now: number;
  limit: number;
}): CivicForumIntake {
  return db.transaction(() => {
    const { guildId, threadId, authorId, createdAt, now, limit } = input;
    if (
      !guildId || !threadId || !authorId || !Number.isSafeInteger(createdAt) || createdAt <= 0 ||
      now < createdAt || !Number.isSafeInteger(now) || !Number.isSafeInteger(limit) || limit < 1
    ) {
      throw new Error('議会受付の入力が不正です。');
    }
    const restartAt = getCivicRestartAt(guildId) ?? 0;
    const allowPreRestartDesk = input.desk === true && input.allowPreRestart === true;
    if (!allowPreRestartDesk && createdAt < restartAt) return { accepted: false, nextAt: null };
    const prior = db.prepare<
      [string],
      { guild_id: string; author_id: string; accepted: number; next_at: number | null }
    >(
      'SELECT guild_id,author_id,accepted,next_at FROM governance_civic_forum_intakes WHERE thread_id=?',
    ).get(threadId);
    if (prior) {
      if (prior.guild_id !== guildId || (prior.author_id && prior.author_id !== authorId)) {
        throw new Error('議会受付の識別子が競合しています。');
      }
      return { accepted: prior.accepted === 1, nextAt: prior.next_at };
    }
    if (linkedOfficialThread(guildId, threadId)) return { accepted: false, nextAt: null };
    const nearby = db.prepare<[string, string, number, number, string, string, number, number], { created_at: number }>(`
      SELECT created_at FROM governance_civic_forum_intakes WHERE guild_id=? AND author_id=? AND accepted=1
      AND created_at>? AND created_at<?
      UNION ALL
      SELECT created_at FROM governance_proposals WHERE guild_id=? AND proposer_id=?
      AND source LIKE 'member_rule_alignment:%' AND created_at>? AND created_at<?
      ORDER BY created_at`).all(
      guildId,
      authorId,
      createdAt - DAY,
      createdAt + DAY,
      guildId, authorId, createdAt - DAY, createdAt + DAY,
    );
    const currentPeriod = nearby.filter((row) => row.created_at >= restartAt);
    const earlier = currentPeriod.filter((row) => row.created_at <= createdAt);
    const future = currentPeriod.filter((row) => row.created_at > createdAt);
    const wouldOverflowFuture = future.some(({ created_at: boundary }) =>
      currentPeriod.filter((row) => row.created_at > boundary - DAY && row.created_at <= boundary).length >= limit
    );
    const accepted = earlier.length < limit && !wouldOverflowFuture;
    const nextAt = accepted
      ? null
      : earlier.length >= limit
      ? earlier[earlier.length - limit]!.created_at + DAY
      : null;
    db.prepare(`INSERT INTO governance_civic_forum_intakes
      (thread_id,guild_id,author_id,created_at,recorded_at,accepted,next_at)
      VALUES(?,?,?,?,?,?,?)`).run(threadId, guildId, authorId, createdAt, now, accepted ? 1 : 0, nextAt);
    if (input.desk) db.prepare('INSERT INTO civic_consultation_messages(message_id) VALUES(?)').run(threadId);
    return { accepted, nextAt };
  })();
}

/** Call from messageCreate and messageUpdate for human replies in the parliament forum. */
export function recordCivicForumReply(message: Message | PartialMessage, observedAt = Date.now()): void {
  if (
    !message.guildId || !message.channelId || !message.id || !message.author || message.author.bot ||
    message.author.system || message.webhookId
  ) return;
  const proposal = getProposalByForumThread(message.channelId);
  const issue = proposal ? getCivicIssue(proposal.id) : null;
  if (
    !issue || issue.guild_id !== message.guildId || issue.thread_id !== message.channelId ||
    issue.opened_at === null || issue.opinion_until === null ||
    issue.opened_at < (getCivicRestartAt(message.guildId) ?? 0) ||
    issue.opinions_json !== null || issue.ended_at !== null
  ) return;
  const createdAt = message.createdTimestamp ?? db.prepare<[string, string, string], { created_at: number }>(`
    SELECT created_at FROM governance_civic_reply_versions WHERE guild_id=? AND thread_id=? AND message_id=?
      AND created_at IS NOT NULL ORDER BY id LIMIT 1`).get(message.guildId, message.channelId, message.id)
    ?.created_at;
  if (!Number.isSafeInteger(createdAt) || createdAt! < issue.opened_at || createdAt! >= issue.opinion_until) {
    return;
  }
  const eventAt = message.editedTimestamp ?? message.createdTimestamp;
  if (!Number.isSafeInteger(eventAt) || !Number.isSafeInteger(observedAt) || typeof message.content !== 'string') {
    return;
  }
  db.prepare(`INSERT OR IGNORE INTO governance_civic_reply_versions
    (guild_id,thread_id,message_id,author_id,created_at,event_at,observed_at,kind,content)
    VALUES(?,?,?,?,?,?,?,'upsert',?)`).run(
    message.guildId,
    message.channelId,
    message.id,
    message.author.id,
    createdAt,
    eventAt,
    observedAt,
    message.content.slice(0, 4000),
  );
}
export function removeCivicForumReply(
  input: { guildId: string; threadId: string; messageId: string; deletedAt: number },
): void {
  const { guildId, threadId, messageId, deletedAt } = input;
  if (!guildId || !threadId || !messageId || !Number.isSafeInteger(deletedAt)) return;
  const proposal = getProposalByForumThread(threadId);
  const issue = proposal ? getCivicIssue(proposal.id) : null;
  if (
    !issue || issue.guild_id !== guildId || issue.thread_id !== threadId ||
    issue.opened_at === null || issue.opinion_until === null ||
    issue.opinions_json !== null || issue.ended_at !== null
  ) return;
  // A bulk delete and the individual Discord event may describe the same removal.
  // NULL in an SQLite UNIQUE key does not suppress duplicate tombstones.
  db.prepare(`INSERT INTO governance_civic_reply_versions
    (guild_id,thread_id,message_id,author_id,event_at,observed_at,kind,content)
    SELECT @guild,@thread,@message,NULL,@deleted,@deleted,'delete',NULL
    WHERE EXISTS (SELECT 1 FROM governance_civic_reply_versions
      WHERE guild_id=@guild AND thread_id=@thread AND message_id=@message AND kind='upsert'
        AND created_at>=@opened AND created_at<@cutoff)
      AND NOT EXISTS (SELECT 1 FROM governance_civic_reply_versions
        WHERE guild_id=@guild AND thread_id=@thread AND message_id=@message AND kind='delete')`)
    .run({
      guild: guildId,
      thread: threadId,
      message: messageId,
      deleted: deletedAt,
      opened: issue.opened_at,
      cutoff: issue.opinion_until,
    });
}

type VisibleChannel = { permissionsFor: (who: any) => { has: (permission: bigint) => boolean } | null };
function visible(guild: Guild, channel: VisibleChannel, bot: any): boolean {
  return Boolean(
    channel.permissionsFor(guild.roles.everyone)?.has(PermissionFlagsBits.ViewChannel) &&
      channel.permissionsFor(guild.roles.everyone)?.has(PermissionFlagsBits.ReadMessageHistory) &&
      channel.permissionsFor(bot)?.has(PermissionFlagsBits.ViewChannel) &&
      channel.permissionsFor(bot)?.has(PermissionFlagsBits.ReadMessageHistory),
  );
}
/** React to Discord changes even if the original permissions have returned by the next scheduler run. */
export function observeCivicDiscussionAccess(channel: GuildBasedChannel, now: number): void {
  const thread = channel.isThread();
  if (!thread && channel.type !== ChannelType.GuildForum) return;
  const guild = channel.guild;
  const forumId = getGovernanceGuild(guild.id)?.parliament_forum_id;
  if (!forumId || (thread ? channel.parentId !== forumId : channel.id !== forumId)) return;
  const perms = channel.permissionsFor(guild.roles.everyone);
  if (
    (thread && (channel.locked || channel.archived)) ||
    !perms?.has(PermissionFlagsBits.ViewChannel) || !perms.has(PermissionFlagsBits.ReadMessageHistory) ||
    !perms.has(PermissionFlagsBits.SendMessagesInThreads)
  ) {
    interruptCivicDiscussion(guild.id, thread ? channel.id : null, now);
  }
}

async function threads(guild: Guild, id: string, bot: any) {
  if (!id) return [];
  const forum = await guild.channels.fetch(id, { force: true, cache: false });
  if (!forum || forum.type !== ChannelType.GuildForum || !visible(guild, forum, bot)) return [];
  const active = await forum.threads.fetchActive(false);
  const allArchived = [];
  let before: Date | undefined;
  for (let pageNumber = 0; pageNumber < 5; pageNumber++) {
    const page = await forum.threads.fetchArchived(
      { type: 'public', limit: 100, ...(before ? { before } : {}) },
      false,
    );
    allArchived.push(...page.threads.values());
    if (!page.hasMore || page.threads.size === 0) break;
    const oldest = Math.min(...[...page.threads.values()].map((t) => t.archiveTimestamp ?? Infinity));
    if (!Number.isFinite(oldest) || (before && oldest >= before.getTime())) break;
    before = new Date(oldest);
  }
  return [...new Map([...active.threads.values(), ...allArchived].map((t) => [t.id, t])).values()]
    .filter((t) => visible(guild, t, bot));
}

export async function collectCivicSources(
  input: {
    guild: Guild;
    governance: GovernanceGuild;
    constitution: Constitution;
    policy: CivicPolicy;
    now: number;
  },
): Promise<CivicSource[]> {
  const { guild, governance, policy, now } = input;
  if (guild.id !== governance.guild_id || !Number.isSafeInteger(now) || policy.recentDays < 1) {
    throw new Error('議会調査の入力が不正です。');
  }
  const bot = await guild.members.fetchMe({ force: true, cache: false });
  const out: CivicSource[] = [];
  const restartAt = getCivicRestartAt(guild.id) ?? 0;
  const since = Math.max(now - policy.recentDays * DAY, restartAt);
  const allChannels = await guild.channels.fetch(undefined, { cache: false });
  const publicChannels = new Map<string, GuildBasedChannel>();
  for (const channel of allChannels.values()) {
    if (
      !channel || !channel.isTextBased() || channel.isDMBased() || channel.isThread() ||
      channel.id === governance.records_channel_id || channel.id === governance.procedure_channel_id || channel.id === governance.court_chat_channel_id ||
      (governance.category_id && channel.parentId === governance.category_id) ||
      !('permissionsFor' in channel) || !visible(guild, channel, bot) || !('messages' in channel)
    ) continue;
    publicChannels.set(channel.id, channel);
  }
  const ids = [...publicChannels.keys()];
  const candidates = ids.length
    ? db.prepare<unknown[], { message_id: string; channel_id: string }>(`
    WITH ranked AS (
      SELECT message_id,channel_id,created_at,
        CAST((? - created_at) / ? AS INTEGER) AS day_bucket,
        ROW_NUMBER() OVER (PARTITION BY channel_id,CAST((? - created_at) / ? AS INTEGER)
          ORDER BY created_at DESC,message_id DESC) AS slot
      FROM governance_activity
      WHERE guild_id=? AND created_at>=? AND created_at<=?
        AND channel_id IN (${ids.map(() => '?').join(',')}) AND content<>''
    )
    SELECT message_id,channel_id FROM ranked WHERE slot<=3
    ORDER BY day_bucket,channel_id,slot`).all(now, DAY, now, DAY, guild.id, since, now, ...ids)
    : [];
  const rows = spreadAcrossDays(candidates, 180, now);
  for (const row of rows) {
    const channel = publicChannels.get(row.channel_id);
    if (!channel || !channel.isTextBased() || !('messages' in channel)) continue;
    let message: Message | null;
    try {
      message = await channel.messages.fetch({ message: row.message_id, force: true, cache: false });
    } catch (error) {
      // A deleted message is no longer public evidence. Other fetch failures block the review.
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 10008) continue;
      throw error;
    }
    if (!message || message.author.bot || message.author.system || message.webhookId || !message.content.trim()) {
      continue;
    }
    out.push(
      item(
        'public_message',
        `${guild.id}:${channel.id}:${message.id}`,
        `公開ログからの日別・チャンネル別抜粋。投稿頻度や問題の不存在は判断できません。 ${message.content}`,
        message.editedTimestamp ?? message.createdTimestamp,
      ),
    );
  }
  // Indexed activity may only shortlist a burst. Count it as evidence after each
  // exact message has been fetched again from the currently public channel.
  const duplicateChannelIds = [...publicChannels.values()]
    .filter((channel) => channel.type === ChannelType.GuildText)
    .map((channel) => channel.id);
  const duplicateCandidates = duplicateChannelIds.length
    ? db.prepare<unknown[], {
      channel_id: string;
      user_id: string;
      content: string;
      created_at: number;
      day_bucket: number;
    }>(`
      WITH marked AS (
        SELECT channel_id,user_id,content,created_at,
          CAST(created_at / ? AS INTEGER) AS day_bucket,
          COUNT(*) OVER (
            PARTITION BY channel_id,user_id,content,CAST(created_at / ? AS INTEGER)
            ORDER BY created_at RANGE BETWEEN CURRENT ROW AND 15000 FOLLOWING
          ) AS burst_size
        FROM governance_activity
        WHERE guild_id=? AND created_at>=? AND created_at<=?
          AND channel_id IN (${duplicateChannelIds.map(() => '?').join(',')})
          AND length(content)>=8
      ), qualifying AS (
        SELECT channel_id,user_id,content,created_at,day_bucket
        FROM marked WHERE burst_size>=6
      ), ranked AS (
        SELECT channel_id,user_id,content,created_at,day_bucket,
          ROW_NUMBER() OVER (
            PARTITION BY channel_id,user_id,content,day_bucket ORDER BY created_at
          ) AS example_number
        FROM qualifying
      )
      SELECT channel_id,user_id,content,created_at,day_bucket
      FROM ranked WHERE example_number=1
      ORDER BY created_at DESC LIMIT 60
    `).all(DAY, DAY, guild.id, since, now, ...duplicateChannelIds)
    : [];
  const verifiedFloods = new Map<number, { count: number; observedAt: number }>();
  for (const candidate of duplicateCandidates) {
    const examples = db.prepare<unknown[], { message_id: string; created_at: number }>(`
      SELECT message_id,created_at FROM governance_activity
      WHERE guild_id=? AND channel_id=? AND user_id=? AND content=?
        AND created_at>=? AND created_at<=?
        AND CAST(created_at / ? AS INTEGER)=?
      ORDER BY created_at,message_id LIMIT 8
    `).all(
      guild.id,
      candidate.channel_id,
      candidate.user_id,
      candidate.content,
      candidate.created_at,
      candidate.created_at + 15_000,
      DAY,
      candidate.day_bucket,
    );
    const channel = publicChannels.get(candidate.channel_id);
    if (!channel || !channel.isTextBased() || !('messages' in channel)) continue;
    let verified = 0;
    let observedAt = 0;
    for (const example of examples) {
      let message: Message | null;
      try {
        message = await channel.messages.fetch({ message: example.message_id, force: true, cache: false });
      } catch (error) {
        if (typeof error === 'object' && error !== null && 'code' in error && error.code === 10008) continue;
        throw error;
      }
      if (
        !message || message.guildId !== guild.id || message.channelId !== channel.id ||
        message.id !== example.message_id || message.author.id !== candidate.user_id ||
        message.author.bot || message.author.system || message.webhookId || message.type !== MessageType.Default ||
        channel.type !== ChannelType.GuildText ||
        message.createdTimestamp !== example.created_at || message.createdTimestamp < candidate.created_at ||
        message.createdTimestamp > candidate.created_at + 15_000 ||
        Math.floor(message.createdTimestamp / DAY) !== candidate.day_bucket ||
        message.editedTimestamp !== null || message.content !== candidate.content ||
        Array.from(message.content.replace(/\s/gu, '')).length < 8 || /^\s*[>!\/]|@|通報/mu.test(message.content) ||
        /<[@#][!&]?\d+>|@(?:everyone|here)/iu.test(message.content) ||
        message.mentions.everyone || message.mentions.users.size > 0 ||
        message.mentions.roles.size > 0 || message.mentions.channels.size > 0 ||
        message.attachments.size > 0 || message.stickers.size > 0 || message.reference !== null ||
        message.pinned || Boolean(message.poll)
      ) continue;
      verified++;
      observedAt = Math.max(observedAt, message.createdTimestamp);
    }
    if (verified < 6) continue;
    const existing = verifiedFloods.get(candidate.day_bucket);
    verifiedFloods.set(candidate.day_bucket, {
      count: (existing?.count ?? 0) + 1,
      observedAt: Math.max(existing?.observedAt ?? 0, observedAt),
    });
  }
  for (const [dayBucket, aggregate] of verifiedFloods) {
    const day = new Date(dayBucket * DAY).toISOString().slice(0, 10);
    out.push(item(
      'public_message',
      `${guild.id}:duplicate-flood:${day}`,
      `${day}（UTC）の公開チャンネルで同一作者による同一のプレーンテキストが15秒以内に6件以上あることを、最大60候補から再確認した匿名の日次集計です。確認できた例は${aggregate.count}件です。投稿意図、賛否、支持、組織的活動は推定しません。`,
      aggregate.observedAt,
    ));
  }
  const autonomous = isAutonomousLoop(input.constitution);
  const parliament = await threads(guild, governance.parliament_forum_id, bot);
  const deskId = consultationDesk(guild.id,governance.parliament_forum_id);
  const feedback = new Map(db.prepare<[string,number,number],{thread_id:string; opinion_until:number; title:string}>(`
    SELECT thread_id,opinion_until,json_extract(issue_json,'$.title') AS title FROM governance_civic_issues
    WHERE guild_id=? AND proposal_id IS NULL AND thread_id IS NOT NULL AND created_at>=? AND opinion_until>?
      AND conclusion IN ('guidance','maintain') ORDER BY id DESC`).all(guild.id,restartAt,since).map(row=>[row.thread_id,row]));
  const acceptedNotes: CivicSource[] = [];
  for (const desk of parliament) {
    const topic = feedback.get(desk.id);
    if ((!topic && desk.id!==deskId) || desk.parentId!==governance.parliament_forum_id || desk.ownerId!==bot.id) continue;
    const deskWindowSince = !topic && autonomous && desk.id === deskId
      ? Math.min(since, now - policy.recentDays * DAY)
      : since;
    const deskLimit = !topic && autonomous && desk.id === deskId
      ? Math.max(policy.proposalsPerDay, 30)
      : policy.proposalsPerDay;
    // Re-read public messages so edits are reflected and deleted text is never revived.
    let before: string | undefined;
    const notes: Message[] = [];
    for (let page = 0; page < 5; page++) {
      const batch = await desk.messages.fetch({limit:100,cache:false,...(before ? {before} : {})});
      const rows = [...batch.values()];
      notes.push(...rows.filter(m => m.createdTimestamp >= deskWindowSince && m.createdTimestamp <= now && m.id !== desk.id));
      if (rows.length < 100 || rows.some(m => m.createdTimestamp < deskWindowSince)) break;
      before = rows.at(-1)?.id;
      if (!before) break;
    }
    for (const m of notes.sort((a,b) => a.createdTimestamp-b.createdTimestamp)) {
      if (m.channelId !== desk.id || m.guildId !== guild.id || m.author.bot || m.author.system ||
        m.webhookId || (!topic && !autonomous && m.reference) || !m.content.trim() ||
        (!topic && autonomous && !isSubstantiveConsultationText(m.content)) ||
        (topic && Math.max(m.createdTimestamp,m.editedTimestamp ?? 0)>=topic.opinion_until) ||
        (governance.judiciary_role_id && m.content.includes('<@&' + governance.judiciary_role_id + '>'))) continue;
      let intake = recordedIntake(guild.id,m.id);
      if (autonomous && !topic && intake && !intake.accepted && intake.author_id === m.author.id) {
        const recentAccepted = db.prepare<[string, string, number, number], { count: number }>(`
          SELECT count(*) AS count FROM governance_civic_forum_intakes
          WHERE guild_id=? AND author_id=? AND accepted=1 AND recorded_at>? AND recorded_at<=?
        `).get(guild.id, m.author.id, now - DAY, now)!.count;
        if (recentAccepted < deskLimit && governanceActionAllowed(guild.id, m.author.id, 'petition', now)) {
          db.prepare('UPDATE governance_civic_forum_intakes SET accepted=1, next_at=NULL, recorded_at=? WHERE guild_id=? AND thread_id=?')
            .run(now, guild.id, m.id);
          db.prepare('INSERT OR IGNORE INTO civic_consultation_messages(message_id) VALUES(?)').run(m.id);
          intake = recordedIntake(guild.id, m.id);
        }
      }
      if (!intake) {
        const member = await guild.members.fetch({user:m.author.id,force:true,cache:false}).catch((e:unknown)=>{
          if ((e as {code?: number})?.code === 10007) return null;
          throw e;
        });
        if (!member || member.id !== m.author.id || member.pending || member.user.bot || member.user.system ||
          !desk.permissionsFor(member)?.has(PermissionFlagsBits.ViewChannel) ||
          !desk.permissionsFor(member)?.has(PermissionFlagsBits.ReadMessageHistory) ||
          !governanceActionAllowed(guild.id,member.id,'petition',now)) continue;
        if (topic) {
          acceptedNotes.push(item('forum_issue',guild.id+':'+m.id,'議論「'+clean(topic.title,100)+'」への返信: '+clean(m.content,1000),m.editedTimestamp ?? m.createdTimestamp));
          continue;
        }
        recordCivicForumThread({desk:true,allowPreRestart:autonomous,guildId:guild.id,threadId:m.id,authorId:member.id,createdAt:m.createdTimestamp,now,limit:deskLimit});
        intake = recordedIntake(guild.id,m.id);
      }
      if (intake?.accepted && intake.author_id === m.author.id) {
        let replyParentText = '';
        if (!topic && autonomous && m.reference?.messageId && m.reference.messageId !== desk.id) {
          const parentMsg = await desk.messages.fetch({ message: m.reference.messageId, force: true, cache: false }).catch(() => null);
          if (parentMsg && !parentMsg.author.bot && !parentMsg.webhookId && parentMsg.content.trim()) {
            replyParentText = `（対象投稿: ${clean(parentMsg.content, 500)}）`;
          }
        }
        acceptedNotes.push(item('forum_issue',guild.id+':'+m.id,(topic ? '議論「'+clean(topic.title,100)+'」への返信: ' : `議会への相談${replyParentText}: `)+clean(m.content,1000),m.editedTimestamp ?? m.createdTimestamp));
      }
    }
  }
  out.push(...spreadAcrossDays(acceptedNotes, 100, now));
  const known = new Set(parliament.map((thread) => thread.id));
  const acceptedThreads = db.prepare<[string, number, number], { thread_id: string }>(`
    SELECT thread_id FROM governance_civic_forum_intakes
    WHERE guild_id=? AND accepted=1 AND created_at>=? AND recorded_at>=? AND thread_id NOT IN
      (SELECT message_id FROM civic_consultation_messages) ORDER BY created_at DESC LIMIT 200`).all(guild.id,restartAt,restartAt);
  for (const { thread_id } of acceptedThreads) {
    if (known.has(thread_id)) continue;
    const channel = await guild.channels.fetch(thread_id, { force: true, cache: false }).catch((error) => {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 10003) return null;
      throw error;
    });
    if (
      channel?.isThread() && channel.parentId === governance.parliament_forum_id && visible(guild, channel, bot)
    ) {
      parliament.push(channel);
      known.add(thread_id);
    }
  }
  const recentTopics = parliament.filter((thread) => thread.id !== deskId && (thread.createdTimestamp ?? 0) >= since)
    .sort((a, b) => (a.createdTimestamp ?? 0) - (b.createdTimestamp ?? 0));
  const olderAcceptedTopics = parliament.filter((thread) =>
    (thread.createdTimestamp ?? 0) < since &&
    (thread.createdTimestamp ?? 0) >= restartAt &&
    recordedIntake(guild.id, thread.id)?.accepted === 1
  )
    .sort((a, b) => (a.createdTimestamp ?? 0) - (b.createdTimestamp ?? 0));
  const selectedTopics = [
    ...spreadAcrossDays(recentTopics, Math.max(0, 100 - out.filter(s => s.kind === 'forum_issue').length), now),
    ...spreadAcrossDays(olderAcceptedTopics, 100, now),
  ];
  for (const thread of selectedTopics) {
    const createdAt = thread.createdTimestamp;
    if (thread.id === deskId || feedback.has(thread.id) || !createdAt || createdAt > now || linkedOfficialThread(guild.id, thread.id)) continue;
    const intake = recordedIntake(guild.id, thread.id);
    if (createdAt < since && !intake?.accepted) continue;
    let starter: Message | null;
    try {
      starter = await thread.fetchStarterMessage({ force: true, cache: false });
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 10008) starter = null;
      else throw error;
    }
    if (starter && (starter.author.bot || starter.author.system || starter.webhookId)) continue;
    if (intake) {
      if (!intake.accepted || (starter && intake.author_id && starter.author.id !== intake.author_id)) continue;
    } else {
      if (!starter || !starter.content.trim()) continue;
      let member;
      try {
        member = await guild.members.fetch({ user: starter.author.id, force: true, cache: false });
      } catch (error) {
        if (typeof error === 'object' && error !== null && 'code' in error && error.code === 10007) member = null;
        else throw error;
      }
      if (
        !member || member.user.bot || !thread.permissionsFor(member)?.has(PermissionFlagsBits.ViewChannel) ||
        !thread.permissionsFor(member)?.has(PermissionFlagsBits.ReadMessageHistory) ||
        !governanceActionAllowed(guild.id, starter.author.id, 'petition', now)
      ) continue;
      if (
        !recordCivicForumThread({
          guildId: guild.id,
          threadId: thread.id,
          authorId: starter.author.id,
          createdAt,
          now,
          limit: policy.proposalsPerDay,
        }).accepted
      ) continue;
    }
    const recent = await thread.messages.fetch({ limit: 100, cache: false });
    const conversationById = new Map([...recent.values()].map((message) => [message.id, message]));
    const historical = db.prepare<[number, number, string, string, number], { message_id: string }>(`
      WITH ranked AS (
        SELECT message_id,
          ROW_NUMBER() OVER (PARTITION BY CAST((? - created_at) / ? AS INTEGER)
            ORDER BY created_at DESC,message_id DESC) AS slot
        FROM governance_activity
        WHERE guild_id=? AND channel_id=? AND created_at>=?
      ) SELECT message_id FROM ranked WHERE slot<=2 LIMIT 28`).all(now, DAY, guild.id, thread.id, since);
    for (const row of historical) {
      if (conversationById.has(row.message_id)) continue;
      try {
        const message = await thread.messages.fetch({ message: row.message_id, force: true, cache: false });
        if (message) conversationById.set(message.id, message);
      } catch (error) {
        if (typeof error === 'object' && error !== null && 'code' in error && error.code === 10008) continue;
        throw error;
      }
    }
    const recentlyVisible = (m: Message) => {
      const at = m.editedTimestamp ?? m.createdTimestamp;
      return Number.isSafeInteger(at) && at >= since && at <= now;
    };
    const seenText = new Set<string>();
    const conversation = [...conversationById.values()]
      .filter((m) =>
        m.id !== thread.id && m.id !== starter?.id && !m.author.bot && !m.author.system && !m.webhookId &&
        recentlyVisible(m) && m.content.trim()
      )
      .sort((a, b) => a.createdTimestamp - b.createdTimestamp)
      .filter((m) => {
        const text = clean(m.content, 250);
        if (seenText.has(text)) return false;
        seenText.add(text);
        return true;
      });
    const excerpts = conversation.length <= 24
      ? conversation
      : Array.from({ length: 24 }, (_, i) => conversation[Math.floor(i * (conversation.length - 1) / 23)]!);
    const recentStarter = starter && recentlyVisible(starter) && starter.content.trim() ? starter : null;
    if (!recentStarter && excerpts.length === 0) continue;
    const lines = [
      '公開会話の抜粋です。全発言・賛否・問題の頻度を示しません。',
      `話題: ${clean(thread.name, 120)}`,
      ...(recentStarter ? [`最初の投稿: ${clean(recentStarter.content, 600)}`] : []),
      ...excerpts.map((m) => `返信: ${clean(m.content, 120)}`),
    ];
    const observedAt = Math.max(
      recentStarter ? (recentStarter.editedTimestamp ?? recentStarter.createdTimestamp) : 0,
      ...excerpts.map((m) => m.editedTimestamp ?? m.createdTimestamp),
    );
    out.push(item('forum_issue', `${guild.id}:${thread.id}`, lines.join('\n'), observedAt));
  }
  const court = await threads(guild, governance.court_forum_id, bot);
  // Legacy statute publications may point into the parliament forum when no statute forum exists.
  // readGovernanceHistory still requires an actual matching publication before exposing a law.
  const statute = governance.statute_forum_id
    ? await threads(guild, governance.statute_forum_id, bot)
    : parliament;
  const options = {
    visibleThreadIds: [...parliament, ...court].map((t) => t.id),
    visibleStatuteThreadIds: statute.map((t) => t.id),
  };
  for (const row of readGovernanceHistory(guild.id, { kind: 'deliberations', limit: 10 }, options).items) {
    if (Number(row.createdAt ?? now) < restartAt) continue;
    out.push(
      item(
        'prior_deliberation',
        `${guild.id}:${row.id}`,
        JSON.stringify({
          title: row.title,
          summary: row.summary,
          status: row.status,
          deliberations: row.deliberations,
        }),
        Number(row.createdAt ?? now),
      ),
    );
  }
  for (const row of readGovernanceHistory(guild.id, { kind: 'precedents', limit: 10 }, options).items) {
    if (Number(row.createdAt ?? now) < restartAt) continue;
    const { sourceThreadId: _sourceThreadId, ...publicRecord } = row;
    out.push(
      item('precedent', `${guild.id}:${row.id}`, JSON.stringify(publicRecord), Number(row.createdAt ?? now)),
    );
  }
  const activePublicLaws: Record<string, unknown>[] = [];
  let beforeId: number | undefined;
  for (let pageNumber = 0; pageNumber < 20 && activePublicLaws.length < 20; pageNumber++) {
    const page = readGovernanceHistory(guild.id, {
      kind: 'laws',
      at: now,
      limit: 20,
      ...(beforeId ? { beforeId } : {}),
    }, options);
    activePublicLaws.push(
      ...page.items.filter((row) => row.statusNow === 'active').slice(0, 20 - activePublicLaws.length),
    );
    if (page.nextBeforeId === null) break;
    beforeId = page.nextBeforeId;
  }
  for (const row of activePublicLaws) {
    const detail =
      readGovernanceHistory(guild.id, { kind: 'laws', id: Number(row.id), limit: 1 }, options).items[0];
    if (!detail || typeof detail.text !== 'string') throw new Error('公開法律の本文を検証できません。');
    out.push(
      item(
        'current_law',
        `${guild.id}:${row.id}:${row.contentHash}`,
        `公開現行法から最大20件の抜粋。資料に無い法律の不存在は判断できません。 ${row.code} ${row.title}\n${detail.text}`,
        Number(row.effectiveAt ?? now),
      ),
    );
  }
  for (const signal of patrolSignals(guild.id, since, now)) {
    const subject = signal.kind === 'link' ? '同じリンク' : '同一の本文';
    out.push(item('public_message', guild.id + ':patrol:' + signal.day + ':' + signal.kind,
      new Date(signal.last_seen).toISOString().slice(0,10) + '（UTC）の公開投稿で、同じ投稿者が一つのチャンネルに30秒以内に' +
      subject + 'を5回以上投稿した例を再確認。個人を記録しない日別の検知であり、違反や被害の認定ではありません。' +
      '既存の対応、正当な反復、実害、無通報での審査が必要かを比較してください。', signal.last_seen));
  }
  if (input.constitution.rules?.$schema === 'sakana.legal-system/v2' &&
      input.constitution.rules.parliament.standingReview) {
    const signals = await collectCivicSignals(guild, governance, now, restartAt, {bot,threads:court});
    out.push(...signals.slice(0, Math.max(0,500-out.length)));
  }
  const repeated = new Set<string>();
  const distinct = out.filter((entry) => {
    if (entry.kind !== 'public_message' && entry.kind !== 'forum_issue') return true;
    const signature = `${entry.kind}:${sha256(entry.text)}`;
    if (repeated.has(signature)) return false;
    repeated.add(signature);
    return true;
  });
  if (distinct.length > 500) throw new Error('議会調査の資料数が検証上限を超えました。');
  return distinct;
}

interface Version {
  message_id: string;
  author_id: string | null;
  created_at: number | null;
  event_at: number;
  kind: 'upsert' | 'delete';
  content: string | null;
}
export async function collectCivicDiscussion(
  input: {
    guild: Guild;
    governance: GovernanceGuild;
    threadId: string;
    openedAt: number;
    cutoff: number;
    now: number;
  },
): Promise<CivicSource[]> {
  const { guild, governance, threadId, openedAt, cutoff, now } = input;
  if (
    guild.id !== governance.guild_id || !threadId || !Number.isSafeInteger(openedAt) ||
    !Number.isSafeInteger(cutoff) ||
    !Number.isSafeInteger(now) || openedAt > cutoff || cutoff > now
  ) throw new Error('意見集計の入力が不正です。');
  const proposal = getProposalByForumThread(threadId);
  const issue = proposal ? getCivicIssue(proposal.id) : null;
  if (
    !issue || issue.guild_id !== guild.id || issue.thread_id !== threadId || issue.opened_at !== openedAt ||
    issue.opinion_until !== cutoff || openedAt < (getCivicRestartAt(guild.id) ?? 0) ||
    issue.opinions_json !== null || issue.ended_at !== null
  ) {
    throw new Error('開設済みの議会事案と意見期限を確認できません。');
  }
  const bot = await guild.members.fetchMe({ force: true, cache: false });
  const thread = await guild.channels.fetch(threadId, { force: true, cache: false });
  if (
    !thread || !thread.isThread() || thread.parentId !== governance.parliament_forum_id ||
    !visible(guild, thread, bot)
  ) {
    throw new Error('議会スレッドを公開状態で読み取れません。');
  }
  if (
    thread.locked || thread.archived ||
    !thread.permissionsFor(guild.roles.everyone)?.has(PermissionFlagsBits.SendMessagesInThreads)
  ) {
    // Catch a missed gateway event before accepting zero replies at the deadline.
    interruptCivicDiscussion(guild.id, threadId, cutoff);
    throw new Error('議会の返信機会を確認できません。');
  }
  const live = new Map<
    string,
    Pick<Message, 'id' | 'author' | 'webhookId' | 'createdTimestamp' | 'editedTimestamp' | 'content'>
  >();
  let before: string | undefined;
  const cursors = new Set<string>();
  while (true) {
    const page = await thread.messages.fetch({ limit: 100, cache: false, ...(before ? { before } : {}) });
    if (!page.size) break;
    const messages = [...page.values()].sort((a, b) => b.createdTimestamp - a.createdTimestamp);
    for (const m of messages) {
      if (m.createdTimestamp < openedAt || m.createdTimestamp >= cutoff) continue;
      const { id, author, webhookId, createdTimestamp, editedTimestamp, content } = m;
      live.set(id, { id, author, webhookId, createdTimestamp, editedTimestamp, content });
    }
    before = messages.at(-1)!.id;
    if (messages.at(-1)!.createdTimestamp < openedAt || page.size < 100) break;
    if (cursors.has(before)) throw new Error('議論の続きのページを取得できません。');
    cursors.add(before);
  }
  const versions = db.prepare<[string, string, number], Version>(`
    SELECT message_id,author_id,created_at,event_at,kind,content FROM governance_civic_reply_versions
    WHERE guild_id=? AND thread_id=? AND event_at<=? ORDER BY event_at,id`).all(guild.id, threadId, now);
  const byId = new Map<string, Version[]>();
  for (const v of versions) {
    const list = byId.get(v.message_id) ?? [];
    list.push(v);
    byId.set(v.message_id, list);
  }
  const out: CivicSource[] = [];
  for (const id of new Set([...live.keys(), ...byId.keys()])) {
    const m = live.get(id),
      history = byId.get(id) ?? [],
      at = history.filter((v) => v.event_at < cutoff).at(-1),
      latest = history.at(-1);
    const createdAt = m?.createdTimestamp ?? history.find((v) => v.created_at !== null)?.created_at;
    if (createdAt === undefined || createdAt === null || createdAt < openedAt || createdAt >= cutoff) continue;
    if (!m && !at && latest && latest.event_at > cutoff) continue;
    if (m && (m.author.bot || m.author.system || m.webhookId)) continue;
    if (!m && latest?.kind !== 'delete') throw new Error('削除時刻が記録されていない議論があります。');
    if (at?.kind === 'delete') continue;
    const text = m && (m.editedTimestamp ?? m.createdTimestamp) < cutoff ? m.content : at?.content;
    if (!text?.trim()) {
      if (m && m.content.trim() && (m.editedTimestamp ?? m.createdTimestamp) >= cutoff) {
        throw new Error('締切時点の意見本文を復元できません。');
      }
      if (!m && latest && latest.event_at > cutoff) throw new Error('締切時点の意見本文を復元できません。');
      continue;
    }
    if (!m && !at?.author_id) throw new Error('削除された意見の投稿者を検証できません。');
    const observedAt = m && (m.editedTimestamp ?? m.createdTimestamp) < cutoff
      ? (m.editedTimestamp ?? m.createdTimestamp)
      : (at?.event_at ?? now);
    out.push(item('opinion', `${guild.id}:${threadId}:${id}`, text, observedAt));
  }
  // Keep each message version in the record. Only the bounded model input coalesces identical text.
  return out.sort((a, b) => (a.observedAt ?? 0) - (b.observedAt ?? 0) || a.id.localeCompare(b.id));
}

/** Caller must preserve open issue threads and choose a retention cutoff after legal/audit needs end. */
export function pruneCivicSourceHistory(input: {
  now: number;
  recentDays: number;
  repliesBefore: number;
  protectedThreadIds: readonly string[];
  originsBefore?: number;
  protectedSourceIds?: readonly string[];
}): { intakes: number; versions: number; origins: number } {
  const { now, recentDays, repliesBefore, protectedThreadIds, originsBefore = 0, protectedSourceIds = [] } = input;
  if (
    !Number.isSafeInteger(now) || !Number.isSafeInteger(recentDays) || recentDays < 1 ||
    !Number.isSafeInteger(repliesBefore) || repliesBefore > now || !Array.isArray(protectedThreadIds) ||
    !Number.isSafeInteger(originsBefore) || originsBefore < 0 || originsBefore > now ||
    !Array.isArray(protectedSourceIds)
  ) {
    throw new Error('議会資料の保存期間が不正です。');
  }
  return db.transaction(() => {
    const protectedIds = JSON.stringify(protectedThreadIds);
    // Accepted topics can receive relevant replies long after their creation. Keep the compact
    // acceptance marker so an old topic is never mistaken for a newly submitted one.
    const intakeCutoff = now - (recentDays + 1) * DAY;
    db.prepare(`DELETE FROM governance_civic_forum_intakes WHERE created_at<? AND
      thread_id IN (SELECT message_id FROM civic_consultation_messages)`).run(intakeCutoff);
    db.prepare(`UPDATE governance_civic_forum_intakes SET author_id=''
      WHERE accepted=1 AND created_at<? AND author_id<>''`).run(intakeCutoff);
    const intakes = db.prepare(`DELETE FROM governance_civic_forum_intakes
      WHERE accepted=0 AND created_at<?`).run(intakeCutoff).changes;
    const versions = db.prepare(`DELETE FROM governance_civic_reply_versions WHERE event_at<?
      AND thread_id NOT IN (SELECT value FROM json_each(?))`).run(repliesBefore, protectedIds).changes;
    const origins = db.prepare(`DELETE FROM governance_civic_source_origins WHERE last_seen_at<?
      AND source_id NOT IN (SELECT value FROM json_each(?))`).run(
      originsBefore,
      JSON.stringify(protectedSourceIds),
    ).changes;
    return { intakes, versions, origins };
  })();
}

/**
 * Promote a public message record actually delivered by read-only investigation tools
 * (`toolset.retrieved`) into an anonymized, content-addressed CivicSource.
 * Returns null if the record predates the guild's legal restart boundary or lacks content.
 */
export function promoteRetrievedCivicSource(
  guildId: string,
  record: {
    messageId: string;
    channelId: string;
    content: string;
    occurredAt: number;
  },
): CivicSource | null {
  if (
    !guildId || !record?.messageId || !record.channelId ||
    typeof record.content !== 'string' || !record.content.trim() ||
    !Number.isSafeInteger(record.occurredAt) || record.occurredAt <= 0
  ) {
    return null;
  }
  const restartAt = getCivicRestartAt(guildId) ?? 0;
  if (record.occurredAt < restartAt) return null;
  return item(
    'public_message',
    `${guildId}:${record.channelId}:${record.messageId}`,
    `公開ログからの自律調査抜粋。 ${record.content}`,
    record.occurredAt,
  );
}

/**
 * Re-verify tool-promoted public_message sources directly against live Discord channel
 * permissions and message existence so deleted or newly-privatized posts never become grounds.
 */
export async function verifyLivePublicCivicSources(
  guild: Guild,
  governance: GovernanceGuild,
  sourceIds: Iterable<string>,
): Promise<Set<string>> {
  const verified = new Set<string>();
  const bot = await guild.members.fetchMe({ force: true, cache: false });
  const channelCache = new Map<string, GuildBasedChannel | null>();
  for (const sourceId of sourceIds) {
    const origin = getCivicSourceOrigin(guild.id, sourceId);
    if (!origin || origin.kind !== 'public_message') {
      verified.add(sourceId);
      continue;
    }
    const parts = origin.originKey.split(':');
    if (parts.length !== 3 || parts[0] !== guild.id || parts[1] === 'duplicate-flood') {
      verified.add(sourceId);
      continue;
    }
    const [, channelId, messageId] = parts as [string, string, string];
    let channel = channelCache.get(channelId);
    if (channel === undefined) {
      const fetched = await guild.channels.fetch(channelId, { cache: false }).catch((error: unknown) => {
        if (typeof error === 'object' && error !== null && 'code' in error && error.code === 10003) return null;
        throw error;
      });
      channel = fetched && !fetched.isDMBased() ? fetched : null;
      channelCache.set(channelId, channel);
    }
    if (
      !channel || !channel.isTextBased() || channel.isThread() ||
      channel.id === governance.records_channel_id ||
      channel.id === governance.procedure_channel_id ||
      channel.id === governance.court_chat_channel_id ||
      (governance.category_id && channel.parentId === governance.category_id) ||
      !('permissionsFor' in channel) || !visible(guild, channel, bot) || !('messages' in channel)
    ) {
      continue;
    }
    const message = await channel.messages.fetch({ message: messageId, force: true, cache: false }).catch((error: unknown) => {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 10008) return null;
      throw error;
    });
    if (!message || message.author.bot || message.author.system || message.webhookId || !message.content.trim()) {
      continue;
    }
    const expected = sha256(clean(`公開ログからの自律調査抜粋。 ${message.content}`, 4000));
    const dailyExpected = sha256(
      clean(`公開ログからの日別・チャンネル別抜粋。投稿頻度や問題の不存在は判断できません。 ${message.content}`, 4000),
    );
    if (origin.contentHash === expected || origin.contentHash === dailyExpected) {
      verified.add(sourceId);
    }
  }
  return verified;
}
