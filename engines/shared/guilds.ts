import type { Client } from 'discord.js';

import { leaveUnallowedGuilds, resolveAllowedGuildIds } from '../../config.js';

export const allowedGuilds = resolveAllowedGuildIds();

export function isAllowedGuild(guildId: unknown): boolean {
  return typeof guildId === 'string' && allowedGuilds.includes(guildId);
}

/** 起動時と参加時に呼ぶ。許可外のサーバーから退出する。 */
export async function enforceGuildAllowlist(client: Client): Promise<void> {
  if (allowedGuilds.length === 0) {
    console.warn('No server configured. Guild features are disabled.');
    return;
  }

  for (const guild of client.guilds.cache.values()) {
    if (isAllowedGuild(guild.id)) continue;

    if (!leaveUnallowedGuilds()) {
      console.warn(`Guild ${guild.id} (${guild.name}) is not allowed. Features are disabled (leave is off).`);
      continue;
    }

    try {
      await guild.leave();
      console.log(`Left guild ${guild.id} (${guild.name}): not in ALLOWED_GUILDS.`);
    } catch (error) {
      console.error(`Failed to leave guild ${guild.id}:`, error);
    }
  }
}
