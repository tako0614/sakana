import { PermissionFlagsBits, type Guild } from 'discord.js';
import { governanceConfig } from './config.js';
import { listConstitutions, listLaws } from './db.js';

const nextCheck = new Map<string, number>();

/** Publish only identifiers already present in public instruments, never a guild directory. */
export function publicLawNames(guild: Guild, sources: string[]) {
  const names: Record<string, { kind: 'channel' | 'role'; name: string }> = {};
  for (const source of sources) {
    for (const id of source.match(/(?<!\d)\d{17,20}(?!\d)/g) ?? []) {
      if (names[id]) continue;
      const role = guild.roles.cache.get(id);
      const channel = guild.channels.cache.get(id);
      if (role && id !== guild.id) names[id] = { kind: 'role', name: role.name };
      else if (channel && !channel.isThread() && channel.permissionsFor(guild.roles.everyone)
        ?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory])) {
        names[id] = { kind: 'channel', name: channel.name };
      }
    }
  }
  return names;
}

export async function syncLawNames(guild: Guild, now = Date.now()) {
  const { lawSiteUrl, lawSiteToken, httpTimeoutMs } = governanceConfig;
  if (!lawSiteUrl || !lawSiteToken || !guild.roles?.cache || !guild.channels?.cache ||
      (nextCheck.get(guild.id) ?? 0) > now) return;
  nextCheck.set(guild.id, now + 60_000);
  const sources = [
    ...listConstitutions(guild.id, {limit: 100}).map(c => JSON.stringify([c.content, c.rules])),
    ...listLaws(guild.id, {activeOnly: false, limit: 500}).map(l => JSON.stringify([l.text, l.provisions])),
  ];
  const response = await fetch(lawSiteUrl + '/v1/law-names', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + lawSiteToken, 'content-type': 'application/json' },
    body: JSON.stringify({guildId: guild.id, names: publicLawNames(guild, sources)}),
    signal: AbortSignal.timeout(httpTimeoutMs),
  });
  if (!response.ok) throw new Error('Law name sync HTTP ' + response.status);
  nextCheck.set(guild.id, now + 300_000);
}
