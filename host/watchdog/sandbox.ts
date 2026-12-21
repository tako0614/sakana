import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

export interface SandboxFileEdit {
  readonly path: string;
  readonly op: 'write' | 'delete';
  readonly content?: string;
}

export interface SandboxVerifyCommand {
  readonly cmd: string;
  readonly args: readonly string[];
  readonly timeoutMs?: number;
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

function assertSafeRelativePath(sandboxDir: string, relPath: string): { abs: string; normalizedRel: string } {
  if (!relPath || isAbsolute(relPath) || relPath.includes('\0')) {
    throw new Error(`Invalid sandbox path: ${relPath}`);
  }
  const resolved = resolve(sandboxDir, relPath);
  const rel = relative(sandboxDir, resolved).replace(/\\/g, '/');
  if (!rel || rel.startsWith('..') || isAbsolute(rel) || rel === '.git' || rel.startsWith('.git/') || rel === 'node_modules' || rel.startsWith('node_modules/')) {
    throw new Error(`Path escapes sandbox: ${relPath}`);
  }
  return { abs: resolved, normalizedRel: rel };
}

/**
 * Interactive disposable Git worktree sandbox used by Parliament's multi-turn
 * tool-assisted coding loop. Never touches the live running slot.
 */
export class ProposalSandboxSession {
  readonly repoDir: string;
  readonly baseCommit: string;
  readonly proposalId: string;
  readonly branchName: string;
  readonly sandboxDir: string;
  private readonly worktreeParent: string;
  private closed = false;
  private dirtySinceLastVerify = true;
  private lastVerifyPassed = false;
  private lastVerifySummary = 'Not yet verified';

  constructor(options: { readonly repoDir: string; readonly baseCommit: string; readonly proposalId: string }) {
    this.repoDir = resolve(options.repoDir);
    this.baseCommit = options.baseCommit;
    this.proposalId = options.proposalId;
    const safeId = options.proposalId.replace(/[^a-zA-Z0-9._-]/g, '-');
    this.branchName = `proposals/${safeId}`;
    this.worktreeParent = mkdtempSync(join(tmpdir(), `polity-sandbox-${safeId}-`));
    this.sandboxDir = join(this.worktreeParent, 'wt');

    try {
      runGit(this.repoDir, ['branch', '-D', this.branchName]);
    } catch {
      // Branch did not exist yet.
    }
    runGit(this.repoDir, ['worktree', 'add', '-b', this.branchName, this.sandboxDir, this.baseCommit]);
    this.attachNodeModules();
  }

  private attachNodeModules(): void {
    const hostNodeModules = join(this.repoDir, 'node_modules');
    const wtNodeModules = join(this.sandboxDir, 'node_modules');
    if (existsSync(hostNodeModules) && !existsSync(wtNodeModules)) {
      execFileSync('ln', ['-s', hostNodeModules, wtNodeModules]);
    }
  }

  private detachNodeModules(): void {
    const wtNodeModules = join(this.sandboxDir, 'node_modules');
    if (existsSync(wtNodeModules)) {
      rmSync(wtNodeModules, { force: true });
    }
  }

  listFiles(dirRelPath = 'laws', maxFiles = 120): string[] {
    const base = dirRelPath === '.' || dirRelPath === '' ? this.sandboxDir : assertSafeRelativePath(this.sandboxDir, dirRelPath).abs;
    if (!existsSync(base)) return [];
    const results: string[] = [];
    const walk = (dir: string) => {
      if (results.length >= maxFiles) return;
      for (const entry of readdirSync(dir)) {
        if (entry === '.git' || entry === 'node_modules' || entry === 'dist') continue;
        const full = join(dir, entry);
        const st = statSync(full);
        if (st.isDirectory()) {
          walk(full);
        } else {
          results.push(relative(this.sandboxDir, full).replace(/\\/g, '/'));
          if (results.length >= maxFiles) return;
        }
      }
    };
    walk(base);
    return results.sort();
  }

  readFile(relPath: string, startLine = 1, endLine = 250): { ok: boolean; content?: string; error?: string } {
    try {
      const { abs } = assertSafeRelativePath(this.sandboxDir, relPath);
      if (!existsSync(abs)) return { ok: false, error: `File not found: ${relPath}` };
      const lines = readFileSync(abs, 'utf8').split('\n');
      const s = Math.max(1, Math.floor(startLine));
      const e = Math.min(lines.length, Math.max(s, Math.floor(endLine)));
      const numbered = lines.slice(s - 1, e).map((l, idx) => `${s + idx}: ${l}`).join('\n');
      return { ok: true, content: `(${relPath} lines ${s}-${e} of ${lines.length})\n${numbered}` };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  searchCode(query: string, dirRelPath = 'laws', maxHits = 40): { ok: boolean; hits: string[] } {
    const needle = query.trim();
    if (!needle) return { ok: true, hits: [] };
    const files = this.listFiles(dirRelPath, 300);
    const hits: string[] = [];
    for (const file of files) {
      if (hits.length >= maxHits) break;
      if (!/\.(ts|js|mjs|md|json|sql)$/.test(file)) continue;
      const lines = readFileSync(join(this.sandboxDir, file), 'utf8').split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (lines[i]!.includes(needle)) {
          hits.push(`${file}:${i + 1}: ${lines[i]!.trim().slice(0, 140)}`);
          if (hits.length >= maxHits) break;
        }
      }
    }
    return { ok: true, hits };
  }

  writeFile(relPath: string, content: string, allowHost = false): { ok: boolean; error?: string } {
    try {
      const { abs, normalizedRel } = assertSafeRelativePath(this.sandboxDir, relPath);
      if (!allowHost && (normalizedRel === 'host' || normalizedRel.startsWith('host/'))) {
        return { ok: false, error: 'Constitutional ban: host/** paths cannot be edited by AI proposals' };
      }
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content, 'utf8');
      this.dirtySinceLastVerify = true;
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  editFile(relPath: string, target: string, replacement: string): { ok: boolean; error?: string } {
    try {
      const { abs, normalizedRel } = assertSafeRelativePath(this.sandboxDir, relPath);
      if (normalizedRel === 'host' || normalizedRel.startsWith('host/')) {
        return { ok: false, error: 'Constitutional ban: host/** paths cannot be edited by AI proposals' };
      }
      if (!existsSync(abs)) return { ok: false, error: `File not found: ${relPath}` };
      const current = readFileSync(abs, 'utf8');
      if (!target || !current.includes(target)) {
        return { ok: false, error: `Target snippet not found in ${relPath}` };
      }
      const next = current.replace(target, replacement);
      writeFileSync(abs, next, 'utf8');
      this.dirtySinceLastVerify = true;
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  deleteFile(relPath: string, allowProtected = false): { ok: boolean; error?: string } {
    try {
      const { abs, normalizedRel } = assertSafeRelativePath(this.sandboxDir, relPath);
      if (!allowProtected && (normalizedRel.startsWith('host/') || normalizedRel.startsWith('constitution/') || normalizedRel === 'package.json' || normalizedRel === 'tsconfig.json')) {
        return { ok: false, error: `Cannot delete protected path: ${normalizedRel}` };
      }
      if (existsSync(abs)) unlinkSync(abs);
      this.dirtySinceLastVerify = true;
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  runVerify(verifyCommand?: SandboxVerifyCommand): { ok: boolean; summary: string } {
    if (!verifyCommand) {
      this.dirtySinceLastVerify = false;
      this.lastVerifyPassed = true;
      this.lastVerifySummary = 'Skipped (no verifyCommand configured)';
      return { ok: true, summary: this.lastVerifySummary };
    }
    this.attachNodeModules();
    try {
      const output = execFileSync(verifyCommand.cmd, verifyCommand.args, {
        cwd: this.sandboxDir,
        encoding: 'utf8',
        timeout: verifyCommand.timeoutMs ?? 120_000,
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 16 * 1024 * 1024,
      });
      this.dirtySinceLastVerify = false;
      this.lastVerifyPassed = true;
      this.lastVerifySummary = output.trim().slice(-1500) || 'Verification exited 0';
      return { ok: true, summary: this.lastVerifySummary };
    } catch (err: unknown) {
      this.dirtySinceLastVerify = false;
      this.lastVerifyPassed = false;
      const e = err as { stdout?: Buffer | string; stderr?: Buffer | string; message?: string };
      this.lastVerifySummary = `${String(e.stdout ?? '')}\n${String(e.stderr ?? '')}\n${e.message ?? ''}`.trim().slice(-2400) || 'Verification failed';
      return { ok: false, summary: this.lastVerifySummary };
    }
  }

  needsVerification(): boolean {
    return this.dirtySinceLastVerify;
  }

  commitAndFinalize(options: {
    readonly commitMessage: string;
    readonly verifyCommand?: SandboxVerifyCommand;
    readonly authorName?: string;
    readonly authorEmail?: string;
  }): SandboxPatchResult {
    try {
      if (this.dirtySinceLastVerify) {
        this.runVerify(options.verifyCommand);
      }
      this.detachNodeModules();
      runGit(this.sandboxDir, ['add', '-A']);
      const stagedNames = runGit(this.sandboxDir, ['diff', '--cached', '--name-only']);
      if (!stagedNames) {
        return {
          ok: false,
          branchName: this.branchName,
          baseCommit: this.baseCommit,
          candidateCommit: null,
          changedFiles: [],
          diffText: '',
          testPassed: false,
          testSummary: 'No changes produced by patch',
          error: 'Patch produced zero diff',
        };
      }
      const changedFiles = stagedNames.split('\n').map((s) => s.trim()).filter(Boolean);
      const diffText = runGit(this.sandboxDir, ['diff', '--cached', '--unified=3']);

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
        { cwd: this.sandboxDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
      const candidateCommit = runGit(this.sandboxDir, ['rev-parse', 'HEAD']);

      return {
        ok: this.lastVerifyPassed,
        branchName: this.branchName,
        baseCommit: this.baseCommit,
        candidateCommit,
        changedFiles,
        diffText,
        testPassed: this.lastVerifyPassed,
        testSummary: this.lastVerifySummary,
      };
    } catch (error) {
      return {
        ok: false,
        branchName: this.branchName,
        baseCommit: this.baseCommit,
        candidateCommit: null,
        changedFiles: [],
        diffText: '',
        testPassed: false,
        testSummary: this.lastVerifySummary,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      execFileSync('git', ['worktree', 'remove', '--force', this.sandboxDir], {
        cwd: this.repoDir,
        stdio: 'ignore',
      });
    } catch {
      // ignore
    }
    rmSync(this.worktreeParent, { recursive: true, force: true });
  }
}

export function createAndVerifyProposalPatch(options: {
  readonly repoDir: string;
  readonly baseCommit: string;
  readonly proposalId: string;
  readonly commitMessage: string;
  readonly edits: readonly SandboxFileEdit[];
  readonly verifyCommand?: SandboxVerifyCommand;
  readonly authorName?: string;
  readonly authorEmail?: string;
}): SandboxPatchResult {
  const session = new ProposalSandboxSession({
    repoDir: options.repoDir,
    baseCommit: options.baseCommit,
    proposalId: options.proposalId,
  });
  try {
    for (const edit of options.edits) {
      const res =
        edit.op === 'delete'
          ? session.deleteFile(edit.path, true)
          : session.writeFile(edit.path, edit.content ?? '', true);
      if (!res.ok) {
        return {
          ok: false,
          branchName: session.branchName,
          baseCommit: options.baseCommit,
          candidateCommit: null,
          changedFiles: [],
          diffText: '',
          testPassed: false,
          testSummary: '',
          error: res.error,
        };
      }
    }
    return session.commitAndFinalize({
      commitMessage: options.commitMessage,
      verifyCommand: options.verifyCommand,
      authorName: options.authorName,
      authorEmail: options.authorEmail,
    });
  } finally {
    session.close();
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
