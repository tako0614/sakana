import type { CapabilityPermission, LawModuleManifest } from './types.js';

/**
 * Constitutional Capability Table (権限分離と最小権限の実行規範).
 *
 * Every law module declares the capabilities it requires.
 * Expanding a domain's granted capabilities requires editing this file
 * inside `constitution/`, which triggers a Tier 3 Constitutional Amendment.
 */
export const CONSTITUTIONAL_CAPABILITY_GRANTS: Readonly<Record<string, readonly CapabilityPermission[]>> = {
  // Autonomous governance organs (separation of powers)
  'organs/triggers': ['discord.read', 'db.polity.read', 'db.polity.write', 'db.archive.read', 'audit.append'],
  'organs/executive': ['discord.read', 'discord.send', 'discord.channels', 'discord.roles', 'discord.commands', 'ai.canonical', 'db.polity.read', 'db.polity.write', 'db.archive.read', 'web.sync', 'audit.append'],
  'organs/context-democracy': ['db.polity.read', 'db.polity.write', 'db.archive.read', 'discord.commands', 'discord.send', 'ai.canonical', 'web.sync', 'audit.append'],
  'organs/chronicle': ['db.polity.read', 'db.polity.write', 'db.archive.read', 'ai.canonical', 'web.sync', 'audit.append'],
  'organs/parliament': ['db.polity.read', 'db.polity.write', 'db.archive.read', 'ai.canonical', 'git.sandbox', 'watchdog.propose', 'audit.append'],
  'organs/court': ['db.polity.read', 'db.polity.write', 'db.archive.read', 'ai.canonical', 'discord.send', 'discord.moderate', 'discord.roles', 'audit.append'],
  'organs/human-brake': ['db.polity.read', 'db.polity.write', 'discord.send', 'discord.commands', 'web.sync', 'watchdog.propose', 'watchdog.rollback', 'audit.append'],

  // Society implementation laws
  'society/archive': ['discord.read', 'discord.commands', 'discord.send', 'db.archive.read', 'db.archive.write'],
  'society/vex-bot': ['discord.read', 'discord.send', 'discord.commands', 'ai.society', 'db.archive.read', 'db.memory', 'db.polity.read'],
  'society/community-life': ['discord.read', 'discord.send', 'discord.commands', 'db.xp', 'ai.society'],
  'society/memory-wiki': ['discord.read', 'discord.commands', 'discord.send', 'db.memory', 'db.archive.read', 'web.sync'],
  'society/web-portal': ['db.polity.read', 'web.sync'],
};

/**
 * Bounded safe capabilities available to newly legislated `laws/**` modules
 * without editing `constitution/capabilities.ts`.
 * Enforcement/moderation (`discord.moderate`, `discord.roles`, `discord.channels`)
 * remains bounded by constitutional separation of powers unless granted via
 * Tier 3 Constitutional Amendment.
 */
export const DEFAULT_NEW_LAW_CAPABILITIES: readonly CapabilityPermission[] = [
  'discord.read',
  'discord.send',
  'discord.commands',
  'ai.canonical',
  'db.polity.read',
  'db.polity.write',
  'audit.append',
];

export function resolveGrantedCapabilities(manifest: LawModuleManifest): ReadonlySet<CapabilityPermission> {
  const allowedList =
    CONSTITUTIONAL_CAPABILITY_GRANTS[manifest.domain] ??
    (manifest.domain && !manifest.domain.startsWith('organs/') ? DEFAULT_NEW_LAW_CAPABILITIES : []);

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
