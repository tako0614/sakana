import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Pure Git & Slot Materialization Operations (`host/watchdog/git-ops.ts`).
 * Keeps `host/watchdog/index.ts` focused purely on slot state transitions,
 * health verification, and live child process supervision.
 */

export function runGit(cwd: string, args: readonly string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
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

export function syncPublicGitMirror(
  repoDir: string,
  publicMirrorRemote: string | null,
  commit: string,
  label: string,
): boolean {
  try {
    runGit(repoDir, ['update-ref', 'refs/heads/polity-active', commit]);
  } catch {
    // Non-fatal if repo is bare or ref locked.
  }
  if (!publicMirrorRemote) return false;
  try {
    const safeTag = `polity-${label.replace(/[^a-zA-Z0-9._-]/g, '-')}-${Date.now()}`;
    runGit(repoDir, ['push', '--force', publicMirrorRemote, `${commit}:refs/heads/polity-active`]);
    runGit(repoDir, ['push', publicMirrorRemote, `${commit}:refs/tags/${safeTag}`]);
    return true;
  } catch (error) {
    console.warn(`[watchdog] Public mirror push failed (${publicMirrorRemote}): ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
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
