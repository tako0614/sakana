import { type Guild, PermissionFlagsBits } from 'discord.js';

import { civicRestrictionRoleReserved } from './db.js';

/** A dedicated ballot role must still exist on this guild and be assignable independently of an integration. */
export async function validObserverRole(guild: Guild, id: string): Promise<boolean> {
  if (!id || id === guild.id || civicRestrictionRoleReserved(guild.id, id)) return false;
  const role = await guild.roles.fetch(id, { force: true, cache: true });
  return !!role && role.id === id && !role.managed && !role.permissions?.has(PermissionFlagsBits.Administrator);
}
