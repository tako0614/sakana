import { createHash } from 'node:crypto';
import {
  ChannelType,
  type Guild,
  type GuildMember,
  type NonThreadGuildBasedChannel,
  PermissionFlagsBits,
  type Role,
} from 'discord.js';
import { CIVIC_ROLE_KINDS, type CivicRoleKind, type CivicRoleRegistration } from './civic-roles.js';

export const CIVIC_ROLE_ACCESS_ABILITIES = [
  'ViewChannel',
  'ReadMessageHistory',
  'SendMessages',
  'SendMessagesInThreads',
  'AddReactions',
  'Connect',
  'Speak',
  'Stream',
  'CreatePublicThreads',
  'CreatePrivateThreads',
  'UseApplicationCommands',
  'AttachFiles',
  'EmbedLinks',
  'UseExternalEmojis',
  'UseExternalStickers',
  'CreateInstantInvite',
  'UseSoundboard',
  'SendVoiceMessages',
] as const;
export type CivicRoleAccessAbility = (typeof CIVIC_ROLE_ACCESS_ABILITIES)[number];
export type CivicRoleAccessChannelType =
  | 'GuildText'
  | 'GuildAnnouncement'
  | 'GuildVoice'
  | 'GuildStageVoice'
  | 'GuildForum'
  | 'GuildMedia'
  | 'GuildCategory';

export interface CivicRoleAccessChannelRule {
  channelId: string;
  channelType: CivicRoleAccessChannelType;
  deniedAbilities: readonly CivicRoleAccessAbility[];
}
export interface CivicRoleAccessGuarantee {
  channelId: string;
  channelType: CivicRoleAccessChannelType;
  abilities: readonly CivicRoleAccessAbility[];
}
export interface CivicRoleAccessProfile {
  version: 1;
  roleId: string;
  channels: readonly CivicRoleAccessChannelRule[];
  guaranteedAccess: readonly CivicRoleAccessGuarantee[];
}

const ABILITY_BITS: Readonly<Record<CivicRoleAccessAbility, bigint>> = {
  ViewChannel: PermissionFlagsBits.ViewChannel,
  ReadMessageHistory: PermissionFlagsBits.ReadMessageHistory,
  SendMessages: PermissionFlagsBits.SendMessages,
  SendMessagesInThreads: PermissionFlagsBits.SendMessagesInThreads,
  AddReactions: PermissionFlagsBits.AddReactions,
  Connect: PermissionFlagsBits.Connect,
  Speak: PermissionFlagsBits.Speak,
  Stream: PermissionFlagsBits.Stream,
  CreatePublicThreads: PermissionFlagsBits.CreatePublicThreads,
  CreatePrivateThreads: PermissionFlagsBits.CreatePrivateThreads,
  UseApplicationCommands: PermissionFlagsBits.UseApplicationCommands,
  AttachFiles: PermissionFlagsBits.AttachFiles,
  EmbedLinks: PermissionFlagsBits.EmbedLinks,
  UseExternalEmojis: PermissionFlagsBits.UseExternalEmojis,
  UseExternalStickers: PermissionFlagsBits.UseExternalStickers,
  CreateInstantInvite: PermissionFlagsBits.CreateInstantInvite,
  UseSoundboard: PermissionFlagsBits.UseSoundboard,
  SendVoiceMessages: PermissionFlagsBits.SendVoiceMessages,
};
const ABILITY_SET = new Set<string>(CIVIC_ROLE_ACCESS_ABILITIES);
const CHANNEL_TYPES: Readonly<Record<CivicRoleAccessChannelType, ChannelType>> = {
  GuildText: ChannelType.GuildText,
  GuildAnnouncement: ChannelType.GuildAnnouncement,
  GuildVoice: ChannelType.GuildVoice,
  GuildStageVoice: ChannelType.GuildStageVoice,
  GuildForum: ChannelType.GuildForum,
  GuildMedia: ChannelType.GuildMedia,
  GuildCategory: ChannelType.GuildCategory,
};
const SNOWFLAKE = /^[1-9]\d{16,19}$/;
const PROFILE_KEYS = ['version', 'roleId', 'channels', 'guaranteedAccess'];
const DENY_KEYS = ['channelId', 'channelType', 'deniedAbilities'];
const GUARANTEE_KEYS = ['channelId', 'channelType', 'abilities'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}
function sortedUniqueAbilities(value: unknown, label: string): CivicRoleAccessAbility[] {
  if (
    !Array.isArray(value) || value.length === 0 ||
    value.some((item) => typeof item !== 'string' || !ABILITY_SET.has(item))
  ) {
    throw new Error(`${label}: unsupported or empty ability list`);
  }
  const abilities = value as CivicRoleAccessAbility[];
  if (new Set(abilities).size !== abilities.length) throw new Error(`${label}: duplicate ability`);
  return [...abilities].sort();
}
function validateChannel(channelId: unknown, channelType: unknown): asserts channelId is string {
  if (
    typeof channelId !== 'string' || !SNOWFLAKE.test(channelId) ||
    typeof channelType !== 'string' || !Object.hasOwn(CHANNEL_TYPES, channelType)
  ) {
    throw new Error('profile contains an invalid channel id or unsupported channel type');
  }
}

type FeatureRoleRule = {
  channelTypes: readonly CivicRoleAccessChannelType[];
  abilities: readonly CivicRoleAccessAbility[];
};
const CUSTODY_DENIALS: readonly CivicRoleAccessAbility[] = [
  'CreatePrivateThreads',
  'CreatePublicThreads',
  'SendMessages',
  'SendMessagesInThreads',
];
const CUSTODY_ROLE_KINDS: readonly CivicRoleKind[] = ['arrest', 'prison', 'life'];
const FEATURE_ROLE_RULES: Partial<Record<CivicRoleKind, FeatureRoleRule>> = {
  attachments: {
    channelTypes: ['GuildText', 'GuildAnnouncement', 'GuildVoice', 'GuildStageVoice', 'GuildForum', 'GuildMedia'],
    abilities: ['AttachFiles'],
  },
  threads: { channelTypes: ['GuildText', 'GuildForum', 'GuildMedia'], abilities: [] },
  stream: { channelTypes: ['GuildVoice'], abilities: ['Stream'] },
  soundboard: { channelTypes: ['GuildVoice'], abilities: ['UseSoundboard'] },
  voice_messages: {
    channelTypes: ['GuildText', 'GuildAnnouncement', 'GuildVoice', 'GuildStageVoice', 'GuildForum', 'GuildMedia'],
    abilities: ['SendVoiceMessages'],
  },
  invites: {
    channelTypes: ['GuildText', 'GuildAnnouncement', 'GuildVoice', 'GuildStageVoice', 'GuildForum', 'GuildMedia'],
    abilities: ['CreateInstantInvite'],
  },
};

/** Validates that a feature role grants only its one named Discord capability restriction. */
export function validateCivicRoleAbility(kind: CivicRoleKind, input: CivicRoleAccessProfile): void {
  const profile = validateCivicRoleAccessProfile(input);
  if (!CIVIC_ROLE_KINDS.includes(kind)) throw new Error('unsupported civic role kind');
  if (CUSTODY_ROLE_KINDS.includes(kind)) {
    for (const channel of profile.channels) {
      if (channel.channelType !== 'GuildText') {
        throw new Error(`${kind}: custody restrictions support GuildText channels only`);
      }
      if (
        channel.deniedAbilities.length !== CUSTODY_DENIALS.length ||
        CUSTODY_DENIALS.some((ability) => !channel.deniedAbilities.includes(ability))
      ) {
        throw new Error(`${kind}: custody profile must deny exactly the fixed communication abilities`);
      }
    }
    return;
  }
  const featureRule = FEATURE_ROLE_RULES[kind];
  if (!featureRule) return;
  for (const channel of profile.channels) {
    if (!featureRule.channelTypes.includes(channel.channelType)) {
      throw new Error(`${kind}: unsupported channel type for this feature restriction`);
    }
    const expected: readonly CivicRoleAccessAbility[] = kind === 'threads'
      ? channel.channelType === 'GuildText' ? ['CreatePrivateThreads', 'CreatePublicThreads'] : ['SendMessages']
      : featureRule.abilities;
    if (
      channel.deniedAbilities.length !== expected.length ||
      expected.some((ability) => !channel.deniedAbilities.includes(ability))
    ) {
      throw new Error(`${kind}: profile must deny exactly its designated capability`);
    }
  }
}

/** Strict validator for persisted/statute JSON; returns a fresh canonical plain object. */
export function validateCivicRoleAccessProfile(value: unknown): CivicRoleAccessProfile {
  if (
    !isRecord(value) || !exactKeys(value, PROFILE_KEYS) || value.version !== 1 ||
    typeof value.roleId !== 'string' || !SNOWFLAKE.test(value.roleId) ||
    !Array.isArray(value.channels) || value.channels.length === 0 || !Array.isArray(value.guaranteedAccess)
  ) {
    throw new Error('invalid civic role access profile shape');
  }
  const channels: CivicRoleAccessChannelRule[] = value.channels.map((raw): CivicRoleAccessChannelRule => {
    if (!isRecord(raw) || !exactKeys(raw, DENY_KEYS)) throw new Error('invalid denied channel profile shape');
    validateChannel(raw.channelId, raw.channelType);
    return {
      channelId: raw.channelId,
      channelType: raw.channelType as CivicRoleAccessChannelType,
      deniedAbilities: sortedUniqueAbilities(raw.deniedAbilities, 'deniedAbilities'),
    };
  });
  const guaranteedAccess: CivicRoleAccessGuarantee[] = value.guaranteedAccess.map(
    (raw): CivicRoleAccessGuarantee => {
      if (!isRecord(raw) || !exactKeys(raw, GUARANTEE_KEYS)) {
        throw new Error('invalid guaranteed access profile shape');
      }
      validateChannel(raw.channelId, raw.channelType);
      return {
        channelId: raw.channelId,
        channelType: raw.channelType as CivicRoleAccessChannelType,
        abilities: sortedUniqueAbilities(raw.abilities, 'guaranteedAccess'),
      };
    },
  );
  const denyIds = channels.map((rule) => rule.channelId);
  const guaranteeIds = guaranteedAccess.map((rule) => rule.channelId);
  if (new Set(denyIds).size !== denyIds.length || new Set(guaranteeIds).size !== guaranteeIds.length) {
    throw new Error('profile channel ids must be unique within each rule list');
  }
  const deniedByChannel = new Map(channels.map((rule) => [rule.channelId, new Set(rule.deniedAbilities)]));
  for (const guarantee of guaranteedAccess) {
    if (guarantee.abilities.some((ability) => deniedByChannel.get(guarantee.channelId)?.has(ability))) {
      throw new Error('a profile cannot guarantee an ability it denies');
    }
  }
  return { version: 1, roleId: value.roleId, channels, guaranteedAccess };
}

/** Stable SHA-256 over a canonical representation, independent of key and list ordering. */
export function hashCivicRoleAccessProfile(input: CivicRoleAccessProfile | unknown): string {
  const profile = validateCivicRoleAccessProfile(input);
  const canonical = {
    version: profile.version,
    roleId: profile.roleId,
    channels: [...profile.channels].sort((a, b) =>
      a.channelId < b.channelId ? -1 : a.channelId > b.channelId ? 1 : 0
    ),
    guaranteedAccess: [...profile.guaranteedAccess].sort((a, b) =>
      a.channelId < b.channelId ? -1 : a.channelId > b.channelId ? 1 : 0
    ),
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export interface CivicRoleAccessInput {
  guild: Guild;
  target: GuildMember;
  actor: GuildMember;
  registry: readonly CivicRoleRegistration[];
  profiles: readonly CivicRoleAccessProfile[];
  requiredRoleIds: readonly string[];
}
export interface CivicRoleAccessResult {
  guildId: string;
  targetUserId: string;
  requiredRoleIds: readonly string[];
  guaranteedAccess: readonly CivicRoleAccessGuarantee[];
}

const supportedChannel = (channel: { type: number }): CivicRoleAccessChannelType | null => {
  for (const [name, type] of Object.entries(CHANNEL_TYPES)) {
    if (type === channel.type) return name as CivicRoleAccessChannelType;
  }
  return null;
};
const hasAbility = (bits: bigint, ability: CivicRoleAccessAbility): boolean =>
  (bits & ABILITY_BITS[ability]) === ABILITY_BITS[ability];

/** Discord's documented role/everyone/member overwrite order, with Administrator excluded. */
function computePermissions(
  guild: Guild,
  target: GuildMember,
  roles: readonly Role[],
  channel: NonThreadGuildBasedChannel,
): bigint {
  let bits = roles.reduce((all, role) => all | role.permissions.bitfield, 0n);
  if ((bits & PermissionFlagsBits.Administrator) !== 0n) throw new Error('administrator target is excluded');
  const overwrites = channel.permissionOverwrites.cache;
  const everyone = overwrites.get(guild.id);
  if (everyone) bits = (bits & ~everyone.deny.bitfield) | everyone.allow.bitfield;
  const ids = new Set(roles.filter((role) => role.id !== guild.id).map((role) => role.id));
  let denied = 0n;
  let allowed = 0n;
  for (const [roleId, overwrite] of overwrites) {
    if (ids.has(roleId)) {
      denied |= overwrite.deny.bitfield;
      allowed |= overwrite.allow.bitfield;
    }
  }
  bits = (bits & ~denied) | allowed;
  const member = overwrites.get(target.id);
  if (member) bits = (bits & ~member.deny.bitfield) | member.allow.bitfield;
  return bits;
}

/**
 * Read-only, fail-closed permission projection. Fetches current Discord state and evaluates actual
 * role permission bitfields plus channel overwrites; performs no Discord writes.
 */
export async function verifyCivicRoleAccess(input: CivicRoleAccessInput): Promise<CivicRoleAccessResult> {
  const { guild, registry, requiredRoleIds } = input;
  const [target, actor] = await Promise.all([
    guild.members.fetch({ user: input.target.id, force: true, cache: true }),
    guild.members.fetch({ user: input.actor.id, force: true, cache: true }),
  ]);
  const [freshRoles, fetchedChannels] = await Promise.all([
    guild.roles.fetch(undefined, { force: true, cache: true }),
    guild.channels.fetch(undefined, { force: true, cache: true }),
  ]);
  const guildId = guild.id;
  if (
    guild.client.user?.id !== actor.id || input.target.guild.id !== guildId || input.actor.guild.id !== guildId ||
    target.user.id !== input.target.id || actor.user.id !== input.actor.id ||
    target.guild.id !== guildId || actor.guild.id !== guildId || target.id === guild.ownerId
  ) {
    throw new Error('target, actor, or guild does not match the access check');
  }
  if (target.user.bot || actor.user.bot !== true) throw new Error('target bots and non-bot actors are excluded');
  if (target.permissions.has(PermissionFlagsBits.Administrator)) {
    throw new Error('administrator targets are excluded');
  }
  if (!actor.permissions.has(PermissionFlagsBits.ManageRoles)) {
    throw new Error('bot ManageRoles capability is required');
  }
  if (actor.roles.highest.comparePositionTo(target.roles.highest) <= 0) {
    throw new Error('bot cannot manage target hierarchy');
  }
  if (
    registry.length === 0 || new Set(registry.map((entry) => entry.kind)).size !== registry.length ||
    new Set(registry.map((entry) => entry.roleId)).size !== registry.length ||
    registry.some((entry) => !CIVIC_ROLE_KINDS.includes(entry.kind))
  ) {
    throw new Error('registered role kinds and ids must be distinct and non-empty');
  }
  const roleIds = registry.map((entry) => entry.roleId);
  if (
    new Set(requiredRoleIds).size !== requiredRoleIds.length || requiredRoleIds.some((id) => !roleIds.includes(id))
  ) {
    throw new Error('required roles must be a unique subset of the registered roles');
  }
  if (
    input.profiles.length !== registry.length ||
    new Set(input.profiles.map((profile) => profile.roleId)).size !== registry.length
  ) {
    throw new Error('exactly one permission profile per registered role is required');
  }
  const profiles = input.profiles.map(validateCivicRoleAccessProfile);
  const profileByRole = new Map(profiles.map((profile) => [profile.roleId, profile]));
  for (const entry of registry) {
    const role = freshRoles.get(entry.roleId);
    const profile = profileByRole.get(entry.roleId);
    if (!role || !profile || hashCivicRoleAccessProfile(profile) !== entry.profileHash) {
      throw new Error('registered role or its pinned profile is unavailable or mismatched');
    }
    validateCivicRoleAbility(entry.kind, profile);
    if (role.guild.id !== guildId || role.managed || role.id === guildId || role.permissions.bitfield !== 0n) {
      throw new Error('registered role is managed, privileged, or unusable');
    }
    if (actor.roles.highest.comparePositionTo(role) <= 0) {
      throw new Error('bot cannot manage registered role hierarchy');
    }
  }
  if ([...profileByRole.keys()].some((id) => !roleIds.includes(id))) {
    throw new Error('unregistered permission profile supplied');
  }
  const freshChannels = new Map(
    [...fetchedChannels.values()]
      .filter((channel): channel is NonThreadGuildBasedChannel => channel !== null)
      .map((channel) => [channel.id, channel]),
  );
  const registered = new Set(roleIds);
  const profileChannels = new Map<
    string,
    { type: CivicRoleAccessChannelType; denied: Set<CivicRoleAccessAbility>; expectedRoles: Set<string> }
  >();
  for (const profile of profiles) {
    for (const rule of profile.channels) {
      let aggregate = profileChannels.get(rule.channelId);
      if (!aggregate) {
        aggregate = { type: rule.channelType, denied: new Set(), expectedRoles: new Set() };
        profileChannels.set(rule.channelId, aggregate);
      }
      if (aggregate.type !== rule.channelType) throw new Error('profiles disagree about a pinned channel type');
      rule.deniedAbilities.forEach((ability) => aggregate!.denied.add(ability));
      aggregate.expectedRoles.add(profile.roleId);
    }
  }
  // No registered role may have unpinned, allow, or extra permission overwrites.
  for (const channel of freshChannels.values()) {
    if (!supportedChannel(channel)) {
      throw new Error('unsupported channel type prevents exact permission verification');
    }
    for (const roleId of registered) {
      const overwrite = channel.permissionOverwrites.cache.get(roleId);
      if (!overwrite) continue;
      const rule = profileByRole.get(roleId)!.channels.find((item) => item.channelId === channel.id);
      const expectedDeny = rule?.deniedAbilities.reduce((bits, ability) => bits | ABILITY_BITS[ability], 0n);
      if (!rule || overwrite.allow.bitfield !== 0n || overwrite.deny.bitfield !== expectedDeny) {
        throw new Error('registered role has an unregistered or non-deny channel overwrite');
      }
    }
  }
  for (const [channelId, aggregate] of profileChannels) {
    const channel = freshChannels.get(channelId);
    if (!channel || supportedChannel(channel) !== aggregate.type) {
      throw new Error('pinned channel is missing or has an unsupported type');
    }
    for (const roleId of aggregate.expectedRoles) {
      const overwrite = channel.permissionOverwrites.cache.get(roleId);
      const rule = profileByRole.get(roleId)!.channels.find((item) => item.channelId === channelId)!;
      const expectedDeny = rule.deniedAbilities.reduce((bits, ability) => bits | ABILITY_BITS[ability], 0n);
      if (!overwrite || overwrite.allow.bitfield !== 0n || overwrite.deny.bitfield !== expectedDeny) {
        throw new Error('pinned denial does not match the exact Discord overwrite');
      }
    }
  }
  const currentById = new Map<string, Role>();
  for (const id of target.roles.cache.keys()) {
    const current = freshRoles.get(id);
    if (!current) throw new Error('member role is unavailable in the fresh guild role list');
    currentById.set(id, current);
  }
  const everyoneRole = freshRoles.get(guild.id);
  if (!everyoneRole) throw new Error('fresh @everyone role is unavailable');
  currentById.set(guild.id, everyoneRole);
  const currentRoles = [...currentById.values()];
  const projected = new Map(
    currentRoles.filter((role) => !registered.has(role.id)).map((role) => [role.id, role]),
  );
  for (const id of requiredRoleIds) {
    const role = freshRoles.get(id);
    if (!role) throw new Error('required role is unavailable');
    projected.set(id, role);
  }
  const projectedRoles = [...projected.values()];
  const projectedIds = new Set(projectedRoles.map((role) => role.id));
  const currentIds = new Set(currentRoles.map((role) => role.id));
  const changedManagedRoles = roleIds.filter((id) => currentIds.has(id) !== projectedIds.has(id));
  const expectedChanged = new Map<string, bigint>();
  const expectedDenied = new Map<string, bigint>();
  for (const profile of profiles) {
    if (requiredRoleIds.includes(profile.roleId)) {
      for (const rule of profile.channels) {
        const mask = rule.deniedAbilities.reduce((bits, ability) => bits | ABILITY_BITS[ability], 0n);
        expectedDenied.set(rule.channelId, (expectedDenied.get(rule.channelId) ?? 0n) | mask);
      }
    }
    if (!changedManagedRoles.includes(profile.roleId)) continue;
    for (const rule of profile.channels) {
      const mask = rule.deniedAbilities.reduce((bits, ability) => bits | ABILITY_BITS[ability], 0n);
      expectedChanged.set(rule.channelId, (expectedChanged.get(rule.channelId) ?? 0n) | mask);
    }
  }
  for (const channel of freshChannels.values()) {
    const before = computePermissions(guild, target, currentRoles, channel);
    const after = computePermissions(guild, target, projectedRoles, channel);
    const changed = before ^ after;
    const expected = expectedChanged.get(channel.id) ?? 0n;
    const denied = expectedDenied.get(channel.id) ?? 0n;
    if ((changed & ~expected) !== 0n || (after & denied) !== 0n) {
      throw new Error(`projected permissions differ outside the pinned denial profile (${channel.id})`);
    }
  }
  // Compute the counterfactual with every other role still present. A role that
  // cannot remove any actual ability is not a successful enforcement.
  for (const entry of registry) {
    if (!requiredRoleIds.includes(entry.roleId)) continue;
    const without = projectedRoles.filter((role) => role.id !== entry.roleId);
    const profile = profileByRole.get(entry.roleId)!;
    if (CUSTODY_ROLE_KINDS.includes(entry.kind)) continue;
    if (!FEATURE_ROLE_RULES[entry.kind]) continue;
    const meaningful = profile.channels.some((rule) => {
      const channel = freshChannels.get(rule.channelId)!;
      const before = computePermissions(guild, target, without, channel);
      const after = computePermissions(guild, target, projectedRoles, channel);
      if (!hasAbility(before, 'ViewChannel')) return false;
      if ((entry.kind === 'stream' || entry.kind === 'soundboard') && !hasAbility(before, 'Connect')) return false;
      if (
        (entry.kind === 'attachments' || entry.kind === 'voice_messages') &&
        !hasAbility(before, 'SendMessages') && !hasAbility(before, 'SendMessagesInThreads')
      ) return false;
      return rule.deniedAbilities.some((a) => hasAbility(before, a) && !hasAbility(after, a));
    });
    if (!meaningful) throw new Error('feature role changes no effective permission');
  }
  const requiredCustody = registry.filter((entry) =>
    requiredRoleIds.includes(entry.roleId) && CUSTODY_ROLE_KINDS.includes(entry.kind)
  );
  if (requiredCustody.length) {
    const custodyIds = new Set(requiredCustody.map((entry) => entry.roleId));
    const withoutCustody = projectedRoles.filter((role) => !custodyIds.has(role.id));
    for (const entry of requiredCustody) {
      const profile = profileByRole.get(entry.roleId)!;
      // All four abilities must be absent afterwards (checked by expectedDenied
      // above). An ordinary user may already lack private thread creation.
      const meaningful = profile.channels.some((rule) => {
        const channel = freshChannels.get(rule.channelId)!;
        const before = computePermissions(guild, target, withoutCustody, channel);
        const after = computePermissions(guild, target, projectedRoles, channel);
        return hasAbility(before, 'ViewChannel') && hasAbility(after, 'ViewChannel') &&
          (['SendMessages', 'SendMessagesInThreads'] as const).some((a) =>
            hasAbility(before, a) && !hasAbility(after, a)
          );
      });
      if (!meaningful) throw new Error('custody role changes no effective posting permission');
    }
  }
  const guarantees = profiles.filter((profile) => requiredRoleIds.includes(profile.roleId)).flatMap((profile) =>
    profile.guaranteedAccess
  );
  for (const guarantee of guarantees) {
    const channel = freshChannels.get(guarantee.channelId);
    if (!channel || supportedChannel(channel) !== guarantee.channelType) {
      throw new Error('guaranteed access channel is missing or unsupported');
    }
    const bits = computePermissions(guild, target, projectedRoles, channel);
    if (guarantee.abilities.some((ability) => !hasAbility(bits, ability))) {
      throw new Error(`guaranteed access would be lost (${guarantee.channelId})`);
    }
  }
  return {
    guildId,
    targetUserId: target.id,
    requiredRoleIds: [...requiredRoleIds],
    guaranteedAccess: guarantees.map((rule) => ({ ...rule, abilities: [...rule.abilities] })),
  };
}
