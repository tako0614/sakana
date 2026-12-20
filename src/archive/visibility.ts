// 「サーバーの誰でも読める場所」の判定。統治の調査や共有の記憶のように、
// 実行者ではなく公開範囲で絞る必要がある読み取りの共通の入口。
//
// 公開 = @everyone と bot の両方が読めるテキストチャンネルと、その下の
// プライベートでないスレッド (アーカイブ済みでキャッシュに無いものは
// archive の channels 表と親チャンネルの権限で判定する)。
// Discord の client が無いとき (起動直後・検査) は空を返す。呼び出し側は
// hasVisibilityClient() で「判定できない」と「公開チャンネルが無い」を区別する。
import { ChannelType, type Client, type Guild, type GuildBasedChannel, type GuildMember, type Role } from 'discord.js';
import { db } from './db.js';
import { canRead } from './permissions.js';

export { canRead };

let discordClient: Client | null = null;

/** discord.js の Client を覚える。ready で1回呼ぶ。 */
export function setVisibilityClient(client: Client | null | undefined): void {
  discordClient = client ?? null;
}

export function hasVisibilityClient(): boolean {
  return Boolean(discordClient);
}

const isPrivateThread = (channel: GuildBasedChannel): boolean => channel.type === ChannelType.PrivateThread;

interface ThreadRow {
  channel_id: string;
  parent_id: string | null;
}

/**
 * @everyone と bot の両方が読めるチャンネル ID の一覧。
 * suppliedGuild を渡せばそれを使い、無ければ覚えた client のキャッシュから引く。
 */
export function publicChannels(guildId: string, suppliedGuild?: Guild | null): string[] {
  const guild = suppliedGuild ?? discordClient?.guilds?.cache?.get(String(guildId));
  const everyone = guild?.roles?.everyone;
  const me = guild?.members?.me;
  if (!guild?.channels?.cache || !everyone || !me) return [];
  const parents = new Set(
    [...guild.channels.cache.values()]
      .filter((channel) => !isPrivateThread(channel)
        && canRead(channel, everyone)
        && canRead(channel, me))
      .map((channel) => channel.id)
  );
  const visible = [...guild.channels.cache.values()]
    .filter((channel) => !isPrivateThread(channel) && channel.isTextBased?.() && parents.has(channel.id))
    .map((channel) => channel.id);
  const threads = db
    .prepare<[string], ThreadRow>('SELECT channel_id, parent_id FROM channels WHERE guild_id = ? AND is_thread = 1 AND is_private = 0')
    .all(String(guildId));
  for (const row of threads) {
    const cached = guild.channels.cache.get(row.channel_id);
    if (cached ? !isPrivateThread(cached) && parents.has(cached.id) : row.parent_id !== null && parents.has(row.parent_id)) {
      visible.push(row.channel_id);
    }
  }
  return [...new Set(visible)];
}

/** The procedure text channel is separate from the debate forum. A viewer can
 * read the discussion while lacking access to the published vote totals. */
export function publicProcedureChannel(guildId:string, channelId:string, audience?:Parameters<typeof publicForumThreads>[2]):string|undefined {
  const guild=audience?.guild??discordClient?.guilds?.cache?.get(guildId);
  if(!channelId || !guild || guild.id!==guildId || guild.available===false)return;
  const channel=guild.channels.cache.get(channelId);
  const everyone=guild.roles?.everyone,me=guild.members?.me;
  if(!channel || channel.id!==channelId || channel.type!==ChannelType.GuildText || channel.nsfw || !everyone || !me)return;
  if(!canRead(channel,everyone) || !canRead(channel,me))return;
  if(audience){
    if(!audience.viewer?.id || !audience.allowed(channelId))return;
    const member=audience.viewer.id===everyone.id ? everyone : guild.members.cache.get(audience.viewer.id);
    if(!member || !canRead(channel,member))return;
  }
  return channelId;
}

// 過去の公示を読むときは対象フォーラムに属する公開スレッドに限定する。
// アーカイブされキャッシュにない場合に限り、保存した親と現在の閲覧権限を照合する。
export function publicForumThreads(
  guildId: string, forumIds: readonly string[], audience?: {
    guild: Guild; viewer: GuildMember | Role; allowed: (threadId: string) => boolean;
  }
): string[] {
  const guild = audience?.guild ?? discordClient?.guilds?.cache?.get(guildId);
  if (!guild || guild.id !== guildId || guild.available === false) return [];
  const everyone = guild.roles?.everyone;
  const me = guild.members?.me;
  if (audience && !audience.viewer?.id) return [];
  const viewer = !audience || audience.viewer.id === everyone?.id ? everyone : guild.members?.cache?.get(audience.viewer.id);
  if (!everyone || !me || !viewer) return [];
  const readable = (channel: GuildBasedChannel) =>
    canRead(channel, everyone) && canRead(channel, me) && canRead(channel, viewer);
  const parents = new Set(forumIds.filter(id => {
    const forum = guild.channels.cache.get(id);
    return forum?.type === ChannelType.GuildForum && !forum.nsfw && readable(forum);
  }));
  if (!parents.size) return [];
  const ids = new Set<string>();
  for (const channel of guild.channels.cache.values()) {
    if (channel.type === ChannelType.PublicThread && channel.parentId && parents.has(channel.parentId)
      && readable(channel) && (!audience || audience.allowed(channel.id))) ids.add(channel.id);
  }
  const archived = db.prepare<[string, string], ThreadRow>(`
    SELECT channel_id, parent_id FROM channels WHERE guild_id = ? AND is_thread = 1 AND is_private = 0
      AND parent_id IN (SELECT value FROM json_each(?))`).all(guildId, JSON.stringify([...parents]));
  for (const { channel_id: id } of archived) {
    if (!guild.channels.cache.has(id) && (!audience || audience.allowed(id))) ids.add(id);
  }
  return [...ids];
}
