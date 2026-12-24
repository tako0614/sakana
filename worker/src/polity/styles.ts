/**
 * Composed CSP-safe stylesheet for Sakana Polity OS (`worker/src/polity/styles.ts`).
 * Split cleanly into modular domain partials under `worker/src/polity/styles/`.
 */
import { BASE_CSS } from './styles/base.ts';
import { PAGES_CSS } from './styles/pages.ts';
import { TOKENS_CSS } from './styles/tokens.ts';
import { WORKSPACE_CSS } from './styles/workspace.ts';

export const POLITY_CSS = [TOKENS_CSS, BASE_CSS, PAGES_CSS, WORKSPACE_CSS].join('\n');
