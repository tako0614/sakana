import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';

type DesiredBuildState = {
  pauseRequested: boolean;
  include: string[];
  exclude: string[];
  siteAccess?: 'off' | 'members' | 'public';
  categories?: Record<string, CategoryChange>;
};

export type CategoryChange = {
  id: string;
  action: 'add' | 'remove';
  description: string;
  from?: string;
};

const snowflake = /^\d{1,20}$/u;

export function articleBuildControl(candidate: string): DesiredBuildState {
  let text: string;
  try { text = readFileSync(candidate + '.control.json', 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return { pauseRequested: false, include: [], exclude: [] };
  }
  const row: Partial<DesiredBuildState> | null = JSON.parse(text);
  if (!row || typeof row.pauseRequested !== 'boolean' ||
      !Array.isArray(row.include) || !Array.isArray(row.exclude) ||
      ![...row.include, ...row.exclude].every(id => typeof id === 'string' && snowflake.test(id))) {
    throw new Error('Invalid ArticleTree build control');
  }
  return row as DesiredBuildState;
}

/** The bot is the sole writer of the control file. Updates are synchronous and
 * atomic so consecutive Discord interactions cannot overwrite each other. */
export function changeArticleBuildControl(candidate: string, action: 'pause' | 'resume' | 'include' | 'exclude',
  channelId?: string): void {
  const state = articleBuildControl(candidate);
  if (action === 'pause' || action === 'resume') {
    state.pauseRequested = action === 'pause';
  } else {
    if (!channelId || !snowflake.test(channelId)) throw new Error('Invalid memory channel ID');
    const opposite = action === 'include' ? 'exclude' : 'include';
    state[opposite] = state[opposite].filter(id => id !== channelId);
    state[action] = [...new Set([...state[action], channelId])].sort();
  }
  writeControl(candidate, state);
}

function writeControl(candidate: string, state: DesiredBuildState): void {
  const path = candidate + '.control.json';
  const temporary = path + '.' + randomUUID();
  try {
    writeFileSync(temporary, JSON.stringify(state) + '\n', { flag: 'wx', mode: 0o600, flush: true });
    renameSync(temporary, path);
  } finally {
    try { unlinkSync(temporary); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
}

export function setArticleSiteAccess(candidate: string, access: NonNullable<DesiredBuildState['siteAccess']>): void {
  writeControl(candidate, { ...articleBuildControl(candidate), siteAccess: access });
}

export function requestArticleCategory(candidate: string, name: string, action: CategoryChange['action'],
  description = '', from?: string): void {
  const state = articleBuildControl(candidate);
  const change = { id: randomUUID(), action, description, ...(from ? { from } : {}) };
  writeControl(candidate, { ...state, categories: { ...state.categories, [name]: change } });
}

export async function waitForArticleBuildResume(candidate: string, report: (phase: 'paused' | 'rebuilding') => void,
  pollMs = 1500): Promise<void> {
  if (!articleBuildControl(candidate).pauseRequested) return;
  report('paused');
  do { await wait(pollMs); } while (articleBuildControl(candidate).pauseRequested);
  report('rebuilding');
}
