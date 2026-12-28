import { affectsWorker } from './slot-ops.js';
import { runCandidate } from './isolation.js';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { SandboxVerifyCommand } from './sandbox.js';

const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
type Entry = { path: string; mode: string; sha: string };
function die(message: string): never { throw new Error(message); }

function git(repo: string, args: readonly string[]): Buffer {
  return execFileSync('git', ['-c', 'safe.directory=' + repo, ...args], { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_REPLACE_OBJECTS: '1' } });
}
function commit(repo: string, sha: string): string {
  if (!SHA.test(sha) || git(repo, ['rev-parse', '--verify', `${sha}^{commit}`]).toString().trim() !== sha) die('Invalid exact commit SHA');
  return sha;
}
function entries(repo: string, sha: string): Entry[] {
  return git(repo, ['ls-tree', '-rz', '--full-tree', sha]).toString().split('\0').filter(Boolean).map((row) => {
    const m = /^(\d{6}) (\w+) ([0-9a-f]+)\t(.+)$/.exec(row);
    if (!m) die('Malformed Git tree entry');
    if (m[2] !== 'blob' || !['100644', '100755'].includes(m[1]!)) die('Unsupported Git tree entry');
    const path = m[4]!;
    if (path.split('/').some((part) => !part || part === '.' || part === '..') || path.includes('\\') || path === 'node_modules' || path.startsWith('node_modules/') || path === 'worker/node_modules' || path.startsWith('worker/node_modules/')) die('Unsafe candidate path');
    return { path, mode: m[1]!, sha: m[3]! };
  });
}
const blobSha = (data: Buffer, length: number): string => createHash(length === 64 ? 'sha256' : 'sha1').update(`blob ${data.length}\0`).update(data).digest('hex');
function assertTree(dir: string, expected: readonly Entry[], modules?: string): void {
  const want = new Map(expected.map((e) => [e.path, e]));
  const seen = new Set<string>();
  function walk(sub: string): void {
    for (const name of readdirSync(join(dir, sub))) {
      if ((sub === '' || sub === 'worker') && name === 'node_modules') {
        const target = modules && (sub === 'worker' ? join(dirname(modules), sub, name) : modules);
        if (!target || !lstatSync(join(dir, sub, name)).isSymbolicLink() || readlinkSync(join(dir, sub, name)) !== target) die('Trusted dependency link changed');
        continue;
      }
      const path = sub ? `${sub}/${name}` : name;
      const st = lstatSync(join(dir, path));
      if (st.isDirectory()) { walk(path); continue; }
      const e = want.get(path);
      if (!e || !st.isFile() || (st.mode & 0o111 ? '100755' : '100644') !== e.mode || blobSha(readFileSync(join(dir, path)), e.sha.length) !== e.sha) die(`Checkout tree changed: ${path}`);
      seen.add(path);
    }
  }
  walk('');
  if (seen.size !== want.size) die('Checkout tree missing files');
}
function unpack(repo: string, sha: string, root: string, name: string): string {
  const dir = join(root, name), archive = join(root, `${name}.tar`);
  mkdirSync(dir);
  git(repo, ['archive', '--format=tar', `--output=${archive}`, sha]);
  execFileSync('tar', ['--no-same-owner', '-xf', archive, '-C', dir], { stdio: ['ignore', 'pipe', 'pipe'] });
  rmSync(archive);
  return dir;
}
function run(repo: string, dir: string, env: NodeJS.ProcessEnv, name: string, args: readonly string[], timeout = 120_000): void {
  const command = args[0];
  if (!command) die(`Empty check: ${name}`);
  try { runCandidate(command, args.slice(1), { cwd: dir, dependencyRoot: repo, encoding: 'utf8', env, timeout, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 4 * 1024 * 1024 }); }
  catch (error) { const e = error as { stdout?: Buffer; stderr?: Buffer; message?: string }; die(`${name} failed: ${`${String(e.stderr ?? '')}\n${String(e.stdout ?? '')}\n${e.message ?? ''}`.trim().slice(-1200)}`); }
}
export function reviewTestPlan(changed: readonly string[], candidate: Set<string>, old: Set<string>): { scripts: string[]; pinned: string[]; worker: boolean } {
  const scripts = new Set<string>(), pinned = new Set<string>();
  const add = (file: string): void => { scripts.add(file); pinned.add(file); };
  if (changed.some((f) => /^(constitution\/|host\/watchdog\/|laws\/(democracy|governance)\/)/.test(f))) add('tests/check-constitution-and-watchdog.mjs');
  if (changed.some((f) => /^(constitution\/|laws\/(democracy|governance)\/)/.test(f))) add('tests/check-context-democracy-benchmark.mjs');
  if (changed.some((f) => /^(constitution\/|host\/watchdog\/)/.test(f)) && old.has('tests/check-activation-boundary.mjs')) add('tests/check-activation-boundary.mjs');
  if (changed.some((f) => /^(constitution\/|host\/watchdog\/|laws\/(democracy|governance)\/|worker\/)/.test(f))) add('tests/check-security-and-rules.mjs');
  if (changed.some(f => /^(?:constitution|host|engines\/archive|laws\/(?:democracy|governance|society\/archive))\//.test(f))) {
    for (const file of ['impact-context', 'agentic-ballot', 'mandate-review', 'candidate-freeze', 'stability', 'mandate-scope',
      'review-electorate', 'assessment-correction', 'conversation-memory', 'memory-archive',
      'policy-context', 'society-records', 'rehearse-public-memory']) {
      const path = 'tests/check-' + file + '.mjs';
      if (old.has(path)) add(path);
    }
  }
  // A law-only amendment must still exercise its existing safeguards. Tests added
  // by this amendment will become pinned when the new base takes effect.
  const affected = (pattern: RegExp, names: readonly string[]) => {
    if (!changed.some(name => pattern.test(name))) return;
    for (const name of names) {
      const file = 'tests/check-' + name + '.mjs';
      if (old.has(file)) add(file);
    }
  };
  affected(/^(?:laws\/(?:conduct|police|shared)\/|host\/physics\/report-media)/,
    ['complaint', 'complaint-automatic', 'conduct-time', 'neutral-conduct', 'detection', 'report-review', 'trial-safety',
      'sentencing', 'detention', 'ongoing', 'statute-alignment', 'patrol-coverage', 'court-privacy']);
  affected(/^(?:laws\/(?:police|shared|society\/archive)\/|engines\/archive\/|host\/(?:physics\/public-search|watchdog\/(?:judicial-inputs|review-archive)))/,
    ['archive-evidence', 'case-evidence', 'investigation-evidence']);
  affected(/^laws\/governance\//, ['governance-continuation', 'outcomes', 'policy-discord', 'court-native',
    'deliberation-evidence', 'court-privacy']);
  affected(/^laws\/(?:governance|democracy)\//, ['will-slice-audit']);
  affected(/^engines\/(?:vex-bot|archive)\//, ['vex-evidence', 'vex-capacity-audit']);
  affected(/^(?:config\.ts|host\/(?:boot|physics\/discord|watchdog\/runner)\.ts|engines\/shared\/guilds\.ts)/, ['server-defaults']);
  affected(/^host\/physics\/report-media\.ts/, ['report-motion']);
  affected(/^host\/watchdog\/review-tests\./, ['review-coverage']);
  for (const f of changed) if (/^tests\/check-[^/]+\.(mjs|js|ts)$/.test(f)) scripts.add(f);
  for (const f of scripts) if (!candidate.has(f)) die(`Required candidate test missing: ${f}`);
  for (const f of pinned) if (!old.has(f)) die(`Required H_old test missing: ${f}`);
  return { scripts: [...scripts].sort(), pinned: [...pinned].sort(), worker: affectsWorker(changed) };
}

/** Call only in the already unprivileged, clean-environment reviewer process. */
export function verifyReviewTests(options: {
  readonly repoDir: string; readonly baseCommit: string; readonly candidateCommit: string;
  readonly changedFiles: readonly string[];
  /** Trusted local test harness only; never deserialize from runtime IPC. */
  readonly verifyCommand?: SandboxVerifyCommand;
}): { ok: boolean; summary: string } {
  let root: string | undefined;
  const passed: string[] = [];
  try {
    const repo = resolve(options.repoDir), base = commit(repo, options.baseCommit), candidate = commit(repo, options.candidateCommit);
    const parents = git(repo, ['rev-list', '--parents', '-n', '1', candidate]).toString().trim().split(' ');
    if (parents.length !== 2 || parents[1] !== base) die('Candidate must have exactly H_old as parent');
    const changed = git(repo, ['diff', '--no-renames', '--name-only', '-z', base, candidate]).toString().split('\0').filter(Boolean).sort();
    const supplied = [...options.changedFiles].sort();
    if (new Set(supplied).size !== supplied.length || JSON.stringify(supplied) !== JSON.stringify(changed)) die(`Changed files do not match immutable candidate: expected ${JSON.stringify(changed)}, got ${JSON.stringify(supplied)}`);
    const candidateEntries = entries(repo, candidate), oldEntries = entries(repo, base);
    const candidatePaths = new Set(candidateEntries.map((e) => e.path)), oldPaths = new Set(oldEntries.map((e) => e.path));
    for (const f of ['tsconfig.json', 'host/boot.ts']) if (!candidatePaths.has(f)) die(`Required candidate file missing: ${f}`);
    const checks = reviewTestPlan(changed, candidatePaths, oldPaths);
    const modules = join(repo, 'node_modules'), tsx = join(modules, 'tsx', 'dist', 'loader.mjs'), tsc = join(modules, 'typescript', 'bin', 'tsc');
    if (!existsSync(tsx) || !existsSync(tsc)) die('Trusted repo node_modules missing tsx or TypeScript');
    root = mkdtempSync(join(tmpdir(), 'sakana-review-tests-'));
    const scratch = join(root, 'scratch'); mkdirSync(scratch);
    const dir = unpack(repo, candidate, root, 'candidate');
    assertTree(dir, candidateEntries);
    const linkModules = (where: string) => {
      symlinkSync(modules, join(where, 'node_modules'), 'dir');
      if (existsSync(join(where, 'worker')) && existsSync(join(repo, 'worker/node_modules'))) {
        symlinkSync(join(repo, 'worker/node_modules'), join(where, 'worker/node_modules'), 'dir');
      }
    };
    linkModules(dir);
    const env: NodeJS.ProcessEnv = { PATH: `${join(modules, '.bin')}:/usr/local/bin:/usr/bin:/bin`, HOME: scratch, TMPDIR: scratch, TMP: scratch, TEMP: scratch,
      NODE_ENV: 'test', CI: '1', POLITY_SANDBOX_DEV: '1', ARCHIVE_DB_PATH: ':memory:', DATABASE_PATH: ':memory:', POLITY_DB_PATH: ':memory:' };
    const test = (where: string, expected: readonly Entry[], name: string, args: readonly string[], timeout?: number): void => {
      run(repo, where, env, name, args, timeout); assertTree(where, expected, modules); passed.push(name);
    };
    test(dir, candidateEntries, 'typecheck', [process.execPath, tsc, '-p', 'tsconfig.json', '--noEmit']);
    if (checks.worker) {
      if (!candidatePaths.has('worker/tsconfig.json')) die('Required worker tsconfig missing');
      test(dir, candidateEntries, 'worker typecheck', [process.execPath, tsc, '-p', 'worker/tsconfig.json', '--noEmit']);
    }
    test(dir, candidateEntries, 'boot health check', [process.execPath, '--import', tsx, 'host/boot.ts', '--health-check']);
    for (const f of checks.scripts) test(dir, candidateEntries, `candidate ${f}`, [process.execPath, '--import', tsx, f]);
    if (options.verifyCommand) test(dir, candidateEntries, 'trusted harness command', [options.verifyCommand.cmd, ...options.verifyCommand.args], options.verifyCommand.timeoutMs);
    if (checks.pinned.length) {
      const pinDir = unpack(repo, candidate, root, 'pinned');
      const pinEntries = candidateEntries.map((e) => ({ ...e }));
      // Pin the whole old test subtree so a changed helper cannot neutralize an old test.
      for (const old of oldEntries.filter((e) => e.path.startsWith('tests/'))) {
        const source = git(repo, ['show', `${base}:${old.path}`]);
        mkdirSync(dirname(join(pinDir, old.path)), { recursive: true }); writeFileSync(join(pinDir, old.path), source);
        chmodSync(join(pinDir, old.path), old.mode === '100755' ? 0o755 : 0o644);
        const e = pinEntries.find((item) => item.path === old.path);
        if (e) { e.sha = old.sha; e.mode = old.mode; }
        else pinEntries.push({ ...old });
      }
      assertTree(pinDir, pinEntries);
      linkModules(pinDir);
      for (const f of checks.pinned) test(pinDir, pinEntries, `H_old pinned ${f}`, [process.execPath, '--import', tsx, f]);
    }
    assertTree(dir, candidateEntries, modules);
    return { ok: true, summary: `PASS ${passed.join(', ')}` };
  } catch (error) {
    return { ok: false, summary: `FAIL after ${passed.length} checks: ${error instanceof Error ? error.message : String(error)}`.slice(-2400) };
  } finally { if (root) rmSync(root, { recursive: true, force: true }); }
}
