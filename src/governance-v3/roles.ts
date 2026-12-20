import { readFileSync } from 'node:fs';
import type { Guild } from 'discord.js';
import { store } from './schema.js';
import {
  canonicalJson,
  isRecord,
  sha256,
  type RoleBinding,
  type SanctionKind,
  type SanctionRecord,
} from './types.js';

interface ManifestFile {
  version: number;
  guilds: Record<string, Array<{ kind: string; profile: Record<string, unknown> }>>;
}

let cachedPath: string | null = null;
let cachedManifest: ManifestFile | null = null;

function loadManifest(): ManifestFile | null {
  const path = process.env.GOVERNANCE_CIVIC_ROLE_MANIFEST?.trim() ?? '';
  if (!path) return null;
  if (cachedPath === path && cachedManifest) return cachedManifest;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    if (isRecord(parsed) && isRecord(parsed.guilds)) {
      cachedPath = path;
      cachedManifest = parsed as unknown as ManifestFile;
      return cachedManifest;
    }
  } catch (error) {
    console.error('[gov3] Failed to read role manifest:', path, error);
  }
  return null;
}

export function clearRoleManifestCache(): void {
  cachedPath = null;
  cachedManifest = null;
}

export function getRegisteredRoleBindings(guildId: string): RoleBinding[] {
  const manifest = loadManifest();
  const entries = manifest?.guilds?.[guildId];
  if (!Array.isArray(entries)) return [];
  const bindings: RoleBinding[] = [];
  for (const entry of entries) {
    if (!isRecord(entry) || typeof entry.kind !== 'string' || !isRecord(entry.profile)) continue;
    const roleId = typeof entry.profile.roleId === 'string' ? entry.profile.roleId.trim() : '';
    if (!roleId) continue;
    const channels = Array.isArray(entry.profile.channels)
      ? entry.profile.channels
          .filter(isRecord)
          .map((c) => ({
            channelId: String(c.channelId ?? ''),
            channelType: String(c.channelType ?? 'GuildText'),
            deniedAbilities: Array.isArray(c.deniedAbilities) ? c.deniedAbilities.map(String) : [],
          }))
      : [];
    const guaranteedAccess = Array.isArray(entry.profile.guaranteedAccess)
      ? entry.profile.guaranteedAccess
          .filter(isRecord)
          .map((c) => ({
            channelId: String(c.channelId ?? ''),
            channelType: String(c.channelType ?? 'GuildText'),
            abilities: Array.isArray(c.abilities) ? c.abilities.map(String) : [],
          }))
      : [];
    bindings.push({
      kind: entry.kind as RoleBinding['kind'],
      roleId,
      channels,
      guaranteedAccess,
      profileHash: sha256(canonicalJson(entry.profile)),
    });
  }
  return bindings;
}

export function findRoleBinding(guildId: string, kind: SanctionKind | 'arrest'): RoleBinding | null {
  return getRegisteredRoleBindings(guildId).find((b) => b.kind === kind) ?? null;
}

export async function applySanctionRole(
  guild: Guild,
  userId: string,
  roleId: string,
  reason: string,
): Promise<boolean> {
  const cfg = store.getGuild(guild.id);
  if (!cfg || cfg.enforcement_mode !== 'live') return false;
  const member = await guild.members.fetch(userId).catch(() => null);
  if (!member || member.user.bot) return false;
  if (member.roles.cache.has(roleId)) return true;
  await member.roles.add(roleId, reason.slice(0, 400));
  return true;
}

export async function removeSanctionRole(
  guild: Guild,
  userId: string,
  roleId: string,
  reason: string,
): Promise<boolean> {
  const cfg = store.getGuild(guild.id);
  if (!cfg || cfg.enforcement_mode !== 'live') return false;
  const member = await guild.members.fetch(userId).catch(() => null);
  if (!member) return false;
  if (!member.roles.cache.has(roleId)) return true;
  await member.roles.remove(roleId, reason.slice(0, 400));
  return true;
}

export async function applyMemberTimeout(
  guild: Guild,
  userId: string,
  durationSeconds: number,
  reason: string,
): Promise<boolean> {
  const cfg = store.getGuild(guild.id);
  if (!cfg || cfg.enforcement_mode !== 'live') return false;
  const member = await guild.members.fetch(userId).catch(() => null);
  if (!member || member.user.bot || typeof member.timeout !== 'function') return false;
  const clampedMs = Math.max(60_000, Math.min(28 * 86_400_000, Math.floor(durationSeconds * 1000)));
  await member.timeout(clampedMs, reason.slice(0, 400));
  return true;
}

export async function clearMemberTimeout(
  guild: Guild,
  userId: string,
  reason: string,
): Promise<boolean> {
  const cfg = store.getGuild(guild.id);
  if (!cfg || cfg.enforcement_mode !== 'live') return false;
  const member = await guild.members.fetch(userId).catch(() => null);
  if (!member || typeof member.timeout !== 'function') return false;
  await member.timeout(null, reason.slice(0, 400));
  return true;
}

/** Re-apply active sanctions if a sanctioned member leaves and rejoins. */
export async function restoreSanctionsOnJoin(guild: Guild, userId: string): Promise<void> {
  const cfg = store.getGuild(guild.id);
  if (!cfg || cfg.status !== 'active' || cfg.enforcement_mode !== 'live') return;
  const active = store.listActiveSanctions(guild.id, userId);
  const now = Date.now();
  for (const s of active) {
    if (s.ends_at !== null && s.ends_at <= now) continue;
    if (s.kind === 'timeout' && s.ends_at !== null) {
      const remainingSec = Math.ceil((s.ends_at - now) / 1000);
      if (remainingSec >= 60) {
        await applyMemberTimeout(guild, userId, remainingSec, `再参加に伴う有効な利用制限 #${s.case_id} の継続適用`).catch(
          (error) => console.error('[gov3] restoreSanctionsOnJoin timeout failed:', guild.id, userId, error),
        );
      }
      continue;
    }
    if (!s.role_id) continue;
    await applySanctionRole(guild, userId, s.role_id, `再参加に伴う有効な利用制限 #${s.case_id} の継続適用`).catch(
      (error) => console.error('[gov3] restoreSanctionsOnJoin failed:', guild.id, userId, error),
    );
  }
}

/** Lift all expired timed sanctions cleanly (role-refcount safe when multiple sanctions share a role). */
export async function expireDueSanctions(guild: Guild, now = Date.now()): Promise<number> {
  const due = store.listDueSanctions(guild.id, now);
  let released = 0;
  for (const sanction of due) {
    try {
      const stillNeeded = Boolean(
        sanction.role_id &&
          store.hasOtherActiveSanctionWithRole(guild.id, sanction.user_id, sanction.role_id, sanction.id),
      );
      if (sanction.role_id && !stillNeeded) {
        await removeSanctionRole(guild, sanction.user_id, sanction.role_id, `事件 #${sanction.case_id} の処分期間満了`);
      }
      store.updateSanctionStatus(sanction.id, 'expired', {}, now);
      store.audit(guild.id, 'system', 'sanction.expired', 'sanction', sanction.id, {
        caseId: sanction.case_id,
        userId: sanction.user_id,
        kind: sanction.kind,
        roleRetainedByOtherSanction: stillNeeded,
      }, now);
      released++;
    } catch (error) {
      console.error('[gov3] expireDueSanctions failed for sanction', sanction.id, error);
    }
  }
  return released;
}

/** Revoke a specific active sanction (for pardon or constitutional invalidation; role-refcount safe). */
export async function revokeSanction(
  guild: Guild,
  sanction: SanctionRecord,
  mode: 'pardoned' | 'revoked',
  detail: { pardonedBy?: string; reason: string },
  now = Date.now(),
): Promise<void> {
  const stillNeeded = Boolean(
    sanction.role_id &&
      store.hasOtherActiveSanctionWithRole(guild.id, sanction.user_id, sanction.role_id, sanction.id),
  );
  if (sanction.kind === 'timeout') {
    await clearMemberTimeout(guild, sanction.user_id, detail.reason).catch(() => {});
  } else if (sanction.role_id && !stillNeeded) {
    await removeSanctionRole(guild, sanction.user_id, sanction.role_id, detail.reason);
  }
  store.updateSanctionStatus(
    sanction.id,
    mode,
    { pardonedBy: detail.pardonedBy, revokedReason: detail.reason },
    now,
  );
  store.audit(guild.id, detail.pardonedBy ?? 'system', `sanction.${mode}`, 'sanction', sanction.id, {
    caseId: sanction.case_id,
    userId: sanction.user_id,
    kind: sanction.kind,
    reason: detail.reason,
    roleRetainedByOtherSanction: stillNeeded,
  }, now);
}
