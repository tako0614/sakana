import { execFileSync } from 'node:child_process';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { INITIAL_CONSTITUTION, type ConstitutionalPolicy } from './charter.js';
import { verifyConstitutionalClosure } from './closure.js';
import { scanUnifiedDiffForSecurity } from './security-scan.js';
import type {
  AmendmentTier,
  ConstitutionalGateCheck,
  ConstitutionalGateRequest,
  ConstitutionalGateVerdict,
  ConstitutionalHumanAction,
  ObserverTally,
} from './types.js';

export { verifyConstitutionalClosure } from './closure.js';
export { scanUnifiedDiffForSecurity, type PatchSecurityFinding, type PatchSecurityScanResult } from './security-scan.js';

/**
 * Isolated Constitutional Amendment Gatekeeper (`constitution/amendment.ts`).
 *
 * CRITICAL INVARIANTS:
 * - ZERO external npm dependencies (Node built-ins + sibling constitution files ONLY).
 * - Runs inside an isolated temp directory containing ONLY H_old's `constitution/`.
 * - Neither H_new nor any file in `laws/` is ever executed by this gatekeeper.
 */

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(rec[key])}`).join(',')}}`;
}

export function verifyPhysicalSignature(action: ConstitutionalHumanAction, signingKey: string): boolean {
  if (!signingKey || !action || typeof action.signature !== 'string' || !/^[0-9a-f]{64}$/.test(action.signature)) {
    return false;
  }
  const preimage = canonicalJson({
    actionId: action.actionId,
    kind: action.kind,
    guildId: action.guildId,
    actorUserId: action.actorUserId,
    actorRoleIds: [...action.actorRoleIds].sort(),
    targetId: action.targetId,
    source: action.source,
    timestampMs: action.timestampMs,
    data: action.data,
  });
  const expectedHex = createHmac('sha256', signingKey).update(preimage).digest('hex');
  const actual = Buffer.from(action.signature, 'hex');
  const expected = Buffer.from(expectedHex, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function runGit(repoDir: string, args: readonly string[]): string {
  return execFileSync('git', args, {
    cwd: repoDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
  }).trim();
}

const RESTRICTED_DIFF_PATTERN =
  /^\+(?!\+\+).*(?:\bfileViolationCase\b|\bfileCase\b|\bapplySanction\b|\.(?:timeout|ban|kick)\s*\(|\broles\.(?:add|remove|set)\s*\(|\bchannels\.(?:create|delete)\s*\(|['"]discord\.moderate['"]|['"]discord\.roles['"]|['"]discord\.channels['"])/m;

export function classifyAmendmentTier(
  changedFiles: readonly string[],
  policy: ConstitutionalPolicy = INITIAL_CONSTITUTION,
  diffText?: string,
): AmendmentTier {
  if (changedFiles.length === 0) return 'ordinary';

  for (const file of changedFiles) {
    for (const prefix of policy.forbiddenPatchPrefixes) {
      if (file === prefix || file.startsWith(prefix)) return 'forbidden';
    }
  }

  for (const file of changedFiles) {
    for (const protectedPath of policy.constitutionalProtectedPaths) {
      if (protectedPath.endsWith('/') ? file.startsWith(protectedPath) : file === protectedPath) {
        return 'constitutional';
      }
    }
  }

  for (const file of changedFiles) {
    if (
      file.startsWith('laws/police/') ||
      file.startsWith('laws/democracy/') ||
      file.startsWith('laws/governance/') ||
      file.startsWith('worker/') ||
      file.endsWith('/api.ts') ||
      file === 'laws/api.ts' ||
      file === 'laws/society/vex-bot/agent/boundary.ts' ||
      file === 'laws/society/vex-bot/agent/urlguard.ts' ||
      file === 'laws/society/vex-bot/agent/netguard.ts' ||
      file === 'laws/society/archive/lib/permissions.ts'
    ) {
      return 'restricted';
    }
  }

  if (diffText && RESTRICTED_DIFF_PATTERN.test(diffText)) return 'restricted';
  return 'ordinary';
}

export function verifyPatchSecurityGate(repoDir: string, oldCommit: string, newCommit: string): ConstitutionalGateCheck {
  let diff = '';
  try {
    diff = runGit(repoDir, ['diff', '--unified=0', `${oldCommit}..${newCommit}`]);
  } catch (error) {
    return {
      name: 'patch_security_scan',
      passed: false,
      detail: `Failed to diff commits for security scan: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const res = scanUnifiedDiffForSecurity(diff);
  if (!res.ok) {
    return {
      name: 'patch_security_scan',
      passed: false,
      detail: `Static security violations blocked: ${res.findings.slice(0, 5).map((f) => `${f.file} [${f.ruleId}]`).join(', ')}`,
    };
  }
  return {
    name: 'patch_security_scan',
    passed: true,
    detail: 'Static security scan passed (zero forbidden primitives, secret refs, or Trojan Source chars)',
  };
}

/**
 * Tallies verified physically signed Observer votes for a given proposal.
 * - Each Observer's latest signed action wins (allowing vote changes during the window).
 * - Unverified signatures or actors lacking `observerRoleId` (when configured) are ignored.
 */
export function tallyVerifiedObserverVotes(
  actions: readonly ConstitutionalHumanAction[],
  options: {
    readonly guildId: string;
    readonly proposalId: string;
    readonly observerRoleId: string | null;
    readonly signingKey: string;
    readonly maxTimestampMs?: number | null;
  },
): ObserverTally {
  const latestByUser = new Map<string, { choice: 'approve' | 'reject'; timestampMs: number }>();

  for (const action of actions) {
    if (action.guildId !== options.guildId || action.targetId !== options.proposalId) continue;
    if (
      action.kind !== 'observer_vote_approve' &&
      action.kind !== 'observer_vote_reject' &&
      action.kind !== 'observer_rollback'
    ) {
      continue;
    }
    if (typeof options.maxTimestampMs === 'number' && Number.isFinite(options.maxTimestampMs) && action.timestampMs > options.maxTimestampMs) {
      continue;
    }
    if (!verifyPhysicalSignature(action, options.signingKey)) continue;
    if (options.observerRoleId && !action.actorRoleIds.includes(options.observerRoleId)) continue;

    const choice: 'approve' | 'reject' = action.kind === 'observer_vote_approve' ? 'approve' : 'reject';
    const prev = latestByUser.get(action.actorUserId);
    if (!prev || action.timestampMs >= prev.timestampMs) {
      latestByUser.set(action.actorUserId, { choice, timestampMs: action.timestampMs });
    }
  }

  let approve = 0;
  let reject = 0;
  const voterIds: string[] = [];
  for (const [userId, vote] of latestByUser.entries()) {
    voterIds.push(userId);
    if (vote.choice === 'approve') approve += 1;
    else reject += 1;
  }
  return { approve, reject, voterIds: voterIds.sort() };
}

export function evaluateGateRequest(
  request: ConstitutionalGateRequest,
  signingKey: string,
  policy: ConstitutionalPolicy = INITIAL_CONSTITUTION,
): ConstitutionalGateVerdict {
  const { evidence } = request;
  const checks: ConstitutionalGateCheck[] = [];

  const maxVoteTs =
    evidence.mode === 'post_veto_check' &&
    typeof evidence.postVetoDeadlineMs === 'number' &&
    Number.isFinite(evidence.postVetoDeadlineMs) &&
    evidence.postVetoDeadlineMs > 0
      ? evidence.postVetoDeadlineMs
      : null;

  const tally = tallyVerifiedObserverVotes(evidence.signedActions, {
    guildId: evidence.guildId,
    proposalId: evidence.proposalId,
    observerRoleId: evidence.observerRoleId,
    signingKey,
    maxTimestampMs: maxVoteTs,
  });

  if (evidence.mode === 'post_veto_check') {
    const rollbackTriggered = tally.reject > tally.approve;
    checks.push({
      name: 'observer_post_veto_majority',
      passed: !rollbackTriggered,
      detail: `approve=${tally.approve}, reject=${tally.reject} (${rollbackTriggered ? 'majority rejected -> rollback' : 'stands enacted'})`,
    });
    return {
      approved: !rollbackTriggered,
      tier: 'ordinary',
      reason: rollbackTriggered
        ? `Observer post-veto majority rejected (${tally.reject} reject vs ${tally.approve} approve)`
        : `Post-veto check passed (${tally.approve} approve vs ${tally.reject} reject)`,
      changedFiles: [],
      tally,
      checks,
      requiresPostVetoWindowMs: 0,
      rollbackTriggered,
    };
  }

  let isLinearAncestor = false;
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', request.oldCommit, request.newCommit], {
      cwd: request.repoDir,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    isLinearAncestor = true;
  } catch {
    isLinearAncestor = false;
  }
  checks.push({
    name: 'linear_history',
    passed: isLinearAncestor,
    detail: isLinearAncestor
      ? `oldCommit ${request.oldCommit.slice(0, 7)} is a direct ancestor of ${request.newCommit.slice(0, 7)}`
      : `Stale commit: activeCommit ${request.oldCommit.slice(0, 7)} is NOT an ancestor of ${request.newCommit.slice(0, 7)}; clean rebase required`,
  });
  if (!isLinearAncestor) {
    return {
      approved: false,
      tier: 'ordinary',
      reason: `Stale candidate commit (${request.newCommit.slice(0, 7)}): activeCommit ${request.oldCommit.slice(0, 7)} is not an ancestor; rebase required`,
      changedFiles: [],
      tally,
      checks,
      requiresPostVetoWindowMs: 0,
    };
  }

  let changedFiles: string[] = [];
  try {
    const diffOut = runGit(request.repoDir, ['diff', '--name-only', `${request.oldCommit}..${request.newCommit}`]);
    changedFiles = diffOut.split('\n').map((s) => s.trim()).filter(Boolean);
  } catch (error) {
    return {
      approved: false,
      tier: 'forbidden',
      reason: `Failed to compute git diff ${request.oldCommit}..${request.newCommit}: ${error instanceof Error ? error.message : String(error)}`,
      changedFiles: [],
      tally,
      checks: [{ name: 'git_diff', passed: false, detail: 'Unable to diff commits' }],
      requiresPostVetoWindowMs: 0,
    };
  }

  if (changedFiles.length === 0) {
    return {
      approved: false,
      tier: 'ordinary',
      reason: 'Empty diff between oldCommit and newCommit',
      changedFiles: [],
      tally,
      checks: [{ name: 'non_empty_diff', passed: false, detail: 'No files changed' }],
      requiresPostVetoWindowMs: 0,
    };
  }

  let fullDiffText = '';
  try {
    fullDiffText = runGit(request.repoDir, ['diff', '--unified=0', `${request.oldCommit}..${request.newCommit}`]);
  } catch {
    fullDiffText = '';
  }

  const tier = classifyAmendmentTier(changedFiles, policy, fullDiffText);
  const reject = (reason: string): ConstitutionalGateVerdict => ({
    approved: false,
    tier,
    reason,
    changedFiles,
    tally,
    checks,
    requiresPostVetoWindowMs: 0,
  });

  if (tier === 'forbidden') {
    const forbiddenHits = changedFiles.filter((f) => policy.forbiddenPatchPrefixes.some((p) => f === p || f.startsWith(p)));
    checks.push({ name: 'host_immutability', passed: false, detail: `AI patches may not modify host paths: ${forbiddenHits.join(', ')}` });
    return reject(`Forbidden modification of host/immutable paths: ${forbiddenHits.join(', ')}`);
  }

  const closureCheck = verifyConstitutionalClosure(request.repoDir, request.newCommit);
  checks.push(closureCheck);
  if (!closureCheck.passed) return reject(closureCheck.detail);

  const securityCheck = verifyPatchSecurityGate(request.repoDir, request.oldCommit, request.newCommit);
  checks.push(securityCheck);
  if (!securityCheck.passed) return reject(securityCheck.detail);

  checks.push({
    name: 'automated_tests',
    passed: evidence.testsPassed,
    detail: evidence.testsPassed ? 'All automated tests passed' : `Tests failed: ${evidence.testSummary.slice(0, 200)}`,
  });
  if (!evidence.testsPassed) return reject('Candidate commit did not pass automated verification tests');

  const timestampsValid =
    typeof evidence.proposedAtMs === 'number' &&
    Number.isFinite(evidence.proposedAtMs) &&
    evidence.proposedAtMs >= 0 &&
    typeof evidence.evaluatedAtMs === 'number' &&
    Number.isFinite(evidence.evaluatedAtMs) &&
    evidence.evaluatedAtMs >= evidence.proposedAtMs;
  checks.push({
    name: 'valid_timestamps',
    passed: timestampsValid,
    detail: timestampsValid
      ? `proposedAtMs=${evidence.proposedAtMs}, evaluatedAtMs=${evidence.evaluatedAtMs}`
      : `Invalid timestamps (proposedAtMs=${String(evidence.proposedAtMs)}, evaluatedAtMs=${String(evidence.evaluatedAtMs)})`,
  });
  if (!timestampsValid) return reject('Invalid or non-finite proposal/evaluation timestamps (fail-closed)');

  const elapsedMs = Math.max(0, evidence.evaluatedAtMs - evidence.proposedAtMs);

  checks.push({
    name: 'court_review',
    passed: evidence.courtApproved,
    detail: evidence.courtApproved ? 'Court approved patch' : `Court rejected: ${evidence.courtNotes.slice(0, 200)}`,
  });
  if (!evidence.courtApproved) return reject(`Court review did not approve patch: ${evidence.courtNotes.slice(0, 200)}`);

  if (evidence.socialBallot && evidence.socialBallot.consistencyChecksPassed === false) {
    checks.push({ name: 'context_democracy_consistency', passed: false, detail: 'Ballot failed consistency/probe check' });
    return reject('Context Democracy ballot failed consistency/probe checks (fail-closed)');
  }

  if (evidence.socialBallot && evidence.socialBallot.totalActiveCitizens > 0) {
    const b = evidence.socialBallot;
    const remaining = Math.max(0, b.totalActiveCitizens - b.evaluatedCitizens);
    const worstCaseGuaranteedPass = Boolean(b.earlyStopped) && b.weightedMargin - 50 * remaining > 0;
    const completeOk = b.evaluatedCitizens >= b.totalActiveCitizens || worstCaseGuaranteedPass;
    checks.push({
      name: 'context_democracy_completeness',
      passed: completeOk,
      detail: `evaluated=${b.evaluatedCitizens}/${b.totalActiveCitizens}${b.earlyStopped ? ' (early_stop)' : ''}`,
    });
    if (!completeOk) return reject(`Incomplete citizen ballot tally (${b.evaluatedCitizens}/${b.totalActiveCitizens} evaluated without mathematical lock)`);

    const approvedOk = b.relevantWeight > 0 && b.weightedMargin > 0 && b.approvalRatePct > 50;
    checks.push({
      name: 'context_democracy_mandate',
      passed: approvedOk,
      detail: `approval=${b.approvalRatePct}% (support=${b.supportCount}, oppose=${b.opposeCount}, abstain=${b.abstainCount}, margin=${b.weightedMargin})`,
    });
    if (!approvedOk) return reject(`Context Democracy ballot rejected patch (approval=${b.approvalRatePct}% <= 50% against Status Quo)`);
  }

  if (tier === 'constitutional') {
    const windowOk = elapsedMs >= policy.constitutionalApprovalWindowMs;
    const majorityApproved = tally.approve > tally.reject;
    checks.push(
      { name: 'constitutional_window', passed: windowOk, detail: `elapsed=${elapsedMs}ms, required=${policy.constitutionalApprovalWindowMs}ms` },
      { name: 'constitutional_observer_approval', passed: majorityApproved, detail: `approve=${tally.approve}, reject=${tally.reject} (explicit approve > reject required)` },
    );
    if (!windowOk) return reject(`Constitutional amendment voting window has not elapsed (${elapsedMs}ms < ${policy.constitutionalApprovalWindowMs}ms)`);
    if (!majorityApproved) return reject(`Constitutional amendment requires explicit Observer majority approval (approve=${tally.approve}, reject=${tally.reject})`);
    return {
      approved: true,
      tier,
      reason: `Constitutional amendment approved by Citizen Mandate + Observer majority (${tally.approve} approve vs ${tally.reject} reject)`,
      changedFiles,
      tally,
      checks,
      requiresPostVetoWindowMs: 0,
    };
  }

  if (tier === 'restricted') {
    const vetoed = tally.reject > tally.approve;
    const windowOk = elapsedMs >= policy.restrictedPreVetoWindowMs;
    checks.push(
      { name: 'restricted_pre_veto_window', passed: windowOk, detail: `elapsed=${elapsedMs}ms, required=${policy.restrictedPreVetoWindowMs}ms` },
      { name: 'observer_veto_majority', passed: !vetoed, detail: `approve=${tally.approve}, reject=${tally.reject} (0 votes passes)` },
    );
    if (!windowOk) return reject(`Restricted patch pre-veto window still open (${elapsedMs}ms < ${policy.restrictedPreVetoWindowMs}ms)`);
    if (vetoed) return reject(`Restricted patch vetoed by Observer majority (${tally.reject} reject vs ${tally.approve} approve)`);
    return {
      approved: true,
      tier,
      reason: `Restricted patch passed pre-veto window (${tally.approve} approve vs ${tally.reject} reject)`,
      changedFiles,
      tally,
      checks,
      requiresPostVetoWindowMs: 0,
    };
  }

  const preRejected = tally.reject > tally.approve;
  checks.push({ name: 'observer_pre_check', passed: !preRejected, detail: `approve=${tally.approve}, reject=${tally.reject}` });
  if (preRejected) return reject(`Ordinary patch rejected by Observer majority (${tally.reject} reject vs ${tally.approve} approve)`);
  return {
    approved: true,
    tier,
    reason: 'Ordinary patch approved for immediate enactment with post-veto rollback window',
    changedFiles,
    tally,
    checks,
    requiresPostVetoWindowMs: policy.ordinaryPostVetoWindowMs,
  };
}

const isDirectMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isDirectMain) {
  const gateIdx = process.argv.indexOf('--gate');
  if (gateIdx >= 0 && process.argv[gateIdx + 1]) {
    const reqPath = process.argv[gateIdx + 1]!;
    const req = JSON.parse(readFileSync(reqPath, 'utf8')) as ConstitutionalGateRequest;
    const signingKey = process.env.POLITY_SIGNING_KEY ?? '';
    const verdict = evaluateGateRequest(req, signingKey, INITIAL_CONSTITUTION);
    process.stdout.write(`${JSON.stringify(verdict)}\n`);
    process.exit(0);
  }
}
