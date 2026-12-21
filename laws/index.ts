import type { LawModule } from '../constitution/types.js';
import { createChronicleLaw } from './organs/chronicle/index.js';
import { createContextDemocracyLaw } from './organs/context-democracy/index.js';
import { createCourtLaw } from './organs/court/index.js';
import { createHumanBrakeLaw } from './organs/human-brake/index.js';
import { createParliamentLaw } from './organs/parliament/index.js';
import { createSubPolityOrgan } from './organs/sub-polity/index.js';
import { createRuleLawModules } from './rules/index.js';
import { createArchiveLaw } from './society/archive/index.js';
import { createCommunityLifeLaw } from './society/community-life/index.js';
import { createMemoryWikiLaw } from './society/memory-wiki/index.js';
import { createVexBotLaw } from './society/vex-bot/index.js';
import { createWebPortalLaw } from './society/web-portal/index.js';

/**
 * Canonical Genesis Law Module Registry.
 * - Society implementation (`laws/society/*`)
 * - Governance organs (`laws/organs/*`)
 * - Behavioral rules (`laws/rules/*` — starts empty at Genesis; enacted organically via Tier 2 patches)
 */
export function createAllLawModules(): LawModule[] {
  return [
    // Society implementation
    createArchiveLaw(),
    createCommunityLifeLaw(),
    createMemoryWikiLaw(),
    createWebPortalLaw(),
    createVexBotLaw(),

    // Governance organs (separation of powers)
    createContextDemocracyLaw(),
    createChronicleLaw(),
    createCourtLaw(),
    createHumanBrakeLaw(),
    createParliamentLaw(),
    createSubPolityOrgan(),

    // Code-as-Statute behavioral rules (empty at Genesis)
    ...createRuleLawModules(),
  ];
}
