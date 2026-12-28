import { continuingAuthority } from '../conduct/effect.js';
import { safeJsonParse } from '../shared/polity-utils.js';
import { type Client } from 'discord.js';
import { resolvePoliceDryRun } from '../../config.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import { canAssignRestriction, resolveConfiguredSanctionRoleId } from './roles-sync.js';

const ACTIVE_ROLES = `
  SELECT s.sanction_id, s.role_id, s.expires_at_ms,
         c.case_id, c.guild_id, c.target_user_id, c.status, c.rule_id, c.channel_id, c.message_id, c.created_at_ms, c.verdict_json
  FROM law_sanctions s LEFT JOIN law_cases c ON s.case_id=c.case_id AND s.guild_id=c.guild_id AND s.target_user_id=c.target_user_id
  WHERE s.kind='role' AND s.status='active' AND (s.expires_at_ms=0 OR s.expires_at_ms>?)`;

type ActiveRole = Parameters<typeof continuingAuthority>[1] & {
  sanction_id: string; role_id: string | null; expires_at_ms: number; verdict_json: string | null;
};
function validRole(storage: PolityStorage, row: ActiveRole): boolean {
  // Dual-observer holds have a request ID and no corresponding court row.
  return !row.case_id || continuingAuthority(storage, row, safeJsonParse(row.verdict_json ?? '{}', {}) ?? {});
}

export function activeSanctionRoles(storage: PolityStorage, guildId: string, userId: string, now: number, at = now) {
  const rows = storage.polityDb.prepare(ACTIVE_ROLES +
    ' AND s.guild_id=? AND s.target_user_id=? AND s.created_at_ms<=?').all(now, guildId, userId, at) as ActiveRole[];
  return rows.filter(row => validRole(storage, row));
}

export function unsupportedSanctions(storage: PolityStorage, now: number): string[] {
  const rows = storage.polityDb.prepare(ACTIVE_ROLES + ' AND c.case_id IS NOT NULL').all(now) as ActiveRole[];
  return rows.filter(row => !validRole(storage, row)).map(row => row.sanction_id);
}

function strippedRolesKvKey(guildId: string, userId: string): string {
  return `stripped_roles:${guildId}:${userId}`;
}

export function hasStrippedRoles(storage: PolityStorage, guildId: string, userId: string): boolean {
  return Boolean(storage.getLawKv<{ roleIds: string[] }>('police', strippedRolesKvKey(guildId, userId))?.roleIds?.length);
}

export function clearStrippedRolesRecord(storage: PolityStorage, guildId: string, userId: string, nowMs: number): void {
  storage.setLawKv('police', strippedRolesKvKey(guildId, userId), null, nowMs);
}

function getAllSanctionRoleIdSet(extraRoleId?: string | null): Set<string> {
  const out = new Set<string>();
  const arrestId = resolveConfiguredSanctionRoleId('arrest');
  const muteId = resolveConfiguredSanctionRoleId('mute');
  const banId = resolveConfiguredSanctionRoleId('ban');
  if (arrestId) out.add(arrestId);
  if (muteId) out.add(muteId);
  if (banId) out.add(banId);
  if (extraRoleId) out.add(extraRoleId);
  return out;
}

export function pickHighestPrioritySanctionRoleId(
  rows: ReadonlyArray<{ role_id?: unknown; expires_at_ms?: unknown }>,
): string | null {
  const banRoleId = resolveConfiguredSanctionRoleId('ban');
  const muteRoleId = resolveConfiguredSanctionRoleId('mute');
  const arrestRoleId = resolveConfiguredSanctionRoleId('arrest');
  if (
    rows.some(
      (r) => Number(r.expires_at_ms ?? 0) === 0 || (banRoleId && String(r.role_id ?? '') === banRoleId),
    )
  ) {
    return banRoleId || String(rows.find((r) => Number(r.expires_at_ms ?? 0) === 0 && r.role_id)?.role_id ?? '') || null;
  }
  if (muteRoleId && rows.some((r) => String(r.role_id ?? '') === muteRoleId)) {
    return muteRoleId;
  }
  if (arrestRoleId && rows.some((r) => String(r.role_id ?? '') === arrestRoleId)) {
    return arrestRoleId;
  }
  const first = rows.find((r) => Boolean(r.role_id))?.role_id;
  return first ? String(first) : null;
}

/**
 * Strips all removable non-sanction roles from a sanctioned member so no custom role's
 * channel ALLOW overwrite can bypass `刑務所` / `終身刑`, persisting the removed role IDs
 * in SQLite so they are cleanly restored once all active sanctions end or are lifted.
 */
export async function stripAndSaveOtherMemberRoles(
  storage: PolityStorage,
  guildId: string,
  targetUserId: string,
  guild: { id?: string; members?: { me?: { roles?: { highest?: { position?: number } } } | null } },
  member: {
    id?: string;
    roles?: {
      cache?: { values?: () => Iterable<{ id: string; managed?: boolean; position?: number }> };
      remove?: (roles: string | string[], reason?: string) => Promise<unknown>;
    };
  },
  keepRoleIds: ReadonlySet<string>,
  now: number,
  reason: string,
): Promise<string[]> {
  if (!member.roles?.cache || typeof member.roles.cache.values !== 'function' || typeof member.roles.remove !== 'function') {
    return [];
  }
  const botHighestPos = guild.members?.me?.roles?.highest?.position;
  const toStrip: string[] = [];
  for (const role of member.roles.cache.values()) {
    if (!role || !role.id) continue;
    if (role.id === guildId) continue; // @everyone
    if (role.managed) continue; // Booster / integration / bot roles cannot be removed
    if (keepRoleIds.has(role.id)) continue;
    if (typeof botHighestPos === 'number' && typeof role.position === 'number' && role.position >= botHighestPos) {
      continue;
    }
    toStrip.push(role.id);
  }
  if (toStrip.length === 0) return [];

  const removed: string[] = [];
  try {
    await member.roles.remove(toStrip, reason);
    removed.push(...toStrip);
  } catch {
    for (const rid of toStrip) {
      const ok = await member.roles
        .remove(rid, reason)
        .then(() => true)
        .catch(() => false);
      if (ok) removed.push(rid);
    }
  }

  if (removed.length > 0) {
    const sanctionIds = getAllSanctionRoleIdSet();
    const restorableRemoved = removed.filter((rid) => !sanctionIds.has(rid));
    if (restorableRemoved.length > 0) {
      const kvKey = strippedRolesKvKey(guildId, targetUserId);
      const existing = storage.getLawKv<{ roleIds?: string[] }>('police', kvKey);
      const merged = [...new Set([...(Array.isArray(existing?.roleIds) ? existing.roleIds : []), ...restorableRemoved])];
      storage.setLawKv('police', kvKey, { roleIds: merged, savedAtMs: now }, now);
    }
  }
  return removed;
}

/**
 * Restores previously stripped roles once ALL active sanctions for `(guildId, targetUserId)`
 * have expired, been cancelled, acquitted, or lifted.
 */
export async function restoreStrippedMemberRolesIfClear(
  storage: PolityStorage,
  guildId: string,
  targetUserId: string,
  guild: {
    id?: string;
    roles?: { cache?: { size?: number; get?: (id: string) => { id: string; managed?: boolean; position?: number } | undefined } };
    members?: { me?: { roles?: { highest?: { position?: number } } } | null };
  },
  member: {
    id?: string;
    roles?: { add?: (roles: string | string[], reason?: string) => Promise<unknown> };
  },
  now: number,
  reason: string,
): Promise<string[]> {
  if (activeSanctionRoles(storage, guildId, targetUserId, now).length) return [];

  const kvKey = strippedRolesKvKey(guildId, targetUserId);
  const saved = storage.getLawKv<{ roleIds?: string[] }>('police', kvKey);
  const savedIds = Array.isArray(saved?.roleIds) ? saved.roleIds.filter((id): id is string => typeof id === 'string' && id.length > 0) : [];
  if (savedIds.length === 0) return [];

  if (typeof member.roles?.add !== 'function') return [];

  const sanctionIds = getAllSanctionRoleIdSet();
  const botHighestPos = guild.members?.me?.roles?.highest?.position;
  const hasRoleCache = Boolean(guild.roles?.cache && Number(guild.roles.cache.size ?? 0) > 0 && typeof guild.roles.cache.get === 'function');
  const pending: string[] = [];
  const restorable = savedIds.filter((rid) => {
    if (rid === guildId || sanctionIds.has(rid)) return false;
    if (hasRoleCache) {
      const r = guild.roles!.cache!.get!(rid);
      if (!r || r.managed) return false;
      if (typeof botHighestPos === 'number' && typeof r.position === 'number' && r.position >= botHighestPos) {
        pending.push(rid);
        return false;
      }
    }
    return true;
  });
  // Single-role PUTs are idempotent. Bulk add replaces the entire role set
  // from a potentially stale cache and can put the just-removed role back.
  const restored: string[] = [];
  for (const rid of restorable) {
    if (activeSanctionRoles(storage, guildId, targetUserId, now).length) return restored;
    try {
      await member.roles.add(rid, reason);
      restored.push(rid);
    } catch {
      pending.push(rid);
    }
  }
  // Never overwrite a snapshot saved by a concurrent sanction.
  storage.polityDb.prepare(
    "UPDATE law_kv SET value_json=?, updated_at_ms=? WHERE domain='police' AND key=? AND value_json=?",
  ).run(JSON.stringify(pending.length ? { ...saved, roleIds: pending } : null), now, kvKey, JSON.stringify(saved));
  return restored;
}

/**
 * After revoking or expiring one role sanction row, preserve any remaining active
 * (finite or indefinite) sanction for the same `(guildId, targetUserId, roleId)`
 * instead of prematurely removing the Discord role, and restore previously stripped
 * roles once ZERO active sanctions remain.
 */
export async function reconcileDiscordSanctionOnClear(
  client: Client,
  storage: PolityStorage,
  guildId: string,
  targetUserId: string,
  roleId: string | null,
  now: () => number,
  reason: string,
): Promise<boolean> {
  // Expiry and acquittal still release people during a pause.
  const guild = await client.guilds.fetch(guildId);
  const member = guild && await guild.members.fetch(targetUserId);
  if (!guild || !member) return false;
  const active = () => activeSanctionRoles(storage, guildId, targetUserId, now());
  const removing = roleId && !active().some(row => row.role_id === roleId);
  if (removing) await member.roles.remove(roleId, reason);
  const remaining = active();
  if (remaining.length) {
    const desired = pickHighestPrioritySanctionRoleId(remaining);
    if (!roleId || !desired) return true;
    // Another case may have acquired the same role while removal was in flight.
    if (desired === roleId ? !removing : member.roles.cache?.has(desired)) return true;
    if (resolvePoliceDryRun() || !canAssignRestriction(guild, desired)) return false;
    await member.roles.add(desired, reason);
    if (!active().some(row => row.role_id === desired)) {
      await member.roles.remove(desired, reason);
    }
    return true;
  }
  await restoreStrippedMemberRolesIfClear(storage, guildId, targetUserId, guild, member, now(), reason);
  return !hasStrippedRoles(storage, guildId, targetUserId);
}
