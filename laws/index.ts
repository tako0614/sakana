import type { LawModule } from '../constitution/types.js';
import { createChronicleLaw } from './organs/chronicle/index.js';
import { createContextDemocracyLaw } from './organs/context-democracy/index.js';
import { createCourtLaw } from './organs/court/index.js';
import { createHumanBrakeLaw } from './organs/human-brake/index.js';
import { createParliamentLaw } from './organs/parliament/index.js';
import { createSubPolityOrgan } from './organs/sub-polity/index.js';
import { createArchiveLaw } from './society/archive/index.js';
import { createCommunityLifeLaw } from './society/community-life/index.js';
import { createMemoryWikiLaw } from './society/memory-wiki/index.js';
import { createVexBotLaw } from './society/vex-bot/index.js';
import { createWebPortalLaw } from './society/web-portal/index.js';

/**
 * Unified Law Module Registry (`laws/**`).
 * Everything in the polity — governance organs, society systems, and any
 * future behavioral modules enacted by Parliament — is registered here as
 * executable `LawModule` code with zero artificial separation.
 */
export function createAllLawModules(): LawModule[] {
  return [
    createArchiveLaw(),
    createCommunityLifeLaw(),
    createMemoryWikiLaw(),
    createWebPortalLaw(),
    createVexBotLaw(),
    createContextDemocracyLaw(),
    createChronicleLaw(),
    createCourtLaw(),
    createHumanBrakeLaw(),
    createParliamentLaw(),
    createSubPolityOrgan(),
  ];
}
