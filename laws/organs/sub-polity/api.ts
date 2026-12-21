import type { CapabilityPermission } from '../../../constitution/types.js';

export interface PersistedSubPolity {
  readonly subPolityId: string;
  readonly guildId: string;
  readonly title: string;
  readonly scopeChannelIds: readonly string[];
  readonly grantedCapabilities: readonly CapabilityPermission[];
  readonly charterNotes: string;
  readonly status: 'active' | 'revoked';
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface SubPolityOrganApi {
  createSubPolity(input: {
    readonly subPolityId: string;
    readonly guildId: string;
    readonly title: string;
    readonly scopeChannelIds: readonly string[];
    readonly grantedCapabilities?: readonly CapabilityPermission[];
    readonly charterNotes?: string;
  }): PersistedSubPolity;
  revokeSubPolity(guildId: string, subPolityId: string): boolean;
  listSubPolities(guildId: string): PersistedSubPolity[];
  mountAllActive(): Promise<number>;
}
