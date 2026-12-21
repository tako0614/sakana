import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { GateEvidence, GateVerdict, WatchdogSlotState } from '../physics/types.js';
import { runIsolatedConstitutionalGate } from './gate.js';

export interface WatchdogConfig {
  readonly repoDir: string;
  readonly runtimeRootDir: string;
  readonly signingKey: string;
  readonly healthCheckTimeoutMs?: number;
  readonly entryRelPath?: string;
  readonly publicMirrorRemote?: string;
  readonly autoDeployWorker?: boolean;
}

export interface SlotActivationResult {
  readonly ok: boolean;
  readonly verdict: GateVerdict;
  readonly state: WatchdogSlotState;
  readonly rolledBack: boolean;
  readonly mirrorPushed?: boolean;
  readonly workerDeployed?: boolean;
  readonly error?: string;
}

export interface LiveWatchOptions {
  readonly pollIntervalMs?: number;
  readonly crashGraceMs?: number;
  readonly gracefulStopMs?: number;
  readonly childUid?: number;
  readonly childGid?: number;
  readonly stripSecretsFromChild?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly onTransition?: (event: {
    readonly kind: 'boot' | 'reload' | 'crash_rollback';
    readonly slot: 'slot-a' | 'slot-b';
    readonly commit: string;
    readonly reason?: string;
  }) => void;
}

function runGit(cwd: string, args: readonly string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
  }).trim();
}

function atomicSymlink(target: string, linkPath: string): void {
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

/**
 * Minimal, ideology-free A/B Watchdog.
 * - Maintains `slot-a` and `slot-b` checkouts plus an `active` symlink and `state.json`.
 * - NEVER activates a new commit unless `H_old`'s isolated `constitution/amendment.ts` approves.
 * - Automatically stays on / rolls back to the previous healthy slot if Slot B fails boot health
 *   OR crashes within `crashGraceMs` after live reload.
 * - Watches `state.json` to hot-reload the live child process whenever an amendment or post-veto
 *   rollback flips `activeCommit`.
 * - Optionally mirrors enacted commits to a public Git remote (`POLITY_PUBLIC_MIRROR_REMOTE`)
 *   for external tamper-evident verification.
 */
export class PolityWatchdog {
  readonly repoDir: string;
  readonly runtimeRootDir: string;
  readonly statePath: string;
  readonly activeLinkPath: string;
  private readonly signingKey: string;
  private readonly healthCheckTimeoutMs: number;
  private readonly entryRelPath: string;
  private readonly publicMirrorRemote: string | null;
  private readonly autoDeployWorker: boolean;
  private activeChild: ChildProcess | null = null;
  private runningCommit: string | null = null;
  private intentionalStop = false;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private transitionInFlight = false;

  constructor(config: WatchdogConfig) {
    this.repoDir = resolve(config.repoDir);
    this.runtimeRootDir = resolve(config.runtimeRootDir);
    this.statePath = join(this.runtimeRootDir, 'state.json');
    this.activeLinkPath = join(this.runtimeRootDir, 'active');
    this.signingKey = config.signingKey;
    this.healthCheckTimeoutMs = config.healthCheckTimeoutMs ?? 20_000;
    this.entryRelPath = config.entryRelPath ?? 'constitution/runtime.ts';
    const remote = (config.publicMirrorRemote ?? process.env.POLITY_PUBLIC_MIRROR_REMOTE ?? '').trim();
    this.publicMirrorRemote = remote || null;
    this.autoDeployWorker = config.autoDeployWorker ?? process.env.POLITY_AUTO_DEPLOY_WORKER === '1';
    mkdirSync(this.runtimeRootDir, { recursive: true });
  }

  /**
   * Automatically deploys Cloudflare Worker (`sakana.takos.jp`) whenever an enacted
   * commit or rollback modifies `worker/**` and `POLITY_AUTO_DEPLOY_WORKER=1`.
   */
  private maybeDeployWorkerForSlot(slotDir: string, changedFiles: readonly string[]): boolean {
    if (!this.autoDeployWorker) return false;
    const touchesWorker = changedFiles.some((f) => f.startsWith('worker/'));
    if (!touchesWorker) return false;
    const workerDir = join(slotDir, 'worker');
    if (!existsSync(join(workerDir, 'wrangler.jsonc'))) return false;
    try {
      const hostWorkerModules = join(this.repoDir, 'worker', 'node_modules');
      const slotWorkerModules = join(workerDir, 'node_modules');
      if (existsSync(hostWorkerModules) && !existsSync(slotWorkerModules)) {
        symlinkSync(hostWorkerModules, slotWorkerModules, 'dir');
      }
      execFileSync('npx', ['wrangler', 'deploy', '--keep-vars'], {
        cwd: workerDir,
        encoding: 'utf8',
        timeout: 90_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      console.log(`[watchdog] Auto-deployed Cloudflare Worker from ${workerDir}`);
      return true;
    } catch (error) {
      console.warn(`[watchdog] Cloudflare Worker auto-deploy failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  slotDir(slot: 'slot-a' | 'slot-b'): string {
    return join(this.runtimeRootDir, slot);
  }

  inactiveSlot(active: 'slot-a' | 'slot-b'): 'slot-a' | 'slot-b' {
    return active === 'slot-a' ? 'slot-b' : 'slot-a';
  }

  readState(): WatchdogSlotState | null {
    if (!existsSync(this.statePath)) return null;
    return JSON.parse(readFileSync(this.statePath, 'utf8')) as WatchdogSlotState;
  }

  private writeState(state: WatchdogSlotState): void {
    const tmp = `${this.statePath}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    execFileSync('mv', ['-f', tmp, this.statePath]);
  }

  private syncPublicGitMirror(commit: string, label: string): boolean {
    try {
      runGit(this.repoDir, ['update-ref', 'refs/heads/polity-active', commit]);
    } catch {
      // Non-fatal if repo is bare or ref locked.
    }
    if (!this.publicMirrorRemote) return false;
    try {
      const safeTag = `polity-${label.replace(/[^a-zA-Z0-9._-]/g, '-')}-${Date.now()}`;
      runGit(this.repoDir, ['push', '--force', this.publicMirrorRemote, `${commit}:refs/heads/polity-active`]);
      runGit(this.repoDir, ['push', this.publicMirrorRemote, `${commit}:refs/tags/${safeTag}`]);
      return true;
    } catch (error) {
      console.warn(`[watchdog] Public mirror push failed (${this.publicMirrorRemote}): ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  private materializeCommit(slot: 'slot-a' | 'slot-b', commit: string): string {
    const dir = this.slotDir(slot);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    const tarPath = join(this.runtimeRootDir, `${slot}.tar`);
    execFileSync('git', ['archive', '--format=tar', `--output=${tarPath}`, commit], {
      cwd: this.repoDir,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    execFileSync('tar', ['-xf', tarPath, '-C', dir]);
    rmSync(tarPath, { force: true });

    const hostModules = join(this.repoDir, 'node_modules');
    const slotModules = join(dir, 'node_modules');
    if (existsSync(hostModules) && !existsSync(slotModules)) {
      symlinkSync(hostModules, slotModules, 'dir');
    }
    return dir;
  }

  private verifySlotBootHealth(slotDir: string): { ok: boolean; detail: string } {
    const entry = join(slotDir, this.entryRelPath);
    if (!existsSync(entry)) {
      return { ok: false, detail: `Missing runtime entry ${this.entryRelPath}` };
    }
    const tsxImport = existsSync(join(this.repoDir, 'node_modules', 'tsx', 'dist', 'loader.mjs'))
      ? join(this.repoDir, 'node_modules', 'tsx', 'dist', 'loader.mjs')
      : 'tsx';
    try {
      const out = execFileSync(process.execPath, ['--import', tsxImport, entry, '--health-check'], {
        cwd: slotDir,
        encoding: 'utf8',
        timeout: this.healthCheckTimeoutMs,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, POLITY_HEALTH_CHECK: '1' },
      });
      return { ok: true, detail: out.trim().slice(0, 400) || 'Health check passed' };
    } catch (error: unknown) {
      const e = error as { stdout?: Buffer | string; stderr?: Buffer | string; message?: string };
      return {
        ok: false,
        detail: `${String(e.stderr ?? '')}\n${String(e.stdout ?? '')}\n${e.message ?? ''}`.trim().slice(0, 600),
      };
    }
  }

  initializeGenesis(genesisCommit?: string): WatchdogSlotState {
    const commit = genesisCommit ?? runGit(this.repoDir, ['rev-parse', 'HEAD']);
    const dir = this.materializeCommit('slot-a', commit);
    const health = this.verifySlotBootHealth(dir);
    if (!health.ok) {
      throw new Error(`Genesis commit ${commit} failed health check: ${health.detail}`);
    }
    atomicSymlink(dir, this.activeLinkPath);
    const state: WatchdogSlotState = {
      activeSlot: 'slot-a',
      activeCommit: commit,
      previousCommit: null,
      enactedAtMs: Date.now(),
      activeProposalId: null,
      postVetoDeadlineMs: null,
      lastRollbackReason: null,
    };
    this.writeState(state);
    this.syncPublicGitMirror(commit, 'genesis');
    return state;
  }

  /**
   * Privileged import of a candidate commit produced inside an unprivileged sandbox clone.
   * ONLY ever writes into `refs/heads/proposals/<safeId>` — NEVER touches `main`, `HEAD`, or `polity-active`.
   */
  importProposalBundle(input: {
    readonly proposalId: string;
    readonly baseCommit: string;
    readonly candidateCommit: string;
    readonly bundleBase64: string;
  }): { readonly ok: boolean; readonly branchName: string; readonly candidateCommit: string } {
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
    const bundlePath = join(this.runtimeRootDir, `import-${safeId}-${Date.now()}.bundle`);
    writeFileSync(bundlePath, rawBuf);
    try {
      runGit(this.repoDir, ['bundle', 'verify', bundlePath]);
      runGit(this.repoDir, ['fetch', '--force', bundlePath, `HEAD:refs/heads/${branchName}`]);
      const resolved = runGit(this.repoDir, ['rev-parse', `refs/heads/${branchName}`]);
      if (resolved.toLowerCase() !== input.candidateCommit.toLowerCase()) {
        throw new Error(`Imported bundle commit ${resolved} does not match expected ${input.candidateCommit}`);
      }
      execFileSync('git', ['merge-base', '--is-ancestor', input.baseCommit, resolved], {
        cwd: this.repoDir,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      return { ok: true, branchName, candidateCommit: resolved };
    } finally {
      rmSync(bundlePath, { force: true });
    }
  }

  activateProposal(newCommit: string, evidence: GateEvidence): SlotActivationResult {
    const current = this.readState();
    if (!current) {
      throw new Error('Watchdog is not initialized; call initializeGenesis() first');
    }

    const verdict = runIsolatedConstitutionalGate({
      request: {
        repoDir: this.repoDir,
        oldCommit: current.activeCommit,
        newCommit,
        evidence,
      },
      signingKey: this.signingKey,
    });

    if (!verdict.approved) {
      return { ok: false, verdict, state: current, rolledBack: false, error: verdict.reason };
    }

    const nextSlot = this.inactiveSlot(current.activeSlot);
    const nextDir = this.materializeCommit(nextSlot, newCommit);
    const health = this.verifySlotBootHealth(nextDir);
    if (!health.ok) {
      rmSync(nextDir, { recursive: true, force: true });
      const updated: WatchdogSlotState = {
        ...current,
        lastRollbackReason: `Slot boot health check failed for ${newCommit}: ${health.detail}`,
      };
      this.writeState(updated);
      return {
        ok: false,
        verdict,
        state: updated,
        rolledBack: true,
        error: updated.lastRollbackReason ?? 'Boot health check failed',
      };
    }

    atomicSymlink(nextDir, this.activeLinkPath);
    const now = Date.now();
    const nextState: WatchdogSlotState = {
      activeSlot: nextSlot,
      activeCommit: newCommit,
      previousCommit: current.activeCommit,
      enactedAtMs: now,
      activeProposalId: evidence.proposalId,
      postVetoDeadlineMs: verdict.requiresPostVetoWindowMs > 0 ? now + verdict.requiresPostVetoWindowMs : null,
      lastRollbackReason: null,
    };
    this.writeState(nextState);
    const mirrorPushed = this.syncPublicGitMirror(newCommit, `enacted-${evidence.proposalId}`);
    const workerDeployed = this.maybeDeployWorkerForSlot(nextDir, verdict.changedFiles);
    return { ok: true, verdict, state: nextState, rolledBack: false, mirrorPushed, workerDeployed };
  }

  evaluatePostVetoAndMaybeRollback(evidence: GateEvidence): {
    rolledBack: boolean;
    verdict: GateVerdict;
    state: WatchdogSlotState;
    mirrorPushed?: boolean;
  } {
    const current = this.readState();
    if (!current) throw new Error('Watchdog is not initialized');
    const targetPrev = current.previousCommit;
    if (!targetPrev) {
      return {
        rolledBack: false,
        verdict: {
          approved: true,
          tier: 'ordinary',
          reason: 'No previous commit to roll back to',
          changedFiles: [],
          tally: { approve: 0, reject: 0, voterIds: [] },
          checks: [],
          requiresPostVetoWindowMs: 0,
          rollbackTriggered: false,
        },
        state: current,
      };
    }

    const verdict = runIsolatedConstitutionalGate({
      request: {
        repoDir: this.repoDir,
        oldCommit: current.activeCommit,
        newCommit: targetPrev,
        evidence: { ...evidence, mode: 'post_veto_check' },
      },
      signingKey: this.signingKey,
    });

    if (!verdict.rollbackTriggered) {
      return { rolledBack: false, verdict, state: current };
    }

    const rolledState = this.forceRollback(verdict.reason);
    const mirrorPushed = this.syncPublicGitMirror(rolledState.activeCommit, `rollback-${evidence.proposalId}`);
    const diffBack = runGit(this.repoDir, ['diff', '--name-only', `${current.activeCommit}..${targetPrev}`])
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    this.maybeDeployWorkerForSlot(this.slotDir(rolledState.activeSlot), diffBack);
    return { rolledBack: true, verdict, state: rolledState, mirrorPushed };
  }

  forceRollback(reason: string): WatchdogSlotState {
    const current = this.readState();
    if (!current || !current.previousCommit) {
      throw new Error('Cannot roll back: no previousCommit recorded');
    }
    const prevSlot = this.inactiveSlot(current.activeSlot);
    const prevDir = this.materializeCommit(prevSlot, current.previousCommit);
    atomicSymlink(prevDir, this.activeLinkPath);
    const nextState: WatchdogSlotState = {
      activeSlot: prevSlot,
      activeCommit: current.previousCommit,
      previousCommit: null,
      enactedAtMs: Date.now(),
      activeProposalId: null,
      postVetoDeadlineMs: null,
      lastRollbackReason: reason,
    };
    this.writeState(nextState);
    return nextState;
  }

  private async gracefullyStopChild(gracefulStopMs: number): Promise<void> {
    const child = this.activeChild;
    if (!child) return;
    this.intentionalStop = true;
    this.activeChild = null;
    if (child.exitCode !== null || child.killed) {
      this.intentionalStop = false;
      return;
    }
    await new Promise<void>((resolveStop) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(killTimer);
        resolveStop();
      };
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        finish();
      }, Math.max(500, gracefulStopMs));
      killTimer.unref?.();
      child.once('exit', finish);
      try {
        child.kill('SIGTERM');
      } catch {
        finish();
      }
    });
    this.intentionalStop = false;
  }

  startActiveProcess(options: LiveWatchOptions = {}): ChildProcess {
    const crashGraceMs = options.crashGraceMs ?? 15_000;
    const state = this.readState();
    if (!state) throw new Error('Watchdog not initialized');
    const slotDir = this.slotDir(state.activeSlot);
    const entry = join(slotDir, this.entryRelPath);
    const tsxImport = existsSync(join(this.repoDir, 'node_modules', 'tsx', 'dist', 'loader.mjs'))
      ? join(this.repoDir, 'node_modules', 'tsx', 'dist', 'loader.mjs')
      : 'tsx';

    const startedAt = Date.now();
    this.runningCommit = state.activeCommit;
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...options.env,
      POLITY_ACTIVE_COMMIT: state.activeCommit,
      POLITY_ACTIVE_SLOT: state.activeSlot,
    };
    if (options.stripSecretsFromChild) {
      delete childEnv.POLITY_SIGNING_KEY;
      delete childEnv.POLITY_SIGNING_KEY_PATH;
    }
    const child = spawn(process.execPath, ['--import', tsxImport, entry], {
      cwd: slotDir,
      stdio: 'inherit',
      env: childEnv,
      ...(options.childUid !== undefined ? { uid: options.childUid } : {}),
      ...(options.childGid !== undefined ? { gid: options.childGid } : {}),
    });
    this.activeChild = child;

    child.once('exit', (code, signal) => {
      if (this.activeChild === child) {
        this.activeChild = null;
      }
      if (this.intentionalStop) return;
      const aliveMs = Date.now() - startedAt;
      const latest = this.readState();
      if (code !== 0 && aliveMs < crashGraceMs && latest?.previousCommit) {
        const reason = `Runtime startup crash after ${aliveMs}ms (code=${code}, signal=${signal})`;
        console.error(`[watchdog] ${reason}. Rolling back to ${latest.previousCommit}.`);
        const rolled = this.forceRollback(reason);
        this.syncPublicGitMirror(rolled.activeCommit, 'crash-rollback');
        options.onTransition?.({ kind: 'crash_rollback', slot: rolled.activeSlot, commit: rolled.activeCommit, reason });
        this.startActiveProcess(options);
      }
    });

    return child;
  }

  /**
   * Production live daemon loop:
   * Boots the active slot and continuously watches `state.json`. Whenever an approved
   * amendment or post-veto rollback changes `activeCommit`, gracefully terminates the
   * old slot process and spawns the new slot process automatically.
   */
  watchAndRunActiveProcess(options: LiveWatchOptions = {}): void {
    const pollIntervalMs = Math.max(200, options.pollIntervalMs ?? 1500);
    const gracefulStopMs = options.gracefulStopMs ?? 10_000;
    const init = this.readState();
    if (!init) throw new Error('Watchdog not initialized');

    this.startActiveProcess(options);
    options.onTransition?.({ kind: 'boot', slot: init.activeSlot, commit: init.activeCommit });

    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = setInterval(() => {
      if (this.transitionInFlight) return;
      const latest = this.readState();
      if (!latest) return;
      if (latest.activeCommit !== this.runningCommit) {
        this.transitionInFlight = true;
        console.log(
          `[watchdog] Detected activeCommit change ${this.runningCommit ?? 'none'} -> ${latest.activeCommit} (${latest.activeSlot}). Reloading slot process...`,
        );
        void this.gracefullyStopChild(gracefulStopMs)
          .then(() => {
            this.startActiveProcess(options);
            options.onTransition?.({ kind: 'reload', slot: latest.activeSlot, commit: latest.activeCommit });
          })
          .finally(() => {
            this.transitionInFlight = false;
          });
      }
    }, pollIntervalMs);
    this.pollTimer.unref?.();
  }

  async stopAll(gracefulStopMs = 10_000): Promise<void> {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    await this.gracefullyStopChild(gracefulStopMs);
  }

  stopActiveProcess(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.activeChild) {
      this.intentionalStop = true;
      const child = this.activeChild;
      this.activeChild = null;
      child.kill('SIGTERM');
    }
  }
}
