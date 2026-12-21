import type { CapabilityPermission, LawModuleManifest, SubPolityGrant } from './types.js';

/**
 * Constitutional Capability Table.
 * Any expansion of a law domain's capabilities requires updating this table
 * inside `constitution/capabilities.ts`, which automatically triggers a
 * Tier 3 Constitutional Amendment check in the isolated gatekeeper.
 */
export const CONSTITUTIONAL_CAPABILITY_GRANTS: Readonly<Record<string, readonly CapabilityPermission[]>> = {
  // Governance organs (separation of powers)
  'organs/context-democracy': ['db.polity.read', 'db.polity.write', 'db.archive.read', 'discord.commands', 'discord.send', 'ai.canonical', 'web.sync', 'audit.append'],
  'organs/chronicle': ['db.polity.read', 'db.polity.write', 'db.archive.read', 'ai.canonical', 'web.sync', 'audit.append'],
  'organs/parliament': ['db.polity.read', 'db.polity.write', 'db.archive.read', 'ai.canonical', 'git.sandbox', 'watchdog.propose', 'audit.append'],
  'organs/court': ['db.polity.read', 'db.polity.write', 'db.archive.read', 'ai.canonical', 'discord.send', 'discord.moderate', 'discord.roles', 'audit.append'],
  'organs/human-brake': ['db.polity.read', 'db.polity.write', 'discord.send', 'discord.commands', 'web.sync', 'watchdog.propose', 'watchdog.rollback', 'audit.append'],
  'organs/sub-polity': ['db.polity.read', 'db.polity.write', 'discord.commands', 'discord.send', 'audit.append'],

  // Society implementation laws
  'society/archive': ['discord.read', 'discord.commands', 'discord.send', 'db.archive.read', 'db.archive.write'],
  'society/vex-bot': ['discord.read', 'discord.send', 'discord.commands', 'ai.society', 'db.archive.read', 'db.memory', 'db.polity.read'],
  'society/community-life': ['discord.read', 'discord.send', 'discord.commands', 'db.xp', 'ai.society'],
  'society/memory-wiki': ['discord.read', 'discord.commands', 'discord.send', 'db.memory', 'db.archive.read', 'web.sync'],
  'society/web-portal': ['db.polity.read', 'web.sync'],
};

/** Default bounded capabilities granted to all `rules/*` Code-as-Statute modules. */
export const DEFAULT_RULE_CAPABILITIES: readonly CapabilityPermission[] = [
  'discord.read',
  'discord.moderate',
  'discord.send',
  'discord.commands',
  'ai.canonical',
  'db.polity.read',
  'db.polity.write',
  'audit.append',
];

export function resolveGrantedCapabilities(manifest: LawModuleManifest): ReadonlySet<CapabilityPermission> {
  const allowedList =
    manifest.category === 'rule' && manifest.domain.startsWith('rules/')
      ? DEFAULT_RULE_CAPABILITIES
      : CONSTITUTIONAL_CAPABILITY_GRANTS[manifest.domain] ?? [];

  const allowed = new Set<CapabilityPermission>(allowedList);
  const granted = new Set<CapabilityPermission>();

  for (const requested of manifest.capabilities) {
    if (!allowed.has(requested)) {
      throw new Error(
        `Constitutional capability violation: domain "${manifest.domain}" requested ungranted capability "${requested}"`,
      );
    }
    granted.add(requested);
  }
  return granted;
}

export function assertCapability(
  granted: ReadonlySet<CapabilityPermission>,
  domain: string,
  required: CapabilityPermission,
): void {
  if (!granted.has(required)) {
    throw new Error(`Capability denied for "${domain}": missing "${required}"`);
  }
}

export function validateSubPolityGrant(grant: SubPolityGrant, parentAllowed: ReadonlySet<CapabilityPermission>): void {
  if (!grant.subPolityId.trim() || !/^[a-z0-9][a-z0-9-_]{1,40}$/.test(grant.subPolityId)) {
    throw new Error(`Invalid subPolityId: ${grant.subPolityId}`);
  }
  for (const cap of grant.grantedCapabilities) {
    if (!parentAllowed.has(cap)) {
      throw new Error(`Sub-polity "${grant.subPolityId}" cannot receive capability "${cap}" not held by parent`);
    }
  }
}
