import { ChannelType, PermissionFlagsBits, type Guild, type GuildChannel } from 'discord.js';
import {
  resolveBanSanctionRoleId,
  resolveCourtChannelId,
  resolveMuteSanctionRoleId,
  resolveRulesChannelId,
} from '../../config.js';
import type { LawExecutionContext } from '../../constitution/types.js';
import { getReadyDiscordClient } from '../shared/discord.js';
import { formatDurationJa } from '../shared/polity-utils.js';
import type { PoliceSanctionTier } from './api.js';

/**
 * Reversible Sanction Role Resolver & Channel Permission Sync (`laws/police/roles-sync.ts`).
 *
 * All enforcement in Sakana Polity OS uses reversible Discord roles instead of native
 * Discord timeout, kick, or ban:
 *  - `mute` tier (`刑務所`): timed silence across channels & VC (view-only, auto-expires).
 *  - `ban`  tier (`終身刑`): indefinite isolation across normal channels (rules & `#裁判所` stay viewable,
 *    100% reversible via appeal acquittal or Observer `/appeal lift`).
 */

export const MUTE_ROLE_FALLBACK_NAME = '刑務所';
export const BAN_ROLE_FALLBACK_NAME = '終身刑';

const MUTE_PERM_ENTRIES = [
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

const BAN_SILENCE_PERM_ENTRIES = [
  ['CreateInstantInvite', PermissionFlagsBits.CreateInstantInvite],
  ...MUTE_PERM_ENTRIES,
] as const;

const BAN_FULL_PERM_ENTRIES = [
  ['ViewChannel', PermissionFlagsBits.ViewChannel],
  ...BAN_SILENCE_PERM_ENTRIES,
] as const;

const SYNCABLE_CHANNEL_TYPES = new Set<ChannelType>([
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

const syncedGuilds = new Set<string>();

/**
 * Idempotently ensures `刑務所` (mute) and `終身刑` (ban-equivalent isolation) have
 * proper channel permission overwrites on every public channel in the guild.
 * - Filters deny bits to permissions the bot holds in each channel so read-only channels still sync cleanly.
 * - Tries `ViewChannel: false` for `終身刑` on non-court/non-rule channels, and gracefully falls back to
 *   full silence + invite deny when Discord 50013 restricts non-Admin `ViewChannel` denial.
 * - Makes ZERO Discord writes on channels that already carry the required deny bitmask.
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
  const courtChannelId = resolveCourtChannelId();
  const rulesChannelId = resolveRulesChannelId();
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
    const isDueProcessChannel = gch.id === courtChannelId || gch.id === rulesChannelId;

    if (muteRoleId) {
      const target = buildApplicableDeny(MUTE_PERM_ENTRIES, mePerms);
      const existingDeny = gch.permissionOverwrites.cache?.get(muteRoleId)?.deny.bitfield ?? 0n;
      if (target.mask !== 0n && (existingDeny & target.mask) !== target.mask) {
        try {
          await gch.permissionOverwrites.edit(muteRoleId, target.obj, {
            reason: 'Polity OS: sync 刑務所 sanction role overwrites',
          });
          updated += 1;
          await new Promise((r) => setTimeout(r, 150));
        } catch {
          skipped += 1;
        }
      }
    }

    if (banRoleId) {
      const silenceTarget = buildApplicableDeny(isDueProcessChannel ? MUTE_PERM_ENTRIES : BAN_SILENCE_PERM_ENTRIES, mePerms);
      const fullTarget = isDueProcessChannel ? silenceTarget : buildApplicableDeny(BAN_FULL_PERM_ENTRIES, mePerms);
      const existingDeny = gch.permissionOverwrites.cache?.get(banRoleId)?.deny.bitfield ?? 0n;
      // Already meets at least full silence + invite deny -> no redundant API call on reboot.
      if (silenceTarget.mask !== 0n && (existingDeny & silenceTarget.mask) !== silenceTarget.mask) {
        let applied = false;
        if (fullTarget.mask !== silenceTarget.mask) {
          try {
            await gch.permissionOverwrites.edit(banRoleId, fullTarget.obj, {
              reason: 'Polity OS: sync 終身刑 sanction role overwrites',
            });
            updated += 1;
            applied = true;
            await new Promise((r) => setTimeout(r, 150));
          } catch {
            // Non-Administrator bots cannot always set ViewChannel: false (Discord 50013); fall back to full silence + invite deny.
          }
        }
        if (!applied) {
          try {
            await gch.permissionOverwrites.edit(banRoleId, silenceTarget.obj, {
              reason: 'Polity OS: sync 終身刑 sanction role overwrites',
            });
            updated += 1;
            await new Promise((r) => setTimeout(r, 150));
          } catch {
            skipped += 1;
          }
        }
      }
    }
  }

  syncedGuilds.add(guildId);
  if (updated > 0) {
    ctx.log('info', 'Synced sanction role channel overwrites', { guildId, updated, skipped });
  }
  return { updated, skipped };
}
