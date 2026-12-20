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
}

export interface SlotActivationResult {
  readonly ok: boolean;
  readonly verdict: GateVerdict;
  readonly state: WatchdogSlotState;
  readonly rolledBack: boolean;
  readonly error?: string;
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
 * - Automatically stays on / rolls back to the previous healthy slot if Slot B fails boot health.
 * - Executes immediate atomic rollback when Observer majority triggers Post-Veto.
 */
export class PolityWatchdog {
  readonly repoDir: string;
  readonly runtimeRootDir: string;
  readonly statePath: string;
  readonly activeLinkPath: string;
  private readonly signingKey: string;
  private readonly healthCheckTimeoutMs: number;
  private readonly entryRelPath: string;
  private activeChild: ChildProcess | null = null;

  constructor(config: WatchdogConfig) {
    this.repoDir = resolve(config.repoDir);
    this.runtimeRootDir = resolve(config.runtimeRootDir);
    this.statePath = join(this.runtimeRootDir, 'state.json');
    this.activeLinkPath = join(this.runtimeRootDir, 'active');
    this.signingKey = config.signingKey;
    this.healthCheckTimeoutMs = config.healthCheckTimeoutMs ?? 20_000;
    this.entryRelPath = config.entryRelPath ?? 'constitution/runtime.ts';
    mkdirSync(this.runtimeRootDir, { recursive: true });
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
    const tmp = `${this.statePath}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    execFileSync('mv', ['-f', tmp, this.statePath]);
  }

  private materializeCommit(slot: 'slot-a' | 'slot-b', commit: string): string {
    const dir = this.slotDir(slot);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    const archive = execFileSync('git', ['archive', '--format=tar', commit], {
      cwd: this.repoDir,
      maxBuffer: 64 * 1024 * 1024,
    });
    const tarPath = join(this.runtimeRootDir, `${slot}.tar`);
    writeFileSync(tarPath, archive);
    execFileSync('tar', ['-xf', tarPath, '-C', dir]);
    rmSync(tarPath, { force: true });

    // Share read-only node_modules from host repo.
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

  /**
   * Initializes Genesis state on `slot-a` at `genesisCommit` (defaults to current HEAD).
   */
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
    return state;
  }

  /**
   * Gates `H_old -> H_new` through H_old's isolated `constitution/amendment.ts`,
   * materializes into the inactive slot, verifies boot health, and atomically flips.
   * Automatically stays on Slot A if gate rejects OR boot health fails.
   */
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
      // Automatic A/B boot rollback: never flip symlink, restore slot cleanliness.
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
    return { ok: true, verdict, state: nextState, rolledBack: false };
  }

  /**
   * Evaluates Observer post-veto votes via the active Constitution's isolated gate
   * (or immediate crash-loop recovery) and rolls back atomically to `previousCommit`.
   */
  evaluatePostVetoAndMaybeRollback(evidence: GateEvidence): { rolledBack: boolean; verdict: GateVerdict; state: WatchdogSlotState } {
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
    return { rolledBack: true, verdict, state: rolledState };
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

  /**
   * Spawns the currently active slot's live process and auto-rolls-back if it
   * crashes immediately on startup (within `crashGraceMs`).
   */
  startActiveProcess(options: { crashGraceMs?: number; env?: NodeJS.ProcessEnv } = {}): ChildProcess {
    const crashGraceMs = options.crashGraceMs ?? 15_000;
    const state = this.readState();
    if (!state) throw new Error('Watchdog not initialized');
    const slotDir = this.slotDir(state.activeSlot);
    const entry = join(slotDir, this.entryRelPath);
    const tsxImport = existsSync(join(this.repoDir, 'node_modules', 'tsx', 'dist', 'loader.mjs'))
      ? join(this.repoDir, 'node_modules', 'tsx', 'dist', 'loader.mjs')
      : 'tsx';

    const startedAt = Date.now();
    const child = spawn(process.execPath, ['--import', tsxImport, entry], {
      cwd: slotDir,
      stdio: 'inherit',
      env: { ...process.env, ...options.env, POLITY_ACTIVE_COMMIT: state.activeCommit },
    });
    this.activeChild = child;

    child.once('exit', (code, signal) => {
      if (this.activeChild !== child) return;
      this.activeChild = null;
      const aliveMs = Date.now() - startedAt;
      if (code !== 0 && aliveMs < crashGraceMs && state.previousCommit) {
        console.error(
          `[watchdog] Active slot crashed after ${aliveMs}ms (code=${code}, signal=${signal}). Rolling back to ${state.previousCommit}.`,
        );
        this.forceRollback(`Runtime startup crash after ${aliveMs}ms (code=${code}, signal=${signal})`);
        this.startActiveProcess(options);
      }
    });

    return child;
  }

  stopActiveProcess(): void {
    if (this.activeChild) {
      const child = this.activeChild;
      this.activeChild = null;
      child.kill('SIGTERM');
    }
  }
}
