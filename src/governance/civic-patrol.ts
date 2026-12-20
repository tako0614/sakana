import { ChannelType, MessageType, PermissionFlagsBits as P, type Message } from 'discord.js';
import { db } from '../db.js';
import { getGovernanceGuild, recentUserActivity } from './db.js';
import { CLEANUP_GUILD } from './civic-cleanup-law.js';

// No watchlist. Keep only anonymous, per-day indications of repeated public posts.
db.exec(`CREATE TABLE IF NOT EXISTS civic_patrol_days (
  guild_id TEXT NOT NULL, day INTEGER NOT NULL, kind TEXT NOT NULL, last_seen INTEGER NOT NULL,
  PRIMARY KEY(guild_id,day,kind)
)`);

function ordinary(m: Message) {
  return m.type === MessageType.Default && !m.author.bot && !m.author.system && !m.webhookId &&
    !m.reference && !m.editedTimestamp && !m.pinned && !m.poll && !m.attachments.size &&
    !m.stickers.size && !m.mentions.everyone && !m.mentions.roles.size && !m.mentions.users.size &&
    !/^\s*[>!\/]|@|通報/mu.test(m.content);
}

export function repeatedPublicSignal(contents: string[]): string | null {
  if (contents.length < 5) return null;
  const last = contents.at(-1)!;
  if (Array.from(last.replace(/\s/gu,'')).length >= 8 && contents.filter(c => c === last).length >= 5)
    return 'duplicate';
  const url = (s:string) => s.match(/https?:\/\/[^\s<>]+/iu)?.[0];
  const link = url(last);
  return link && contents.filter(c => url(c) === link).length >= 5 ? 'link' : null;
}

const verifying = new Set<string>();
export async function observePublicBurst(m: Message) {
  if (m.guildId !== CLEANUP_GUILD || m.channel.type !== ChannelType.GuildText ||
      !ordinary(m) || verifying.has(m.channelId)) return;
  const channel = m.channel;
  const g = getGovernanceGuild(m.guildId);
  const at = m.createdTimestamp;
  if (!g || g.status !== 'active' || !m.guild || at > Date.now() || Date.now()-at > 60_000 ||
      (g.category_id && channel.parentId === g.category_id) ||
      [g.procedure_channel_id,g.records_channel_id,g.court_chat_channel_id].includes(channel.id) ||
      !channel.permissionsFor(m.guild.roles.everyone)?.has([P.ViewChannel,P.ReadMessageHistory])) return;
  const day = Math.floor(at / 86400000);
  const rows = recentUserActivity(m.guildId,m.author.id,channel.id,at-30_000,at,20);
  if (rows.at(-1)?.message_id !== m.id) return;
  const kind = repeatedPublicSignal(rows.map(r=>r.content));
  if (!kind || db.prepare('SELECT 1 FROM civic_patrol_days WHERE guild_id=? AND day=? AND kind=?')
    .get(m.guildId,day,kind)) return;
  verifying.add(channel.id);
  try {
    const batch = await channel.messages.fetch({around:m.id,limit:50,cache:false});
    const verified = rows.filter(row => {
      const fresh = batch.get(row.message_id);
      return fresh && fresh.guildId === m.guildId && fresh.channelId === channel.id &&
        fresh.author.id === m.author.id && fresh.createdTimestamp === row.created_at &&
        fresh.content === row.content && ordinary(fresh);
    });
    if (verified.at(-1)?.message_id !== m.id || repeatedPublicSignal(verified.map(r=>r.content)) !== kind) return;
    db.prepare('INSERT OR IGNORE INTO civic_patrol_days VALUES(?,?,?,?)').run(m.guildId,day,kind,at);
    db.prepare('DELETE FROM civic_patrol_days WHERE guild_id=? AND day<?').run(m.guildId,day-7);
  } finally { verifying.delete(channel.id); }
}

export function patrolSignals(guildId: string, since: number, now: number) {
  if (guildId !== CLEANUP_GUILD) return [];
  return db.prepare<[string,number,number],{day:number;kind:string;last_seen:number}>(
    'SELECT day,kind,last_seen FROM civic_patrol_days WHERE guild_id=? AND last_seen BETWEEN ? AND ? ORDER BY day DESC,kind LIMIT 16'
  ).all(guildId,since,now);
}
