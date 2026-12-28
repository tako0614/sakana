import { ChannelType, PermissionFlagsBits, type Guild, type GuildChannel } from 'discord.js';
import {
  resolveArrestSanctionRoleId,
  resolveBanSanctionRoleId,
  resolveCourtChannelId,
  resolveMuteSanctionRoleId,
} from '../../config.js';
import type { LawExecutionContext } from '../../constitution/types.js';
import { getReadyDiscordClient } from '../shared/discord.js';
import { formatDurationJa } from '../shared/polity-utils.js';
import type { PoliceSanctionTier } from './api.js';

/**
 * All three roles can read the configured court and use its controls and commands.
 * Only arrested defendants can also reply in trial threads. Other public channels
 * remain hidden, and unrelated private channels keep their existing overwrites.
 */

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

const COURT_ALLOW_ENTRIES = [
  ['ViewChannel', PermissionFlagsBits.ViewChannel],
  ['ReadMessageHistory', PermissionFlagsBits.ReadMessageHistory],
  ['UseApplicationCommands', PermissionFlagsBits.UseApplicationCommands],
] as const;

const ARREST_COURT_ALLOW_ENTRIES = [
  ...COURT_ALLOW_ENTRIES,
  ['SendMessagesInThreads', PermissionFlagsBits.SendMessagesInThreads],
] as const;

const ARREST_COURT_DENY_ENTRIES = [
  ['CreateInstantInvite', PermissionFlagsBits.CreateInstantInvite],
  ['SendMessages', PermissionFlagsBits.SendMessages],
  ['CreatePublicThreads', PermissionFlagsBits.CreatePublicThreads],
  ['CreatePrivateThreads', PermissionFlagsBits.CreatePrivateThreads],
  ['AddReactions', PermissionFlagsBits.AddReactions],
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
  if (tier === 'arrest') return resolveArrestSanctionRoleId();
  if (tier === 'ban') return resolveBanSanctionRoleId();
  return resolveMuteSanctionRoleId();
}

export function resolveSanctionRoleIdForGuild(
  guild: Guild | null | undefined,
  tier: PoliceSanctionTier,
  explicitRoleId?: string | null,
): string | null {
  const id = explicitRoleId?.trim() || resolveConfiguredSanctionRoleId(tier);
  return canAssignRestriction(guild, id) ? id : null;
}

export function canAssignRestriction(guild: Guild | null | undefined, id?: string | null): boolean {
  if (!id || id === guild?.id) return false;
  // Never substitute an unrelated role with a similar name.
  if (guild?.roles?.cache) {
    const role = guild.roles.cache.get(id);
    if (!role || role.managed || role.permissions?.any([
      PermissionFlagsBits.Administrator, PermissionFlagsBits.ManageRoles, PermissionFlagsBits.ManageGuild,
      PermissionFlagsBits.BanMembers, PermissionFlagsBits.KickMembers, PermissionFlagsBits.ModerateMembers,
    ])) return false;
  }
  return true;
}

export function inferSanctionTier(roleId: string | null | undefined, expiresAtMs: number): PoliceSanctionTier {
  if (expiresAtMs === 0) return 'ban';
  const banId = resolveBanSanctionRoleId();
  if (banId && roleId === banId) return 'ban';
  const arrestId = resolveArrestSanctionRoleId();
  if (arrestId && roleId === arrestId) return 'arrest';
  return 'mute';
}

export function formatSanctionMeasureJa(input: {
  readonly tier: PoliceSanctionTier;
  readonly indefinite?: boolean;
  readonly durationMs?: number;
}): string {
  if (input.tier === 'arrest') {
    const dur = typeof input.durationMs === 'number' && input.durationMs > 0 ? `最大${formatDurationJa(input.durationMs)}` : '一時制限';
    return `逮捕（${dur}）`;
  }
  if (input.indefinite || input.tier === 'ban') {
    return '終身刑（無期限）';
  }
  const dur = typeof input.durationMs === 'number' && input.durationMs > 0 ? `（${formatDurationJa(input.durationMs)}）` : '';
  return `参加制限${dur}`;
}

function isEveryonePrivateChannel(ch: GuildChannel, guildId: string): boolean {
  const ow = ch.permissionOverwrites?.cache?.get(guildId);
  return Boolean(ow && (ow.deny.bitfield & PermissionFlagsBits.ViewChannel) !== 0n);
}

function buildApplicablePermObj<V extends boolean>(
  entries: ReadonlyArray<readonly [string, bigint]>,
  mePerms: { has: (bit: bigint) => boolean } | null,
  value: V,
): { readonly mask: bigint; readonly obj: Record<string, V> } {
  let mask = 0n;
  const obj: Record<string, V> = {};
  for (const [key, bit] of entries) {
    if (mePerms && !mePerms.has(bit)) continue;
    mask |= bit;
    obj[key] = value;
  }
  return { mask, obj };
}

function isCourtChannel(ch: GuildChannel, courtChannelId: string | null): boolean {
  return ch.id === courtChannelId && (
    ch.type === ChannelType.GuildForum || ch.type === ChannelType.GuildText || ch.type === ChannelType.GuildAnnouncement
  );
}

async function syncCourtOverwrite(
  isArrest: boolean,
  gch: GuildChannel,
  roleId: string,
  mePerms: { has: (bit: bigint) => boolean } | null,
): Promise<'updated' | 'unchanged' | 'skipped'> {
  const allowTarget = buildApplicablePermObj(isArrest ? ARREST_COURT_ALLOW_ENTRIES : COURT_ALLOW_ENTRIES, mePerms, true);
  const denyTarget = buildApplicablePermObj(isArrest ? ARREST_COURT_DENY_ENTRIES : SILENCE_PERM_ENTRIES, mePerms, false);
  const existing = gch.permissionOverwrites.cache?.get(roleId);
  const existingAllow = existing?.allow.bitfield ?? 0n;
  const existingDeny = existing?.deny.bitfield ?? 0n;

  if (
    (allowTarget.mask === 0n || (existingAllow & allowTarget.mask) === allowTarget.mask) &&
    (denyTarget.mask === 0n || (existingDeny & denyTarget.mask) === denyTarget.mask)
  ) {
    return 'unchanged';
  }

  const combined: Record<string, boolean> = { ...allowTarget.obj, ...denyTarget.obj };
  if (Object.keys(combined).length === 0) return 'skipped';
  try {
    await gch.permissionOverwrites.edit(roleId, combined, {
      reason: isArrest
        ? 'Lexernel: allow court access and trial thread replies during arrest'
        : 'Lexernel: allow court controls and commands without posting during sentence',
    });
    return 'updated';
  } catch {
    return 'skipped';
  }
}

async function syncRoleOverwriteOnChannel(
  gch: GuildChannel,
  roleId: string,
  roleLabel: string,
  mePerms: { has: (bit: bigint) => boolean } | null,
  options: { readonly isCourt: boolean; readonly isArrest: boolean },
): Promise<'updated' | 'unchanged' | 'skipped'> {
  if (options.isCourt) {
    return syncCourtOverwrite(options.isArrest, gch, roleId, mePerms);
  }

  const fullTarget = buildApplicablePermObj(FULL_ISOLATION_PERM_ENTRIES, mePerms, false);
  const silenceTarget = buildApplicablePermObj(SILENCE_PERM_ENTRIES, mePerms, false);
  const existingDeny = gch.permissionOverwrites.cache?.get(roleId)?.deny.bitfield ?? 0n;

  if (fullTarget.mask !== 0n && (existingDeny & fullTarget.mask) === fullTarget.mask) {
    return 'unchanged';
  }

  if (fullTarget.mask !== 0n) {
    try {
      await gch.permissionOverwrites.edit(roleId, fullTarget.obj, {
        reason: `Lexernel: sync ${roleLabel} full-isolation overwrites (ViewChannel hidden)`,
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
        reason: `Lexernel: sync ${roleLabel} silence overwrites`,
      });
      return 'updated';
    } catch {
      return 'skipped';
    }
  }

  return 'skipped';
}

const syncedGuilds = new Set<string>();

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
  const isCourt = isCourtChannel(gch, resolveCourtChannelId());
  if (!isCourt && isEveryonePrivateChannel(gch, guildId)) return { updated: 0, skipped: 1 };

  const client = getReadyDiscordClient(ctx);
  if (!client) return { updated: 0, skipped: 0 };
  const guild = gch.guild ?? (await client.guilds.fetch(guildId).catch(() => null));
  if (!guild) return { updated: 0, skipped: 0 };

  const arrestRoleId = resolveSanctionRoleIdForGuild(guild, 'arrest');
  const muteRoleId = resolveSanctionRoleIdForGuild(guild, 'mute');
  const banRoleId = resolveSanctionRoleIdForGuild(guild, 'ban');
  if (!arrestRoleId && !muteRoleId && !banRoleId) return { updated: 0, skipped: 0 };

  const me = guild.members?.me ?? (client.user?.id ? await guild.members.fetch(client.user.id).catch(() => null) : null);
  const mePerms = me && typeof gch.permissionsFor === 'function' ? gch.permissionsFor(me) : null;
  if (mePerms && !mePerms.has(PermissionFlagsBits.ManageRoles)) {
    return { updated: 0, skipped: 1 };
  }

  let updated = 0;
  let skipped = 0;
  for (const [roleId, label, isArrest] of [
    [arrestRoleId, '逮捕', true],
    [muteRoleId, '刑務所', false],
    [banRoleId, '終身刑', false],
  ] as const) {
    if (!roleId) continue;
    const res = await syncRoleOverwriteOnChannel(gch, roleId, label, mePerms, { isCourt, isArrest });
    if (res === 'updated') updated += 1;
    else if (res === 'skipped') skipped += 1;
  }
  return { updated, skipped };
}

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

  const arrestRoleId = resolveSanctionRoleIdForGuild(guild, 'arrest');
  const muteRoleId = resolveSanctionRoleIdForGuild(guild, 'mute');
  const banRoleId = resolveSanctionRoleIdForGuild(guild, 'ban');
  if (!arrestRoleId && !muteRoleId && !banRoleId) return { updated: 0, skipped: 0 };

  const me = guild.members?.me ?? (client.user?.id ? await guild.members.fetch(client.user.id).catch(() => null) : null);
  const courtChannelId = resolveCourtChannelId();
  let updated = 0;
  let skipped = 0;

  for (const ch of guild.channels.cache.values()) {
    if (!ch || !SYNCABLE_CHANNEL_TYPES.has(ch.type)) continue;
    const gch = ch as GuildChannel;
    if (!gch.permissionOverwrites || typeof gch.permissionOverwrites.edit !== 'function') continue;
    const isCourt = isCourtChannel(gch, courtChannelId);
    if (!isCourt && isEveryonePrivateChannel(gch, guild.id)) {
      skipped += 1;
      continue;
    }

    const mePerms = me && typeof gch.permissionsFor === 'function' ? gch.permissionsFor(me) : null;
    if (mePerms && !mePerms.has(PermissionFlagsBits.ManageRoles)) {
      skipped += 1;
      continue;
    }

    for (const [roleId, label, isArrest] of [
      [arrestRoleId, '逮捕', true],
      [muteRoleId, '刑務所', false],
      [banRoleId, '終身刑', false],
    ] as const) {
      if (!roleId) continue;
      const res = await syncRoleOverwriteOnChannel(gch, roleId, label, mePerms, { isCourt, isArrest });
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
    ctx.log('info', 'Synced sanction & arrest role channel overwrites', { guildId, updated, skipped });
  }
  return { updated, skipped };
}
