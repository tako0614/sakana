import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { WatchdogSlotState } from '../physics/types.js';

export interface LiveWatchOptions {
  readonly pollIntervalMs?: number;
  readonly crashGraceMs?: number;
  /** Require this child to acknowledge its exact commit after Discord and the schedules are ready. */
  readonly readyTimeoutMs?: number;
  readonly gracefulStopMs?: number;
  readonly restartBackoffBaseMs?: number;
  readonly maxCrashesInWindow?: number;
  readonly crashWindowMs?: number;
  readonly exitOnCrashLoop?: boolean;
  readonly childUid?: number;
  readonly childGid?: number;
  readonly stripSecretsFromChild?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly onTransition?: (event: {
    readonly kind: 'boot' | 'ready' | 'reload' | 'crash_rollback' | 'crash_restart' | 'crash_loop_exit';
    readonly slot: 'slot-a' | 'slot-b';
    readonly commit: string;
    readonly reason?: string;
  }) => void;
}

export interface SupervisorHostCallbacks {
  readonly repoDir: string;
  readonly entryRelPath: string;
  slotDir(slot: 'slot-a' | 'slot-b'): string;
  readState(): WatchdogSlotState | null;
  retryPendingMirrorSync(force?: boolean): boolean;
  onStartupCrashRollback(crashedState: WatchdogSlotState, reason: string): WatchdogSlotState;
}

const CHILD_STRIPPED_SECRET_ENVS = [
  'POLITY_SIGNING_KEY',
  'POLITY_SIGNING_KEY_PATH',
  'POLITY_PUBLIC_MIRROR_TOKEN',
  'CLOUDFLARE_API_TOKEN',
  'DISCORD_CLIENT_SECRET',
  'SESSION_SECRET',
  'MEMORY_SESSION_SECRET',
  'CREDENTIALS_DIRECTORY',
] as const;

/**
 * Watchdog Active Child Process Supervisor (`host/watchdog/supervisor.ts`).
 *
 * Manages spawning, secret stripping, graceful SIGTERM/SIGKILL handoff with a
 * reload grace window, crash-window rollback, exponential backoff restarts, and
 * crash-loop escalation.
 */
export class WatchdogProcessSupervisor {
  private readonly host: SupervisorHostCallbacks;
  private activeChild: ChildProcess | null = null;
  private runningCommit: string | null = null;
  private runningSlot: 'slot-a' | 'slot-b' | null = null;
  private readonly stoppedChildren = new WeakSet<ChildProcess>();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private recentCrashTimestamps: number[] = [];
  private transitionInFlight = false;
  private waitingForReady = false;
  private stopping = false;

  canSwitchFrom(commit: string): boolean {
    return !this.pollTimer || (!this.transitionInFlight && !this.waitingForReady &&
      this.activeChild !== null && this.runningCommit === commit);
  }

  constructor(host: SupervisorHostCallbacks) {
    this.host = host;
  }

  getRunningSlot(): 'slot-a' | 'slot-b' | null {
    return this.runningSlot;
  }

  private async gracefullyStopChild(gracefulStopMs: number): Promise<void> {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    const child = this.activeChild;
    if (!child) return;
    this.stoppedChildren.add(child);
    this.activeChild = null;
    this.runningSlot = null;
    if (child.exitCode !== null || child.killed) return;
    await new Promise<void>((resolveStop) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(killTimer);
        clearTimeout(hardTimer);
        resolveStop();
      };
      const hardTimer = setTimeout(finish, Math.max(2_000, gracefulStopMs + 2_000));
      hardTimer.unref?.();
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          finish();
        }
      }, Math.max(500, gracefulStopMs));
      killTimer.unref?.();
      child.once('exit', finish);
      try {
        child.kill('SIGTERM');
      } catch {
        finish();
      }
    });
  }

  startActiveProcess(options: LiveWatchOptions = {}): ChildProcess {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    const crashGraceMs = options.crashGraceMs ?? 15_000;
    const state = this.host.readState();
    if (!state) throw new Error('Watchdog not initialized');
    const spawnedCommit = state.activeCommit;
    const spawnedSlot = state.activeSlot;
    const slotDir = this.host.slotDir(spawnedSlot);
    const entry = join(slotDir, this.host.entryRelPath);
    const tsxImport = existsSync(join(this.host.repoDir, 'node_modules', 'tsx', 'dist', 'loader.mjs'))
      ? join(this.host.repoDir, 'node_modules', 'tsx', 'dist', 'loader.mjs')
      : 'tsx';

    const startedAt = Date.now();
    this.runningCommit = spawnedCommit;
    this.runningSlot = spawnedSlot;
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...options.env,
      POLITY_ACTIVE_COMMIT: spawnedCommit,
      POLITY_ACTIVE_SLOT: spawnedSlot,
      POLITY_STARTUP_ROLLBACK_ID: state.startupRollback?.proposalId ?? '',
      POLITY_STARTUP_ROLLBACK_COMMIT: state.startupRollback?.commit ?? '',
      POLITY_ACTIVE_VERSION: state.activeVersion ?? 'v1.0.0',
    };
    if (options.stripSecretsFromChild) {
      for (const key of CHILD_STRIPPED_SECRET_ENVS) delete childEnv[key];
    }
    const readyTimeoutMs = options.readyTimeoutMs ?? 0;
    this.waitingForReady = readyTimeoutMs > 0;
    const child = spawn(process.execPath, ['--import', tsxImport, entry], {
      cwd: slotDir,
      stdio: readyTimeoutMs > 0 ? ['inherit', 'inherit', 'inherit', 'ipc'] : 'inherit',
      env: childEnv,
      ...(options.childUid !== undefined ? { uid: options.childUid } : {}),
      ...(options.childGid !== undefined ? { gid: options.childGid } : {}),
    });
    this.activeChild = child;
    let ready = readyTimeoutMs <= 0;
    let readyTimer: NodeJS.Timeout | undefined;
    if (!ready) {
      readyTimer = setTimeout(() => {
        if (this.activeChild !== child || ready) return;
        console.error(`[watchdog] Startup acknowledgement timed out for ${spawnedCommit}`);
        child.kill('SIGKILL');
      }, readyTimeoutMs);
      readyTimer.unref();
      child.on('message', (message: unknown) => {
        if (this.activeChild !== child || ready || !message || typeof message !== 'object') return;
        const ack = message as { type?: string; commit?: string; slot?: string };
        if (ack.type !== 'runtime-ready' || ack.commit !== spawnedCommit || ack.slot !== spawnedSlot) return;
        clearTimeout(readyTimer);
        ready = true;
        this.waitingForReady = false;
        options.onTransition?.({ kind: 'ready', slot: spawnedSlot, commit: spawnedCommit });
      });
    }

    child.on('error', (err) => {
      console.error(`[watchdog] Failed to spawn child process (${spawnedSlot}):`, err);
    });

    child.once('exit', (code, signal) => {
      clearTimeout(readyTimer);
      if (this.activeChild === child) {
        this.activeChild = null;
        this.runningSlot = null;
      }
      if (this.stopping || this.stoppedChildren.has(child)) return;

      const aliveMs = Date.now() - startedAt;
      const nowMs = Date.now();
      const crashWindowMs = options.crashWindowMs ?? 5 * 60_000;
      const maxCrashes = options.maxCrashesInWindow ?? 5;
      this.recentCrashTimestamps = this.recentCrashTimestamps.filter((ts) => nowMs - ts <= crashWindowMs);
      this.recentCrashTimestamps.push(nowMs);
      const crashCount = this.recentCrashTimestamps.length;

      const latest = this.host.readState();
      if (crashCount >= maxCrashes) {
        const loopReason = `Crash loop detected (${crashCount} crashes within ${Math.round(crashWindowMs / 1000)}s); escalating to supervisor`;
        console.error(`[watchdog] ${loopReason}`);
        options.onTransition?.({
          kind: 'crash_loop_exit',
          slot: latest?.activeSlot ?? spawnedSlot,
          commit: latest?.activeCommit ?? spawnedCommit,
          reason: loopReason,
        });
        if (options.exitOnCrashLoop) process.exit(1);
        return;
      }

      if ((!ready || (code !== 0 && aliveMs < crashGraceMs)) && latest?.activeCommit === spawnedCommit && latest?.previousCommit && !latest.lastRollbackReason) {
        const reason = `Runtime startup crash after ${aliveMs}ms (code=${code}, signal=${signal})`;
        console.error(`[watchdog] ${reason}. Rolling back to ${latest.previousCommit}.`);
        const rolled = this.host.onStartupCrashRollback(latest, reason);
        options.onTransition?.({ kind: 'crash_rollback', slot: rolled.activeSlot, commit: rolled.activeCommit, reason });
        this.startActiveProcess(options);
        return;
      }

      const slot = latest?.activeSlot ?? spawnedSlot;
      const commit = latest?.activeCommit ?? spawnedCommit;
      const backoffMs = Math.min(30_000, (options.restartBackoffBaseMs ?? 1_000) * 2 ** (crashCount - 1));
      const reason = `Runtime exited unexpectedly after ${aliveMs}ms (code=${code}, signal=${signal}); restarting in ${backoffMs}ms (attempt ${crashCount}/${maxCrashes})`;
      console.warn(`[watchdog] ${reason}`);
      options.onTransition?.({ kind: 'crash_restart', slot, commit, reason });
      if (this.restartTimer) clearTimeout(this.restartTimer);
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        if (!this.activeChild) this.startActiveProcess(options);
      }, backoffMs);
      this.restartTimer.unref?.();
    });

    return child;
  }

  watchAndRunActiveProcess(options: LiveWatchOptions = {}): void {
    const pollIntervalMs = Math.max(200, options.pollIntervalMs ?? 1500);
    const gracefulStopMs = options.gracefulStopMs ?? 10_000;
    const init = this.host.readState();
    if (!init) throw new Error('Watchdog not initialized');

    this.stopping = false;
    this.startActiveProcess(options);
    options.onTransition?.({ kind: 'boot', slot: init.activeSlot, commit: init.activeCommit });

    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = setInterval(() => {
      if (this.transitionInFlight) return;
      this.host.retryPendingMirrorSync(false);
      const latest = this.host.readState();
      if (!latest || latest.activeCommit === this.runningCommit) return;
      if (latest.enactedAtMs && Date.now() - latest.enactedAtMs < 1_500) return;
      this.transitionInFlight = true;
      console.log(
        `[watchdog] Detected activeCommit change ${this.runningCommit ?? 'none'} -> ${latest.activeCommit} (${latest.activeSlot}). Reloading slot process...`,
      );
      void this.gracefullyStopChild(gracefulStopMs)
        .then(() => {
          if (this.stopping) return;
          this.startActiveProcess(options);
          options.onTransition?.({ kind: 'reload', slot: latest.activeSlot, commit: latest.activeCommit });
        })
        .finally(() => {
          this.transitionInFlight = false;
        });
    }, pollIntervalMs);
    this.pollTimer.unref?.();
  }

  async stopAll(gracefulStopMs = 10_000): Promise<void> {
    this.stopping = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    await this.gracefullyStopChild(gracefulStopMs);
  }
}
