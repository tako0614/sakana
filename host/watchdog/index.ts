import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { GateEvidence, GateVerdict, PendingMirrorSync, WatchdogSlotState } from '../physics/types.js';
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
import { maybeDeployWorkerForSlot, verifySlotBootHealth, verifySlotTypecheck, writeAtomicJsonFile } from './slot-ops.js';
import { WatchdogProcessSupervisor, type LiveWatchOptions } from './supervisor.js';

export type { LiveWatchOptions } from './supervisor.js';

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
  /** Optional OS uid/gid used to drop privileges during slot health/typecheck verification. */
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

/**
 * Minimal, Ideology-Free A/B Watchdog Coordinator (`host/watchdog/index.ts`).
 * Delegates slot verification/deploy to `slot-ops.ts`, process supervision to `supervisor.ts`,
 * Git operations to `git-ops.ts`, and isolated `H_old` evaluation to `gate.ts`.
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
  private readonly supervisor: WatchdogProcessSupervisor;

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

    this.supervisor = new WatchdogProcessSupervisor({
      repoDir: this.repoDir,
      entryRelPath: this.entryRelPath,
      slotDir: (slot) => this.slotDir(slot),
      readState: () => this.readState(),
      retryPendingMirrorSync: (force) => this.retryPendingMirrorSync(force),
      onStartupCrashRollback: (crashedState, reason) => this.handleStartupCrashRollback(crashedState, reason),
    });
  }

  slotDir(slot: 'slot-a' | 'slot-b'): string {
    return join(this.runtimeRootDir, slot);
  }

  inactiveSlot(active: 'slot-a' | 'slot-b'): 'slot-a' | 'slot-b' {
    return active === 'slot-a' ? 'slot-b' : 'slot-a';
  }

  private pickSafeNextSlot(activeSlot: 'slot-a' | 'slot-b'): 'slot-a' | 'slot-b' {
    const runningSlot = this.supervisor.getRunningSlot();
    return runningSlot && runningSlot !== activeSlot ? activeSlot : this.inactiveSlot(activeSlot);
  }

  readState(): WatchdogSlotState | null {
    if (!existsSync(this.statePath)) return null;
    return JSON.parse(readFileSync(this.statePath, 'utf8')) as WatchdogSlotState;
  }

  private writeState(state: WatchdogSlotState): void {
    writeAtomicJsonFile(this.statePath, state);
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

  recordProposalSeen(proposalId: string, baseCommit: string, candidateCommit: string, nowMs = Date.now()): number {
    const reg = this.readProposalRegistry();
    const existing = reg[proposalId];
    if (existing && existing.candidateCommit.toLowerCase() === candidateCommit.toLowerCase()) {
      return existing.firstSeenAtMs;
    }
    reg[proposalId] = { firstSeenAtMs: nowMs, baseCommit, candidateCommit };
    const trimmed = Object.fromEntries(
      Object.entries(reg)
        .sort((a, b) => b[1].firstSeenAtMs - a[1].firstSeenAtMs)
        .slice(0, 500),
    );
    writeAtomicJsonFile(this.proposalRegistryPath, trimmed);
    return nowMs;
  }

  getProposalFirstSeenAtMs(proposalId: string, candidateCommit?: string): number | null {
    const existing = this.readProposalRegistry()[proposalId];
    if (!existing) return null;
    if (candidateCommit && existing.candidateCommit.toLowerCase() !== candidateCommit.toLowerCase()) return null;
    return existing.firstSeenAtMs;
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

  retryPendingMirrorSync(force = false): boolean {
    if (!this.publicMirrorRemote) return false;
    const state = this.readState();
    const pending = state?.pendingMirrorSync;
    if (!state || !pending) return false;
    const now = Date.now();
    const backoffMs = Math.min(10 * 60_000, 30_000 * 2 ** Math.max(0, pending.attempts - 1));
    if (!force && pending.lastAttemptAtMs && now - pending.lastAttemptAtMs < backoffMs) return false;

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

  private checkBootHealth(slotDir: string): { ok: boolean; detail: string } {
    return verifySlotBootHealth({
      repoDir: this.repoDir,
      slotDir,
      entryRelPath: this.entryRelPath,
      timeoutMs: this.healthCheckTimeoutMs,
      childUid: this.healthChildUid,
      childGid: this.healthChildGid,
    });
  }

  private checkTypecheck(slotDir: string, changedFiles: readonly string[]): { ok: boolean; detail: string } {
    return verifySlotTypecheck({
      repoDir: this.repoDir,
      slotDir,
      changedFiles,
      childUid: this.healthChildUid,
      childGid: this.healthChildGid,
    });
  }

  private deployWorkerIfNeeded(slotDir: string, changedFiles: readonly string[]): { deployed: boolean; error?: string } {
    return maybeDeployWorkerForSlot({
      repoDir: this.repoDir,
      slotDir,
      changedFiles,
      enabled: this.autoDeployWorker,
    });
  }

  initializeGenesis(genesisCommit?: string): WatchdogSlotState {
    const commit = genesisCommit ?? runGit(this.repoDir, ['rev-parse', 'HEAD']);
    const dir = materializeSlotCommit(this.repoDir, this.runtimeRootDir, 'slot-a', this.slotDir('slot-a'), commit);
    const health = this.checkBootHealth(dir);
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

    const firstSeen = this.getProposalFirstSeenAtMs(evidence.proposalId, newCommit);
    const safeEvidence: GateEvidence =
      firstSeen !== null && typeof evidence.proposedAtMs === 'number' && Number.isFinite(evidence.proposedAtMs)
        ? { ...evidence, proposedAtMs: Math.max(firstSeen, evidence.proposedAtMs) }
        : evidence;

    const verdict = runIsolatedConstitutionalGate({
      request: { repoDir: this.repoDir, oldCommit: current.activeCommit, newCommit: effectiveCommit, evidence: safeEvidence },
      signingKey: this.signingKey,
    });
    if (!verdict.approved) {
      return { ok: false, verdict, state: current, rolledBack: false, rebasedFromCommit, error: verdict.reason };
    }

    const nextSlot = this.pickSafeNextSlot(current.activeSlot);
    const nextDir = materializeSlotCommit(this.repoDir, this.runtimeRootDir, nextSlot, this.slotDir(nextSlot), effectiveCommit);
    if (rebasedFromCommit) {
      const tscCheck = this.checkTypecheck(nextDir, verdict.changedFiles);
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
    const health = this.checkBootHealth(nextDir);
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
        ? [`Citizen Ballot: approval=${evidence.socialBallot.approvalRatePct}% (support=${evidence.socialBallot.supportCount}, oppose=${evidence.socialBallot.opposeCount}, abstain=${evidence.socialBallot.abstainCount})`]
        : []),
      ...(evidence.summary ? ['', evidence.summary.slice(0, 600)] : []),
      ...(verdict.changedFiles.length > 0 ? ['', `Files: ${verdict.changedFiles.slice(0, 20).join(', ')}`] : []),
    ];
    const mirrorRes = this.pushMirrorOrQueue(nextState, { commit: effectiveCommit, version: nextVersion, tagMessage: tagLines.join('\n') });
    const workerRes = this.deployWorkerIfNeeded(nextDir, verdict.changedFiles);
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
      this.deployWorkerIfNeeded(this.slotDir(rolledState.activeSlot), diffBack);
      return { rolledBack: true, verdict, state: mirrorRes.state, mirrorPushed: mirrorRes.pushed };
    }

    if (isGitAncestor(this.repoDir, targetCommit, current.activeCommit)) {
      const rev = revertCommitOnTop(this.repoDir, current.activeCommit, targetCommit, evidence.proposalId, verdict.reason);
      if (rev.ok) {
        const nextSlot = this.pickSafeNextSlot(current.activeSlot);
        const nextDir = materializeSlotCommit(this.repoDir, this.runtimeRootDir, nextSlot, this.slotDir(nextSlot), rev.revertCommit);
        const diffBack = runGit(this.repoDir, ['diff', '--name-only', `${current.activeCommit}..${rev.revertCommit}`]).split('\n').map((s) => s.trim()).filter(Boolean);
        if (this.checkTypecheck(nextDir, diffBack).ok && this.checkBootHealth(nextDir).ok) {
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
          this.deployWorkerIfNeeded(nextDir, diffBack);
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

  private handleStartupCrashRollback(crashedState: WatchdogSlotState, reason: string): WatchdogSlotState {
    const crashedCommit = crashedState.activeCommit;
    const rolled = this.forceRollback(reason);
    const nextVersion = rolled.activeVersion ?? bumpSemVer(crashedState.activeVersion ?? 'v1.0.0', 'crash_rollback');
    this.pushMirrorOrQueue(rolled, {
      commit: rolled.activeCommit,
      version: nextVersion,
      tagMessage: `${nextVersion}: [CRASH-ROLLBACK]\n\nCrashed commit: ${crashedCommit.slice(0, 7)} -> restored ${rolled.activeCommit.slice(0, 7)}\nReason: ${reason}`,
      archivedCommit: crashedCommit,
      archiveTagName: `archive/crash-rollback-${nextVersion}-${crashedCommit.slice(0, 7)}`,
    });
    try {
      const diffBack = runGit(this.repoDir, ['diff', '--name-only', `${crashedCommit}..${rolled.activeCommit}`])
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      this.deployWorkerIfNeeded(this.slotDir(rolled.activeSlot), diffBack);
    } catch {
      // Best-effort worker rollback on crash.
    }
    return rolled;
  }

  startActiveProcess(options: LiveWatchOptions = {}): ChildProcess {
    return this.supervisor.startActiveProcess(options);
  }

  watchAndRunActiveProcess(options: LiveWatchOptions = {}): void {
    this.supervisor.watchAndRunActiveProcess(options);
  }

  async stopAll(gracefulStopMs = 10_000): Promise<void> {
    await this.supervisor.stopAll(gracefulStopMs);
  }

  stopActiveProcess(): void {
    this.supervisor.stopActiveProcess();
  }
}
