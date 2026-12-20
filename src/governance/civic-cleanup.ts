import { ChannelType, MessageType, PermissionFlagsBits as P, type Message, type TextChannel } from 'discord.js';
import { db } from '../db.js';
import { CLEANUP_GUILD, matchesCleanupLaw } from './civic-cleanup-law.js';
import { getCivicPolicy } from './civic-policy.js';
import {
  civicLawAtTime, createAdministrativeAct, getActiveConstitution, getGovernanceGuild, getLaw,
  getStatutePublication, listLaws, recentUserActivity, updateAdministrativeAct, writeAudit,
} from './db.js';
import { canonicalJson, sha256 } from './policy.js';
import type { AdministrativeAct } from './types.js';

db.exec(`CREATE TABLE IF NOT EXISTS civic_duplicate_evidence (
  message_id TEXT PRIMARY KEY, act_id INTEGER UNIQUE NOT NULL, body TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending','removed','unconfirmed'))
)`);

function ordinary(m: Message): boolean {
  return m.type === MessageType.Default && !m.author.bot && !m.author.system && !m.webhookId &&
    m.editedTimestamp === null && m.reference === null && m.pinned === false && !m.poll &&
    m.attachments?.size === 0 && m.stickers?.size === 0 && !m.mentions.everyone &&
    !m.mentions.users.size && !m.mentions.roles.size && !m.mentions.channels.size &&
    !/^\s*[>!/]|@|通報/mu.test(m.content) && Array.from(m.content.replace(/\s/gu, '')).length >= 8;
}

function authority(channel: TextChannel, oldest: number) {
  const guild = channel.guild;
  const g = getGovernanceGuild(guild.id);
  const me = guild.members.me;
  if (guild.id !== CLEANUP_GUILD || !g || g.status !== 'active' || g.enforcement_mode !== 'live' ||
      (g.category_id && channel.parentId === g.category_id) ||
      [g.records_channel_id,g.procedure_channel_id,g.court_chat_channel_id,g.parliament_forum_id,
        g.statute_forum_id,g.court_forum_id,g.operations_thread_id].includes(channel.id) ||
      !me || !channel.permissionsFor(guild.roles.everyone)?.has([P.ViewChannel,P.ReadMessageHistory]) ||
      !channel.permissionsFor(me)?.has([P.ViewChannel,P.ReadMessageHistory,P.ManageMessages])) return null;
  const laws = listLaws(guild.id,{activeOnly:true,limit:10000}).filter(matchesCleanupLaw);
  const law = laws[0];
  if (laws.length !== 1 || !law || !civicLawAtTime(guild.id,law.id,oldest) ||
      !civicLawAtTime(guild.id,law.id,Date.now()) ||
      getStatutePublication(guild.id,'law',law.id)?.content_hash !== law.content_hash) return null;
  const constitution = getActiveConstitution(guild.id);
  return getCivicPolicy(constitution) && !constitution?.rules?.recovery ? law : null;
}

export function cleanupReview(act: AdministrativeAct) {
  const row = db.prepare<[number],{body:string;message_id:string;state:string}>(
    'SELECT body,message_id,state FROM civic_duplicate_evidence WHERE act_id=?').get(act.id);
  const law = getLaw(Number(act.detail['lawId']));
  if (act.guild_id !== CLEANUP_GUILD || !row || row.message_id !== act.detail['messageId'] ||
      sha256(row.body) !== act.detail['contentHash'] || law?.guild_id !== act.guild_id ||
      law.content_hash !== act.detail['lawHash'] || !matchesCleanupLaw(law) ||
      sha256(law.text+'\n'+canonicalJson(law.provisions)) !== law.content_hash)
    throw Error('重複投稿の整理記録を照合できません。');
  return { act, law, state:row.state, untrustedOriginalPost:row.body };
}

// Never queue a backlog of deletions. A missed event is preferable to stale enforcement.
const busy = new Set<string>();
export async function enforceCivicCleanup(m: Message): Promise<boolean> {
  if (m.guildId !== CLEANUP_GUILD || m.channel?.type !== ChannelType.GuildText ||
      m.channel.guild.id !== m.guildId || m.channel.id !== m.channelId || !ordinary(m)) return false;
  const {guildId,channelId,content,id,createdTimestamp:at} = m;
  const authorId = m.author.id;
  const channel = m.channel;
  if (busy.has(channelId) || !Number.isSafeInteger(at) || at > Date.now() || Date.now()-at > 15000) return false;
  const prior = recentUserActivity(guildId,authorId,channelId,at-15000,at,50)
    .filter(r => r.content === content && (r.created_at < at ||
      (r.created_at === at && BigInt(r.message_id) < BigInt(id)))).slice(-5);
  const oldest = prior[0]?.created_at;
  if (prior.length !== 5 || oldest === undefined) return false;
  busy.add(channelId);
  try {
    const law = authority(channel,oldest);
    if (!law) return false;
    const same = (post: Message | undefined, expectedId: string, timestamp: number) =>
      post && post.id === expectedId && post.guildId === guildId && post.channelId === channelId &&
      post.author.id === authorId && post.createdTimestamp === timestamp && post.content === content && ordinary(post);
    const history = await channel.messages.fetch({limit:50,cache:false}).catch(()=>null);
    if (!history || !prior.every(r=>same(history.get(r.message_id),r.message_id,r.created_at))) return false;
    const fresh = await channel.messages.fetch({message:id,force:true,cache:false}).catch(()=>null);
    if (!fresh || !same(fresh,id,at) || Date.now()-at > 15000 || authority(channel,oldest)?.id !== law.id) return false;
    const detail = {messageId:id,channelId,authorId,createdAt:at,contentHash:sha256(content),
      lawId:law.id,lawHash:law.content_hash,lawVersion:law.version,
      prior:prior.map(r=>({messageId:r.message_id,createdAt:r.created_at}))};
    const act = db.transaction(()=>{
      if (db.prepare('SELECT 1 FROM civic_duplicate_evidence WHERE message_id=?').get(id)) return null;
      const record = createAdministrativeAct({guildId,actorType:'system',kind:'civic.duplicate_removal',
        summary:'同文連投の整理',detail});
      db.prepare("INSERT INTO civic_duplicate_evidence(message_id,act_id,body,state) VALUES(?,?,?,'pending')")
        .run(id,record.id,content);
      return record;
    })();
    if (!act) return false;
    const deleted = await fresh.delete().then(()=>true,()=>false);
    db.prepare('UPDATE civic_duplicate_evidence SET state=? WHERE act_id=?').run(deleted?'removed':'unconfirmed',act.id);
    if (!deleted) updateAdministrativeAct(act.id,{status:'reversed',reversed_at:Date.now()});
    const notified = deleted && await fresh.author.send({
      content:`「${law.title}」第一条により、15秒以内の同文連投のうち1件を削除しました。処罰はありません。裁判所の申立てで「行政行為 ${act.id}」を指定して異議を申し立てられます。`,
      allowedMentions:{parse:[]}
    }).then(()=>true,()=>false);
    writeAudit({guildId,actorType:'system',action:deleted?'civic.duplicate_removed':'civic.duplicate_unconfirmed',
      targetType:'administrative_act',targetId:act.id,detail:{notified,lawId:law.id,messageId:id}});
    return deleted;
  } finally { busy.delete(channelId); }
}
