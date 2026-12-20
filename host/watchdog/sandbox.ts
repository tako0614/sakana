import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

export interface SandboxFileEdit {
  readonly path: string;
  readonly op: 'write' | 'delete';
  readonly content?: string;
}

export interface SandboxPatchResult {
  readonly ok: boolean;
  readonly branchName: string;
  readonly baseCommit: string;
  readonly candidateCommit: string | null;
  readonly changedFiles: readonly string[];
  readonly diffText: string;
  readonly testPassed: boolean;
  readonly testSummary: string;
  readonly error?: string;
}

function runGit(repoDir: string, args: readonly string[]): string {
  return execFileSync('git', args, {
    cwd: repoDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
  }).trim();
}

function assertSafeRelativePath(sandboxDir: string, relPath: string): string {
  if (!relPath || isAbsolute(relPath) || relPath.includes('\0')) {
    throw new Error(`Invalid sandbox path: ${relPath}`);
  }
  const resolved = resolve(sandboxDir, relPath);
  const rel = relative(sandboxDir, resolved);
  if (!rel || rel.startsWith('..') || isAbsolute(rel) || rel === '.git' || rel.startsWith('.git/')) {
    throw new Error(`Path escapes sandbox: ${relPath}`);
  }
  return resolved;
}

export function createAndVerifyProposalPatch(options: {
  readonly repoDir: string;
  readonly baseCommit: string;
  readonly proposalId: string;
  readonly commitMessage: string;
  readonly edits: readonly SandboxFileEdit[];
  readonly verifyCommand?: { readonly cmd: string; readonly args: readonly string[]; readonly timeoutMs?: number };
  readonly authorName?: string;
  readonly authorEmail?: string;
}): SandboxPatchResult {
  const safeId = options.proposalId.replace(/[^a-zA-Z0-9._-]/g, '-');
  const branchName = `proposals/${safeId}`;
  const worktreeParent = mkdtempSync(join(tmpdir(), `polity-sandbox-${safeId}-`));
  const sandboxDir = join(worktreeParent, 'wt');

  try {
    // Detach & create a fresh candidate branch at exact baseCommit.
    try {
      runGit(options.repoDir, ['branch', '-D', branchName]);
    } catch {
      // Branch did not exist yet.
    }
    runGit(options.repoDir, ['worktree', 'add', '-b', branchName, sandboxDir, options.baseCommit]);

    // Link node_modules read-only if present so tsc/tests can run inside disposable worktree.
    const hostNodeModules = join(options.repoDir, 'node_modules');
    const wtNodeModules = join(sandboxDir, 'node_modules');
    if (existsSync(hostNodeModules) && !existsSync(wtNodeModules)) {
      execFileSync('ln', ['-s', hostNodeModules, wtNodeModules]);
    }

    for (const edit of options.edits) {
      const target = assertSafeRelativePath(sandboxDir, edit.path);
      if (edit.op === 'delete') {
        if (existsSync(target)) unlinkSync(target);
      } else {
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, edit.content ?? '', 'utf8');
      }
    }

    // Remove temporary symlink before staging so node_modules is never committed.
    if (existsSync(wtNodeModules)) {
      rmSync(wtNodeModules, { force: true });
    }

    runGit(sandboxDir, ['add', '-A']);
    const stagedNames = runGit(sandboxDir, ['diff', '--cached', '--name-only']);
    if (!stagedNames) {
      return {
        ok: false,
        branchName,
        baseCommit: options.baseCommit,
        candidateCommit: null,
        changedFiles: [],
        diffText: '',
        testPassed: false,
        testSummary: 'No changes produced by patch',
        error: 'Patch produced zero diff',
      };
    }
    const changedFiles = stagedNames.split('\n').map((s) => s.trim()).filter(Boolean);

    // Re-attach node_modules symlink only for test execution.
    if (existsSync(hostNodeModules)) {
      execFileSync('ln', ['-s', hostNodeModules, wtNodeModules]);
    }

    let testPassed = true;
    let testSummary = 'Skipped (no verifyCommand configured)';
    if (options.verifyCommand) {
      try {
        const output = execFileSync(options.verifyCommand.cmd, options.verifyCommand.args, {
          cwd: sandboxDir,
          encoding: 'utf8',
          timeout: options.verifyCommand.timeoutMs ?? 120_000,
          stdio: ['ignore', 'pipe', 'pipe'],
          maxBuffer: 16 * 1024 * 1024,
        });
        testPassed = true;
        testSummary = output.trim().slice(-1200) || 'Verification command exited 0';
      } catch (err: unknown) {
        testPassed = false;
        const e = err as { stdout?: Buffer | string; stderr?: Buffer | string; message?: string };
        const combined = `${String(e.stdout ?? '')}\n${String(e.stderr ?? '')}\n${e.message ?? ''}`.trim();
        testSummary = combined.slice(-2000) || 'Verification command failed';
      }
    }

    if (existsSync(wtNodeModules)) {
      rmSync(wtNodeModules, { force: true });
    }

    const diffText = runGit(sandboxDir, ['diff', '--cached', '--unified=3']);
    execFileSync(
      'git',
      [
        '-c',
        `user.name=${options.authorName ?? 'Sakana Polity Parliament'}`,
        '-c',
        `user.email=${options.authorEmail ?? 'parliament@sakana.local'}`,
        'commit',
        '-m',
        options.commitMessage,
      ],
      { cwd: sandboxDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const candidateCommit = runGit(sandboxDir, ['rev-parse', 'HEAD']);

    return {
      ok: testPassed,
      branchName,
      baseCommit: options.baseCommit,
      candidateCommit,
      changedFiles,
      diffText,
      testPassed,
      testSummary,
    };
  } catch (error) {
    return {
      ok: false,
      branchName,
      baseCommit: options.baseCommit,
      candidateCommit: null,
      changedFiles: [],
      diffText: '',
      testPassed: false,
      testSummary: '',
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    try {
      execFileSync('git', ['worktree', 'remove', '--force', sandboxDir], {
        cwd: options.repoDir,
        stdio: 'ignore',
      });
    } catch {
      // Best-effort cleanup.
    }
    rmSync(worktreeParent, { recursive: true, force: true });
  }
}

export function readFileAtCommit(repoDir: string, commit: string, relPath: string): string | null {
  try {
    return execFileSync('git', ['show', `${commit}:${relPath}`], {
      cwd: repoDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 8 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

export function readSandboxText(filePath: string): string {
  return readFileSync(filePath, 'utf8');
}
