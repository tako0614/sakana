import { ReviewBook, validateReviewRequest } from './reviews.js';
import { createHash } from 'node:crypto';
import type { IndependentReviewer, ReviewRequest, ReviewResult } from './review-contract.js';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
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
  revertCommitOnTop,
  runGit,
  syncVersionedPublicGitMirror,
} from './git-ops.js';
import { affectsWorker, maybeDeployWorkerForSlot, verifySlotBootHealth, verifySlotTypecheck, writeAtomicJsonFile } from './slot-ops.js';
import { WatchdogProcessSupervisor, type LiveWatchOptions } from './supervisor.js';
import { appendEnactment, enactmentRecordForCommit, readEnactmentHistory } from './enactments.js';

export type { LiveWatchOptions } from './supervisor.js';

function retainCommitRef(repoDir: string, ref: string, commit: string): void {
  let existing: string | null = null;
  try { existing = runGit(repoDir, ['rev-parse', '--verify', ref]); } catch { /* new ref */ }
  if (existing && existing.toLowerCase() !== commit.toLowerCase()) {
    throw new Error(`Enactment retention ref conflicts with ledger: ${ref}`);
  }
  if (!existing) runGit(repoDir, ['update-ref', ref, commit, '0'.repeat(commit.length)]);
}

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
  readonly enactmentRefPrefix: string;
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
  private readonly reviews: ReviewBook;
  private reviewer?: IndependentReviewer;
  private revalidateInputs = false;

  constructor(config: WatchdogConfig) {
    this.repoDir = resolve(config.repoDir);
    this.runtimeRootDir = resolve(config.runtimeRootDir);
    this.statePath = join(this.runtimeRootDir, 'state.json');
    this.activeLinkPath = join(this.runtimeRootDir, 'active');
    this.proposalRegistryPath = join(this.runtimeRootDir, 'proposal-registry.json');
    this.enactmentRefPrefix = `refs/polity-enactments/${createHash('sha256').update(this.runtimeRootDir).digest('hex').slice(0, 20)}`;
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

    this.reviews = new ReviewBook(this.repoDir, this.runtimeRootDir, this.signingKey);
    this.finishActiveTransition();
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

  readEnactmentHistory() {
    return readEnactmentHistory(this.readState());
  }

  /** Persist the first trustworthy observation of a pre-ledger installation.
   * Earlier enactments remain unknown and are never backdated from Git history. */
  ensureEnactmentBaseline(nowMs = Date.now()): WatchdogSlotState | null {
    const state = this.readState();
    if (!state) return null;
    const history = readEnactmentHistory(state);
    if (history.length !== 1 || history[0]!.kind !== 'legacy_snapshot' || history[0]!.atMs !== null) return state;
    if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new Error('Invalid baseline observation time');
    const baseline: WatchdogSlotState = { ...state, enactmentHistory: [{ ...history[0]!,
      atMs: nowMs, effectiveAtMs: nowMs,
      reason: 'First observed by this Watchdog ledger; earlier enactments are unknown.',
    }] };
    this.writeState(baseline);
    return baseline;
  }

  private finishActiveTransition() {
    const state = this.readState();
    if (!state) return;
    const target = this.slotDir(state.activeSlot);
    if (state.activeProposalId) {
      this.reviews.completeActivation(state, () => atomicSymlink(target, this.activeLinkPath));
    } else if (existsSync(target)) {
      let linked: string | null = null;
      try { linked = realpathSync(this.activeLinkPath); } catch { /* repair missing link */ }
      if (linked !== realpathSync(target)) atomicSymlink(target, this.activeLinkPath);
    }
  }

  private writeState(state: WatchdogSlotState): void {
    const previous = this.readState();
    const history = state.enactmentHistory ?? readEnactmentHistory(previous);
    const durable = { ...state, enactmentHistory: history };
    readEnactmentHistory(durable);
    const persistedHistory = previous?.enactmentHistory ?? [];
    const baselineUpdate = persistedHistory.length === 1 && history.length === 1 &&
      persistedHistory[0]!.kind === 'legacy_snapshot' && persistedHistory[0]!.atMs === null &&
      history[0]!.kind === 'legacy_snapshot' && history[0]!.atMs !== null &&
      JSON.stringify({ ...persistedHistory[0], atMs: null, effectiveAtMs: null, reason: '' }) ===
        JSON.stringify({ ...history[0], atMs: null, effectiveAtMs: null, reason: '' });
    if (!baselineUpdate && persistedHistory.some((record, index) => JSON.stringify(record) !== JSON.stringify(history[index]))) {
      throw new Error('Enactment ledger cannot be rewritten');
    }
    // Keep every commit named by the ledger reachable through local refs. The
    // refs are created before state.json, so a failed ref cannot publish a
    // ledger entry whose Git object might later be collected.
    for (const record of history.slice(previous?.enactmentHistory && !baselineUpdate ? persistedHistory.length : 0)) {
      const prefix = `${this.enactmentRefPrefix}/${String(record.sequence).padStart(12, '0')}`;
      retainCommitRef(this.repoDir, prefix, record.commit);
      for (const [i, commit] of (record.knownPriorCommits ?? []).entries()) {
        retainCommitRef(this.repoDir, `${prefix}-legacy-${i}`, commit);
      }
    }
    writeAtomicJsonFile(this.statePath, durable);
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

  /** A committed Bot slot and publishing its Web companion are separate
   * operations. Only a previously authorized, still-current release can resume. */
  resumeWorkerDeployment() {
    const current = this.readState();
    const release = current?.workerDeployment;
    if (!this.autoDeployWorker || !current || !current.previousCommit || release?.status !== 'pending' ||
        release.commit !== current.activeCommit) return;
    const files = runGit(this.repoDir, ['diff', '--no-renames', '--name-only', '-z',
      current.previousCommit, current.activeCommit]).split('\0').filter(Boolean);
    if (!affectsWorker(files)) throw new Error('Worker release does not match active change');
    const result = this.deployWorkerIfNeeded(this.slotDir(current.activeSlot), files);
    this.writeState({ ...current, workerDeployment: { commit: current.activeCommit,
      status: result.deployed ? 'deployed' : 'failed' } });
    return result;
  }

  initializeGenesis(genesisCommit?: string): WatchdogSlotState {
    if (this.readState()) throw new Error('Genesis already initialized');
    const commit = genesisCommit ?? runGit(this.repoDir, ['rev-parse', 'HEAD']);
    const dir = materializeSlotCommit(this.repoDir, this.runtimeRootDir, 'slot-a', this.slotDir('slot-a'), commit);
    const health = this.checkBootHealth(dir);
    if (!health.ok) throw new Error(`Genesis commit ${commit} failed health check: ${health.detail}`);
    atomicSymlink(dir, this.activeLinkPath);
    const activeVersion = detectLatestSemVerTag(this.repoDir) ?? 'v1.0.0';
    const genesisAtMs = Date.now();
    const baseState: WatchdogSlotState = {
      activeSlot: 'slot-a',
      activeCommit: commit,
      activeVersion,
      previousCommit: null,
      commitHistory: [],
      enactedAtMs: genesisAtMs,
      enactmentHistory: appendEnactment(null, {
        kind: 'genesis', effectiveAtMs: genesisAtMs, commit, previousCommit: null,
        version: activeVersion, reasonType: 'genesis', reason: 'Genesis initialization',
      }, genesisAtMs),
      activeProposalId: null,
      postVetoDeadlineMs: null,
      lastRollbackReason: null,
      pendingMirrorSync: null,
    };
    this.writeState(baseState);
    const synced = this.pushMirrorOrQueue(baseState, {
      commit,
      version: activeVersion,
      tagMessage: `Lexernel Genesis ${activeVersion}\nCommit: ${commit}\nSeeded from upstream ideal genesis template.`,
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
    // A proposal's signed votes belong to one candidate. Reject replacement before Git updates its ref.
    const existing = this.readProposalRegistry()[input.proposalId];
    if (existing && existing.candidateCommit.toLowerCase() !== input.candidateCommit.toLowerCase()) {
      throw new Error('Proposal already registered for a different candidate');
    }
    const imported = importGitProposalBundle(this.repoDir, this.runtimeRootDir, input);
    const firstSeenAtMs = this.recordProposalSeen(input.proposalId, input.baseCommit, imported.candidateCommit, input.nowMs ?? Date.now());
    return { ...imported, firstSeenAtMs };
  }

  /** Installed only by the trusted host, never from an IPC payload. */
  setReviewer(reviewer: IndependentReviewer, options: { revalidate?: boolean } = {}) {
    this.reviewer = reviewer;
    this.revalidateInputs = options.revalidate !== false;
  }

  async reviewProposal(input: ReviewRequest, now: () => number = Date.now): Promise<ReviewResult> {
    validateReviewRequest(input);
    if (!this.reviewer) throw new Error('No independent reviewer attached');
    if (this.readState()?.activeCommit !== input.baseCommit) throw new Error('Stale review base');
    const previous = this.readProposalRegistry()[input.proposalId];
    if (previous && previous.candidateCommit !== input.candidateCommit) throw new Error('Already registered for a different candidate');
    if (input.bundleBase64) {
      importGitProposalBundle(this.repoDir, this.runtimeRootDir, {
        ...input, proposalId: 'review-' + input.candidateCommit, bundleBase64: input.bundleBase64,
      });
    }
    const result = await this.reviews.assess(input, this.reviewer, () => this.readState()?.activeCommit ?? '', now);
    if (result.status === 'reviewed_approved') {
      this.recordProposalSeen(input.proposalId, input.baseCommit, result.binding.candidateCommit, result.reviewedAtMs);
    }
    const { judicialInputs: _courtReads, ...projection } = result;
    // Incomplete records and checkpoints remain private to the Watchdog.
    if (result.status === 'review_pending' || result.status === 'stale_conflict') {
      const { score: _partial, summary: _partialSummary, ...publicStatus } = projection;
      return publicStatus;
    }
    return projection;
  }

  async activateFromIpc(newCommit: string, evidence: GateEvidence, refresh: () => GateEvidence): Promise<SlotActivationResult> {
    const registered = this.readProposalRegistry()[evidence.proposalId];
    if (this.revalidateInputs && registered?.baseCommit === this.readState()?.activeCommit) {
      if (!this.reviewer) throw new Error('Independent review unavailable');
      await this.reviews.revalidate(newCommit, evidence, this.reviewer);
    }
    // Take the clock and vote ledger again after the asynchronous readback.
    return this.activateChecked(newCommit, refresh());
  }

  activateProposal(newCommit: string, evidence: GateEvidence): SlotActivationResult {
    if (this.revalidateInputs) throw new Error('Activation requires independent review readback');
    return this.activateChecked(newCommit, evidence);
  }

  private activateChecked(newCommit: string, evidence: GateEvidence): SlotActivationResult {
    const current = this.readState();
    if (!current) throw new Error('Watchdog is not initialized; call initializeGenesis() first');

    if (evidence.mode === 'enact' && current.activeProposalId && current.activeProposalId === evidence.proposalId &&
        current.activeCommit === newCommit && (!evidence.targetCommit || evidence.targetCommit === newCommit)) {
      this.finishActiveTransition();
      return this.reviews.replayActivation(evidence, current);
    }
    if (!this.supervisor.canSwitchFrom(current.activeCommit)) {
      throw new Error('Runtime handoff in progress. Retry the registered proposal after the active slot is ready.');
    }
    if (evidence.mode !== 'enact') throw new Error('Activation requires enact evidence');
    if (evidence.targetCommit !== undefined && evidence.targetCommit.toLowerCase() !== newCommit.toLowerCase()) {
      throw new Error('Activation target does not match candidate commit');
    }
    const registered = this.readProposalRegistry()[evidence.proposalId];
    if (registered && registered.candidateCommit.toLowerCase() !== newCommit.toLowerCase()) {
      throw new Error('Activation does not match registered proposal candidate');
    }

    if (!registered) throw new Error('Activation requires a matching registered proposal candidate');
    if (registered.baseCommit !== current.activeCommit) {
      const detail = 'The base changed after review. A new proposal and approval are required.';
      return {
        ok: false, state: current, rolledBack: false, staleConflict: true, error: detail,
        verdict: { approved: false, tier: 'ordinary', reason: detail, changedFiles: [],
          tally: { approve: 0, reject: 0, voterIds: [] }, requiresPostVetoWindowMs: 0,
          checks: [{ name: 'reviewed_base', passed: false, detail }] },
      };
    }
    const reviewed = this.reviews.requireApproval(newCommit, evidence, evidence.evaluatedAtMs);
    if (reviewed.binding.baseCommit !== current.activeCommit) throw new Error('Review base mismatch');
    const effectiveCommit = newCommit;
    const safeEvidence: GateEvidence = {
      ...evidence,
      proposedAtMs: Math.max(registered.firstSeenAtMs, reviewed.reviewedAtMs),
      testsPassed: reviewed.testPassed, testSummary: reviewed.testSummary,
      courtApproved: reviewed.courtApproved, courtNotes: reviewed.courtNotes,
      socialBallot: reviewed.summary,
      signedActions: evidence.signedActions.filter(action => Number.isSafeInteger(action.timestampMs) &&
        action.timestampMs >= reviewed.reviewedAtMs && action.timestampMs <= evidence.evaluatedAtMs),
    };

    const verdict = runIsolatedConstitutionalGate({
      request: { repoDir: this.repoDir, oldCommit: current.activeCommit, newCommit: effectiveCommit, evidence: safeEvidence, earlyApplicationBase: current.activeCommit },
      signingKey: this.signingKey,
    });
    if (!verdict.approved) {
      return { ok: false, verdict, state: current, rolledBack: false, error: verdict.reason };
    }

    const nextSlot = this.pickSafeNextSlot(current.activeSlot);
    const nextDir = materializeSlotCommit(this.repoDir, this.runtimeRootDir, nextSlot, this.slotDir(nextSlot), effectiveCommit);
    const health = this.checkBootHealth(nextDir);
    if (!health.ok) {
      rmSync(nextDir, { recursive: true, force: true });
      const updated: WatchdogSlotState = {
        ...current,
        lastRollbackReason: `Slot boot health check failed for ${effectiveCommit}: ${health.detail}`,
      };
      this.writeState(updated);
      return { ok: false, verdict, state: updated, rolledBack: true, error: updated.lastRollbackReason ?? 'Boot health check failed' };
    }

    const now = evidence.evaluatedAtMs;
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
      enactmentHistory: appendEnactment(current, {
        kind: 'enact', effectiveAtMs: now, commit: effectiveCommit, previousCommit: current.activeCommit,
        version: nextVersion, reasonType: verdict.tier, reason: verdict.reason,
        proposalId: evidence.proposalId,
        ...(evidence.reviewId ? { reviewId: evidence.reviewId } : {}),
        ...(evidence.reviewRevision !== undefined ? { reviewRevision: evidence.reviewRevision } : {}),
        ...(evidence.reviewScoreDigest ? { reviewScoreDigest: evidence.reviewScoreDigest } : {}),
      }),
      activeProposalId: evidence.proposalId,
      ...(affectsWorker(verdict.changedFiles) ? { workerDeployment: { commit: effectiveCommit,
        status: this.autoDeployWorker ? 'pending' as const : 'manual' as const } } : {}),
      postVetoDeadlineMs: verdict.requiresPostVetoWindowMs > 0 ? now + verdict.requiresPostVetoWindowMs : null,
      lastRollbackReason: null,
      pendingMirrorSync: null,
    };
    const tagLines = [
      `${nextVersion}: ${evidence.title || evidence.proposalId}`,
      '',
      `Tier: ${verdict.tier}`,
      `Proposal: ${evidence.proposalId}`,
      `Commit: ${current.activeCommit.slice(0, 7)} -> ${effectiveCommit.slice(0, 7)}`,
      `Observer Tally: approve=${verdict.tally.approve}, reject=${verdict.tally.reject}`,
      ...(evidence.socialBallot
        ? [`Citizen Ballot: approval=${evidence.socialBallot.approvalRatePct}% (members=${evidence.socialBallot.evaluatedCitizens})`]
        : []),
      ...(evidence.summary ? ['', evidence.summary.slice(0, 600)] : []),
      ...(verdict.changedFiles.length > 0 ? ['', `Files: ${verdict.changedFiles.slice(0, 20).join(', ')}`] : []),
    ];
    const mirror = { commit: effectiveCommit, version: nextVersion, tagMessage: tagLines.join('\n') };
    const committed = this.publicMirrorRemote ? { ...nextState, pendingMirrorSync: { ...mirror, attempts: 0 } } : nextState;
    this.reviews.stageActivation(evidence, { ok: true, verdict, state: committed, rolledBack: false, version: nextVersion });
    this.writeState(committed);
    this.finishActiveTransition();
    const mirrorRes = this.pushMirrorOrQueue(committed, mirror);
    const workerRes = this.resumeWorkerDeployment() ?? { deployed: false, error: undefined };
    const outcome: SlotActivationResult = {
      ok: true,
      verdict,
      state: this.readState() ?? mirrorRes.state,
      rolledBack: false,
      version: nextVersion,
      mirrorPushed: mirrorRes.pushed,
      workerDeployed: workerRes.deployed,
      ...(workerRes.error ? { workerDeployError: workerRes.error } : {}),
    };
    this.reviews.rememberActivation(outcome);
    return outcome;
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
    const period = this.reviews.postVetoWindow(evidence.proposalId, evidence.guildId, targetCommit);
    if (period) {
      evidence = { ...evidence, postVetoDeadlineMs: period.end,
        signedActions: evidence.signedActions.filter(action => Number.isSafeInteger(action.timestampMs) &&
          action.timestampMs >= period.start && (action.kind !== 'observer_rollback' || !period.earlyTier || action.timestampMs >= period.enactedAt)) };
    } else if (current.activeProposalId !== evidence.proposalId || targetCommit !== current.activeCommit || !current.postVetoDeadlineMs) {
      throw new Error('Unregistered post-veto target');
    } else {
      evidence = { ...evidence, postVetoDeadlineMs: current.postVetoDeadlineMs };
    }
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
        earlyTier: period?.earlyTier,
        oldCommit: period?.earlyTier ? period.base : current.activeCommit,
        newCommit: targetPrev ?? current.activeCommit,
        evidence: { ...evidence, mode: 'post_veto_check' },
      },
      signingKey: this.signingKey,
    });
    if (!verdict.approved && !verdict.rollbackTriggered) throw new Error("Could not verify veto result");
    if (!verdict.rollbackTriggered) return { rolledBack: false, verdict, state: current };

    if (isLatestCommit && targetPrev) {
      const rolledState = this.forceRollback(verdict.reason, undefined, {
        kind: 'post_veto_rollback', effectiveAtMs: evidence.evaluatedAtMs,
        proposalId: evidence.proposalId,
      });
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
          const nextVersion = bumpSemVer(current.activeVersion ?? detectLatestSemVerTag(this.repoDir) ?? 'v1.0.0', 'revert');
          const nextState: WatchdogSlotState = {
            activeSlot: nextSlot,
            activeCommit: rev.revertCommit,
            activeVersion: nextVersion,
            previousCommit: current.activeCommit,
            commitHistory: [current.activeCommit, ...(current.commitHistory ?? [])].slice(0, 20),
            enactedAtMs: Date.now(),
            enactmentHistory: appendEnactment(current, {
              kind: 'partial_revert', effectiveAtMs: evidence.evaluatedAtMs,
              commit: rev.revertCommit, previousCommit: current.activeCommit,
              version: nextVersion, reasonType: 'post_veto', reason: verdict.reason,
              proposalId: evidence.proposalId, targetCommit,
              ...(enactmentRecordForCommit(current, targetCommit, evidence.proposalId)?.reviewId
                ? { reviewId: enactmentRecordForCommit(current, targetCommit, evidence.proposalId)!.reviewId } : {}),
              ...(enactmentRecordForCommit(current, targetCommit, evidence.proposalId)?.reviewRevision !== undefined
                ? { reviewRevision: enactmentRecordForCommit(current, targetCommit, evidence.proposalId)!.reviewRevision } : {}),
            }),
            activeProposalId: null,
            postVetoDeadlineMs: null,
            lastRollbackReason: verdict.reason,
            pendingMirrorSync: null,
          };
          this.writeState(nextState);
          this.finishActiveTransition();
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

  forceRollback(reason: string, startupRollback?: WatchdogSlotState['startupRollback'], event?: {
    readonly kind: 'post_veto_rollback' | 'crash_rollback';
    readonly effectiveAtMs: number;
    readonly proposalId?: string;
  }): WatchdogSlotState {
    const current = this.readState();
    const targetPrev = current?.previousCommit ?? current?.commitHistory?.[0] ?? null;
    if (!current || !targetPrev) throw new Error('Cannot roll back: no previousCommit recorded');
    const prevSlot = this.inactiveSlot(current.activeSlot);
    materializeSlotCommit(this.repoDir, this.runtimeRootDir, prevSlot, this.slotDir(prevSlot), targetPrev);
    const remainingHistory = (current.commitHistory ?? []).filter((sha) => sha !== targetPrev && sha !== current.activeCommit);
    const nextVersion = bumpSemVer(current.activeVersion ?? detectLatestSemVerTag(this.repoDir) ?? 'v1.0.0', 'rollback');
    const targetRecord = enactmentRecordForCommit(current, current.activeCommit, event?.proposalId ?? current.activeProposalId ?? undefined);
    const rollbackAtMs = Date.now();
    const nextState: WatchdogSlotState = {
      activeSlot: prevSlot,
      activeCommit: targetPrev,
      activeVersion: nextVersion,
      previousCommit: remainingHistory[0] ?? null,
      commitHistory: remainingHistory,
      enactedAtMs: rollbackAtMs,
      enactmentHistory: appendEnactment(current, {
        kind: event?.kind ?? 'manual_rollback', effectiveAtMs: event?.effectiveAtMs ?? rollbackAtMs,
        commit: targetPrev, previousCommit: current.activeCommit,
        version: nextVersion, reasonType: event?.kind === 'post_veto_rollback' ? 'post_veto'
          : event?.kind === 'crash_rollback' ? 'crash' : 'manual', reason,
        targetCommit: current.activeCommit,
        ...(event?.proposalId ?? current.activeProposalId ? { proposalId: (event?.proposalId ?? current.activeProposalId)! } : {}),
        ...(targetRecord?.reviewId ? { reviewId: targetRecord.reviewId } : {}),
        ...(targetRecord?.reviewRevision !== undefined ? { reviewRevision: targetRecord.reviewRevision } : {}),
        ...(targetRecord?.reviewScoreDigest ? { reviewScoreDigest: targetRecord.reviewScoreDigest } : {}),
      }, rollbackAtMs),
      activeProposalId: null,
      postVetoDeadlineMs: null,
      lastRollbackReason: reason,
      ...(startupRollback ? { startupRollback } : {}),
      pendingMirrorSync: null,
    };
    this.writeState(nextState);
    this.finishActiveTransition();
    return nextState;
  }

  private handleStartupCrashRollback(crashedState: WatchdogSlotState, reason: string): WatchdogSlotState {
    const crashedCommit = crashedState.activeCommit;
    const rolled = this.forceRollback(reason, crashedState.activeProposalId
      ? { proposalId: crashedState.activeProposalId, commit: crashedCommit } : undefined, {
      kind: 'crash_rollback', effectiveAtMs: Date.now(),
      ...(crashedState.activeProposalId ? { proposalId: crashedState.activeProposalId } : {}),
    });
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
}
