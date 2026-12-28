import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const MAX_DIFF_BYTES = 8 * 1024 * 1024;
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function safeGitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
  return { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_REPLACE_OBJECTS: '1' };
}

export interface CandidateIdentity {
  readonly baseCommit: string;
  readonly tree: string;
  readonly diffDigest: string;
}

function git(repoDir: string, args: readonly string[]): Buffer {
  return execFileSync('git', args, {
    cwd: repoDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: MAX_DIFF_BYTES + 1,
    env: safeGitEnv(),
  });
}

function objectSha(repoDir: string, sha: string, type: 'commit' | 'tree'): string {
  if (!SHA.test(sha)) throw new Error(`Invalid Git ${type} SHA`);
  const actual = git(repoDir, ['rev-parse', '--verify', `${sha}^{${type}}`]).toString('utf8').trim();
  if (!SHA.test(actual) || (type === 'commit' && actual !== sha)) throw new Error(`Invalid Git ${type} object`);
  return actual;
}

function canonicalDiff(repoDir: string, baseCommit: string, tree: string): Buffer {
  const diff = git(repoDir, [
    '-c', 'core.quotePath=false', 'diff', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', '--no-renames',
    '--no-color', '--no-relative', '--ignore-submodules=none',
    `${baseCommit}^{tree}`, tree, '--',
  ]);
  if (diff.length > MAX_DIFF_BYTES) throw new Error('Candidate diff exceeds size limit');
  return diff;
}

/** The immutable identity used by both an in-progress sandbox and a committed candidate. */
export function candidateIdentityForTree(repoDir: string, baseCommit: string, tree: string): CandidateIdentity {
  const base = objectSha(repoDir, baseCommit, 'commit');
  const resolvedTree = objectSha(repoDir, tree, 'tree');
  return {
    baseCommit: base,
    tree: resolvedTree,
    diffDigest: createHash('sha256').update(canonicalDiff(repoDir, base, resolvedTree)).digest('hex'),
  };
}

export function candidateIdentity(repoDir: string, baseCommit: string, candidateCommit: string): CandidateIdentity {
  const commit = objectSha(repoDir, candidateCommit, 'commit');
  const tree = git(repoDir, ['rev-parse', '--verify', `${commit}^{tree}`]).toString('utf8').trim();
  return candidateIdentityForTree(repoDir, baseCommit, tree);
}

export function candidateDiff(repoDir: string, baseCommit: string, candidateCommit: string): string {
  const base = objectSha(repoDir, baseCommit, 'commit');
  const commit = objectSha(repoDir, candidateCommit, 'commit');
  const tree = git(repoDir, ['rev-parse', '--verify', `${commit}^{tree}`]).toString('utf8').trim();
  return canonicalDiff(repoDir, base, objectSha(repoDir, tree, 'tree')).toString('utf8');
}
