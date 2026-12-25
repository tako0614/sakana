import {
  ChannelType,
  PermissionFlagsBits,
  type Client,
  type ForumChannel,
  type Guild,
  type GuildBasedChannel,
  type MessageMentionOptions,
  type Role,
} from 'discord.js';
import type { LawExecutionContext } from '../../constitution/types.js';

/**
 * Shared Discord.js Helpers (`laws/shared/discord.ts`).
 * Eliminates repeated `getDiscordClient`, `resolveForumTagIds`, `isPublicTextChannel`,
 * and `isPrivilegedRole` copies across `laws/governance`, `laws/police`, and `laws/democracy`.
 */

export const NO_MENTIONS: MessageMentionOptions = { parse: [] };

export const PRIVILEGED_ROLE_PERMS =
  PermissionFlagsBits.Administrator |
  PermissionFlagsBits.ManageGuild |
  PermissionFlagsBits.ManageRoles |
  PermissionFlagsBits.ManageChannels |
  PermissionFlagsBits.BanMembers |
  PermissionFlagsBits.KickMembers |
  PermissionFlagsBits.ModerateMembers |
  PermissionFlagsBits.ManageWebhooks |
  PermissionFlagsBits.ManageMessages;

export function getReadyDiscordClient(ctx: LawExecutionContext): Client | null {
  const discord = ctx.host.discord as { client?: Client } | null;
  const client = discord?.client ?? null;
  if (!client) return null;
  if (typeof client.isReady === 'function' && !client.isReady()) return null;
  return client;
}

export function isPrivilegedRole(role: Role): boolean {
  return role.managed || role.id === role.guild.id || role.permissions.any(PRIVILEGED_ROLE_PERMS);
}

export function isPublicTextChannel(channel: GuildBasedChannel | null | undefined, guild: Guild): boolean {
  if (!channel) return false;
  if (
    channel.type !== ChannelType.GuildText &&
    channel.type !== ChannelType.GuildAnnouncement &&
    channel.type !== ChannelType.PublicThread &&
    channel.type !== ChannelType.AnnouncementThread
  ) {
    return false;
  }
  const perms = channel.permissionsFor(guild.roles.everyone);
  return Boolean(perms?.has(PermissionFlagsBits.ViewChannel));
}

export function resolveForumTagIds(forum: ForumChannel, preferredNames: readonly string[]): string[] {
  const tags = forum.availableTags ?? [];
  for (const name of preferredNames) {
    const exact = tags.find((t) => t.name === name);
    if (exact) return [exact.id];
  }
  for (const name of preferredNames) {
    const partial = tags.find((t) => t.name.includes(name) || name.includes(t.name));
    if (partial) return [partial.id];
  }
  return [];
}
