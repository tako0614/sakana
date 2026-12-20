import { readFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { GovernanceGuild } from './types.js';
import {
  type CivicRoleAccessAbility,
  type CivicRoleAccessProfile,
  hashCivicRoleAccessProfile,
  validateCivicRoleAbility,
  validateCivicRoleAccessProfile,
} from './civic-role-access.js';

export type CivicFeature =
  | 'attachments'
  | 'threads'
  | 'stream'
  | 'soundboard'
  | 'voice_messages'
  | 'invites';
export type CivicCustodyKind = 'arrest' | 'prison' | 'life';
export type CivicRestrictionKind = CivicFeature | CivicCustodyKind;

export interface CivicFeatureBinding {
  kind: CivicFeature;
  profile: CivicRoleAccessProfile;
  profileHash: string;
  scopeChannelIds: readonly string[];
}
export interface CivicCustodyBinding {
  kind: CivicCustodyKind;
  profile: CivicRoleAccessProfile;
  profileHash: string;
  scopeChannelIds: readonly string[];
}
export type CivicRestrictionBinding = CivicFeatureBinding | CivicCustodyBinding;

const MANIFEST_ENV = 'GOVERNANCE_CIVIC_ROLE_MANIFEST';
const SNOWFLAKE = /^[1-9]\d{16,19}$/;
const TOP_KEYS = ['version', 'guilds'];
const BINDING_KEYS = ['kind', 'profile'];
const FEATURES: readonly CivicFeature[] = [
  'attachments',
  'threads',
  'stream',
  'soundboard',
  'voice_messages',
  'invites',
];
const CUSTODY_KINDS: readonly CivicCustodyKind[] = ['arrest', 'prison', 'life'];
const RESTRICTION_KINDS: readonly CivicRestrictionKind[] = [...FEATURES, ...CUSTODY_KINDS];

export const AKAGUMI_STUDIO_GUILD_ID = '1255359848644608035';
export const AKAGUMI_ADMIN_CATEGORY_ID = '1343126925048021023';
export const AKAGUMI_OBSERVER_ROLE_ID = '1255803402898898964';

export function akagumiPrivateObserverScope(
  guildId: string,
  observerRoleId: string | null | undefined,
  categoryId: string | null | undefined,
): boolean {
  return guildId === AKAGUMI_STUDIO_GUILD_ID && observerRoleId === AKAGUMI_OBSERVER_ROLE_ID &&
    categoryId === AKAGUMI_ADMIN_CATEGORY_ID;
}

export function civicPublicNoticeChannel(guild: GovernanceGuild): string | null {
  return guild.guild_id === AKAGUMI_STUDIO_GUILD_ID
    ? guild.records_channel_id ?? null
    : guild.procedure_channel_id;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function protectedChannels(guild: GovernanceGuild): Map<string, readonly CivicRoleAccessAbility[]> {
  const result = new Map<string, readonly CivicRoleAccessAbility[]>();
  const read = ['ViewChannel', 'ReadMessageHistory'] as const;
  const readAndReply = ['ViewChannel', 'ReadMessageHistory', 'SendMessagesInThreads'] as const;
  const readAndSend = ['ViewChannel', 'ReadMessageHistory', 'SendMessages'] as const;
  const add = (id: string | null | undefined, abilities: readonly CivicRoleAccessAbility[]) => {
    if (!id) return;
    const combined = new Set([...(result.get(id) ?? []), ...abilities]);
    result.set(id, [...combined]);
  };
  // This guild's procedure channel is intentionally private to the Observer role.
  // Keep it protected from restrictions without requiring a public-access guarantee.
  add(guild.procedure_channel_id, guild.guild_id === AKAGUMI_STUDIO_GUILD_ID ? [] : read);
  add(guild.records_channel_id, read);
  add(guild.parliament_forum_id, readAndReply);
  add(guild.court_forum_id, read);
  add(guild.statute_forum_id, read);
  // Modern public hearings use actionable cards on a read-only forum. The
  // compatibility column contains that same forum ID. Only an actual separate
  // legacy chat is a text channel with a SendMessages guarantee.
  if (guild.court_chat_channel_id !== guild.court_forum_id) add(guild.court_chat_channel_id, readAndSend);
  return result;
}

function validateBinding(
  raw: unknown,
  guild: GovernanceGuild,
  observerRoleId: string | null | undefined,
  protectedById: Map<string, readonly CivicRoleAccessAbility[]>,
): CivicRestrictionBinding {
  if (
    !record(raw) || !exactKeys(raw, BINDING_KEYS) || typeof raw.kind !== 'string' ||
    !RESTRICTION_KINDS.includes(raw.kind as CivicRestrictionKind)
  ) {
    throw new Error('invalid civic restriction binding shape');
  }
  const kind = raw.kind as CivicRestrictionKind;
  const profile = validateCivicRoleAccessProfile(raw.profile);
  validateCivicRoleAbility(kind, profile);

  const roleIds = new Set([
    guild.trusted_role_id,
    guild.appeal_role_id,
    guild.legislature_role_id,
    guild.judiciary_role_id,
    ...(observerRoleId ? [observerRoleId] : []),
  ].filter(Boolean));
  if (roleIds.has(profile.roleId)) {
    throw new Error(`${kind}: restriction role collides with a governance control role`);
  }

  const restrictions = new Set(profile.channels.map((channel) => channel.channelId));
  for (const channelId of restrictions) {
    if (protectedById.has(channelId)) {
      throw new Error(`${kind}: protected governance channels cannot be restricted`);
    }
  }
  const guarantees = new Map(profile.guaranteedAccess.map((entry) => [entry.channelId, entry]));
  for (const [channelId, required] of protectedById) {
    if (channelId === guild.procedure_channel_id && guild.guild_id === AKAGUMI_STUDIO_GUILD_ID) continue;
    const guarantee = guarantees.get(channelId);
    const forum = [guild.parliament_forum_id, guild.court_forum_id, guild.statute_forum_id].includes(channelId);
    if (!guarantee || guarantee.channelType !== (forum ? 'GuildForum' : 'GuildText') ||
        required.some((ability) => !guarantee.abilities.includes(ability))) {
      throw new Error(`${kind}: required protected governance access is not guaranteed`);
    }
  }

  if (CUSTODY_KINDS.includes(kind as CivicCustodyKind)) {
    const custodyKind = kind as CivicCustodyKind;
    const protectedIds = [
      guild.procedure_channel_id,
      guild.parliament_forum_id,
      guild.court_forum_id,
    ];
    if (protectedIds.some((id) => !id)) {
      throw new Error(`${custodyKind}: every protected governance channel must be configured`);
    }
    const hasGeneralParticipation = profile.guaranteedAccess.some((entry) =>
      entry.channelType === 'GuildText' && !protectedById.has(entry.channelId) &&
      (['ViewChannel', 'ReadMessageHistory', 'SendMessages'] as const).every((ability) =>
        entry.abilities.includes(ability)
      )
    );
    if (!hasGeneralParticipation) {
      throw new Error(`${custodyKind}: a separate general GuildText must guarantee viewing, history, and sending`);
    }
  }

  return {
    kind,
    profile,
    profileHash: hashCivicRoleAccessProfile(profile),
    scopeChannelIds: profile.channels.map((channel) => channel.channelId),
  };
}

function manifestRows(filePath: string, guildId: string): unknown[] {
  const content = readFileSync(filePath, 'utf8');
  let document: unknown;
  try {
    document = JSON.parse(content) as unknown;
  } catch {
    throw new Error('civic role manifest must contain valid JSON');
  }
  if (!record(document) || !exactKeys(document, TOP_KEYS) || document.version !== 1 || !record(document.guilds)) {
    throw new Error('invalid civic role manifest shape');
  }
  for (const [guildId, rows] of Object.entries(document.guilds)) {
    if (!SNOWFLAKE.test(guildId) || !Array.isArray(rows)) {
      throw new Error('invalid civic role manifest guild entry');
    }
  }
  const rows = document.guilds[guildId];
  if (rows === undefined) return [];
  if (!Array.isArray(rows)) throw new Error('invalid civic role manifest guild bindings');

  return rows;
}
/** An initial setup has no channel IDs yet. Role separation must still apply. */
export function civicManifestReservesRole(guildId: string, id: string): boolean {
  const filePath = process.env[MANIFEST_ENV];
  if (!filePath) return false;
  if (!isAbsolute(filePath) || !statSync(filePath).isFile()) {
    throw new Error('A regular local manifest is required.');
  }
  return manifestRows(filePath, guildId).some((row) => {
    if (
      !record(row) || !record(row.profile) || typeof row.profile.roleId !== 'string' ||
      !SNOWFLAKE.test(row.profile.roleId)
    ) {
      throw new Error('Invalid restriction role in civic manifest');
    }
    return row.profile.roleId === id;
  });
}

function readGuildBindings(
  filePath: string,
  guild: GovernanceGuild,
  observerRoleId?: string | null,
): CivicRestrictionBinding[] {
  const rows = manifestRows(filePath, guild.guild_id);
  if (!rows.length) return [];
  const protectedById = protectedChannels(guild);
  const kinds = new Set<string>();
  const roleIds = new Set<string>();
  const bindings = rows.map((raw) => {
    const binding = validateBinding(raw, guild, observerRoleId, protectedById);
    if (kinds.has(binding.kind)) throw new Error('duplicate civic restriction kind in manifest');
    if (roleIds.has(binding.profile.roleId)) throw new Error('duplicate civic restriction role id in manifest');
    kinds.add(binding.kind);
    roleIds.add(binding.profile.roleId);
    return binding;
  });
  return bindings;
}

/** Load an opt-in local JSON manifest on every call; never caches or writes Discord state. */
export function civicRoleBindings(
  guild: GovernanceGuild,
  observerRoleId?: string | null,
): CivicFeatureBinding[] {
  return readBindings(guild, observerRoleId).filter((binding): binding is CivicFeatureBinding =>
    FEATURES.includes(binding.kind as CivicFeature)
  );
}

/** Load only the three custody restrictions from the shared, fully validated manifest. */
export function civicCustodyBindings(
  guild: GovernanceGuild,
  observerRoleId?: string | null,
): CivicCustodyBinding[] {
  return readBindings(guild, observerRoleId).filter((binding): binding is CivicCustodyBinding =>
    CUSTODY_KINDS.includes(binding.kind as CivicCustodyKind)
  );
}

function readBindings(guild: GovernanceGuild, observerRoleId?: string | null): CivicRestrictionBinding[] {
  const filePath = process.env[MANIFEST_ENV];
  if (!filePath) return [];
  if (!isAbsolute(filePath)) throw new Error(`${MANIFEST_ENV} must be an absolute local file path`);
  if (!statSync(filePath).isFile()) throw new Error(`${MANIFEST_ENV} must point to a regular file`);
  return readGuildBindings(filePath, guild, observerRoleId);
}
