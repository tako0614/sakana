import type { LawModule } from '../constitution/types.js';
import { createChronicleLaw } from './organs/chronicle/index.js';
import { createContextDemocracyLaw } from './organs/context-democracy/index.js';
import { createCourtLaw } from './organs/court/index.js';
import { createHumanBrakeLaw } from './organs/human-brake/index.js';
import { createParliamentLaw } from './organs/parliament/index.js';
import { createSubPolityOrgan } from './organs/sub-polity/index.js';
import { createChannelBoundaryRule } from './rules/channel-boundary/index.js';
import { createCoreCivilityRule } from './rules/core-civility/index.js';
import { createPrivacyDoxxingRule } from './rules/privacy-doxxing/index.js';
import { createSpamFloodRule } from './rules/spam-flood/index.js';
import { createArchiveLaw } from './society/archive/index.js';
import { createCommunityLifeLaw } from './society/community-life/index.js';
import { createMemoryWikiLaw } from './society/memory-wiki/index.js';
import { createVexBotLaw } from './society/vex-bot/index.js';
import { createWebPortalLaw } from './society/web-portal/index.js';

/**
 * Canonical Registry of all active Law Modules loaded by the Constitutional Runtime.
 * Adding, updating, or removing a Law Module is a standard atomic Git patch under `laws/`.
 */
export function createAllLawModules(): LawModule[] {
  return [
    // 1. Society implementation laws (existing sakana features unified as Law Code)
    createArchiveLaw(),
    createCommunityLifeLaw(),
    createMemoryWikiLaw(),
    createWebPortalLaw(),
    createVexBotLaw(),

    // 2. Governance organs (separation of powers)
    createContextDemocracyLaw(),
    createChronicleLaw(),
    createCourtLaw(),
    createHumanBrakeLaw(),
    createParliamentLaw(),
    createSubPolityOrgan(),

    // 3. Code-as-Statute protective rules
    createSpamFloodRule(),
    createPrivacyDoxxingRule(),
    createCoreCivilityRule(),
    createChannelBoundaryRule(),
  ];
}
