import { randomUUID } from 'node:crypto';
import { ChannelType, type Guild, type GuildMember, PermissionFlagsBits } from 'discord.js';
import { db } from '../db.js';
import { civicRolePaused, getActiveConstitution, getGovernanceGuild, writeAudit } from './db.js';
import { getCivicPolicy } from './civic-policy.js';
import {
  type CivicRoleGround,
  type CivicRolePlan,
  type CivicRolePort,
  type CivicRoleRegistration,
  type CivicRoleState,
  planCivicRoles,
  reconcileCivicRoles,
  validateCivicRoleRegistry,
} from './civic-roles.js';
import {
  type CivicRoleAccessProfile,
  hashCivicRoleAccessProfile,
  validateCivicRoleAbility,
  verifyCivicRoleAccess,
} from './civic-role-access.js';

interface Authority {
  registry: readonly CivicRoleRegistration[];
  profiles: readonly CivicRoleAccessProfile[];
  grounds: readonly CivicRoleGround[];
}
interface Receipt {
  guild_id: string;
  user_id: string;
  role_id: string;
  state: 'adding' | 'owned';
  registration_json: string;
  profile_json: string;
}
export class CivicRoleBlockedError extends Error {
  readonly code = 'CIVIC_ROLE_BLOCKED';
}
const block = (message: string): never => {
  throw new CivicRoleBlockedError(message);
};
const snowflake = /^[1-9]\d{16,19}$/;
const LEASE_MS = 120_000;
const rows = db.prepare<[string, string], Receipt>(
  'SELECT * FROM civic_role_receipts WHERE guild_id = ? AND user_id = ? ORDER BY role_id',
);
const one = db.prepare<[string, string, string], Receipt>(
  'SELECT * FROM civic_role_receipts WHERE guild_id = ? AND user_id = ? AND role_id = ?',
);
const drop = db.prepare('DELETE FROM civic_role_receipts WHERE guild_id = ? AND user_id = ? AND role_id = ?');
// Associate grants with all concurrent cases, including a resumed probation. Preserve
// the mapping until the exact receipt disappears, even if a Discord release fails.
const linkGround = db.prepare(`INSERT OR IGNORE INTO civic_effect_roles (case_id,guild_id,user_id,role_id)
  SELECT case_id,guild_id,user_id,? FROM governance_civic_judgments
  WHERE case_id=? AND guild_id=? AND user_id=? AND state IN ('active','applying') AND live=1`);
function rememberGrounds(authority: Authority, registration: CivicRoleRegistration) {
  if (registration.kind === 'arrest') return;
  for (const g of authority.grounds) {
    if (g.status === 'active' && g.kind === registration.kind && g.profileHash === registration.profileHash) {
      linkGround.run(registration.roleId, g.caseId, g.guildId, g.userId);
    }
  }
}
export function civicRoleReceipt(guildId: string, userId: string, roleId: string) {
  return one.get(guildId, userId, roleId)?.state ?? null;
}

/** Includes interrupted add attempts and releases after a statute changes. */
export function civicManagedUsers(guildId: string): string[] {
  if (!snowflake.test(guildId)) block('invalid guild id');
  return db.prepare<[string], { user_id: string }>(
    'SELECT DISTINCT user_id FROM civic_role_receipts WHERE guild_id = ? ORDER BY user_id',
  )
    .all(guildId).map((row) => row.user_id);
}

function memberLease(guildId: string, userId: string) {
  const token = randomUUID();
  const result = db.prepare(`INSERT INTO civic_role_member_leases (guild_id, user_id, token, expires_at)
    VALUES (?, ?, ?, ?) ON CONFLICT (guild_id, user_id) DO UPDATE SET
    token = excluded.token, expires_at = excluded.expires_at
    WHERE civic_role_member_leases.expires_at < ?`)
    .run(guildId, userId, token, Date.now() + LEASE_MS, Date.now());
  if (!result.changes) block('member reconciliation is already leased');
  const heartbeat = setInterval(() => {
    db.prepare(
      'UPDATE civic_role_member_leases SET expires_at = ? WHERE guild_id = ? AND user_id = ? AND token = ?',
    )
      .run(Date.now() + LEASE_MS, guildId, userId, token);
  }, LEASE_MS / 4);
  heartbeat.unref();
  return {
    assert() {
      const current = db.prepare<[string, string, string], { expires_at: number }>(
        'SELECT expires_at FROM civic_role_member_leases WHERE guild_id = ? AND user_id = ? AND token = ?',
      )
        .get(guildId, userId, token);
      if (!current || current.expires_at <= Date.now()) block('member lease expired or changed');
      db.prepare(
        'UPDATE civic_role_member_leases SET expires_at = ? WHERE guild_id = ? AND user_id = ? AND token = ?',
      )
        .run(Date.now() + LEASE_MS, guildId, userId, token);
    },
    release() {
      clearInterval(heartbeat);
      db.prepare('DELETE FROM civic_role_member_leases WHERE guild_id = ? AND user_id = ? AND token = ?')
        .run(guildId, userId, token);
    },
  };
}
type Lease = ReturnType<typeof memberLease>;

function governance(guild: Guild) {
  const row = getGovernanceGuild(guild.id);
  let civic: ReturnType<typeof getCivicPolicy> = null;
  let constitution: ReturnType<typeof getActiveConstitution> = null;
  try {
    constitution = getActiveConstitution(guild.id);
    civic = getCivicPolicy(constitution);
  } catch { /* invalid statute cannot authorize an award */ }
  return {
    live: row?.status === 'active' && row.enforcement_mode === 'live' &&
      !!constitution && !constitution.rules?.recovery && !!civic,
    protectedIds: new Set(
      [
        guild.id,
        row?.trusted_role_id,
        row?.appeal_role_id,
        row?.legislature_role_id,
        row?.judiciary_role_id,
        civic?.observerRoleId,
      ]
        .filter((id): id is string => !!id),
    ),
  };
}
function checked(guild: Guild, userId: string, value: Authority): Authority {
  if (!value.registry.length && !value.profiles.length && !value.grounds.length) return value;
  validateCivicRoleRegistry(value.registry);
  if (
    value.profiles.length !== value.registry.length ||
    new Set(value.profiles.map((p) => p.roleId)).size !== value.profiles.length
  ) block('incomplete profiles');
  const profiles = new Map(value.profiles.map((p) => [p.roleId, p]));
  for (const reg of value.registry) {
    const profile = profiles.get(reg.roleId);
    if (
      governance(guild).protectedIds.has(reg.roleId) || !profile ||
      hashCivicRoleAccessProfile(profile) !== reg.profileHash
    ) block('registered role is protected or profile changed');
  }
  if (value.grounds.some((g) => g.guildId !== guild.id || g.userId !== userId)) block('ground target changed');
  return value;
}
// Only the target's Unknown Member response can retire a receipt after departure.
// Missing actor, guild or permissions and transport errors must remain retryable.
export class TargetDeparted extends Error {}
function isUnknownMember(error: unknown) {
  const e = error as { status?: number; code?: number } | null;
  return e?.status === 404 && e.code === 10007;
}
async function members(guild: Guild, userId: string): Promise<{ target: GuildMember; actor: GuildMember }> {
  const actorId = guild.client.user?.id;
  if (!actorId || !snowflake.test(actorId)) block('bot actor identity unavailable');
  const [target, actor] = await Promise.all([
    guild.members.fetch({ user: userId, force: true, cache: true }).catch((error: unknown) => {
      if (isUnknownMember(error)) throw new TargetDeparted('target left the guild');
      throw error;
    }),
    guild.members.fetch({ user: actorId, force: true, cache: true }),
  ]);
  if (
    target.id !== userId || target.user.id !== userId || target.guild.id !== guild.id ||
    actor.id !== actorId || actor.user.id !== actorId || actor.guild.id !== guild.id
  ) block('Discord member identity changed');
  return { target, actor };
}
async function access(guild: Guild, userId: string, authority: Authority, required: readonly string[]) {
  const { target, actor } = await members(guild, userId);
  const result = await verifyCivicRoleAccess({
    guild,
    target,
    actor,
    registry: authority.registry,
    profiles: authority.profiles,
    requiredRoleIds: required,
  });
  if (
    result.guildId !== guild.id || result.targetUserId !== userId ||
    JSON.stringify(result.requiredRoleIds) !== JSON.stringify(required)
  ) block('access target changed');
}
function audit(guildId: string, userId: string, action: string, detail: Record<string, unknown>) {
  writeAudit({ guildId, actorType: 'system', action, targetType: 'member', targetId: userId, detail });
}
function receiptAuthority(row: Receipt): Authority {
  const reg = JSON.parse(row.registration_json) as CivicRoleRegistration;
  const profile = JSON.parse(row.profile_json) as CivicRoleAccessProfile;
  if (
    reg.roleId !== row.role_id || profile.roleId !== row.role_id ||
    hashCivicRoleAccessProfile(profile) !== reg.profileHash
  ) block('invalid ownership receipt');
  return { registry: [reg], profiles: [profile], grounds: [] };
}
function assertOwnedReceipt(row: Receipt) {
  const current = one.get(row.guild_id, row.user_id, row.role_id);
  if (
    !current || current.state !== 'owned' || current.registration_json !== row.registration_json ||
    current.profile_json !== row.profile_json
  ) block('ownership receipt changed before release');
}
/** A release needs the original role to be unchanged, but not the target's old effective access. */
async function releaseClearance(guild: Guild, userId: string, row: Receipt) {
  const { registry: [reg], profiles: [profile] } = receiptAuthority(row);
  if (!reg || !profile) throw new CivicRoleBlockedError('invalid ownership receipt');
  validateCivicRoleAbility(reg.kind, profile);
  const { target, actor } = await members(guild, userId);
  const [roles, channels] = await Promise.all([
    guild.roles.fetch(undefined, { force: true, cache: true }),
    guild.channels.fetch(undefined, { force: true, cache: true }),
  ]);
  if (
    guild.client.user?.id !== actor.id || target.user.bot || !actor.user.bot ||
    target.id === guild.ownerId || !actor.permissions.has(PermissionFlagsBits.ManageRoles) ||
    actor.roles.highest.comparePositionTo(target.roles.highest) <= 0
  ) block('bot cannot safely remove role from target');
  const role = roles.get(row.role_id);
  if (
    !role || role.guild.id !== guild.id || role.managed || role.id === guild.id ||
    role.permissions.bitfield !== 0n || actor.roles.highest.comparePositionTo(role) <= 0
  ) {
    block('owned role is missing, privileged, mutated, or above the bot');
  }
  const pinned = new Map(profile.channels.map((rule) => [rule.channelId, rule]));
  for (const channel of channels.values()) {
    if (!channel) continue;
    const overwrite = channel.permissionOverwrites.cache.get(row.role_id);
    const rule = pinned.get(channel.id);
    if (!overwrite && !rule) continue;
    if (
      !overwrite || !rule || channel.type !== ChannelType[rule.channelType] ||
      overwrite.allow.bitfield !== 0n ||
      overwrite.deny.bitfield !== rule.deniedAbilities.reduce(
          (bits, ability) => bits | PermissionFlagsBits[ability],
          0n,
        )
    ) {
      block('owned role channel permissions changed');
    }
  }
  if (profile.channels.some((rule) => !channels.has(rule.channelId))) block('owned role channel disappeared');
}
const restrictionUnverifiable = (error: unknown): boolean =>
  /administrator targets are excluded|projected permissions differ outside the pinned denial profile|guaranteed access would be lost|feature role changes no effective permission|custody role changes no effective posting permission/
    .test(String(error));
async function pending(guild: Guild, userId: string) {
  const unresolved = rows.all(guild.id, userId).filter((r) => r.state === 'adding');
  if (!unresolved.length) return false;
  const { target } = await members(guild, userId);
  let ambiguous = false;
  for (const row of unresolved) {
    if (target.roles.cache.has(row.role_id)) ambiguous = true;
    else drop.run(guild.id, userId, row.role_id);
  }
  return ambiguous;
}
function stillRequired(
  guild: Guild,
  userId: string,
  roleId: string,
  authority: () => Authority,
  at: number,
): boolean {
  if (!governance(guild).live) return false;
  const fresh = authority();
  const reg = fresh.registry.find((r) => r.roleId === roleId);
  if (!reg) return false;
  // A possibly valid current ground is enough to stop a release.
  return fresh.grounds.some((g) =>
    g.guildId === guild.id && g.userId === userId &&
    g.kind === reg.kind && g.profileHash === reg.profileHash && g.status === 'active' &&
    g.startedAt <= at && (g.endsAt === null || g.endsAt > at)
  );
}
async function release(
  guild: Guild,
  userId: string,
  row: Receipt,
  lease: Lease,
  authority: () => Authority,
  now: () => number,
  rollback = false,
  invalidAccess = false,
) {
  lease.assert();
  assertOwnedReceipt(row);
  if (!rollback && !invalidAccess && stillRequired(guild, userId, row.role_id, authority, now())) {
    block('fresh ground still requires role');
  }
  if (governance(guild).protectedIds.has(row.role_id)) block('owned role became protected');
  const old = receiptAuthority(row);
  const first = await members(guild, userId);
  if (!first.target.roles.cache.has(row.role_id)) {
    drop.run(guild.id, userId, row.role_id);
    audit(guild.id, userId, 'civic.role.absent', { roleId: row.role_id });
    return;
  }
  await releaseClearance(guild, userId, row);
  lease.assert();
  if (governance(guild).protectedIds.has(row.role_id)) block('role became protected');
  const fresh = await members(guild, userId);
  if (!fresh.target.roles.cache.has(row.role_id)) block('role changed before release');
  await releaseClearance(guild, userId, row);
  lease.assert();
  if (invalidAccess && stillRequired(guild, userId, row.role_id, authority, now())) {
    let unusable = false;
    try {
      await access(guild, userId, old, [row.role_id]);
    } catch (error) {
      if (restrictionUnverifiable(error)) unusable = true;
      else throw error;
    }
    if (!unusable) block('active restriction is enforceable again');
  } else if (!rollback && stillRequired(guild, userId, row.role_id, authority, now())) {
    block('ground changed before release');
  }
  if (governance(guild).protectedIds.has(row.role_id)) block('role became protected before release');
  assertOwnedReceipt(row);
  await fresh.target.roles.remove(row.role_id, 'Civic role ground ended');
  const after = await members(guild, userId);
  if (after.target.roles.cache.has(row.role_id)) block('role removal was not confirmed');
  await releaseClearance(guild, userId, row);
  lease.assert();
  drop.run(guild.id, userId, row.role_id);
  audit(guild.id, userId, 'civic.role.removed', { roleId: row.role_id });
}

/** Only Discord write entry point for civic role effects. Authority callback must read legal state afresh. */
export async function reconcileCivicMember(
  guild: Guild,
  userId: string,
  authority: () => Authority,
  now: () => number = Date.now,
): Promise<CivicRolePlan> {
  if (!snowflake.test(guild.id) || !snowflake.test(userId)) block('invalid guild or user id');
  const lease = memberLease(guild.id, userId);
  try {
    lease.assert();
    const ambiguous = await pending(guild, userId);
    const status = governance(guild);
    let raw: Authority | null = null;
    try {
      raw = authority();
    } catch (error) {
      // When the law itself is unavailable, an old receipt still permits a safe release.
      if (status.live) throw error;
    }
    let active: Authority | null = null;
    let authorityFailure: unknown = null;
    if (status.live && raw) {
      try {
        active = checked(guild, userId, raw);
      } catch (error) {
        authorityFailure = error; /* cleanup remains possible */
      }
    }
    const at = now();
    if (!Number.isSafeInteger(at) || at < 0) block('invalid clock');
    const needed = new Set<string>();
    if (active) {
      for (const ground of active.grounds) {
        if (
          ground.status !== 'active' || ground.startedAt > at ||
          (ground.endsAt !== null && ground.endsAt <= at)
        ) continue;
        const reg = active.registry.find((entry) => entry.kind === ground.kind);
        if (reg && reg.profileHash === ground.profileHash) needed.add(reg.roleId);
      }
    }
    let invalidActiveAccess = false;
    let cleanupFailure: { error: unknown } | undefined;
    for (const row of rows.all(guild.id, userId)) {
      if (row.state !== 'owned') continue;
      try {
        lease.assert();
        let invalidAccess = false;
        if (needed.has(row.role_id)) {
          const registration = active?.registry.find((r) => r.roleId === row.role_id);
          if (active && registration) rememberGrounds(active, registration);
          try {
            // A fast leave/join can remove the role before we ever see Unknown Member.
            // Retire only the stale receipt. The normal grant path rechecks all authority.
            const { target } = await members(guild, userId);
            if (!target.roles.cache.has(row.role_id)) {
              lease.assert();
              assertOwnedReceipt(row);
              drop.run(guild.id, userId, row.role_id);
              audit(guild.id, userId, 'civic.role.absent', { roleId: row.role_id });
              continue;
            }
            await access(guild, userId, receiptAuthority(row), [row.role_id]);
          } catch (error) {
            if (restrictionUnverifiable(error)) invalidAccess = true;
            else throw error;
          }
        }
        if (!needed.has(row.role_id) || invalidAccess) {
          await release(guild, userId, row, lease, authority, now, false, invalidAccess);
          invalidActiveAccess ||= invalidAccess;
        }
      } catch (error) {
        // An unresolved grant must not indefinitely extend an unrelated expired restriction.
        if (error instanceof TargetDeparted) throw error;
        cleanupFailure ??= { error };
      }
    }
    if (cleanupFailure) throw cleanupFailure.error;
    if (ambiguous) block('ambiguous prior add requires review');
    if (invalidActiveAccess) {
      block('active civic role restriction became unenforceable and its owned role was released');
    }
    if (!active) {
      if (rows.all(guild.id, userId).length) block('stale civic effect could not be released');
      if (authorityFailure) block('civic role authority is invalid: ' + String(authorityFailure));
      return { add: [], remove: [], required: [], expiredGroundIds: [] };
    }
    if (!active.registry.length) return { add: [], remove: [], required: [], expiredGroundIds: [] };
    const addedThisRun = new Set<string>();
    const port: CivicRolePort = {
      async withMemberLock(g, u, task) {
        if (g !== guild.id || u !== userId) block('member lock target changed');
        lease.assert();
        return task();
      },
      async readState(g, u): Promise<CivicRoleState> {
        lease.assert();
        if (g !== guild.id || u !== userId) block('role state target changed');
        const current = checked(guild, userId, authority());
        const { target } = await members(guild, userId);
        return {
          guildId: g,
          userId: u,
          registry: current.registry,
          grounds: current.grounds,
          presentRoleIds: [...target.roles.cache.keys()],
          ownedRoleIds: rows.all(g, u).filter((r) => r.state === 'owned').map((r) => r.role_id),
        };
      },
      async verifyAuthority(state, time) {
        lease.assert();
        if (!governance(guild).live) block('civic governance is paused, recovering, or not live');
        const fresh = checked(guild, userId, authority());
        if (
          JSON.stringify(fresh.registry) !== JSON.stringify(state.registry) ||
          JSON.stringify(fresh.grounds) !== JSON.stringify(state.grounds)
        ) block('civic authority changed');
        planCivicRoles(state, time);
      },
      async verifyAccess(state, required) {
        const fresh = checked(guild, userId, authority());
        if (JSON.stringify(fresh.registry) !== JSON.stringify(state.registry)) block('registry changed');
        await access(guild, userId, fresh, required);
      },
      async addRole(g, u, roleId) {
        lease.assert();
        const fresh = checked(guild, userId, authority());
        if (!governance(guild).live || g !== guild.id || u !== userId) block('award authority changed');
        const reg = fresh.registry.find((r) => r.roleId === roleId);
        const profile = fresh.profiles.find((p) => p.roleId === roleId);
        if (!reg || !profile) block('role no longer registered');
        const { target } = await members(guild, userId);
        const existing = rows.all(g, u);
        if (
          existing.some((r) => r.state !== 'owned') ||
          target.roles.cache.has(roleId) || one.get(g, u, roleId)
        ) block('manual or unresolved role add');
        const state: CivicRoleState = {
          guildId: g,
          userId: u,
          registry: fresh.registry,
          grounds: fresh.grounds,
          presentRoleIds: [...target.roles.cache.keys()],
          ownedRoleIds: existing.map((r) => r.role_id),
        };
        const plan = planCivicRoles(state, now());
        if (!plan.add.includes(roleId)) block('fresh ground does not authorize role');
        await access(guild, userId, fresh, plan.required);
        lease.assert();
        const immediate = checked(guild, userId, authority());
        if (
          !governance(guild).live || JSON.stringify(immediate) !== JSON.stringify(fresh) ||
          (await members(guild, userId)).target.roles.cache.has(roleId)
        ) block('authority or member changed before add');
        lease.assert();
        db.transaction(() => {
          if (civicRolePaused(g, roleId)) block('new grants paused pending role release');
          db.prepare(`INSERT INTO civic_role_receipts
          (guild_id, user_id, role_id, state, registration_json, profile_json, updated_at)
          VALUES (?, ?, ?, 'adding', ?, ?, ?)`)
            .run(g, u, roleId, JSON.stringify(reg), JSON.stringify(profile), Date.now());
          rememberGrounds(immediate, reg!);
        })();
        try {
          await target.roles.add(roleId, 'Civic role ground');
          const confirmed = await members(guild, userId);
          if (!confirmed.target.roles.cache.has(roleId)) block('role add was not confirmed');
          lease.assert();
          // A successful add followed by a fresh read is the ownership boundary.
          // If the permission projection fails afterwards, rollback must be able to release our role.
          db.prepare(`UPDATE civic_role_receipts SET state = 'owned', updated_at = ?
            WHERE guild_id = ? AND user_id = ? AND role_id = ? AND state = 'adding'`)
            .run(Date.now(), g, u, roleId);
          addedThisRun.add(roleId);
          audit(g, u, 'civic.role.added', { roleId });
          await access(guild, userId, fresh, plan.required);
          lease.assert();
        } catch (error) {
          try {
            if (!(await members(guild, userId)).target.roles.cache.has(roleId)) drop.run(g, u, roleId);
          } catch { /* retain ambiguous intent */ }
          throw error;
        }
      },
      async removeRole(g, u, roleId) {
        lease.assert();
        if (g !== guild.id || u !== userId) block('release target changed');
        const row = one.get(g, u, roleId);
        if (!row || row.state !== 'owned') block('no owned receipt');
        await release(guild, u, row!, lease, authority, now, addedThisRun.has(roleId));
      },
      async audit(event, detail) {
        audit(guild.id, userId, event, detail);
      },
    };
    return await reconcileCivicRoles(port, guild.id, userId, now);
  } catch (error) {
    if (error instanceof TargetDeparted) {
      const absent = await guild.members.fetch({ user: userId, force: true, cache: false }).then(
        () => false,
        isUnknownMember,
      );
      if (absent) {
        lease.assert();
        db.transaction(() => {
          const retired =
            db.prepare('DELETE FROM civic_role_receipts WHERE guild_id=? AND user_id=?').run(guild.id, userId)
              .changes;
          if (retired) audit(guild.id, userId, 'civic.role.departed', { retired });
        })();
        if (
          !governance(guild).live ||
          !authority().grounds.some((g) =>
            g.status === 'active' && g.startedAt <= now() &&
            (g.endsAt === null || g.endsAt > now())
          )
        ) return { add: [], remove: [], required: [], expiredGroundIds: [] };
        throw error;
      }
    }
    try {
      audit(guild.id, userId, 'civic.roles.adapter_failed', { error: String(error) });
    } catch { /* preserve original error */ }
    throw error;
  } finally {
    lease.release();
  }
}
