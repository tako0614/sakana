import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Pure Git, SemVer Versioning & Slot Materialization Operations (`host/watchdog/git-ops.ts`).
 * Keeps `host/watchdog/index.ts` focused purely on slot state transitions,
 * health verification, and live child process supervision.
 */

export interface SemVerParts {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

export type VersionBumpKind =
  | 'genesis'
  | 'ordinary'
  | 'restricted'
  | 'constitutional'
  | 'rollback'
  | 'revert'
  | 'crash_rollback';

export function parseSemVer(raw: string | null | undefined): SemVerParts | null {
  const m = String(raw ?? '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

export function formatSemVer(v: SemVerParts): string {
  return `v${v.major}.${v.minor}.${v.patch}`;
}

export function compareSemVer(a: SemVerParts, b: SemVerParts): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

/**
 * Tier-mapped Semantic Versioning for live production code (`sakana-evex`):
 *  - Genesis: v1.0.0
 *  - Tier 1 (`ordinary`): PATCH bump (v1.0.0 -> v1.0.1)
 *  - Tier 2 (`restricted` — police / Web / API contracts): MINOR bump (v1.0.1 -> v1.1.0)
 *  - Tier 3 (`constitutional` — constitution/**): MAJOR bump (v1.1.0 -> v2.0.0)
 *  - Rollback / Revert / Crash-rollback: PATCH bump with annotated changelog & archive tag
 */
export function bumpSemVer(currentVersion: string | null | undefined, kind: VersionBumpKind): string {
  const cur = parseSemVer(currentVersion) ?? { major: 1, minor: 0, patch: 0 };
  if (kind === 'genesis') return formatSemVer(cur);
  if (kind === 'constitutional') return formatSemVer({ major: cur.major + 1, minor: 0, patch: 0 });
  if (kind === 'restricted') return formatSemVer({ major: cur.major, minor: cur.minor + 1, patch: 0 });
  return formatSemVer({ major: cur.major, minor: cur.minor, patch: cur.patch + 1 });
}

export function detectLatestSemVerTag(repoDir: string): string | null {
  try {
    const out = runGit(repoDir, ['tag', '-l', 'v*.*.*']);
    let best: SemVerParts | null = null;
    for (const line of out.split('\n')) {
      const parsed = parseSemVer(line);
      if (parsed && (!best || compareSemVer(parsed, best) > 0)) {
        best = parsed;
      }
    }
    return best ? formatSemVer(best) : null;
  } catch {
    return null;
  }
}

export function readMirrorToken(): string | null {
  const credDir = process.env.CREDENTIALS_DIRECTORY?.trim();
  if (credDir) {
    try {
      const tok = readFileSync(join(credDir, 'github-mirror-token'), 'utf8').trim();
      if (tok) return tok;
    } catch {
      // Fallback to env variable below.
    }
  }
  const envTok = process.env.POLITY_PUBLIC_MIRROR_TOKEN?.trim();
  return envTok || null;
}

function buildMirrorGitEnv(token?: string | null): NodeJS.ProcessEnv {
  const tok = token?.trim();
  const baseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
  };
  if (!tok) return baseEnv;
  // Pass GitHub auth cleanly via GIT_CONFIG_* env vars — NEVER in CLI args or `.git/config`!
  const basic = Buffer.from(`x-access-token:${tok}`, 'utf8').toString('base64');
  return {
    ...baseEnv,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
  };
}

export function runGit(cwd: string, args: readonly string[], env?: NodeJS.ProcessEnv, timeoutMs?: number): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
    ...(timeoutMs !== undefined ? { timeout: timeoutMs } : {}),
    ...(env ? { env } : {}),
  }).trim();
}

export function atomicSymlink(target: string, linkPath: string): void {
  const tmpLink = `${linkPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    if (existsSync(tmpLink)) unlinkSync(tmpLink);
    symlinkSync(target, tmpLink, 'dir');
    execFileSync('mv', ['-Tf', tmpLink, linkPath]);
  } catch (error) {
    try {
      if (existsSync(tmpLink)) unlinkSync(tmpLink);
    } catch {
      // ignore
    }
    throw error;
  }
}

export function isGitAncestor(repoDir: string, ancestorCommit: string, descendantCommit: string): boolean {
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', ancestorCommit, descendantCommit], {
      cwd: repoDir,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    return true;
  } catch {
    return false;
  }
}

export interface VersionedMirrorSyncOptions {
  readonly repoDir: string;
  readonly publicMirrorRemote: string | null;
  readonly publicMirrorBranch?: string;
  readonly commit: string;
  readonly version: string;
  readonly tagMessage: string;
  readonly archivedCommit?: string | null;
  readonly archiveTagName?: string | null;
  readonly token?: string | null;
}

export interface VersionedMirrorSyncResult {
  readonly pushed: boolean;
  readonly skipped?: boolean;
  readonly version: string;
  readonly error?: string;
}

/**
 * Creates local annotated SemVer tag (`vX.Y.Z`) + optional rollback archive tag, updates
 * `refs/heads/polity-active`, and pushes cleanly to the live production mirror repo (`sakana-evex`).
 * - Primary branch (`main` by default) pushes fast-forward first and falls back to `--force` only on rewinds.
 * - Rolled-back commits are preserved forever via `archive/rollback-...` annotated tags.
 * - Returns `{ pushed: false, error }` on transient network failures so Watchdog queues automatic retry.
 */
export function syncVersionedPublicGitMirror(options: VersionedMirrorSyncOptions): VersionedMirrorSyncResult {
  const { repoDir, publicMirrorRemote, commit, version, tagMessage, archivedCommit, archiveTagName } = options;
  const branch = (options.publicMirrorBranch ?? 'main').trim() || 'main';
  const tagArgs = ['-c', 'user.name=Sakana Polity Watchdog', '-c', 'user.email=watchdog@sakana.local'];

  try {
    runGit(repoDir, ['update-ref', 'refs/heads/polity-active', commit]);
  } catch {
    // Non-fatal if repo is bare or ref locked.
  }

  try {
    runGit(repoDir, [...tagArgs, 'tag', '-f', '-a', version, '-m', tagMessage, commit]);
    if (archivedCommit && archiveTagName) {
      runGit(repoDir, [
        ...tagArgs,
        'tag',
        '-f',
        '-a',
        archiveTagName,
        '-m',
        `Archived rolled-back commit ${archivedCommit}\nSuperseded by ${version} (${commit})\n\n${tagMessage}`,
        archivedCommit,
      ]);
    }
  } catch (error) {
    console.warn(`[watchdog] Local SemVer tag creation failed (${version}): ${error instanceof Error ? error.message : String(error)}`);
  }

  if (!publicMirrorRemote) {
    return { pushed: false, skipped: true, version };
  }

  const pushEnv = buildMirrorGitEnv(options.token);
  const PUSH_TIMEOUT_MS = 30_000;
  try {
    // Push primary branch (`main` on `sakana-evex`): prefer clean fast-forward, allow force only on rewinds.
    try {
      runGit(repoDir, ['push', publicMirrorRemote, `${commit}:refs/heads/${branch}`], pushEnv, PUSH_TIMEOUT_MS);
    } catch {
      runGit(repoDir, ['push', '--force', publicMirrorRemote, `${commit}:refs/heads/${branch}`], pushEnv, PUSH_TIMEOUT_MS);
    }
    // Keep `polity-active` ref synced as well for backwards compatibility.
    if (branch !== 'polity-active') {
      runGit(repoDir, ['push', '--force', publicMirrorRemote, `${commit}:refs/heads/polity-active`], pushEnv, PUSH_TIMEOUT_MS);
    }
    // Push annotated SemVer release tag (`vX.Y.Z`) + optional rollback preservation tag.
    runGit(repoDir, ['push', '--force', publicMirrorRemote, `refs/tags/${version}:refs/tags/${version}`], pushEnv, PUSH_TIMEOUT_MS);
    if (archivedCommit && archiveTagName) {
      runGit(repoDir, ['push', '--force', publicMirrorRemote, `refs/tags/${archiveTagName}:refs/tags/${archiveTagName}`], pushEnv, PUSH_TIMEOUT_MS);
    }
    return { pushed: true, version };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.warn(`[watchdog] Public mirror push failed (${publicMirrorRemote} ${version}): ${msg}`);
    return { pushed: false, version, error: msg.slice(0, 400) };
  }
}

export function syncPublicGitMirror(
  repoDir: string,
  publicMirrorRemote: string | null,
  commit: string,
  label: string,
): boolean {
  const safeTag = `polity-${label.replace(/[^a-zA-Z0-9._-]/g, '-')}-${Date.now()}`;
  return syncVersionedPublicGitMirror({
    repoDir,
    publicMirrorRemote,
    commit,
    version: safeTag,
    tagMessage: `Polity OS state transition (${label}): ${commit}`,
  }).pushed;
}

export function materializeSlotCommit(
  repoDir: string,
  runtimeRootDir: string,
  slot: 'slot-a' | 'slot-b',
  slotDirPath: string,
  commit: string,
): string {
  rmSync(slotDirPath, { recursive: true, force: true });
  mkdirSync(slotDirPath, { recursive: true });
  const tarPath = join(runtimeRootDir, `${slot}.tar`);
  execFileSync('git', ['archive', '--format=tar', `--output=${tarPath}`, commit], {
    cwd: repoDir,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  execFileSync('tar', ['-xf', tarPath, '-C', slotDirPath]);
  rmSync(tarPath, { force: true });

  const hostModules = join(repoDir, 'node_modules');
  const slotModules = join(slotDirPath, 'node_modules');
  if (existsSync(hostModules) && !existsSync(slotModules)) {
    symlinkSync(hostModules, slotModules, 'dir');
  }
  return slotDirPath;
}

/**
 * Privileged import of a candidate commit produced inside an unprivileged sandbox clone.
 * ONLY ever writes into `refs/heads/proposals/<safeId>` — NEVER touches `main`, `HEAD`, or `polity-active`.
 */
export function importGitProposalBundle(
  repoDir: string,
  runtimeRootDir: string,
  input: {
    readonly proposalId: string;
    readonly baseCommit: string;
    readonly candidateCommit: string;
    readonly bundleBase64: string;
  },
): { readonly ok: boolean; readonly branchName: string; readonly candidateCommit: string } {
  const safeId = input.proposalId.replace(/[^a-zA-Z0-9._-]/g, '-');
  if (!safeId) throw new Error('Invalid proposalId');
  if (!/^[0-9a-f]{40}$/i.test(input.baseCommit) || !/^[0-9a-f]{40}$/i.test(input.candidateCommit)) {
    throw new Error('Invalid commit SHA in importProposalBundle');
  }
  const rawBuf = Buffer.from(input.bundleBase64, 'base64');
  if (rawBuf.length === 0 || rawBuf.length > 10 * 1024 * 1024) {
    throw new Error(`Proposal bundle size out of bounds (${rawBuf.length} bytes)`);
  }
  const branchName = `proposals/${safeId}`;
  const bundlePath = join(runtimeRootDir, `import-${safeId}-${Date.now()}.bundle`);
  writeFileSync(bundlePath, rawBuf);
  try {
    runGit(repoDir, ['bundle', 'verify', bundlePath]);
    runGit(repoDir, ['fetch', '--force', bundlePath, `HEAD:refs/heads/${branchName}`]);
    const resolved = runGit(repoDir, ['rev-parse', `refs/heads/${branchName}`]);
    if (resolved.toLowerCase() !== input.candidateCommit.toLowerCase()) {
      throw new Error(`Imported bundle commit ${resolved} does not match expected ${input.candidateCommit}`);
    }
    execFileSync('git', ['merge-base', '--is-ancestor', input.baseCommit, resolved], {
      cwd: repoDir,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    return { ok: true, branchName, candidateCommit: resolved };
  } finally {
    rmSync(bundlePath, { force: true });
  }
}

/**
 * Cleanly rebases (cherry-picks) a stale proposal onto `activeCommit` in a disposable
 * temp clone so that enactments occurring during a 24h voting window are NEVER overwritten.
 */
export function rebaseCommitOntoActive(
  repoDir: string,
  staleCommit: string,
  activeCommit: string,
  proposalId: string,
): { readonly ok: true; readonly rebasedCommit: string } | { readonly ok: false; readonly conflict: boolean; readonly error: string } {
  const safeId = proposalId.replace(/[^a-zA-Z0-9._-]/g, '-');
  const workParent = mkdtempSync(join(tmpdir(), `polity-rebase-${safeId}-`));
  const wtDir = join(workParent, 'wt');
  const gitCfg = join(workParent, 'safe-gitconfig');
  writeFileSync(gitCfg, '[safe]\n\tdirectory = *\n', 'utf8');
  const gitEnv: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: gitCfg };
  try {
    const mergeBase = runGit(repoDir, ['merge-base', activeCommit, staleCommit]);
    const revListRaw = runGit(repoDir, ['rev-list', '--reverse', `${mergeBase}..${staleCommit}`]);
    const commits = revListRaw.split('\n').map((s) => s.trim()).filter(Boolean);
    if (commits.length === 0) {
      return { ok: false, conflict: false, error: 'Stale proposal contains no new commits relative to activeCommit' };
    }

    execFileSync('git', ['clone', '--quiet', '--shared', '--no-checkout', repoDir, wtDir], {
      cwd: workParent,
      env: gitEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    execFileSync('git', ['checkout', '--quiet', '-b', `rebase-${safeId}`, activeCommit], {
      cwd: wtDir,
      env: gitEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    try {
      execFileSync('git', ['cherry-pick', '--no-commit', ...commits], {
        cwd: wtDir,
        env: gitEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, conflict: true, error: `Merge conflict rebasing ${staleCommit.slice(0, 7)} onto ${activeCommit.slice(0, 7)}: ${msg.slice(0, 260)}` };
    }

    const staged = execFileSync('git', ['diff', '--cached', '--name-only'], {
      cwd: wtDir,
      env: gitEnv,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (!staged) {
      return { ok: false, conflict: true, error: 'Rebased proposal produced empty diff against activeCommit (already superseded)' };
    }

    const origMsg = runGit(repoDir, ['log', '-1', '--format=%B', staleCommit]).trim();
    const rebasedMsg = `${origMsg}\n\nRebased-From: ${staleCommit}\nRebased-Onto: ${activeCommit}`;
    execFileSync(
      'git',
      ['-c', 'user.name=Sakana Polity Watchdog', '-c', 'user.email=watchdog@sakana.local', 'commit', '-m', rebasedMsg],
      { cwd: wtDir, env: gitEnv, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const rebasedCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: wtDir,
      env: gitEnv,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    execFileSync('git', ['push', '--force', repoDir, `HEAD:refs/heads/proposals/${safeId}-rebased`], {
      cwd: wtDir,
      env: gitEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, rebasedCommit };
  } catch (error) {
    return { ok: false, conflict: true, error: error instanceof Error ? error.message : String(error) };
  } finally {
    rmSync(workParent, { recursive: true, force: true });
  }
}

/**
 * Produces a clean `git revert` commit on top of `activeCommit` to undo an earlier
 * enacted commit without wiping out subsequent unrelated amendments.
 */
export function revertCommitOnTop(
  repoDir: string,
  activeCommit: string,
  targetCommit: string,
  proposalId: string,
  reason: string,
): { readonly ok: true; readonly revertCommit: string } | { readonly ok: false; readonly error: string } {
  const safeId = proposalId.replace(/[^a-zA-Z0-9._-]/g, '-');
  const workParent = mkdtempSync(join(tmpdir(), `polity-revert-${safeId}-`));
  const wtDir = join(workParent, 'wt');
  const gitCfg = join(workParent, 'safe-gitconfig');
  writeFileSync(gitCfg, '[safe]\n\tdirectory = *\n', 'utf8');
  const gitEnv: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: gitCfg };
  try {
    execFileSync('git', ['clone', '--quiet', '--shared', '--no-checkout', repoDir, wtDir], {
      cwd: workParent,
      env: gitEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    execFileSync('git', ['checkout', '--quiet', '-b', `revert-${safeId}`, activeCommit], {
      cwd: wtDir,
      env: gitEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    execFileSync(
      'git',
      ['-c', 'user.name=Sakana Polity Watchdog', '-c', 'user.email=watchdog@sakana.local', 'revert', '--no-edit', targetCommit],
      { cwd: wtDir, env: gitEnv, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Sakana Polity Watchdog',
        '-c',
        'user.email=watchdog@sakana.local',
        'commit',
        '--amend',
        '-m',
        `revert(${safeId}): post-veto rollback of ${targetCommit.slice(0, 7)}\n\nReason: ${reason.slice(0, 300)}`,
      ],
      { cwd: wtDir, env: gitEnv, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const revertCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: wtDir,
      env: gitEnv,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    execFileSync('git', ['push', '--force', repoDir, `HEAD:refs/heads/reverts/${safeId}`], {
      cwd: wtDir,
      env: gitEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, revertCommit };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    rmSync(workParent, { recursive: true, force: true });
  }
}
