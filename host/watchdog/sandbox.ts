import { execFileSync } from 'node:child_process';
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { classifyAmendmentTier } from '../../constitution/amendment.js';
import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';
import type { AmendmentTier } from '../../constitution/types.js';
import {
  buildSanitizedSandboxEnv,
  checkWorkingTreeConstitutionalClosure,
  getSandboxDevEnvInfo,
  runNamedSandboxCheck,
  runSandboxTestFile,
  runSmartFullVerify,
  type DevCheckResult,
  type SandboxDevCheckName,
  type SandboxDevEnvInfo,
} from './dev-env.js';
import { scanUnifiedDiffForSecurity, type PatchSecurityScanResult } from './security-scan.js';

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
  readonly bundleBase64?: string;
  readonly error?: string;
}

function createSafeGitEnv(worktreeParent: string): NodeJS.ProcessEnv {
  const cfgPath = join(worktreeParent, 'safe-gitconfig');
  if (!existsSync(cfgPath)) {
    writeFileSync(cfgPath, '[safe]\n\tdirectory = *\n', 'utf8');
  }
  return { ...process.env, GIT_CONFIG_GLOBAL: cfgPath };
}

function runGit(repoDir: string, args: readonly string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync('git', args, {
    cwd: repoDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
    ...(env ? { env } : {}),
  }).trim();
}

function isDirWritable(dirPath: string): boolean {
  try {
    accessSync(dirPath, fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function isForbiddenSecretOrHostPath(rel: string): boolean {
  const clean = rel.replace(/\\/g, '/').replace(/^\/+/, '');
  return (
    clean === 'host' ||
    clean.startsWith('host/') ||
    clean === '.env' ||
    clean.startsWith('.env.') ||
    clean === 'worker/.dev.vars' ||
    clean === 'worker/wrangler.jsonc' ||
    clean.endsWith('.key') ||
    clean.startsWith('credentials/')
  );
}

function assertSafeRelativePath(sandboxDir: string, relPath: string): { abs: string; normalizedRel: string } {
  if (!relPath || isAbsolute(relPath) || relPath.includes('\0')) {
    throw new Error(`Invalid sandbox path: ${relPath}`);
  }
  const resolved = resolve(sandboxDir, relPath);
  const rel = relative(sandboxDir, resolved).replace(/\\/g, '/');
  if (
    !rel ||
    rel.startsWith('..') ||
    isAbsolute(rel) ||
    rel === '.git' ||
    rel.startsWith('.git/') ||
    rel === 'node_modules' ||
    rel.startsWith('node_modules/') ||
    rel === 'worker/node_modules' ||
    rel.startsWith('worker/node_modules/')
  ) {
    throw new Error(`Path escapes sandbox: ${relPath}`);
  }
  if (existsSync(resolved)) {
    const realSandbox = realpathSync(sandboxDir);
    const realTarget = realpathSync(resolved);
    const realRel = relative(realSandbox, realTarget).replace(/\\/g, '/');
    if (realRel.startsWith('..') || isAbsolute(realRel)) {
      throw new Error(`Symlink escapes sandbox: ${relPath}`);
    }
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
  private readonly gitEnv: NodeJS.ProcessEnv;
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
    this.gitEnv = createSafeGitEnv(this.worktreeParent);

    // Read-only shared clone into user-owned /tmp so unprivileged `polity-runtime`
    // NEVER requires write permission to root-owned repoDir/.git!
    try {
      runGit(this.worktreeParent, ['clone', '--quiet', '--shared', '--no-checkout', this.repoDir, this.sandboxDir], this.gitEnv);
      runGit(this.sandboxDir, ['checkout', '--quiet', '-b', this.branchName, this.baseCommit], this.gitEnv);
      this.attachNodeModules();
    } catch (err) {
      rmSync(this.worktreeParent, { recursive: true, force: true });
      throw err;
    }
  }

  private attachNodeModules(): void {
    const hostNodeModules = join(this.repoDir, 'node_modules');
    const wtNodeModules = join(this.sandboxDir, 'node_modules');
    if (existsSync(hostNodeModules) && !existsSync(wtNodeModules)) {
      execFileSync('ln', ['-s', hostNodeModules, wtNodeModules]);
    }
    const hostWorkerModules = join(this.repoDir, 'worker', 'node_modules');
    const wtWorkerDir = join(this.sandboxDir, 'worker');
    const wtWorkerModules = join(wtWorkerDir, 'node_modules');
    if (existsSync(hostWorkerModules) && existsSync(wtWorkerDir) && !existsSync(wtWorkerModules)) {
      execFileSync('ln', ['-s', hostWorkerModules, wtWorkerModules]);
    }
  }

  private detachNodeModules(): void {
    for (const linkPath of [join(this.sandboxDir, 'node_modules'), join(this.sandboxDir, 'worker', 'node_modules')]) {
      try {
        lstatSync(linkPath);
        rmSync(linkPath, { force: true });
      } catch {
        // Not present
      }
    }
  }

  describeDevEnv(): SandboxDevEnvInfo {
    return getSandboxDevEnvInfo(this.sandboxDir);
  }

  listFiles(dirRelPath = 'laws', maxFiles = 150): string[] {
    try {
      const cleanDir = String(dirRelPath ?? '.').trim();
      const base =
        cleanDir === '.' || cleanDir === ''
          ? this.sandboxDir
          : assertSafeRelativePath(this.sandboxDir, cleanDir).abs;
      if (!existsSync(base)) return [];
      const baseStat = statSync(base);
      if (!baseStat.isDirectory()) {
        const rel = relative(this.sandboxDir, base).replace(/\\/g, '/');
        return isForbiddenSecretOrHostPath(rel) ? [] : [rel];
      }
      const results: string[] = [];
      const walk = (dir: string) => {
        if (results.length >= maxFiles) return;
        for (const entry of readdirSync(dir)) {
          if (entry === '.git' || entry === 'node_modules' || entry === 'dist') continue;
          const full = join(dir, entry);
          const rel = relative(this.sandboxDir, full).replace(/\\/g, '/');
          if (isForbiddenSecretOrHostPath(rel)) continue;
          const st = statSync(full);
          if (st.isDirectory()) {
            walk(full);
          } else {
            results.push(rel);
            if (results.length >= maxFiles) return;
          }
        }
      };
      walk(base);
      return results.sort();
    } catch {
      return [];
    }
  }

  readFile(relPath: string, startLine = 1, endLine = 300): { ok: boolean; content?: string; error?: string } {
    try {
      const { abs, normalizedRel } = assertSafeRelativePath(this.sandboxDir, relPath);
      if (isForbiddenSecretOrHostPath(normalizedRel)) {
        return { ok: false, error: `Access denied to protected/secret path: ${normalizedRel}` };
      }
      if (!existsSync(abs)) return { ok: false, error: `File not found: ${relPath}` };
      if (statSync(abs).isDirectory()) return { ok: false, error: `Path is a directory (use list_files): ${relPath}` };
      const lines = readFileSync(abs, 'utf8').split('\n');
      const s = Math.max(1, Math.floor(startLine));
      const e = Math.min(lines.length, Math.max(s, Math.floor(endLine)));
      const numbered = lines.slice(s - 1, e).map((l, idx) => `${s + idx}: ${l}`).join('\n');
      return { ok: true, content: `(${relPath} lines ${s}-${e} of ${lines.length})\n${numbered}` };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  searchCode(query: string, dirRelPath = 'laws', maxHits = 40): { ok: boolean; hits: string[]; error?: string } {
    try {
      const needle = query.trim();
      if (!needle) return { ok: true, hits: [] };
      const files = this.listFiles(dirRelPath, 350);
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
    } catch (error) {
      return { ok: false, hits: [], error: error instanceof Error ? error.message : String(error) };
    }
  }

  writeFile(relPath: string, content: string, allowHost = false): { ok: boolean; error?: string } {
    try {
      const { abs, normalizedRel } = assertSafeRelativePath(this.sandboxDir, relPath);
      if (!allowHost && isForbiddenSecretOrHostPath(normalizedRel)) {
        return { ok: false, error: `Constitutional ban: protected/secret path cannot be edited by AI proposals (${normalizedRel})` };
      }
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content, 'utf8');
      this.dirtySinceLastVerify = true;
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  editFile(
    relPath: string,
    target: string,
    replacement: string,
    replaceAll = false,
  ): { ok: boolean; replacements?: number; error?: string } {
    try {
      const { abs, normalizedRel } = assertSafeRelativePath(this.sandboxDir, relPath);
      if (isForbiddenSecretOrHostPath(normalizedRel)) {
        return { ok: false, error: `Constitutional ban: protected/secret path cannot be edited by AI proposals (${normalizedRel})` };
      }
      if (!existsSync(abs)) return { ok: false, error: `File not found: ${relPath}` };
      const current = readFileSync(abs, 'utf8');
      if (!target) return { ok: false, error: 'Target snippet must be non-empty' };
      const parts = current.split(target);
      const count = parts.length - 1;
      if (count === 0) {
        return { ok: false, error: `Target snippet not found in ${relPath}` };
      }
      if (count > 1 && !replaceAll) {
        return {
          ok: false,
          error: `Target snippet matched ${count} places in ${relPath}; include more surrounding context or pass replaceAll: true`,
        };
      }
      const next = replaceAll ? parts.join(replacement) : current.replace(target, replacement);
      writeFileSync(abs, next, 'utf8');
      this.dirtySinceLastVerify = true;
      return { ok: true, replacements: replaceAll ? count : 1 };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  deleteFile(relPath: string, allowProtected = false): { ok: boolean; error?: string } {
    try {
      const { abs, normalizedRel } = assertSafeRelativePath(this.sandboxDir, relPath);
      if (
        !allowProtected &&
        (isForbiddenSecretOrHostPath(normalizedRel) ||
          normalizedRel.startsWith('constitution/') ||
          normalizedRel === 'package.json' ||
          normalizedRel === 'package-lock.json' ||
          normalizedRel === 'tsconfig.json' ||
          normalizedRel === 'worker/tsconfig.json')
      ) {
        return { ok: false, error: `Cannot delete protected path: ${normalizedRel}` };
      }
      if (existsSync(abs)) unlinkSync(abs);
      this.dirtySinceLastVerify = true;
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  getChangedFiles(): string[] {
    const trackedRaw = runGit(this.sandboxDir, ['diff', '--name-only', 'HEAD'], this.gitEnv);
    const untrackedRaw = runGit(this.sandboxDir, ['ls-files', '--others', '--exclude-standard'], this.gitEnv);
    const files: string[] = [];
    for (const raw of [trackedRaw, untrackedRaw]) {
      for (const line of raw.split('\n')) {
        const pathPart = line.trim();
        if (
          !pathPart ||
          pathPart === 'node_modules' ||
          pathPart.startsWith('node_modules/') ||
          pathPart === 'worker/node_modules' ||
          pathPart.startsWith('worker/node_modules/')
        ) {
          continue;
        }
        files.push(pathPart);
      }
    }
    return [...new Set(files)].sort();
  }

  getLiveDiff(filePath?: string): string {
    const args = ['diff', 'HEAD', '--unified=3'];
    if (filePath) args.push('--', filePath);
    let diff = '';
    try {
      diff = runGit(this.sandboxDir, args, this.gitEnv);
    } catch {
      diff = '';
    }

    // Append synthetic unified diffs for newly created untracked files so security scan & agent review see them too
    const untrackedRaw = runGit(this.sandboxDir, ['ls-files', '--others', '--exclude-standard'], this.gitEnv);
    const untracked = untrackedRaw
      .split('\n')
      .map((s) => s.trim())
      .filter(
        (p) =>
          p &&
          p !== 'node_modules' &&
          !p.startsWith('node_modules/') &&
          p !== 'worker/node_modules' &&
          !p.startsWith('worker/node_modules/') &&
          (!filePath || p === filePath),
      );
    const chunks: string[] = diff ? [diff] : [];
    for (const rel of untracked) {
      const abs = join(this.sandboxDir, rel);
      if (!existsSync(abs) || statSync(abs).isDirectory()) continue;
      const lines = readFileSync(abs, 'utf8').split('\n');
      chunks.push(
        `diff --git a/${rel} b/${rel}\nnew file mode 100644\n--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join('\n')}`,
      );
    }
    return chunks.join('\n');
  }

  getStatusAndDiff(filePath?: string): {
    readonly changedFiles: readonly string[];
    readonly tier: AmendmentTier;
    readonly diffText: string;
    readonly securityScan: PatchSecurityScanResult;
    readonly closureCheck: { readonly ok: boolean; readonly detail: string } | null;
  } {
    const changedFiles = this.getChangedFiles();
    const fullDiff = this.getLiveDiff();
    const viewDiff = filePath ? this.getLiveDiff(filePath) : fullDiff;
    const tier = classifyAmendmentTier(changedFiles, INITIAL_CONSTITUTION, fullDiff);
    const securityScan = scanUnifiedDiffForSecurity(fullDiff);
    const closureCheck = changedFiles.some((f) => f.startsWith('constitution/'))
      ? checkWorkingTreeConstitutionalClosure(this.sandboxDir)
      : null;
    return {
      changedFiles,
      tier,
      diffText: viewDiff.slice(0, 12_000),
      securityScan,
      closureCheck,
    };
  }

  runDevCheck(checkName: SandboxDevCheckName): DevCheckResult {
    this.attachNodeModules();
    const res = runNamedSandboxCheck({
      sandboxDir: this.sandboxDir,
      scratchRoot: this.worktreeParent,
      checkName,
      getLiveDiff: () => this.getLiveDiff(),
      getChangedFiles: () => this.getChangedFiles(),
    });
    if (checkName === 'full_verify') {
      this.dirtySinceLastVerify = false;
      this.lastVerifyPassed = res.ok;
      this.lastVerifySummary = res.output;
    }
    return res;
  }

  runTestFile(relPath: string): DevCheckResult {
    this.attachNodeModules();
    return runSandboxTestFile(this.sandboxDir, this.worktreeParent, relPath);
  }

  runSmartVerify(): { ok: boolean; summary: string; checksRun: readonly DevCheckResult[] } {
    this.attachNodeModules();
    const res = runSmartFullVerify({
      sandboxDir: this.sandboxDir,
      scratchRoot: this.worktreeParent,
      changedFiles: this.getChangedFiles(),
      getLiveDiff: () => this.getLiveDiff(),
    });
    this.dirtySinceLastVerify = false;
    this.lastVerifyPassed = res.ok;
    this.lastVerifySummary = res.summary;
    return res;
  }

  runVerify(verifyCommand?: SandboxVerifyCommand): { ok: boolean; summary: string } {
    if (!verifyCommand) {
      this.dirtySinceLastVerify = false;
      this.lastVerifyPassed = true;
      this.lastVerifySummary = 'Skipped (no verifyCommand configured)';
      return { ok: true, summary: this.lastVerifySummary };
    }
    this.attachNodeModules();
    const sanitizedEnv = buildSanitizedSandboxEnv(this.sandboxDir, this.worktreeParent);
    try {
      const output = execFileSync(verifyCommand.cmd, verifyCommand.args, {
        cwd: this.sandboxDir,
        env: sanitizedEnv,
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
    return this.dirtySinceLastVerify || !this.lastVerifyPassed;
  }

  hasPassedVerification(): boolean {
    return !this.dirtySinceLastVerify && this.lastVerifyPassed;
  }

  commitAndFinalize(options: {
    readonly commitMessage: string;
    readonly verifyCommand?: SandboxVerifyCommand;
    readonly authorName?: string;
    readonly authorEmail?: string;
  }): SandboxPatchResult {
    try {
      if (this.dirtySinceLastVerify) {
        if (options.verifyCommand) {
          this.runVerify(options.verifyCommand);
        } else {
          this.runSmartVerify();
        }
      }
      this.detachNodeModules();
      runGit(this.sandboxDir, ['add', '-A'], this.gitEnv);
      const stagedNames = runGit(this.sandboxDir, ['diff', '--cached', '--name-only'], this.gitEnv);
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
      const diffText = runGit(this.sandboxDir, ['diff', '--cached', '--unified=3'], this.gitEnv);

      // Deterministic static security scan BEFORE committing candidate patch
      const securityScan = scanUnifiedDiffForSecurity(diffText);
      if (!securityScan.ok) {
        const detail = securityScan.findings
          .slice(0, 5)
          .map((f) => `${f.file}:${f.line} [${f.ruleId}] ${f.detail}`)
          .join('; ');
        return {
          ok: false,
          branchName: this.branchName,
          baseCommit: this.baseCommit,
          candidateCommit: null,
          changedFiles,
          diffText,
          testPassed: false,
          testSummary: `Static security scan blocked patch: ${detail}`,
          error: `Static security gate rejected patch: ${detail}`,
        };
      }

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
        { cwd: this.sandboxDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: this.gitEnv },
      );
      const candidateCommit = runGit(this.sandboxDir, ['rev-parse', 'HEAD'], this.gitEnv);

      // Export a compact Git bundle so unprivileged polity-runtime can ship candidate commits
      // to privileged root Watchdog over Unix-socket IPC without needing repo write access.
      const bundlePath = join(this.worktreeParent, 'proposal.bundle');
      runGit(this.sandboxDir, ['bundle', 'create', bundlePath, `${this.baseCommit}..HEAD`], this.gitEnv);
      const bundleBase64 = readFileSync(bundlePath).toString('base64');

      // When running same-user (e.g. direct Watchdog / local tests), also push the proposal ref directly.
      const gitDir = join(this.repoDir, '.git');
      if (isDirWritable(gitDir) && isDirWritable(join(gitDir, 'objects'))) {
        try {
          runGit(this.sandboxDir, ['push', '--force', this.repoDir, `HEAD:refs/heads/${this.branchName}`], this.gitEnv);
        } catch {
          // Non-fatal: privileged Watchdog IPC will import via bundleBase64.
        }
      }

      return {
        ok: this.lastVerifyPassed,
        branchName: this.branchName,
        baseCommit: this.baseCommit,
        candidateCommit,
        changedFiles,
        diffText,
        testPassed: this.lastVerifyPassed,
        testSummary: this.lastVerifySummary,
        bundleBase64,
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
    return execFileSync('git', ['-c', 'safe.directory=*', 'show', `${commit}:${relPath}`], {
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
