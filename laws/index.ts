import type { LawModule } from '../constitution/types.js';
import { createChronicleLaw } from './organs/chronicle/index.js';
import { createContextDemocracyLaw } from './organs/context-democracy/index.js';
import { createCourtLaw } from './organs/court/index.js';
import { createExecutiveLaw } from './organs/executive/index.js';
import { createHumanBrakeLaw } from './organs/human-brake/index.js';
import { createParliamentLaw } from './organs/parliament/index.js';
import { createTriggersLaw } from './organs/triggers/index.js';
import { createArchiveLaw } from './society/archive/index.js';
import { createCommunityLifeLaw } from './society/community-life/index.js';
import { createMemoryWikiLaw } from './society/memory-wiki/index.js';
import { createVexBotLaw } from './society/vex-bot/index.js';
import { createWebPortalLaw } from './society/web-portal/index.js';

/**
 * Unified Law Module Registry (`laws/**`).
 * Everything in the polity — autonomous governance organs, code-defined triggers,
 * executive governor agent, society systems, and any future modules enacted by
 * Parliament — is registered here as executable `LawModule` code.
 */
export function createAllLawModules(): LawModule[] {
  return [
    // Society implementation
    createArchiveLaw(),
    createCommunityLifeLaw(),
    createMemoryWikiLaw(),
    createWebPortalLaw(),
    createVexBotLaw(),

    // Autonomous governance organs (separation of powers)
    createContextDemocracyLaw(),
    createChronicleLaw(),
    createCourtLaw(),
    createHumanBrakeLaw(),
    createParliamentLaw(),
    createExecutiveLaw(),
    createTriggersLaw(),
  ];
}
