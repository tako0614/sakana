import { ChannelType, PermissionFlagsBits, type Guild, type GuildChannel } from 'discord.js';
import {
  resolveBanSanctionRoleId,
  resolveMuteSanctionRoleId,
} from '../../config.js';
import type { LawExecutionContext } from '../../constitution/types.js';
import { getReadyDiscordClient } from '../shared/discord.js';
import { formatDurationJa } from '../shared/polity-utils.js';
import type { PoliceSanctionTier } from './api.js';

/**
 * Reversible Sanction Role Resolver & Channel Permission Sync (`laws/police/roles-sync.ts`).
 *
 * Both `刑務所` (`mute`, timed) and `終身刑` (`ban`, indefinite) apply FULL channel-hiding
 * isolation (`ViewChannel: false` + invite/chat/VC deny) across ALL public channels and
 * categories — combined with stripping all other removable roles on sanction — so sanctioned
 * users cannot browse channel member lists to spam unsolicited DMs or friend requests.
 * Appeals remain 100% accessible anytime via Bot DM or Web Court (`/court`).
 */

export const MUTE_ROLE_FALLBACK_NAME = '刑務所';
export const BAN_ROLE_FALLBACK_NAME = '終身刑';

const SILENCE_PERM_ENTRIES = [
  ['CreateInstantInvite', PermissionFlagsBits.CreateInstantInvite],
  ['SendMessages', PermissionFlagsBits.SendMessages],
  ['SendMessagesInThreads', PermissionFlagsBits.SendMessagesInThreads],
  ['CreatePublicThreads', PermissionFlagsBits.CreatePublicThreads],
  ['CreatePrivateThreads', PermissionFlagsBits.CreatePrivateThreads],
  ['AddReactions', PermissionFlagsBits.AddReactions],
  ['Connect', PermissionFlagsBits.Connect],
  ['Speak', PermissionFlagsBits.Speak],
  ['Stream', PermissionFlagsBits.Stream],
  ['SendVoiceMessages', PermissionFlagsBits.SendVoiceMessages],
] as const;

const FULL_ISOLATION_PERM_ENTRIES = [
  ['ViewChannel', PermissionFlagsBits.ViewChannel],
  ...SILENCE_PERM_ENTRIES,
] as const;

const SYNCABLE_CHANNEL_TYPES = new Set<ChannelType>([
  ChannelType.GuildCategory,
  ChannelType.GuildText,
  ChannelType.GuildAnnouncement,
  ChannelType.GuildForum,
  ChannelType.GuildVoice,
  ChannelType.GuildStageVoice,
]);

export function resolveConfiguredSanctionRoleId(tier: PoliceSanctionTier): string | null {
  return tier === 'ban' ? resolveBanSanctionRoleId() : resolveMuteSanctionRoleId();
}

export function resolveSanctionRoleIdForGuild(
  guild: Guild | null | undefined,
  tier: PoliceSanctionTier,
  explicitRoleId?: string | null,
): string | null {
  if (explicitRoleId && explicitRoleId.trim()) return explicitRoleId.trim();
  const configured = resolveConfiguredSanctionRoleId(tier);
  if (guild?.roles?.cache) {
    if (configured && guild.roles.cache.has(configured)) return configured;
    const fallbackName = tier === 'ban' ? BAN_ROLE_FALLBACK_NAME : MUTE_ROLE_FALLBACK_NAME;
    for (const role of guild.roles.cache.values()) {
      if (role?.name === fallbackName) return role.id;
    }
  }
  return configured;
}

export function inferSanctionTier(roleId: string | null | undefined, expiresAtMs: number): PoliceSanctionTier {
  if (expiresAtMs === 0) return 'ban';
  const banId = resolveBanSanctionRoleId();
  if (banId && roleId === banId) return 'ban';
  return 'mute';
}

export function formatSanctionMeasureJa(input: {
  readonly tier: PoliceSanctionTier;
  readonly indefinite?: boolean;
  readonly durationMs?: number;
}): string {
  if (input.indefinite || input.tier === 'ban') {
    return '隔離ロール（終身刑・無期限）';
  }
  const dur = typeof input.durationMs === 'number' && input.durationMs > 0 ? ` ${formatDurationJa(input.durationMs)}` : '';
  return `制限ロール（刑務所）${dur}`;
}

function isEveryonePrivateChannel(ch: GuildChannel, guildId: string): boolean {
  const ow = ch.permissionOverwrites?.cache?.get(guildId);
  return Boolean(ow && (ow.deny.bitfield & PermissionFlagsBits.ViewChannel) !== 0n);
}

function buildApplicableDeny(
  entries: ReadonlyArray<readonly [string, bigint]>,
  mePerms: { has: (bit: bigint) => boolean } | null,
): { readonly mask: bigint; readonly obj: Record<string, false> } {
  let mask = 0n;
  const obj: Record<string, false> = {};
  for (const [key, bit] of entries) {
    if (mePerms && !mePerms.has(bit)) continue;
    mask |= bit;
    obj[key] = false;
  }
  return { mask, obj };
}

async function syncRoleOverwriteOnChannel(
  gch: GuildChannel,
  roleId: string,
  roleLabel: string,
  mePerms: { has: (bit: bigint) => boolean } | null,
): Promise<'updated' | 'unchanged' | 'skipped'> {
  const fullTarget = buildApplicableDeny(FULL_ISOLATION_PERM_ENTRIES, mePerms);
  const silenceTarget = buildApplicableDeny(SILENCE_PERM_ENTRIES, mePerms);
  const existingDeny = gch.permissionOverwrites.cache?.get(roleId)?.deny.bitfield ?? 0n;

  if (fullTarget.mask !== 0n && (existingDeny & fullTarget.mask) === fullTarget.mask) {
    return 'unchanged';
  }

  if (fullTarget.mask !== 0n) {
    try {
      await gch.permissionOverwrites.edit(roleId, fullTarget.obj, {
        reason: `Polity OS: sync ${roleLabel} full-isolation overwrites (ViewChannel hidden)`,
      });
      return 'updated';
    } catch {
      // Non-Administrator bots may hit 50013 on a few restricted channels when denying ViewChannel;
      // fall back cleanly to full silence + invite deny if not already present.
    }
  }

  if (silenceTarget.mask !== 0n && (existingDeny & silenceTarget.mask) !== silenceTarget.mask) {
    try {
      await gch.permissionOverwrites.edit(roleId, silenceTarget.obj, {
        reason: `Polity OS: sync ${roleLabel} silence overwrites`,
      });
      return 'updated';
    } catch {
      return 'skipped';
    }
  }

  return 'skipped';
}

const syncedGuilds = new Set<string>();

/**
 * Syncs `刑務所` and `終身刑` full-isolation (`ViewChannel: false`) overwrites onto a
 * single channel (used on `channelCreate` so brand-new channels stay hidden immediately).
 */
export async function syncSingleChannelSanctionOverwrites(
  ctx: LawExecutionContext,
  guildId: string,
  rawChannel: unknown,
): Promise<{ readonly updated: number; readonly skipped: number }> {
  if (!rawChannel || typeof rawChannel !== 'object') return { updated: 0, skipped: 0 };
  const gch = rawChannel as GuildChannel;
  if (!SYNCABLE_CHANNEL_TYPES.has(gch.type)) return { updated: 0, skipped: 0 };
  if (!gch.permissionOverwrites || typeof gch.permissionOverwrites.edit !== 'function') {
    return { updated: 0, skipped: 0 };
  }
  if (isEveryonePrivateChannel(gch, guildId)) return { updated: 0, skipped: 1 };

  const client = getReadyDiscordClient(ctx);
  if (!client) return { updated: 0, skipped: 0 };
  const guild = gch.guild ?? (await client.guilds.fetch(guildId).catch(() => null));
  if (!guild) return { updated: 0, skipped: 0 };

  const muteRoleId = resolveSanctionRoleIdForGuild(guild, 'mute');
  const banRoleId = resolveSanctionRoleIdForGuild(guild, 'ban');
  if (!muteRoleId && !banRoleId) return { updated: 0, skipped: 0 };

  const me = guild.members?.me ?? (client.user?.id ? await guild.members.fetch(client.user.id).catch(() => null) : null);
  const mePerms = me && typeof gch.permissionsFor === 'function' ? gch.permissionsFor(me) : null;
  if (mePerms && !mePerms.has(PermissionFlagsBits.ManageRoles)) {
    return { updated: 0, skipped: 1 };
  }

  let updated = 0;
  let skipped = 0;
  for (const [roleId, label] of [
    [muteRoleId, '刑務所'],
    [banRoleId, '終身刑'],
  ] as const) {
    if (!roleId) continue;
    const res = await syncRoleOverwriteOnChannel(gch, roleId, label, mePerms);
    if (res === 'updated') updated += 1;
    else if (res === 'skipped') skipped += 1;
  }
  return { updated, skipped };
}

/**
 * Idempotently ensures BOTH `刑務所` (mute) and `終身刑` (ban-equivalent isolation) deny
 * `ViewChannel` + invite + send + VC across EVERY public channel & category in the guild,
 * preventing sanctioned users from seeing member lists to spam DMs or friend requests.
 */
export async function syncSanctionRoleOverwrites(
  ctx: LawExecutionContext,
  guildId: string,
  options: { readonly force?: boolean } = {},
): Promise<{ readonly updated: number; readonly skipped: number }> {
  if (!options.force && syncedGuilds.has(guildId)) {
    return { updated: 0, skipped: 0 };
  }
  const client = getReadyDiscordClient(ctx);
  if (!client) return { updated: 0, skipped: 0 };

  const guild = await client.guilds.fetch(guildId).catch(() => null);
  if (!guild) return { updated: 0, skipped: 0 };
  await guild.roles.fetch().catch(() => null);
  await guild.channels.fetch().catch(() => null);

  const muteRoleId = resolveSanctionRoleIdForGuild(guild, 'mute');
  const banRoleId = resolveSanctionRoleIdForGuild(guild, 'ban');
  if (!muteRoleId && !banRoleId) return { updated: 0, skipped: 0 };

  const me = guild.members?.me ?? (client.user?.id ? await guild.members.fetch(client.user.id).catch(() => null) : null);
  let updated = 0;
  let skipped = 0;

  for (const ch of guild.channels.cache.values()) {
    if (!ch || !SYNCABLE_CHANNEL_TYPES.has(ch.type)) continue;
    const gch = ch as GuildChannel;
    if (!gch.permissionOverwrites || typeof gch.permissionOverwrites.edit !== 'function') continue;
    if (isEveryonePrivateChannel(gch, guild.id)) {
      skipped += 1;
      continue;
    }

    const mePerms = me && typeof gch.permissionsFor === 'function' ? gch.permissionsFor(me) : null;
    if (mePerms && !mePerms.has(PermissionFlagsBits.ManageRoles)) {
      skipped += 1;
      continue;
    }

    for (const [roleId, label] of [
      [muteRoleId, '刑務所'],
      [banRoleId, '終身刑'],
    ] as const) {
      if (!roleId) continue;
      const res = await syncRoleOverwriteOnChannel(gch, roleId, label, mePerms);
      if (res === 'updated') {
        updated += 1;
        await new Promise((r) => setTimeout(r, 120));
      } else if (res === 'skipped') {
        skipped += 1;
      }
    }
  }

  syncedGuilds.add(guildId);
  if (updated > 0) {
    ctx.log('info', 'Synced full-isolation sanction role channel overwrites', { guildId, updated, skipped });
  }
  return { updated, skipped };
}
