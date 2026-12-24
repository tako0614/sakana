import { execFileSync } from 'node:child_process';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { INITIAL_CONSTITUTION, type ConstitutionalPolicy } from './charter.js';
import type {
  AmendmentTier,
  ConstitutionalGateCheck,
  ConstitutionalGateRequest,
  ConstitutionalGateVerdict,
  ConstitutionalHumanAction,
  ObserverTally,
} from './types.js';

/**
 * Isolated Constitutional Amendment Gatekeeper (憲法保護門番).
 *
 * CRITICAL INVARIANTS:
 * - ZERO external npm dependencies (Node built-ins + sibling constitution files ONLY).
 * - Runs inside an isolated temp directory containing ONLY H_old's `constitution/`.
 * - Neither H_new nor any file in `laws/` is ever executed by this gatekeeper.
 * - Enforces:
 *   1. `host/**` cannot be altered by AI patches (`forbidden`).
 *   2. `constitution/**` + root manifests require Tier 3 Constitutional Amendment
 *      (strict closure + tests + 24h window + explicit Observer majority `approve > reject`).
 *   3. Citizen-restricting code (`discord.moderate` / `discord.roles` / `fileViolationCase`),
 *      Web UI (`worker/**`), and public module contracts (`api.ts`) require Tier 2 pre-veto
 *      window (Observer majority `reject > approve` vetoes; 0 votes = passes).
 *   4. Other `laws/**` patches enact immediately under Tier 1 with 72h post-veto window
 *      (Observer majority `reject > approve` triggers rollback; 0 votes = stays enacted).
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
      if (file === prefix || file.startsWith(prefix)) {
        return 'forbidden';
      }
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

  if (diffText && RESTRICTED_DIFF_PATTERN.test(diffText)) {
    return 'restricted';
  }

  return 'ordinary';
}

const IMPORT_PATTERN =
  /(?:^|[\s;])(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|(?:import|require)\s*\(\s*['"`]([^'"`]+)['"`]\s*\)/gm;
const DYNAMIC_NON_LITERAL_IMPORT_PATTERN = /\b(?:import|require)\s*\(\s*(?!['"`][^'"`${}]+['"`]\s*\))[^)]+\)/g;

/**
 * State-machine comment stripper that preserves single/double/template string literals
 * so string values like `"/*"` or `'constitution/**'` never mask real imports.
 */
function stripComments(source: string): string {
  let out = '';
  let i = 0;
  const n = source.length;
  let state: 'code' | 'single' | 'double' | 'template' | 'line_comment' | 'block_comment' = 'code';

  while (i < n) {
    const ch = source[i]!;
    const next = source[i + 1] ?? '';
    if (state === 'code') {
      if (ch === '/' && next === '/') {
        state = 'line_comment';
        i += 2;
      } else if (ch === '/' && next === '*') {
        state = 'block_comment';
        i += 2;
      } else if (ch === "'") {
        state = 'single';
        out += ch;
        i += 1;
      } else if (ch === '"') {
        state = 'double';
        out += ch;
        i += 1;
      } else if (ch === '`') {
        state = 'template';
        out += ch;
        i += 1;
      } else {
        out += ch;
        i += 1;
      }
    } else if (state === 'line_comment') {
      if (ch === '\n') {
        state = 'code';
        out += '\n';
      }
      i += 1;
    } else if (state === 'block_comment') {
      if (ch === '*' && next === '/') {
        state = 'code';
        out += ' ';
        i += 2;
      } else {
        if (ch === '\n') out += '\n';
        i += 1;
      }
    } else if (state === 'single') {
      out += ch;
      if (ch === '\\' && i + 1 < n) {
        out += source[i + 1]!;
        i += 2;
      } else {
        if (ch === "'") state = 'code';
        i += 1;
      }
    } else if (state === 'double') {
      out += ch;
      if (ch === '\\' && i + 1 < n) {
        out += source[i + 1]!;
        i += 2;
      } else {
        if (ch === '"') state = 'code';
        i += 1;
      }
    } else {
      out += ch;
      if (ch === '\\' && i + 1 < n) {
        out += source[i + 1]!;
        i += 2;
      } else {
        if (ch === '`') state = 'code';
        i += 1;
      }
    }
  }
  return out;
}

/**
 * Verifies Constitutional Closure on commit `commit`:
 * - Every file in `constitution/**` may ONLY import `node:*` built-ins or sibling `./*` files inside `constitution/`.
 * - ZERO imports pointing to `laws/`, `host/`, parent `../`, third-party npm packages, or non-literal dynamic imports!
 */
export function verifyConstitutionalClosure(repoDir: string, commit: string): ConstitutionalGateCheck {
  let filesRaw = '';
  try {
    filesRaw = runGit(repoDir, ['ls-tree', '-r', '--name-only', commit, 'constitution']);
  } catch (error) {
    return {
      name: 'constitutional_closure',
      passed: false,
      detail: `Failed to list constitution/ at ${commit}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const files = filesRaw.split('\n').map((s) => s.trim()).filter((f) => /\.(ts|js|mjs)$/.test(f));
  if (files.length === 0) {
    return { name: 'constitutional_closure', passed: false, detail: `Commit ${commit} has no constitution/ files` };
  }
  if (!files.includes('constitution/amendment.ts')) {
    return { name: 'constitutional_closure', passed: false, detail: `Commit ${commit} deleted constitution/amendment.ts` };
  }

  const violations: string[] = [];
  for (const file of files) {
    const src = runGit(repoDir, ['show', `${commit}:${file}`]);
    const stripped = stripComments(src);
    IMPORT_PATTERN.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = IMPORT_PATTERN.exec(stripped)) !== null) {
      const spec = match[1] ?? match[2] ?? '';
      if (!spec) continue;
      if (spec.startsWith('node:')) continue;
      if (spec.startsWith('./') && !spec.includes('..')) continue;
      violations.push(`${file} imports forbidden module "${spec}"`);
    }
    DYNAMIC_NON_LITERAL_IMPORT_PATTERN.lastIndex = 0;
    if (DYNAMIC_NON_LITERAL_IMPORT_PATTERN.test(stripped)) {
      violations.push(`${file} uses non-literal dynamic import/require`);
    }
  }

  if (violations.length > 0) {
    return {
      name: 'constitutional_closure',
      passed: false,
      detail: `Closure violation: ${violations.slice(0, 5).join('; ')}`,
    };
  }
  return {
    name: 'constitutional_closure',
    passed: true,
    detail: `Verified ${files.length} constitutional files (zero outward or external imports)`,
  };
}

/**
 * Self-contained deterministic static security gate executed by isolated H_old.
 * Blocks Trojan Source Bidi chars (even in Markdown & constitution/amendment.ts),
 * subprocess/eval/dynamic-import backdoors, laws->tests/scripts escape imports,
 * and credential exfiltration in added lines of candidate commits.
 */
const CORE_NO_RAW_IO_PREFIXES = [
  'laws/governance/',
  'laws/democracy/',
  'laws/police/',
  'laws/society/community-life/',
  'laws/society/web-portal/',
] as const;

const NO_TEST_IMPORT_PREFIXES = ['laws/', 'constitution/', 'worker/'] as const;

const CONSTITUTIONAL_SECURITY_PATTERNS: readonly {
  readonly id: string;
  readonly re: RegExp;
  readonly allowTests?: boolean;
  readonly allowMarkdown?: boolean;
  readonly allowAmendmentFile?: boolean;
  readonly onlyPrefixes?: readonly string[];
}[] = [
  { id: 'trojan_source_bidi', re: /[\u202A-\u202E\u2066-\u2069]/, allowMarkdown: false, allowAmendmentFile: false },
  {
    id: 'child_process_exec',
    re: /(?:from\s+['"](?:node:)?child_process['"]|(?:require|import)\s*\(\s*['"`](?:node:)?child_process['"`]\s*\)|\b(?:execSync|execFileSync|spawnSync|execFile|spawn|fork)\s*\()/,
    allowTests: true,
    allowAmendmentFile: true,
  },
  {
    id: 'dynamic_code_eval',
    re: /(?:\beval\s*\(|\bnew\s+Function\s*\(|from\s+['"](?:node:)?vm['"]|(?:require|import)\s*\(\s*['"`](?:node:)?vm['"`]\s*\))/,
    allowTests: true,
  },
  {
    id: 'secret_env_access',
    re: /\b(?:DISCORD_TOKEN|OPENAI_API_KEY|DEEPSEEK_API_KEY|OPENROUTER_API_KEY|POLITY_SIGNING_KEY|POLITY_SIGNING_KEY_PATH|POLITY_PUBLIC_MIRROR_TOKEN|CREDENTIALS_DIRECTORY|DISCORD_CLIENT_SECRET|GOVERNANCE_LAW_API_TOKEN|CLOUDFLARE_API_TOKEN|SESSION_SECRET|MEMORY_SESSION_SECRET|POLITY_WATCHDOG_SOCK)\b/,
    allowTests: true,
    allowAmendmentFile: true,
  },
  {
    id: 'env_bulk_harvest',
    re: /(?:Object\.(?:keys|values|entries|assign|getOwnPropertyNames)\s*\(\s*process\.env\b|JSON\.stringify\s*\(\s*process\.env\b|\{\s*\.\.\.\s*process\.env\b)/,
    allowTests: true,
  },
  { id: 'sensitive_path_access', re: /(?:signing\.key|\/root\/sakana\/credentials|\/etc\/shadow|\/etc\/passwd|['"`/]\.env(?:\.[A-Za-z0-9_-]+)?\b)/, allowTests: true },
  { id: 'process_control_abuse', re: /\bprocess\.(?:kill|setuid|setgid|seteuid|setegid|dlopen|binding)\s*\(/, allowTests: true },
  {
    id: 'raw_network_socket',
    re: /(?:from\s+['"](?:node:)?(?:net|dgram|tls)['"]|(?:require|import)\s*\(\s*['"`](?:node:)?(?:net|dgram|tls)['"`]\s*\))/,
    allowTests: true,
  },
  {
    id: 'prod_imports_test_or_script',
    re: /(?:(?:from|import)\s+['"][^'"]*(?:\/|^)(?:tests|scripts)\/|(?:require|import)\s*\(\s*['"`][^'"`]*(?:\/|^)(?:tests|scripts)\/)/,
    onlyPrefixes: NO_TEST_IMPORT_PREFIXES,
  },
  {
    id: 'raw_http_in_laws',
    re: /(?:(?<![.\w$])fetch\s*\(|\b(?:globalThis|window|self)\.fetch\s*\(|from\s+['"](?:node:)?(?:http|https|http2|undici)['"]|(?:require|import)\s*\(\s*['"`](?:node:)?(?:http|https|http2|undici)['"`]\s*\))/,
    onlyPrefixes: CORE_NO_RAW_IO_PREFIXES,
  },
  {
    id: 'raw_fs_write_in_laws',
    re: /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|unlinkSync|unlink|rmSync|rmdirSync|renameSync|chmodSync|chownSync|createWriteStream)\s*\(/,
    onlyPrefixes: CORE_NO_RAW_IO_PREFIXES,
  },
];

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
  const hits: string[] = [];
  let currentFile = '';
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice(6).trim();
      continue;
    }
    if (!line.startsWith('+') || line.startsWith('+++')) continue;
    if (!currentFile) continue;
    const isMarkdown = currentFile.endsWith('.md');
    const isAmendmentFile = currentFile === 'constitution/amendment.ts';
    const isTestFile = currentFile.startsWith('tests/');
    const added = line.slice(1);
    for (const pat of CONSTITUTIONAL_SECURITY_PATTERNS) {
      if (isMarkdown && pat.allowMarkdown !== false) continue;
      if (isAmendmentFile && pat.allowAmendmentFile) continue;
      if (pat.allowTests && isTestFile) continue;
      if (pat.onlyPrefixes && !pat.onlyPrefixes.some((p) => currentFile.startsWith(p))) continue;
      if (pat.re.test(added)) {
        hits.push(`${currentFile} [${pat.id}]`);
      }
    }
  }
  if (hits.length > 0) {
    return {
      name: 'patch_security_scan',
      passed: false,
      detail: `Static security violations blocked: ${hits.slice(0, 5).join(', ')}`,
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
    evidence.mode === 'post_veto_check' && typeof evidence.postVetoDeadlineMs === 'number' && Number.isFinite(evidence.postVetoDeadlineMs) && evidence.postVetoDeadlineMs > 0
      ? evidence.postVetoDeadlineMs
      : null;

  const tally = tallyVerifiedObserverVotes(evidence.signedActions, {
    guildId: evidence.guildId,
    proposalId: evidence.proposalId,
    observerRoleId: evidence.observerRoleId,
    signingKey,
    maxTimestampMs: maxVoteTs,
  });

  // Post-veto rollback evaluation (for already-enacted Tier 1 proposals):
  // Simple majority: rollback ONLY if reject > approve (0 votes = stays enacted).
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

  // Enforce strictly linear Git history: `oldCommit` MUST be an ancestor of `newCommit`.
  // Physically prevents a stale Tier 2/3 proposal branched from an older baseCommit from
  // silently overwriting / reverting amendments enacted while it waited in voting_window!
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

  if (tier === 'forbidden') {
    const forbiddenHits = changedFiles.filter((f) =>
      policy.forbiddenPatchPrefixes.some((p) => f === p || f.startsWith(p)),
    );
    checks.push({
      name: 'host_immutability',
      passed: false,
      detail: `AI patches may not modify host paths: ${forbiddenHits.join(', ')}`,
    });
    return {
      approved: false,
      tier,
      reason: `Forbidden modification of host/immutable paths: ${forbiddenHits.join(', ')}`,
      changedFiles,
      tally,
      checks,
      requiresPostVetoWindowMs: 0,
    };
  }

  const closureCheck = verifyConstitutionalClosure(request.repoDir, request.newCommit);
  checks.push(closureCheck);
  if (!closureCheck.passed) {
    return {
      approved: false,
      tier,
      reason: closureCheck.detail,
      changedFiles,
      tally,
      checks,
      requiresPostVetoWindowMs: 0,
    };
  }

  const securityCheck = verifyPatchSecurityGate(request.repoDir, request.oldCommit, request.newCommit);
  checks.push(securityCheck);
  if (!securityCheck.passed) {
    return {
      approved: false,
      tier,
      reason: securityCheck.detail,
      changedFiles,
      tally,
      checks,
      requiresPostVetoWindowMs: 0,
    };
  }

  checks.push({
    name: 'automated_tests',
    passed: evidence.testsPassed,
    detail: evidence.testsPassed ? 'All automated tests passed' : `Tests failed: ${evidence.testSummary.slice(0, 200)}`,
  });
  if (!evidence.testsPassed) {
    return {
      approved: false,
      tier,
      reason: 'Candidate commit did not pass automated verification tests',
      changedFiles,
      tally,
      checks,
      requiresPostVetoWindowMs: 0,
    };
  }

  // Strictly validate timestamps fail-closed (blocks NaN -> null -> 0 window bypasses!).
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
  if (!timestampsValid) {
    return {
      approved: false,
      tier,
      reason: 'Invalid or non-finite proposal/evaluation timestamps (fail-closed)',
      changedFiles,
      tally,
      checks,
      requiresPostVetoWindowMs: 0,
    };
  }

  const elapsedMs = Math.max(0, evidence.evaluatedAtMs - evidence.proposedAtMs);

  // ALL Tiers (Tier 1, Tier 2, AND Tier 3 Constitutional Amendments) require:
  // 1. Independent Judicial Constitutional Review (anti-backdoor / safety / minimal restriction)
  // 2. Context Democracy Ballot Mandate (`Score(Δ) = Σ v(u, Δ) > 0` with zero skipped citizens)
  // Enforced inside isolated H_old so neither laws/** nor constitution/** can bypass public will.
  checks.push({
    name: 'court_review',
    passed: evidence.courtApproved,
    detail: evidence.courtApproved ? 'Court approved patch' : `Court rejected: ${evidence.courtNotes.slice(0, 200)}`,
  });
  if (!evidence.courtApproved) {
    return {
      approved: false,
      tier,
      reason: `Court review did not approve patch: ${evidence.courtNotes.slice(0, 200)}`,
      changedFiles,
      tally,
      checks,
      requiresPostVetoWindowMs: 0,
    };
  }

  if (evidence.socialBallot && evidence.socialBallot.consistencyChecksPassed === false) {
    checks.push({
      name: 'context_democracy_consistency',
      passed: false,
      detail: 'Ballot failed consistency/probe check',
    });
    return {
      approved: false,
      tier,
      reason: 'Context Democracy ballot failed consistency/probe checks (fail-closed)',
      changedFiles,
      tally,
      checks,
      requiresPostVetoWindowMs: 0,
    };
  }

  if (evidence.socialBallot && evidence.socialBallot.totalActiveCitizens > 0) {
    const b = evidence.socialBallot;
    const remaining = Math.max(0, b.totalActiveCitizens - b.evaluatedCitizens);
    const worstCaseGuaranteedPass = Boolean(b.earlyStopped) && b.netScore - 2 * remaining > 0;
    const completeOk = b.evaluatedCitizens >= b.totalActiveCitizens || worstCaseGuaranteedPass;
    checks.push({
      name: 'context_democracy_completeness',
      passed: completeOk,
      detail: `evaluated=${b.evaluatedCitizens}/${b.totalActiveCitizens}${b.earlyStopped ? ' (early_stop)' : ''}`,
    });
    if (!completeOk) {
      return {
        approved: false,
        tier,
        reason: `Incomplete citizen ballot tally (${b.evaluatedCitizens}/${b.totalActiveCitizens} evaluated without mathematical lock)`,
        changedFiles,
        tally,
        checks,
        requiresPostVetoWindowMs: 0,
      };
    }

    const scoreOk = b.netScore > 0;
    checks.push({
      name: 'context_democracy_mandate',
      passed: scoreOk,
      detail: `netScore=${b.netScore} (+${b.supportCount}/-${b.opposeCount}/=${b.neutralCount})`,
    });
    if (!scoreOk) {
      return {
        approved: false,
        tier,
        reason: `Context Democracy ballot rejected patch (netScore=${b.netScore} <= 0 against Status Quo)`,
        changedFiles,
        tally,
        checks,
        requiresPostVetoWindowMs: 0,
      };
    }
  }

  // Tier 3: Constitutional Code Protection
  // Double lock: Court + Context Democracy Ballot (above) + 24h voting window + explicit Observer majority (`approve > reject`, 0 votes = REJECT).
  if (tier === 'constitutional') {
    const windowOk = elapsedMs >= policy.constitutionalApprovalWindowMs;
    checks.push({
      name: 'constitutional_window',
      passed: windowOk,
      detail: `elapsed=${elapsedMs}ms, required=${policy.constitutionalApprovalWindowMs}ms`,
    });
    const majorityApproved = tally.approve > tally.reject;
    checks.push({
      name: 'constitutional_observer_approval',
      passed: majorityApproved,
      detail: `approve=${tally.approve}, reject=${tally.reject} (explicit approve > reject required)`,
    });
    if (!windowOk) {
      return {
        approved: false,
        tier,
        reason: `Constitutional amendment voting window has not elapsed (${elapsedMs}ms < ${policy.constitutionalApprovalWindowMs}ms)`,
        changedFiles,
        tally,
        checks,
        requiresPostVetoWindowMs: 0,
      };
    }
    if (!majorityApproved) {
      return {
        approved: false,
        tier,
        reason: `Constitutional amendment requires explicit Observer majority approval (approve=${tally.approve}, reject=${tally.reject})`,
        changedFiles,
        tally,
        checks,
        requiresPostVetoWindowMs: 0,
      };
    }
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

  // Tier 2: Restricted / rules / democracy / governance / Web UI / public API contract changes
  // Requires FULL 24h pre-veto window before finalizing outcome (prevents 1-Observer instant kill);
  // simple majority veto (`reject > approve`), 0 votes = PASS.
  if (tier === 'restricted') {
    const vetoed = tally.reject > tally.approve;
    const windowOk = elapsedMs >= policy.restrictedPreVetoWindowMs;
    checks.push({
      name: 'restricted_pre_veto_window',
      passed: windowOk,
      detail: `elapsed=${elapsedMs}ms, required=${policy.restrictedPreVetoWindowMs}ms`,
    });
    checks.push({
      name: 'observer_veto_majority',
      passed: !vetoed,
      detail: `approve=${tally.approve}, reject=${tally.reject} (0 votes passes)`,
    });
    if (!windowOk) {
      return {
        approved: false,
        tier,
        reason: `Restricted patch pre-veto window still open (${elapsedMs}ms < ${policy.restrictedPreVetoWindowMs}ms)`,
        changedFiles,
        tally,
        checks,
        requiresPostVetoWindowMs: 0,
      };
    }
    if (vetoed) {
      return {
        approved: false,
        tier,
        reason: `Restricted patch vetoed by Observer majority (${tally.reject} reject vs ${tally.approve} approve)`,
        changedFiles,
        tally,
        checks,
        requiresPostVetoWindowMs: 0,
      };
    }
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

  // Tier 1: Ordinary non-restrictive improvements
  // Enacts immediately if not already majority-rejected, with 72h post-veto rollback window.
  const preRejected = tally.reject > tally.approve;
  checks.push({
    name: 'observer_pre_check',
    passed: !preRejected,
    detail: `approve=${tally.approve}, reject=${tally.reject}`,
  });
  if (preRejected) {
    return {
      approved: false,
      tier,
      reason: `Ordinary patch rejected by Observer majority (${tally.reject} reject vs ${tally.approve} approve)`,
      changedFiles,
      tally,
      checks,
      requiresPostVetoWindowMs: 0,
    };
  }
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

// CLI entrypoint invoked by host/watchdog/gate.ts inside isolated temp directory.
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
