import { checkMandateScope } from './mandate-scope.js';
import { stabilityDecision } from './stability.js';
import { meanApprovalPct } from './approval.js';
import { isProposalPath } from './source-scope.js';
import { execFileSync } from 'node:child_process';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { canonicalJson } from './audit.js';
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
  const output = execFileSync('git', args, {
    cwd: repoDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
  });
  return args.includes('-z') ? output : output.trim();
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
    if (!isProposalPath(file)) return 'forbidden';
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
      file.startsWith('laws/conduct/') ||
      file.startsWith('laws/democracy/') ||
      file.startsWith('laws/governance/') ||
      file.startsWith('worker/') ||
      file.endsWith('/api.ts') ||
      file === 'laws/api.ts'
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
    diff = runGit(repoDir, ['diff', '--no-renames', '--unified=0', `${oldCommit}..${newCommit}`]);
  } catch (error) {
    return {
      name: 'patch_security_scan',
      passed: false,
      detail: `Failed to diff commits for security scan: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (/^(?:new file mode|new mode) (?:120000|160000)$/m.test(diff) || /^Binary files .* differ$/m.test(diff)) {
    return { name: 'patch_security_scan', passed: false, detail: 'Only regular text source changes are allowed' };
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
 * - Unverified signatures or votes without a verified Observer role are ignored.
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
    if (typeof action.actorUserId !== 'string' || !action.actorUserId.trim() || !Number.isSafeInteger(action.timestampMs)) continue;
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
    if (!options.observerRoleId?.trim() || !action.actorRoleIds.includes(options.observerRoleId)) continue;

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
      ? request.earlyTier ? Math.min(evidence.evaluatedAtMs, evidence.postVetoDeadlineMs) : evidence.postVetoDeadlineMs
      : null;

  let tally = tallyVerifiedObserverVotes(evidence.signedActions, {
    guildId: evidence.guildId,
    proposalId: evidence.proposalId,
    observerRoleId: evidence.observerRoleId,
    signingKey,
    maxTimestampMs: maxVoteTs,
  });

  if (evidence.mode === 'post_veto_check') {
    const expiredTie = request.earlyTier === 'constitutional' &&
      evidence.evaluatedAtMs >= (evidence.postVetoDeadlineMs ?? Infinity) && tally.approve === tally.reject;
    const rollbackTriggered = tally.reject > tally.approve || expiredTie;
    checks.push({
      name: 'observer_post_veto_majority',
      passed: !rollbackTriggered,
      detail: `approve=${tally.approve}, reject=${tally.reject} (${rollbackTriggered ? 'rollback' : 'stands enacted'})`,
    });
    return {
      approved: !rollbackTriggered,
      tier: request.earlyTier ?? 'ordinary',
      reason: expiredTie ? '憲法改正は期限までに賛成多数が得られなかったため、先行適用を取り消します。' : rollbackTriggered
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
      : `Stale commit: activeCommit ${request.oldCommit.slice(0, 7)} is NOT an ancestor of ${request.newCommit.slice(0, 7)}; fresh review required`,
  });
  if (!isLinearAncestor) {
    return {
      approved: false,
      tier: 'ordinary',
      reason: `Stale candidate commit (${request.newCommit.slice(0, 7)}): activeCommit ${request.oldCommit.slice(0, 7)} is not an ancestor; new proposal required`,
      changedFiles: [],
      tally,
      checks,
      requiresPostVetoWindowMs: 0,
    };
  }

  let changedFiles: string[] = [];
  try {
    const diffOut = runGit(request.repoDir, ['diff', '--name-only', '--no-renames', '-z', `${request.oldCommit}..${request.newCommit}`]);
    changedFiles = diffOut.split('\0').filter(Boolean);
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
    fullDiffText = runGit(request.repoDir, ['diff', '--no-renames', '--unified=0', `${request.oldCommit}..${request.newCommit}`]);
  } catch {
    fullDiffText = '';
  }

  const classified = classifyAmendmentTier(changedFiles, policy, fullDiffText);
  const scope = classified === 'forbidden' ? null : checkMandateScope(request.repoDir, request.oldCommit, request.newCommit, changedFiles);
  const tier = scope?.protected ? 'constitutional' : classified;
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
    const forbiddenHits = changedFiles.filter((f) => !isProposalPath(f) || policy.forbiddenPatchPrefixes.some((p) => f === p || f.startsWith(p)));
    checks.push({ name: 'source_scope', passed: false, detail: `Not amendment source: ${forbiddenHits.join(', ')}` });
    return reject(`Forbidden modification of protected paths: ${forbiddenHits.join(', ')}`);
  }

  if (scope?.invalid) return reject('Cannot resolve current evaluation dependencies: ' + scope.invalid);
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
  const preWindowMs = tier === 'constitutional' ? policy.constitutionalApprovalWindowMs :
    tier === 'restricted' ? policy.restrictedPreVetoWindowMs : 0;
  if (preWindowMs > 0) {
    tally = tallyVerifiedObserverVotes(evidence.signedActions.filter(action =>
      Number.isSafeInteger(action.timestampMs) && action.timestampMs >= evidence.proposedAtMs &&
      action.kind !== 'observer_rollback'), {
      guildId: evidence.guildId, proposalId: evidence.proposalId, observerRoleId: evidence.observerRoleId,
      signingKey, maxTimestampMs: Math.min(evidence.evaluatedAtMs, evidence.proposedAtMs + preWindowMs),
    });
  }

  checks.push({
    name: 'court_review',
    passed: evidence.courtApproved,
    detail: evidence.courtApproved ? 'Court approved patch' : `Court rejected: ${evidence.courtNotes.slice(0, 200)}`,
  });
  if (!evidence.courtApproved) return reject(`Court review did not approve patch: ${evidence.courtNotes.slice(0, 200)}`);

  {
    const ballot = evidence.socialBallot;
    const present = !!ballot && Number.isSafeInteger(ballot.totalActiveCitizens) && ballot.totalActiveCitizens > 0 &&
      Number.isSafeInteger(ballot.evaluatedCitizens) && ballot.evaluatedCitizens > 0 &&
      ballot.evaluatedCitizens <= ballot.totalActiveCitizens && ballot.approvalRatePct <= 100 &&
      [ballot.approvalRatePct, ballot.weightedMargin].every(Number.isFinite);
    checks.push({ name: 'citizen_ballot_present', passed: present, detail: 'All amendments require a populated citizen ballot' });
    if (!present) return reject('A citizen ballot is required for every amendment');
  }

  if (evidence.socialBallot && evidence.socialBallot.consistencyChecksPassed !== true) {
    checks.push({ name: 'context_democracy_consistency', passed: false, detail: 'Ballot failed consistency/probe check' });
    return reject('Context Democracy ballot failed consistency/probe checks (fail-closed)');
  }

  if (evidence.socialBallot && evidence.socialBallot.totalActiveCitizens > 0) {
    const b = evidence.socialBallot;
    const completeOk = b.evaluatedCitizens === b.totalActiveCitizens;
    checks.push({
      name: 'context_democracy_completeness',
      passed: completeOk,
      detail: `evaluated=${b.evaluatedCitizens}/${b.totalActiveCitizens}`,
    });
    if (!completeOk) return reject(`Incomplete citizen ballot tally (${b.evaluatedCitizens}/${b.totalActiveCitizens} evaluated)`);

    if (b.approvalRatePct !== meanApprovalPct(b.weightedMargin, b.totalActiveCitizens)) {
      return reject('Context Democracy ballot failed consistency check: incorrect mean');
    }
    if (b.stability && policy.stabilityMode === 'off') return reject('Unexpected stability evidence for the active law');
    if (policy.stabilityMode !== 'off') {
      const paired = b.stability;
      if (!paired || paired.count !== b.totalActiveCitizens ||
          paired.aTenths !== b.totalActiveCitizens * 500 + Math.round(b.weightedMargin * 10)) {
        return reject('Missing or inconsistent stability evidence');
      }
      try {
        const decision = stabilityDecision(paired, policy.stabilityMode);
        checks.push({ name: 'mandate_stability', passed: decision === 'pass', detail: decision });
        if (decision === 'hold') return reject('Mandate held for deliberation');
        if (decision === 'reject') return reject('Context Democracy ballot rejected patch');
      } catch { return reject('Invalid stability evidence'); }
    }
    const approvedOk = b.approvalRatePct > 50 && b.weightedMargin > 0;
    checks.push({
      name: 'context_democracy_mandate',
      passed: approvedOk,
      detail: `mean=${b.approvalRatePct}% (members=${b.totalActiveCitizens})`,
    });
    if (!approvedOk) return reject(`Context Democracy ballot rejected patch (approval=${b.approvalRatePct}% <= 50%)`);
  }

  // Early application shortens only the wait to run the reviewed code.
  // The original absolute deadline and votes survive the slot switch.
  if (request.earlyApplication === true && evidence.reviewId &&
      (tier === 'restricted' || tier === 'constitutional') && elapsedMs < preWindowMs &&
      tally.approve >= 2 && tally.approve > tally.reject) {
    checks.push({ name: 'early_observer_majority', passed: true, detail: 'Two distinct approvals and a current majority' });
    return { approved: true, tier, reason: 'Observer 2人以上の賛成多数で先行適用しました。当初の締切まで投票を変更できます。',
      changedFiles, tally, checks, requiresPostVetoWindowMs: preWindowMs - elapsedMs };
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
