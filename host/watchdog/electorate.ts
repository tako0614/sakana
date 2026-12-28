import { ChannelType, PermissionFlagsBits, REST, Routes } from 'discord.js';
import { resolveCourtChannelId, resolveInternalChannelId } from '../../config.js';

export type ElectorateRestRead = (route: string) => Promise<unknown>;
type Json = Record<string, unknown>;
const obj = (x: unknown): x is Json => x !== null && typeof x === 'object' && !Array.isArray(x);
const str = (x: unknown): string => typeof x === 'string' && x.length ? x : '';
const bits = (x: unknown): bigint => {
  if (typeof x !== 'string' || !/^\d+$/.test(x)) throw Error('Discord permission data unavailable');
  return BigInt(x);
};
interface Role { id: string; permissions: bigint }
interface Member { id: string; bot: boolean; roles: string[] }
interface Overwrite { id: string; type: number; allow: bigint; deny: bigint }
interface Channel { id: string; type: number; parentId: string | null; overwrites: Overwrite[] }

function parseMember(x: unknown): Member {
  if (!obj(x) || !obj(x.user) || !str(x.user.id) ||
      (x.user.bot !== undefined && typeof x.user.bot !== 'boolean') ||
      !Array.isArray(x.roles) || !x.roles.every(str)) throw Error('Discord member data unavailable');
  return { id: x.user.id as string, bot: x.user.bot === true, roles: x.roles as string[] };
}
function parseChannel(x: unknown): Channel {
  if (!obj(x) || !str(x.id) || !Number.isInteger(x.type) ||
      !(x.parent_id == null || str(x.parent_id)) ||
      !(Array.isArray(x.permission_overwrites) ||
        ((x.type === ChannelType.PublicThread || x.type === ChannelType.AnnouncementThread || x.type === ChannelType.PrivateThread) &&
          x.permission_overwrites === undefined))) {
    throw Error('Discord channel ACL unavailable');
  }
  return {
    id: x.id as string, type: x.type as number, parentId: str(x.parent_id) || null,
    overwrites: ((x.permission_overwrites ?? []) as unknown[]).map((v: unknown) => {
      if (!obj(v) || !str(v.id) || (v.type !== 0 && v.type !== 1)) throw Error('Discord channel ACL unavailable');
      return { id: v.id as string, type: v.type as number, allow: bits(v.allow), deny: bits(v.deny) };
    }),
  };
}
function canRead(ch: Channel, everyoneId: string, roles: readonly Role[], memberId?: string): boolean {
  let permission = roles.reduce((sum, role) => sum | role.permissions, 0n);
  if ((permission & PermissionFlagsBits.Administrator) !== 0n) return true;
  const everyone = ch.overwrites.find(o => o.type === 0 && o.id === everyoneId);
  if (everyone) permission = (permission & ~everyone.deny) | everyone.allow;
  let roleDeny = 0n, roleAllow = 0n;
  for (const o of ch.overwrites) {
    if (o.type === 0 && o.id !== everyoneId && roles.some(role => role.id === o.id)) {
      roleDeny |= o.deny;
      roleAllow |= o.allow;
    }
  }
  permission = (permission & ~roleDeny) | roleAllow;
  const specific = memberId && ch.overwrites.find(o => o.type === 1 && o.id === memberId);
  if (specific) permission = (permission & ~specific.deny) | specific.allow;
  const needed = PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ReadMessageHistory;
  return (permission & needed) === needed;
}

/** Fetch current membership and public scope without a gateway or child cache. */
export async function fetchElectorate(
  guildId: string, token: string, injectedRead?: ElectorateRestRead,
): Promise<{ memberIds: string[]; publicChannelIds: string[] }> {
  if (!str(guildId) || (!injectedRead && !token)) throw Error('Discord electorate credentials unavailable');
  const rest = injectedRead ? null : new REST({ version: '10' }).setToken(token);
  const read: ElectorateRestRead = injectedRead ?? ((route) => {
    const [path, query] = route.split('?');
    return rest!.get(path as `/${string}`, { query: new URLSearchParams(query) });
  });
  const [meValue, rolesValue, channelsValue] = await Promise.all([
    read('/users/@me'), read('/guilds/' + guildId + '/roles'), read('/guilds/' + guildId + '/channels'),
  ]);
  if (!obj(meValue) || !str(meValue.id) || !Array.isArray(rolesValue) || !Array.isArray(channelsValue)) {
    throw Error('Discord electorate source unavailable');
  }
  const botId = meValue.id as string;
  const roles = new Map<string, Role>();
  for (const x of rolesValue) {
    if (!obj(x) || !str(x.id) || roles.has(x.id as string)) throw Error('Discord role data unavailable');
    roles.set(x.id as string, { id: x.id as string, permissions: bits(x.permissions) });
  }
  const everyone = roles.get(guildId);
  if (!everyone) throw Error('Discord everyone role unavailable');
  const bot = parseMember(await read('/guilds/' + guildId + '/members/' + botId));
  if (bot.id !== botId || !bot.bot) throw Error('Discord bot membership unavailable');
  const botRoles = [everyone, ...bot.roles.map(roleId => {
    const role = roles.get(roleId);
    if (!role) throw Error('Discord bot role unavailable');
    return role;
  })];
  const channels = new Map<string, Channel>();
  for (const x of channelsValue) {
    const ch = parseChannel(x);
    if (channels.has(ch.id)) throw Error('Duplicate Discord channel');
    channels.set(ch.id, ch);
  }
  const active = await read('/guilds/' + guildId + '/threads/active');
  if (!obj(active) || !Array.isArray(active.threads)) throw Error('Discord thread source unavailable');
  for (const x of active.threads) {
    const ch = parseChannel(x);
    if (channels.has(ch.id)) throw Error('Duplicate Discord channel');
    channels.set(ch.id, ch);
  }
  const excluded = new Set([resolveCourtChannelId(), resolveInternalChannelId()]);
  const visibility = new Map<string, boolean>();
  const visible = (ch: Channel, visiting = new Set<string>()): boolean => {
    const cached = visibility.get(ch.id);
    if (cached !== undefined) return cached;
    if (visiting.has(ch.id)) throw Error('Discord channel ancestry ambiguous');
    visiting.add(ch.id);
    const parent = ch.parentId ? channels.get(ch.parentId) : null;
    if (ch.parentId && !parent) throw Error('Discord channel parent unavailable');
    const publicThread = ch.type === ChannelType.PublicThread || ch.type === ChannelType.AnnouncementThread;
    // Threads inherit their parent channel's visibility. Discord synchronizes a
    // category's overwrites into channels, but a channel can have its own ACL.
    // A hidden category alone is never proof of a public child: require that
    // child's own @everyone record and both effective read permissions.
    const channelScope = !parent || (parent.type === ChannelType.GuildCategory &&
      (visible(parent, visiting) || ch.overwrites.some(o => o.type === 0 && o.id === guildId)));
    const ok = !excluded.has(ch.id) && !excluded.has(ch.parentId) && ch.type !== ChannelType.PrivateThread &&
      (publicThread ? Boolean(parent && visible(parent, visiting)) :
        channelScope && canRead(ch, guildId, [everyone]) && canRead(ch, guildId, botRoles, botId));
    visiting.delete(ch.id);
    visibility.set(ch.id, ok);
    return ok;
  };
  const text = new Set<number>([ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildForum,
    ChannelType.GuildMedia, ChannelType.GuildVoice, ChannelType.GuildStageVoice,
    ChannelType.PublicThread, ChannelType.AnnouncementThread]);
  // Parent visibility alone cannot vouch for a thread still existing or
  // being public. Reconcile public archives as well as the active-thread list.
  const parents = new Set<number>([ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildForum, ChannelType.GuildMedia]);
  for (const channel of [...channels.values()]) {
    if (!parents.has(channel.type) || !visible(channel)) continue;
    let cursor = '';
    for (let page = 0; ; page++) {
      if (page >= 10_000) throw Error('Discord thread listing incomplete');
      const url = Routes.channelThreads(channel.id, 'public') + '?limit=100' + (cursor ? '&before=' + encodeURIComponent(cursor) : '');
      const result = await read(url);
      if (!obj(result) || !Array.isArray(result.threads) || typeof result.has_more !== 'boolean') {
        throw Error('Discord archived thread membership unavailable');
      }
      for (const item of result.threads) {
        const thread = parseChannel(item);
        if (thread.parentId !== channel.id || (thread.type !== ChannelType.PublicThread && thread.type !== ChannelType.AnnouncementThread)
            || channels.has(thread.id)) throw Error('Ambiguous archived thread scope');
        channels.set(thread.id, thread);
      }
      if (!result.has_more) break;
      const last = result.threads.at(-1);
      const next = obj(last) && obj(last.thread_metadata) ? str(last.thread_metadata.archive_timestamp) : '';
      if (!Number.isFinite(Date.parse(next)) || (cursor && Date.parse(next) >= Date.parse(cursor))) {
        throw Error('Discord archived thread cursor unavailable');
      }
      cursor = next;
    }
  }
  const publicChannelIds = [...channels.values()].filter(ch => text.has(ch.type) && visible(ch)).map(ch => ch.id).sort();
  const memberIds: string[] = [], seen = new Set<string>();
  let after = '0';
  for (let page = 0; page < 10000; page++) {
    const response = await read('/guilds/' + guildId + '/members?limit=1000&after=' + after);
    if (!Array.isArray(response) || response.length > 1000) throw Error('Discord member page unavailable');
    let highest = after;
    for (const x of response) {
      const current = parseMember(x);
      if (seen.has(current.id) || !/^\d+$/.test(current.id) || BigInt(current.id) <= BigInt(after)) {
        throw Error('Discord member pagination ambiguous');
      }
      seen.add(current.id);
      if (BigInt(current.id) > BigInt(highest)) highest = current.id;
      if (!current.bot) memberIds.push(current.id);
    }
    if (response.length < 1000) {
      memberIds.sort((a, b) => BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0);
      return { memberIds, publicChannelIds };
    }
    if (highest === after) throw Error('Discord member pagination stalled');
    after = highest;
  }
  throw Error('Discord member pagination exceeded limit');
}
