import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from 'node:child_process';
import { existsSync, realpathSync, readlinkSync, lstatSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const marker = '/run/sakana-candidate-jail';
const here = fileURLToPath(import.meta.url);
type Options = ExecFileSyncOptionsWithStringEncoding & {
  cwd: string; env: NodeJS.ProcessEnv; readOnly?: boolean; dependencyRoot?: string;
};

/**
 * Execute a proposed program with a private process tree, network and filesystem.
 * The source directory and disposable scratch paths are the only writable mounts.
 * Only absolute paths derived by the host may become bind sources.
 */
export function runCandidate(cmd: string, args: readonly string[], options: Options): string {
  const { readOnly = false, dependencyRoot, ...opts } = options;
  // Integration tests can create nested test fixtures inside the same jail.
  // An environment variable alone cannot opt a host process out of isolation.
  if (existsSync(marker) && process.env.SAKANA_IN_CANDIDATE_JAIL === '1') {
    return execFileSync(cmd, args, { ...opts, env: { ...opts.env, SAKANA_IN_CANDIDATE_JAIL: '1' } });
  }
  if (process.platform !== 'linux' || !existsSync('/usr/bin/bwrap')) throw new Error('Linux bubblewrap required for candidate execution');
  const cwd = resolve(opts.cwd);
  const mounts = ['--die-with-parent', '--new-session', '--unshare-all', '--cap-drop', 'ALL',
    '--proc', '/proc', '--dev', '/dev', '--dir', '/tmp', '--ro-bind', here, marker];
  for (const sys of ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc/ld.so.cache', '/etc/alternatives']) {
    if (existsSync(sys)) mounts.push('--ro-bind', sys, sys);
  }
  const modules = new Map<string, string>();
  for (const root of [resolve(dirname(here), '../..'), ...(dependencyRoot ? [dependencyRoot] : [])]) {
    for (const sub of ['node_modules', 'worker/node_modules']) {
      const path = join(root, sub);
      if (existsSync(path)) modules.set(path, realpathSync(path));
    }
  }
  const allowed = new Set(modules.values());
  for (const sub of ['node_modules', 'worker/node_modules']) {
    const link = join(cwd, sub);
    if (!existsSync(link) || !lstatSync(link).isSymbolicLink()) continue;
    const target = resolve(dirname(link), readlinkSync(link));
    const real = realpathSync(target);
    if (!allowed.has(real)) throw new Error('Untrusted candidate dependency link');
    modules.set(target, real);
  }
  const mounted = new Set<string>();
  for (const [path, real] of modules) {
    for (const at of [real, path]) {
      if (!mounted.has(at)) mounts.push('--ro-bind', real, at);
      mounted.add(at);
    }
  }
  mounts.push(readOnly ? '--ro-bind' : '--bind', cwd, cwd);
  const gitMetadata = join(cwd, '.git');
  if (!readOnly && existsSync(gitMetadata)) {
    if (!lstatSync(gitMetadata).isDirectory()) throw new Error('Unexpected sandbox Git metadata');
    mounts.push('--ro-bind', gitMetadata, gitMetadata);
  }
  for (const path of new Set([opts.env.HOME, opts.env.TMPDIR])) {
    if (!path || !existsSync(path) || path === '/' || !lstatSync(path).isDirectory()) throw new Error('Missing private scratch directory');
    mounts.push('--bind', path, path);
  }
  mounts.push('--chdir', cwd, '--setenv', 'SAKANA_IN_CANDIDATE_JAIL', '1', '--', cmd, ...args);
  return execFileSync('/usr/bin/bwrap', mounts, opts);
}
