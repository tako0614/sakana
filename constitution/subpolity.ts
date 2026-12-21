import { validateSubPolityGrant } from './capabilities.js';
import { INITIAL_CONSTITUTION, type ConstitutionalPolicy } from './charter.js';
import { ConstitutionalRuntime } from './runtime.js';
import type {
  CapabilityPermission,
  HostRuntimeBridge,
  LawModule,
  RuntimeEvent,
  SubPolityGrant,
} from './types.js';

export interface SubPolityInstance {
  readonly grant: SubPolityGrant;
  readonly runtime: ConstitutionalRuntime;
  acceptsEvent(event: RuntimeEvent): boolean;
  dispatchScopedEvent(event: RuntimeEvent): Promise<boolean>;
}

function extractEventGuildAndChannel(event: RuntimeEvent): { guildId: string | null; channelId: string | null } {
  if (event.type === 'messageCreate' || event.type === 'messageUpdate') {
    const msg = event.message as { guildId?: string; channelId?: string } | undefined;
    return { guildId: msg?.guildId ?? null, channelId: msg?.channelId ?? null };
  }
  const guildId = typeof event.guildId === 'string' ? event.guildId : null;
  const channelId = typeof event.channelId === 'string' ? event.channelId : null;
  return { guildId, channelId };
}

/**
 * Recursive Sub-Polity Runtime (地方分権・再帰的サブ政府).
 *
 * Enforces two strict constitutional boundaries from the parent polity:
 * 1. Capability Ceiling: Child laws may ONLY use capabilities explicitly delegated in `grant`.
 * 2. Spatial Scope Ceiling: Child runtime ONLY receives events matching `grant.scopeGuildId`
 *    and `grant.scopeChannelIds` (if non-empty).
 */
export function createRecursiveSubPolity(options: {
  readonly grant: SubPolityGrant;
  readonly parentCapabilities: ReadonlySet<CapabilityPermission>;
  readonly childModules: readonly LawModule[];
  readonly host: HostRuntimeBridge;
  readonly childPolicy?: ConstitutionalPolicy;
  readonly now?: () => number;
}): SubPolityInstance {
  validateSubPolityGrant(options.grant, options.parentCapabilities);
  const delegatedSet = new Set<CapabilityPermission>(options.grant.grantedCapabilities);

  for (const mod of options.childModules) {
    for (const cap of mod.manifest.capabilities) {
      if (!delegatedSet.has(cap)) {
        throw new Error(
          `Sub-polity "${options.grant.subPolityId}" law "${mod.manifest.domain}" requested undelegated capability "${cap}"`,
        );
      }
    }
  }

  const runtime = new ConstitutionalRuntime({
    modules: options.childModules,
    host: options.host,
    policy: options.childPolicy ?? INITIAL_CONSTITUTION,
    now: options.now,
  });

  const allowedChannels = new Set(options.grant.scopeChannelIds);

  const acceptsEvent = (event: RuntimeEvent): boolean => {
    if (event.type === 'ready' || event.type === 'disconnect') return true;
    const { guildId, channelId } = extractEventGuildAndChannel(event);
    if (guildId !== options.grant.scopeGuildId) return false;
    if (allowedChannels.size > 0) {
      if (!channelId || !allowedChannels.has(channelId)) return false;
    }
    return true;
  };

  return {
    grant: options.grant,
    runtime,
    acceptsEvent,
    async dispatchScopedEvent(event: RuntimeEvent): Promise<boolean> {
      if (!acceptsEvent(event)) return false;
      await runtime.dispatchEvent(event);
      return true;
    },
  };
}
