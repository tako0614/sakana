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

const MUTE_DENY_PERMISSIONS = [
  PermissionFlagsBits.SendMessages,
  PermissionFlagsBits.SendMessagesInThreads,
  PermissionFlagsBits.CreatePublicThreads,
  PermissionFlagsBits.CreatePrivateThreads,
  PermissionFlagsBits.AddReactions,
  PermissionFlagsBits.Connect,
  PermissionFlagsBits.Speak,
  PermissionFlagsBits.Stream,
  PermissionFlagsBits.SendVoiceMessages,
] as const;

const BAN_FULL_DENY_PERMISSIONS = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.CreateInstantInvite,
  ...MUTE_DENY_PERMISSIONS,
] as const;

const MUTE_DENY_BITMASK = MUTE_DENY_PERMISSIONS.reduce((acc, bit) => acc | bit, 0n);
const BAN_FULL_DENY_BITMASK = BAN_FULL_DENY_PERMISSIONS.reduce((acc, bit) => acc | bit, 0n);

const MUTE_OVERWRITE_OBJ = {
  SendMessages: false,
  SendMessagesInThreads: false,
  CreatePublicThreads: false,
  CreatePrivateThreads: false,
  AddReactions: false,
  Connect: false,
  Speak: false,
  Stream: false,
  SendVoiceMessages: false,
} as const;

const BAN_FULL_OVERWRITE_OBJ = {
  ViewChannel: false,
  CreateInstantInvite: false,
  ...MUTE_OVERWRITE_OBJ,
} as const;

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

const syncedGuilds = new Set<string>();

/**
 * Idempotently ensures `刑務所` (mute) and `終身刑` (ban-equivalent isolation) have
 * proper channel permission overwrites on every public channel in the guild.
 * - Keeps `#ルール` and `#裁判所` viewable even under `終身刑` so due process remains visible.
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

    const isDueProcessChannel = gch.id === courtChannelId || gch.id === rulesChannelId;

    if (muteRoleId) {
      const existingDeny = gch.permissionOverwrites.cache?.get(muteRoleId)?.deny.bitfield ?? 0n;
      if ((existingDeny & MUTE_DENY_BITMASK) !== MUTE_DENY_BITMASK) {
        try {
          await gch.permissionOverwrites.edit(muteRoleId, MUTE_OVERWRITE_OBJ, {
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
      const targetMask = isDueProcessChannel ? MUTE_DENY_BITMASK : BAN_FULL_DENY_BITMASK;
      const targetObj = isDueProcessChannel ? MUTE_OVERWRITE_OBJ : BAN_FULL_OVERWRITE_OBJ;
      const existingDeny = gch.permissionOverwrites.cache?.get(banRoleId)?.deny.bitfield ?? 0n;
      if ((existingDeny & targetMask) !== targetMask) {
        try {
          await gch.permissionOverwrites.edit(banRoleId, targetObj, {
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

  syncedGuilds.add(guildId);
  if (updated > 0) {
    ctx.log('info', 'Synced sanction role channel overwrites', { guildId, updated, skipped });
  }
  return { updated, skipped };
}
