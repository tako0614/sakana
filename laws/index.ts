import type { LawModule } from '../constitution/types.js';
import { createDemocracyLaw } from './democracy/index.js';
import { createGovernanceLaw } from './governance/index.js';
import { createPoliceLaw } from './police/index.js';
import { createArchiveLaw } from './society/archive/index.js';
import { createCommunityLifeLaw } from './society/community-life/index.js';
import { createMemoryWikiLaw } from './society/memory-wiki/index.js';
import { createVexBotLaw } from './society/vex-bot/index.js';
import { createWebPortalLaw } from './society/web-portal/index.js';

/**
 * Unified Law Module Registry (`laws/**`).
 *
 * Clean Two-World Architecture (8 Law Modules total):
 *  - Real-time Discord Society (5): archive, community-life, memory-wiki, web-portal, vex-bot
 *  - Real-time Protective Reflexes (1): police (deterministic $0 rules + private DM defense)
 *  - Context Democracy (1): democracy (Layer 1 intact C(u) + Layer 2 topic index + Layer 3 final ballot)
 *  - Periodic Batch Governance (1): governance (single linear cycle: prepare -> plan/act -> legislate -> report)
 */
export function createAllLawModules(): LawModule[] {
  return [
    // Real-time Discord society
    createArchiveLaw(),
    createCommunityLifeLaw(),
    createMemoryWikiLaw(),
    createWebPortalLaw(),
    createVexBotLaw(),

    // Polity Core (3 crystal-clear single-responsibility blocks)
    createDemocracyLaw(),
    createPoliceLaw(),
    createGovernanceLaw(),
  ];
}
