import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { chownSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { GateEvidence, GateVerdict, PendingMirrorSync, WatchdogSlotState } from '../physics/types.js';
import { buildSanitizedSandboxEnv } from './dev-env.js';
import { runIsolatedConstitutionalGate } from './gate.js';
import {
  atomicSymlink,
  bumpSemVer,
  detectLatestSemVerTag,
  importGitProposalBundle,
  isGitAncestor,
  materializeSlotCommit,
  readMirrorToken,
  rebaseCommitOntoActive,
  revertCommitOnTop,
  runGit,
  syncVersionedPublicGitMirror,
} from './git-ops.js';

export interface WatchdogConfig {
  readonly repoDir: string;
  readonly runtimeRootDir: string;
  readonly signingKey: string;
  readonly healthCheckTimeoutMs?: number;
  readonly entryRelPath?: string;
  readonly publicMirrorRemote?: string;
  readonly publicMirrorBranch?: string;
  readonly publicMirrorToken?: string | null;
  readonly autoDeployWorker?: boolean;
  /** Optional OS uid/gid used to drop privileges during `verifySlotBootHealth` too (prevents running unverified code as root). */
  readonly childUid?: number;
  readonly childGid?: number;
}

export interface SlotActivationResult {
  readonly ok: boolean;
  readonly verdict: GateVerdict;
  readonly state: WatchdogSlotState;
  readonly rolledBack: boolean;
  readonly version?: string;
  readonly rebasedFromCommit?: string;
  readonly staleConflict?: boolean;
  readonly mirrorPushed?: boolean;
  readonly workerDeployed?: boolean;
  readonly workerDeployError?: string;
  readonly error?: string;
}

export interface LiveWatchOptions {
  readonly pollIntervalMs?: number;
  readonly crashGraceMs?: number;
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
    readonly kind: 'boot' | 'reload' | 'crash_rollback' | 'crash_restart' | 'crash_loop_exit';
    readonly slot: 'slot-a' | 'slot-b';
    readonly commit: string;
    readonly reason?: string;
  }) => void;
}

/**
 * Minimal, Ideology-Free A/B Watchdog (`host/watchdog/index.ts`).
 * - Maintains `slot-a` and `slot-b` checkouts plus an atomic `active` symlink and `state.json`.
 * - NEVER activates a commit unless `H_old`'s isolated `constitution/amendment.ts` approves.
 * - Automatically rebases stale proposals onto `activeCommit`, surgically reverts multi-commit
 *   post-veto rollbacks, drops privileges & strips secrets on boot health checks, and auto-restarts
 *   post-grace crashes with exponential backoff & crash-loop circuit breaking.
 */
export class PolityWatchdog {
  readonly repoDir: string;
  readonly runtimeRootDir: string;
  readonly statePath: string;
  readonly activeLinkPath: string;
  readonly proposalRegistryPath: string;
  private readonly signingKey: string;
  private readonly healthCheckTimeoutMs: number;
  private readonly entryRelPath: string;
  private readonly publicMirrorRemote: string | null;
  private readonly publicMirrorBranch: string;
  private readonly publicMirrorToken: string | null;
  private readonly autoDeployWorker: boolean;
  private readonly healthChildUid: number | undefined;
  private readonly healthChildGid: number | undefined;
  private activeChild: ChildProcess | null = null;
  private runningCommit: string | null = null;
  private intentionalStop = false;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private recentCrashTimestamps: number[] = [];
  private transitionInFlight = false;

  constructor(config: WatchdogConfig) {
    this.repoDir = resolve(config.repoDir);
    this.runtimeRootDir = resolve(config.runtimeRootDir);
    this.statePath = join(this.runtimeRootDir, 'state.json');
    this.activeLinkPath = join(this.runtimeRootDir, 'active');
    this.proposalRegistryPath = join(this.runtimeRootDir, 'proposal-registry.json');
    this.signingKey = config.signingKey;
    this.healthCheckTimeoutMs = config.healthCheckTimeoutMs ?? 20_000;
    this.entryRelPath = config.entryRelPath ?? 'constitution/runtime.ts';
    const remote = (config.publicMirrorRemote ?? process.env.POLITY_PUBLIC_MIRROR_REMOTE ?? '').trim();
    this.publicMirrorRemote = remote || null;
    this.publicMirrorBranch = (config.publicMirrorBranch ?? process.env.POLITY_PUBLIC_MIRROR_BRANCH ?? 'main').trim() || 'main';
    this.publicMirrorToken = config.publicMirrorToken !== undefined ? config.publicMirrorToken : readMirrorToken();
    this.autoDeployWorker = config.autoDeployWorker ?? process.env.POLITY_AUTO_DEPLOY_WORKER === '1';
    this.healthChildUid = config.childUid;
    this.healthChildGid = config.childGid;
    mkdirSync(this.runtimeRootDir, { recursive: true });
  }

  private pushMirrorOrQueue(
    state: WatchdogSlotState,
    input: {
      readonly commit: string;
      readonly version: string;
      readonly tagMessage: string;
      readonly archivedCommit?: string | null;
      readonly archiveTagName?: string | null;
    },
  ): { readonly pushed: boolean; readonly state: WatchdogSlotState } {
    const syncRes = syncVersionedPublicGitMirror({
      repoDir: this.repoDir,
      publicMirrorRemote: this.publicMirrorRemote,
      publicMirrorBranch: this.publicMirrorBranch,
      commit: input.commit,
      version: input.version,
      tagMessage: input.tagMessage,
      archivedCommit: input.archivedCommit,
      archiveTagName: input.archiveTagName,
      token: this.publicMirrorToken,
    });
    if (syncRes.pushed || syncRes.skipped) {
      if (state.pendingMirrorSync) {
        const cleared: WatchdogSlotState = { ...state, pendingMirrorSync: null };
        this.writeState(cleared);
        return { pushed: syncRes.pushed, state: cleared };
      }
      return { pushed: syncRes.pushed, state };
    }
    const pending: PendingMirrorSync = {
      commit: input.commit,
      version: input.version,
      tagMessage: input.tagMessage,
      ...(input.archivedCommit ? { archivedCommit: input.archivedCommit } : {}),
      ...(input.archiveTagName ? { archiveTagName: input.archiveTagName } : {}),
      attempts: 1,
      lastAttemptAtMs: Date.now(),
      lastError: syncRes.error ?? 'mirror push failed',
    };
    const queued: WatchdogSlotState = { ...state, pendingMirrorSync: pending };
    this.writeState(queued);
    return { pushed: false, state: queued };
  }

  /**
   * Retries any previously failed mirror push to `sakana-evex` with bounded backoff
   * so transient GitHub outages never leave production history out of sync.
   */
  retryPendingMirrorSync(force = false): boolean {
    if (!this.publicMirrorRemote) return false;
    const state = this.readState();
    const pending = state?.pendingMirrorSync;
    if (!state || !pending) return false;
    const now = Date.now();
    const backoffMs = Math.min(10 * 60_000, 30_000 * 2 ** Math.max(0, pending.attempts - 1));
    if (!force && pending.lastAttemptAtMs && now - pending.lastAttemptAtMs < backoffMs) {
      return false;
    }
    const syncRes = syncVersionedPublicGitMirror({
      repoDir: this.repoDir,
      publicMirrorRemote: this.publicMirrorRemote,
      publicMirrorBranch: this.publicMirrorBranch,
      commit: pending.commit,
      version: pending.version,
      tagMessage: pending.tagMessage,
      archivedCommit: pending.archivedCommit,
      archiveTagName: pending.archiveTagName,
      token: this.publicMirrorToken,
    });
    if (syncRes.pushed) {
      this.writeState({ ...state, pendingMirrorSync: null });
      console.log(`[watchdog] Pending mirror sync recovered (${pending.version} -> ${this.publicMirrorRemote})`);
      return true;
    }
    this.writeState({
      ...state,
      pendingMirrorSync: {
        ...pending,
        attempts: pending.attempts + 1,
        lastAttemptAtMs: now,
        lastError: syncRes.error ?? pending.lastError ?? 'mirror push failed',
      },
    });
    return false;
  }

  private maybeDeployWorkerForSlot(slotDir: string, changedFiles: readonly string[]): { deployed: boolean; error?: string } {
    if (!this.autoDeployWorker || !changedFiles.some((f) => f.startsWith('worker/'))) return { deployed: false };
    const workerDir = join(slotDir, 'worker');
    if (!existsSync(join(workerDir, 'wrangler.jsonc'))) return { deployed: false };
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
      return { deployed: true };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.warn(`[watchdog] Cloudflare Worker auto-deploy failed: ${msg}`);
      return { deployed: false, error: msg.slice(0, 400) };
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

  private readProposalRegistry(): Record<string, { firstSeenAtMs: number; baseCommit: string; candidateCommit: string }> {
    if (!existsSync(this.proposalRegistryPath)) return {};
    try {
      const parsed = JSON.parse(readFileSync(this.proposalRegistryPath, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  private writeProposalRegistry(
    reg: Record<string, { firstSeenAtMs: number; baseCommit: string; candidateCommit: string }>,
  ): void {
    const entries = Object.entries(reg)
      .sort((a, b) => b[1].firstSeenAtMs - a[1].firstSeenAtMs)
      .slice(0, 500);
    const trimmed = Object.fromEntries(entries);
    const tmp = `${this.proposalRegistryPath}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tmp, `${JSON.stringify(trimmed, null, 2)}\n`, 'utf8');
    execFileSync('mv', ['-f', tmp, this.proposalRegistryPath]);
  }

  /**
   * Privileged host-side registration timestamp for a proposal commit.
   * Stored in `runtimeRootDir/proposal-registry.json` (inaccessible for writes by unprivileged child slots),
   * preventing compromised child processes from backdating `proposedAtMs` to bypass Tier 2/3 voting windows.
   */
  recordProposalSeen(proposalId: string, baseCommit: string, candidateCommit: string, nowMs = Date.now()): number {
    const reg = this.readProposalRegistry();
    const existing = reg[proposalId];
    if (existing && existing.candidateCommit.toLowerCase() === candidateCommit.toLowerCase()) {
      return existing.firstSeenAtMs;
    }
    reg[proposalId] = { firstSeenAtMs: nowMs, baseCommit, candidateCommit };
    this.writeProposalRegistry(reg);
    return nowMs;
  }

  getProposalFirstSeenAtMs(proposalId: string, candidateCommit?: string): number | null {
    const existing = this.readProposalRegistry()[proposalId];
    if (!existing) return null;
    if (candidateCommit && existing.candidateCommit.toLowerCase() !== candidateCommit.toLowerCase()) {
      return null;
    }
    return existing.firstSeenAtMs;
  }

  private verifySlotTypecheck(slotDir: string, changedFiles: readonly string[]): { ok: boolean; detail: string } {
    const tscBin = join(this.repoDir, 'node_modules', '.bin', 'tsc');
    const hasRootTsconfig = existsSync(join(slotDir, 'tsconfig.json'));
    if (!hasRootTsconfig || !existsSync(tscBin)) {
      return { ok: true, detail: 'No tsconfig.json/tsc available in slot; skipped' };
    }
    const scratch = mkdtempSync(join(tmpdir(), 'polity-tsc-'));
    try {
      const env = buildSanitizedSandboxEnv(slotDir, scratch);
      const dropPrivileges =
        this.healthChildUid !== undefined &&
        this.healthChildGid !== undefined &&
        typeof process.getuid === 'function' &&
        process.getuid() === 0;
      if (dropPrivileges) {
        try {
          chownSync(scratch, this.healthChildUid!, this.healthChildGid!);
          chownSync(join(scratch, 'tmp'), this.healthChildUid!, this.healthChildGid!);
          chownSync(join(scratch, 'home'), this.healthChildUid!, this.healthChildGid!);
        } catch {
          // Best-effort chown on temp scratch dir
        }
      }
      execFileSync(tscBin, ['-p', 'tsconfig.json', '--noEmit'], {
        cwd: slotDir,
        encoding: 'utf8',
        timeout: 45_000,
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
        ...(dropPrivileges ? { uid: this.healthChildUid, gid: this.healthChildGid } : {}),
      });
      if (changedFiles.some((f) => f.startsWith('worker/')) && existsSync(join(slotDir, 'worker', 'tsconfig.json'))) {
        const hostWorkerModules = join(this.repoDir, 'worker', 'node_modules');
        const slotWorkerModules = join(slotDir, 'worker', 'node_modules');
        if (existsSync(hostWorkerModules) && !existsSync(slotWorkerModules)) {
          symlinkSync(hostWorkerModules, slotWorkerModules, 'dir');
        }
        execFileSync(tscBin, ['-p', 'worker/tsconfig.json', '--noEmit'], {
          cwd: slotDir,
          encoding: 'utf8',
          timeout: 45_000,
          stdio: ['ignore', 'pipe', 'pipe'],
          env,
          ...(dropPrivileges ? { uid: this.healthChildUid, gid: this.healthChildGid } : {}),
        });
      }
      return { ok: true, detail: 'Post-rebase TypeScript check passed' };
    } catch (error: unknown) {
      const e = error as { stdout?: Buffer | string; stderr?: Buffer | string; message?: string };
      return {
        ok: false,
        detail: `${String(e.stdout ?? '')}\n${String(e.stderr ?? '')}\n${e.message ?? ''}`.trim().slice(0, 600),
      };
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  private verifySlotBootHealth(slotDir: string): { ok: boolean; detail: string } {
    const entry = join(slotDir, this.entryRelPath);
    if (!existsSync(entry)) return { ok: false, detail: `Missing runtime entry ${this.entryRelPath}` };
    const tsxImport = existsSync(join(this.repoDir, 'node_modules', 'tsx', 'dist', 'loader.mjs'))
      ? join(this.repoDir, 'node_modules', 'tsx', 'dist', 'loader.mjs')
      : 'tsx';
    const scratch = mkdtempSync(join(tmpdir(), 'polity-health-'));
    try {
      const env = { ...buildSanitizedSandboxEnv(slotDir, scratch), POLITY_HEALTH_CHECK: '1' };
      const dropPrivileges =
        this.healthChildUid !== undefined &&
        this.healthChildGid !== undefined &&
        typeof process.getuid === 'function' &&
        process.getuid() === 0;
      if (dropPrivileges) {
        try {
          chownSync(scratch, this.healthChildUid!, this.healthChildGid!);
          chownSync(join(scratch, 'tmp'), this.healthChildUid!, this.healthChildGid!);
          chownSync(join(scratch, 'home'), this.healthChildUid!, this.healthChildGid!);
        } catch {
          // Best-effort chown on temp scratch dir
        }
      }
      const out = execFileSync(process.execPath, ['--import', tsxImport, entry, '--health-check'], {
        cwd: slotDir,
        encoding: 'utf8',
        timeout: this.healthCheckTimeoutMs,
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
        ...(dropPrivileges ? { uid: this.healthChildUid, gid: this.healthChildGid } : {}),
      });
      return { ok: true, detail: out.trim().slice(0, 400) || 'Health check passed' };
    } catch (error: unknown) {
      const e = error as { stdout?: Buffer | string; stderr?: Buffer | string; message?: string };
      return { ok: false, detail: `${String(e.stderr ?? '')}\n${String(e.stdout ?? '')}\n${e.message ?? ''}`.trim().slice(0, 600) };
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  initializeGenesis(genesisCommit?: string): WatchdogSlotState {
    const commit = genesisCommit ?? runGit(this.repoDir, ['rev-parse', 'HEAD']);
    const dir = materializeSlotCommit(this.repoDir, this.runtimeRootDir, 'slot-a', this.slotDir('slot-a'), commit);
    const health = this.verifySlotBootHealth(dir);
    if (!health.ok) throw new Error(`Genesis commit ${commit} failed health check: ${health.detail}`);
    atomicSymlink(dir, this.activeLinkPath);
    const activeVersion = detectLatestSemVerTag(this.repoDir) ?? 'v1.0.0';
    const baseState: WatchdogSlotState = {
      activeSlot: 'slot-a',
      activeCommit: commit,
      activeVersion,
      previousCommit: null,
      commitHistory: [],
      enactedAtMs: Date.now(),
      activeProposalId: null,
      postVetoDeadlineMs: null,
      lastRollbackReason: null,
      pendingMirrorSync: null,
    };
    this.writeState(baseState);
    const synced = this.pushMirrorOrQueue(baseState, {
      commit,
      version: activeVersion,
      tagMessage: `Polity OS Genesis ${activeVersion}\nCommit: ${commit}\nSeeded from upstream ideal genesis template.`,
    });
    return synced.state;
  }

  importProposalBundle(input: {
    readonly proposalId: string;
    readonly baseCommit: string;
    readonly candidateCommit: string;
    readonly bundleBase64: string;
    readonly nowMs?: number;
  }): { readonly ok: boolean; readonly branchName: string; readonly candidateCommit: string; readonly firstSeenAtMs: number } {
    const imported = importGitProposalBundle(this.repoDir, this.runtimeRootDir, input);
    const firstSeenAtMs = this.recordProposalSeen(input.proposalId, input.baseCommit, imported.candidateCommit, input.nowMs ?? Date.now());
    return { ...imported, firstSeenAtMs };
  }

  activateProposal(newCommit: string, evidence: GateEvidence): SlotActivationResult {
    const current = this.readState();
    if (!current) throw new Error('Watchdog is not initialized; call initializeGenesis() first');

    let effectiveCommit = newCommit;
    let rebasedFromCommit: string | undefined;

    if (!isGitAncestor(this.repoDir, current.activeCommit, newCommit)) {
      const rebased = rebaseCommitOntoActive(this.repoDir, newCommit, current.activeCommit, evidence.proposalId);
      if (!rebased.ok) {
        const conflictVerdict: GateVerdict = {
          approved: false,
          tier: 'ordinary',
          reason: rebased.error,
          changedFiles: [],
          tally: { approve: 0, reject: 0, voterIds: [] },
          checks: [{ name: 'linear_rebase', passed: false, detail: rebased.error }],
          requiresPostVetoWindowMs: 0,
        };
        return { ok: false, verdict: conflictVerdict, state: current, rolledBack: false, staleConflict: rebased.conflict, error: rebased.error };
      }
      effectiveCommit = rebased.rebasedCommit;
      rebasedFromCommit = newCommit;
    }

    const verdict = runIsolatedConstitutionalGate({
      request: { repoDir: this.repoDir, oldCommit: current.activeCommit, newCommit: effectiveCommit, evidence },
      signingKey: this.signingKey,
    });
    if (!verdict.approved) {
      return { ok: false, verdict, state: current, rolledBack: false, rebasedFromCommit, error: verdict.reason };
    }

    const nextSlot = this.inactiveSlot(current.activeSlot);
    const nextDir = materializeSlotCommit(this.repoDir, this.runtimeRootDir, nextSlot, this.slotDir(nextSlot), effectiveCommit);
    if (rebasedFromCommit) {
      const tscCheck = this.verifySlotTypecheck(nextDir, verdict.changedFiles);
      if (!tscCheck.ok) {
        rmSync(nextDir, { recursive: true, force: true });
        const updated: WatchdogSlotState = {
          ...current,
          lastRollbackReason: `Post-rebase TypeScript check failed for ${effectiveCommit}: ${tscCheck.detail}`,
        };
        this.writeState(updated);
        return {
          ok: false,
          verdict,
          state: updated,
          rolledBack: true,
          rebasedFromCommit,
          staleConflict: true,
          error: updated.lastRollbackReason ?? 'Post-rebase TypeScript check failed',
        };
      }
    }
    const health = this.verifySlotBootHealth(nextDir);
    if (!health.ok) {
      rmSync(nextDir, { recursive: true, force: true });
      const updated: WatchdogSlotState = {
        ...current,
        lastRollbackReason: `Slot boot health check failed for ${effectiveCommit}: ${health.detail}`,
      };
      this.writeState(updated);
      return { ok: false, verdict, state: updated, rolledBack: true, rebasedFromCommit, error: updated.lastRollbackReason ?? 'Boot health check failed' };
    }

    atomicSymlink(nextDir, this.activeLinkPath);
    const now = Date.now();
    const prevStack = [current.activeCommit, ...(current.commitHistory ?? [])].filter(
      (sha, idx, arr) => Boolean(sha) && arr.indexOf(sha) === idx,
    );
    const bumpKind =
      verdict.tier === 'constitutional' ? 'constitutional' : verdict.tier === 'restricted' ? 'restricted' : 'ordinary';
    const nextVersion = bumpSemVer(current.activeVersion ?? detectLatestSemVerTag(this.repoDir) ?? 'v1.0.0', bumpKind);
    const nextState: WatchdogSlotState = {
      activeSlot: nextSlot,
      activeCommit: effectiveCommit,
      activeVersion: nextVersion,
      previousCommit: current.activeCommit,
      commitHistory: prevStack.slice(0, 20),
      enactedAtMs: now,
      activeProposalId: evidence.proposalId,
      postVetoDeadlineMs: verdict.requiresPostVetoWindowMs > 0 ? now + verdict.requiresPostVetoWindowMs : null,
      lastRollbackReason: null,
      pendingMirrorSync: null,
    };
    this.writeState(nextState);
    const tagLines = [
      `${nextVersion}: ${evidence.title || evidence.proposalId}`,
      '',
      `Tier: ${verdict.tier}`,
      `Proposal: ${evidence.proposalId}`,
      `Commit: ${current.activeCommit.slice(0, 7)} -> ${effectiveCommit.slice(0, 7)}`,
      `Observer Tally: approve=${verdict.tally.approve}, reject=${verdict.tally.reject}`,
      ...(evidence.socialBallot
        ? [`Citizen Ballot: netScore=${evidence.socialBallot.netScore} (+${evidence.socialBallot.supportCount}/-${evidence.socialBallot.opposeCount}/=${evidence.socialBallot.neutralCount})`]
        : []),
      ...(evidence.summary ? ['', evidence.summary.slice(0, 600)] : []),
      ...(verdict.changedFiles.length > 0 ? ['', `Files: ${verdict.changedFiles.slice(0, 20).join(', ')}`] : []),
    ];
    const mirrorRes = this.pushMirrorOrQueue(nextState, {
      commit: effectiveCommit,
      version: nextVersion,
      tagMessage: tagLines.join('\n'),
    });
    const workerRes = this.maybeDeployWorkerForSlot(nextDir, verdict.changedFiles);
    return {
      ok: true,
      verdict,
      state: mirrorRes.state,
      rolledBack: false,
      version: nextVersion,
      rebasedFromCommit,
      mirrorPushed: mirrorRes.pushed,
      workerDeployed: workerRes.deployed,
      ...(workerRes.error ? { workerDeployError: workerRes.error } : {}),
    };
  }

  evaluatePostVetoAndMaybeRollback(evidence: GateEvidence): {
    rolledBack: boolean;
    verdict: GateVerdict;
    state: WatchdogSlotState;
    mirrorPushed?: boolean;
  } {
    const current = this.readState();
    if (!current) throw new Error('Watchdog is not initialized');
    const targetCommit = evidence.targetCommit?.trim() || current.activeCommit;
    const isLatestCommit = targetCommit === current.activeCommit;
    const targetPrev = current.previousCommit ?? current.commitHistory?.[0] ?? null;

    if (isLatestCommit && !targetPrev) {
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
        newCommit: targetPrev ?? current.activeCommit,
        evidence: { ...evidence, mode: 'post_veto_check' },
      },
      signingKey: this.signingKey,
    });
    if (!verdict.rollbackTriggered) return { rolledBack: false, verdict, state: current };

    if (isLatestCommit && targetPrev) {
      const rolledState = this.forceRollback(verdict.reason);
      const nextVersion = rolledState.activeVersion ?? bumpSemVer(current.activeVersion ?? 'v1.0.0', 'rollback');
      const archiveTag = `archive/rollback-${nextVersion}-${current.activeCommit.slice(0, 7)}`;
      const mirrorRes = this.pushMirrorOrQueue(rolledState, {
        commit: rolledState.activeCommit,
        version: nextVersion,
        tagMessage: [
          `${nextVersion}: [ROLLBACK] ${evidence.proposalId}`,
          '',
          `Rolled back: ${current.activeCommit.slice(0, 7)} -> ${rolledState.activeCommit.slice(0, 7)}`,
          `Observer Tally: approve=${verdict.tally.approve}, reject=${verdict.tally.reject}`,
          `Reason: ${verdict.reason}`,
        ].join('\n'),
        archivedCommit: current.activeCommit,
        archiveTagName: archiveTag,
      });
      const diffBack = runGit(this.repoDir, ['diff', '--name-only', `${current.activeCommit}..${targetPrev}`]).split('\n').map((s) => s.trim()).filter(Boolean);
      this.maybeDeployWorkerForSlot(this.slotDir(rolledState.activeSlot), diffBack);
      return { rolledBack: true, verdict, state: mirrorRes.state, mirrorPushed: mirrorRes.pushed };
    }

    if (isGitAncestor(this.repoDir, targetCommit, current.activeCommit)) {
      const rev = revertCommitOnTop(this.repoDir, current.activeCommit, targetCommit, evidence.proposalId, verdict.reason);
      if (rev.ok) {
        const nextSlot = this.inactiveSlot(current.activeSlot);
        const nextDir = materializeSlotCommit(this.repoDir, this.runtimeRootDir, nextSlot, this.slotDir(nextSlot), rev.revertCommit);
        if (this.verifySlotBootHealth(nextDir).ok) {
          atomicSymlink(nextDir, this.activeLinkPath);
          const nextVersion = bumpSemVer(current.activeVersion ?? detectLatestSemVerTag(this.repoDir) ?? 'v1.0.0', 'revert');
          const nextState: WatchdogSlotState = {
            activeSlot: nextSlot,
            activeCommit: rev.revertCommit,
            activeVersion: nextVersion,
            previousCommit: current.activeCommit,
            commitHistory: [current.activeCommit, ...(current.commitHistory ?? [])].slice(0, 20),
            enactedAtMs: Date.now(),
            activeProposalId: null,
            postVetoDeadlineMs: null,
            lastRollbackReason: verdict.reason,
            pendingMirrorSync: null,
          };
          this.writeState(nextState);
          const mirrorRes = this.pushMirrorOrQueue(nextState, {
            commit: rev.revertCommit,
            version: nextVersion,
            tagMessage: [
              `${nextVersion}: [REVERT] ${evidence.proposalId}`,
              '',
              `Reverted commit: ${targetCommit.slice(0, 7)} on top of ${current.activeCommit.slice(0, 7)} -> ${rev.revertCommit.slice(0, 7)}`,
              `Observer Tally: approve=${verdict.tally.approve}, reject=${verdict.tally.reject}`,
              `Reason: ${verdict.reason}`,
            ].join('\n'),
          });
          const diffBack = runGit(this.repoDir, ['diff', '--name-only', `${current.activeCommit}..${rev.revertCommit}`]).split('\n').map((s) => s.trim()).filter(Boolean);
          this.maybeDeployWorkerForSlot(nextDir, diffBack);
          return { rolledBack: true, verdict, state: mirrorRes.state, mirrorPushed: mirrorRes.pushed };
        }
        rmSync(nextDir, { recursive: true, force: true });
      }
    }

    return { rolledBack: false, verdict: { ...verdict, reason: `${verdict.reason} (automatic revert failed; manual resolution required)` }, state: current };
  }

  forceRollback(reason: string): WatchdogSlotState {
    const current = this.readState();
    const targetPrev = current?.previousCommit ?? current?.commitHistory?.[0] ?? null;
    if (!current || !targetPrev) throw new Error('Cannot roll back: no previousCommit recorded');
    const prevSlot = this.inactiveSlot(current.activeSlot);
    const prevDir = materializeSlotCommit(this.repoDir, this.runtimeRootDir, prevSlot, this.slotDir(prevSlot), targetPrev);
    atomicSymlink(prevDir, this.activeLinkPath);
    const remainingHistory = (current.commitHistory ?? []).filter((sha) => sha !== targetPrev && sha !== current.activeCommit);
    const nextVersion = bumpSemVer(current.activeVersion ?? detectLatestSemVerTag(this.repoDir) ?? 'v1.0.0', 'rollback');
    const nextState: WatchdogSlotState = {
      activeSlot: prevSlot,
      activeCommit: targetPrev,
      activeVersion: nextVersion,
      previousCommit: remainingHistory[0] ?? null,
      commitHistory: remainingHistory,
      enactedAtMs: Date.now(),
      activeProposalId: null,
      postVetoDeadlineMs: null,
      lastRollbackReason: reason,
      pendingMirrorSync: null,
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
      POLITY_ACTIVE_VERSION: state.activeVersion ?? 'v1.0.0',
    };
    if (options.stripSecretsFromChild) {
      delete childEnv.POLITY_SIGNING_KEY;
      delete childEnv.POLITY_SIGNING_KEY_PATH;
      delete childEnv.POLITY_PUBLIC_MIRROR_TOKEN;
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
      if (this.activeChild === child) this.activeChild = null;
      if (this.intentionalStop) return;
      const aliveMs = Date.now() - startedAt;
      const nowMs = Date.now();
      const crashWindowMs = options.crashWindowMs ?? 5 * 60_000;
      const maxCrashes = options.maxCrashesInWindow ?? 5;
      this.recentCrashTimestamps = this.recentCrashTimestamps.filter((ts) => nowMs - ts <= crashWindowMs);

      const latest = this.readState();
      if (code !== 0 && aliveMs < crashGraceMs && latest?.previousCommit) {
        const crashedCommit = latest.activeCommit;
        const reason = `Runtime startup crash after ${aliveMs}ms (code=${code}, signal=${signal})`;
        console.error(`[watchdog] ${reason}. Rolling back to ${latest.previousCommit}.`);
        this.recentCrashTimestamps.push(nowMs);
        const rolled = this.forceRollback(reason);
        const nextVersion = rolled.activeVersion ?? bumpSemVer(latest.activeVersion ?? 'v1.0.0', 'crash_rollback');
        this.pushMirrorOrQueue(rolled, {
          commit: rolled.activeCommit,
          version: nextVersion,
          tagMessage: `${nextVersion}: [CRASH-ROLLBACK]\n\nCrashed commit: ${crashedCommit.slice(0, 7)} -> restored ${rolled.activeCommit.slice(0, 7)}\nReason: ${reason}`,
          archivedCommit: crashedCommit,
          archiveTagName: `archive/crash-rollback-${nextVersion}-${crashedCommit.slice(0, 7)}`,
        });
        options.onTransition?.({ kind: 'crash_rollback', slot: rolled.activeSlot, commit: rolled.activeCommit, reason });
        this.startActiveProcess(options);
        return;
      }

      if (code !== 0 || signal) {
        this.recentCrashTimestamps.push(nowMs);
        const crashCount = this.recentCrashTimestamps.length;
        const slot = latest?.activeSlot ?? state.activeSlot;
        const commit = latest?.activeCommit ?? state.activeCommit;
        if (crashCount >= maxCrashes) {
          const loopReason = `Crash loop detected (${crashCount} crashes within ${Math.round(crashWindowMs / 1000)}s); escalating to supervisor`;
          console.error(`[watchdog] ${loopReason}`);
          options.onTransition?.({ kind: 'crash_loop_exit', slot, commit, reason: loopReason });
          if (options.exitOnCrashLoop) process.exit(1);
          return;
        }
        const backoffMs = Math.min(30_000, (options.restartBackoffBaseMs ?? 1_000) * 2 ** (crashCount - 1));
        const reason = `Runtime exited unexpectedly after ${aliveMs}ms (code=${code}, signal=${signal}); restarting in ${backoffMs}ms (attempt ${crashCount}/${maxCrashes})`;
        console.warn(`[watchdog] ${reason}`);
        options.onTransition?.({ kind: 'crash_restart', slot, commit, reason });
        if (this.restartTimer) clearTimeout(this.restartTimer);
        this.restartTimer = setTimeout(() => {
          this.restartTimer = null;
          if (!this.intentionalStop) this.startActiveProcess(options);
        }, backoffMs);
        this.restartTimer.unref?.();
      }
    });

    return child;
  }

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
      this.retryPendingMirrorSync(false);
      const latest = this.readState();
      if (!latest || latest.activeCommit === this.runningCommit) return;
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
    }, pollIntervalMs);
    this.pollTimer.unref?.();
  }

  async stopAll(gracefulStopMs = 10_000): Promise<void> {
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

  stopActiveProcess(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.activeChild) {
      this.intentionalStop = true;
      const child = this.activeChild;
      this.activeChild = null;
      child.kill('SIGTERM');
    }
  }
}
